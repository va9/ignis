import { createMutationId } from "./mutation-id.js";

const API_BASE = "/api/fs";

function normPath(p) {
  return (p || "").replace(/^\/+/, "");
}

function uint8ToBase64(bytes) {
  let binary = "";
  const chunk = 8192;

  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }

  return btoa(binary);
}

function vaultId() {
  return window.__currentVaultId || "";
}

const KEEPALIVE_MAX_BYTES = 64 * 1024;

const RESPONSE_TIMEOUT_MS = 30 * 1000;
const UPLOAD_MS_PER_64KB = 1000;

const JSON_TYPE = "application/json";

// keepalive lets a request finish after the page starts unloading.
// Its body is capped at 64KB across a shared pool, so opt in only under that limit.
function withinKeepaliveCap(bodyBytes) {
  return bodyBytes <= KEEPALIVE_MAX_BYTES;
}

function responseTimeout(bodyBytes) {
  const uploadChunks = Math.ceil(bodyBytes / (64 * 1024));

  return RESPONSE_TIMEOUT_MS + uploadChunks * UPLOAD_MS_PER_64KB;
}

function readType(encoding) {
  return encoding === "utf8" || encoding === "utf-8"
    ? "text/plain"
    : "application/octet-stream";
}

function requestError(message, code) {
  const e = new Error(message);

  e.code = code;

  return e;
}

function isPermanentStatus(status) {
  return status >= 400 && status < 500 && status !== 408 && status !== 429;
}

function statusError(status, message, code, details) {
  const e = requestError(message, code);

  e.status = status;
  e.permanent = isPermanentStatus(status);

  if (details) {
    e.expectedRevision = details.expectedRevision;
    e.actualRevision = details.actualRevision;
  }

  return e;
}

function requireType(contentType, expected) {
  const mediaType = (contentType || "").split(";")[0].trim().toLowerCase();

  if (mediaType !== expected) {
    throw requestError(
      "Unexpected response type: " + (contentType || "none"),
      "ECONTENTTYPE",
    );
  }
}

async function request(method, endpoint, params = {}, { accept, headers }) {
  const url = new URL(API_BASE + endpoint, window.location.origin);

  const controller = new AbortController();
  const options = { method, signal: controller.signal };

  if (method === "GET" || method === "DELETE") {
    if (vaultId()) {
      url.searchParams.set("vault", vaultId());
    }

    for (const [key, val] of Object.entries(params)) {
      if (val !== undefined && val !== null) {
        url.searchParams.set(key, val);
      }
    }
  } else {
    options.headers = { "Content-Type": "application/json" };
    options.body = JSON.stringify({ vault: vaultId(), ...params });
  }

  if (headers) {
    options.headers = { ...options.headers, ...headers };
  }

  const bodyBytes = options.body
    ? new TextEncoder().encode(options.body).length
    : 0;

  // A write (POST/DELETE) opts into keepalive so a page dismissal does not drop it.
  if (method !== "GET" && withinKeepaliveCap(bodyBytes)) {
    options.keepalive = true;
  }

  const timer = setTimeout(
    () => controller.abort(),
    responseTimeout(bodyBytes),
  );
  let res;

  try {
    res = await fetch(url.toString(), options);
  } catch (e) {
    if (controller.signal.aborted) {
      throw requestError("Request timed out", "ETIMEDOUT");
    }

    throw e;
  } finally {
    clearTimeout(timer);
  }

  if (res.redirected) {
    throw requestError("Request was redirected", "EREDIRECT");
  }

  if (res.status === 304) {
    return res;
  }

  if (!res.ok) {
    const err = await res.json().catch(() => ({}));

    throw statusError(
      res.status,
      err.error || res.statusText,
      err.code || "UNKNOWN",
      err,
    );
  }

  requireType(res.headers.get("Content-Type"), accept);

  return res;
}

async function requestJson(method, endpoint, params = {}) {
  const res = await request(method, endpoint, params, { accept: JSON_TYPE });
  return res.json();
}

function shouldRetryMutation(error) {
  return error?.code === "ETIMEDOUT" || error instanceof TypeError;
}

async function requestMutation(method, endpoint, params, options = {}) {
  const operationId = options.operationId || createMutationId();
  const input = { ...params, operationId };

  try {
    return await requestJson(method, endpoint, input);
  } catch (error) {
    if (!shouldRetryMutation(error)) {
      throw error;
    }

    return requestJson(method, endpoint, input);
  }
}

function requestSync(
  method,
  endpoint,
  params = {},
  { accept, binaryResponse },
) {
  const url = new URL(API_BASE + endpoint, window.location.origin);

  if (method === "GET" || method === "DELETE") {
    if (vaultId()) {
      url.searchParams.set("vault", vaultId());
    }

    for (const [key, val] of Object.entries(params)) {
      if (val !== undefined && val !== null) {
        url.searchParams.set(key, val);
      }
    }
  }

  const xhr = new XMLHttpRequest();
  xhr.open(method, url.toString(), false); // synchronous

  if (binaryResponse) {
    xhr.overrideMimeType("text/plain; charset=x-user-defined");
  }

  if (method !== "GET" && method !== "DELETE") {
    xhr.setRequestHeader("Content-Type", "application/json");
    xhr.send(JSON.stringify({ vault: vaultId(), ...params }));
  } else {
    xhr.send();
  }

  if (xhr.responseURL !== url.toString()) {
    throw requestError("Request was redirected", "EREDIRECT");
  }

  if (xhr.status >= 400) {
    let err;

    try {
      const body = JSON.parse(xhr.responseText);
      err = statusError(
        xhr.status,
        body.error || "Request failed",
        body.code || "UNKNOWN",
        body,
      );
    } catch {
      err = statusError(xhr.status, "Request failed: " + xhr.status, "UNKNOWN");
    }

    throw err;
  }

  requireType(xhr.getResponseHeader("Content-Type"), accept);

  return xhr;
}

export const transport = {
  async fetchTree(etag) {
    const headers = etag ? { "If-None-Match": etag } : undefined;
    const res = await request(
      "GET",
      "/tree",
      {},
      { accept: JSON_TYPE, headers },
    );

    if (res.status === 304) {
      return { notModified: true, etag: res.headers.get("ETag") };
    }

    return { tree: await res.json(), etag: res.headers.get("ETag") };
  },

  async stat(path) {
    return requestJson("GET", "/stat", { path: normPath(path) });
  },

  async readFile(path, encoding) {
    const res = await request(
      "GET",
      "/readFile",
      { path: normPath(path), encoding: encoding || "" },
      { accept: readType(encoding) },
    );

    if (encoding === "utf8" || encoding === "utf-8") {
      return res.text();
    }

    const buf = await res.arrayBuffer();
    return new Uint8Array(buf);
  },

  async writeFile(path, content, encoding, options) {
    const isText = typeof content === "string";
    const params = {
      path: normPath(path),
      content: isText ? content : uint8ToBase64(content),
      encoding: encoding || (isText ? "utf-8" : "binary"),
      base64: !isText,
    };

    if (options?.expectedAbsent) {
      params.expectedAbsent = true;
    } else if (options?.expectedRevision) {
      params.expectedRevision = options.expectedRevision;
    }

    return requestMutation("POST", "/writeFile", params, options);
  },

  async appendFile(path, content, options) {
    const isText = typeof content === "string";
    return requestMutation(
      "POST",
      "/appendFile",
      {
        path: normPath(path),
        content: isText ? content : uint8ToBase64(content),
        base64: !isText,
        expectedRevision: options?.expectedRevision,
      },
      options,
    );
  },

  async mkdir(path, recursive, options) {
    return requestMutation(
      "POST",
      "/mkdir",
      { path: normPath(path), recursive },
      options,
    );
  },

  async rename(oldPath, newPath, options = {}) {
    return requestMutation(
      "POST",
      "/rename",
      {
        oldPath: normPath(oldPath),
        newPath: normPath(newPath),
        sourceRevision: options.sourceRevision,
        destRevision: options.destRevision,
        destExpectedAbsent: options.destExpectedAbsent === true,
      },
      options,
    );
  },

  async copyFile(src, dest, options = {}) {
    return requestMutation(
      "POST",
      "/copyFile",
      {
        src: normPath(src),
        dest: normPath(dest),
        sourceRevision: options.sourceRevision,
        destRevision: options.destRevision,
        destExpectedAbsent: options.destExpectedAbsent === true,
      },
      options,
    );
  },

  async unlink(path, options = {}) {
    return requestMutation(
      "DELETE",
      "/unlink",
      {
        path: normPath(path),
        expectedRevision: options.expectedRevision,
      },
      options,
    );
  },

  async rmdir(path, options = {}) {
    return requestMutation(
      "DELETE",
      "/rmdir",
      {
        path: normPath(path),
        expectedRevision: options.expectedRevision,
      },
      options,
    );
  },

  async rm(path, recursive, options = {}) {
    return requestMutation(
      "DELETE",
      "/rm",
      {
        path: normPath(path),
        recursive: recursive ? "true" : "false",
        expectedRevision: options.expectedRevision,
      },
      options,
    );
  },

  async access(path) {
    return requestJson("GET", "/access", { path: normPath(path) });
  },

  async utimes(path, atime, mtime, options = {}) {
    return requestMutation(
      "POST",
      "/utimes",
      {
        path: normPath(path),
        atime,
        mtime,
        expectedRevision: options.expectedRevision,
      },
      options,
    );
  },

  readFileSync(path, encoding) {
    const wantText = encoding === "utf8" || encoding === "utf-8";
    const xhr = requestSync(
      "GET",
      "/readFile",
      { path: normPath(path), encoding: encoding || "" },
      { accept: readType(encoding), binaryResponse: !wantText },
    );

    if (wantText) {
      return xhr.responseText;
    }

    const binary = xhr.responseText;
    const bytes = new Uint8Array(binary.length);

    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i) & 0xff;
    }

    return bytes;
  },
};
