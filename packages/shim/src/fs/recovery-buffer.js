// Browser-local recovery buffer for text the server refused to save.
// A refused write (revision conflict, existing file) leaves the server note unchanged.
// The text the user typed is kept here, bounded, in IndexedDB with an in-memory mirror,
// so it survives a reload and can be copied, downloaded, or saved as a conflict copy.

import { isTextPath } from "./indexer-prefetch.js";
import { createMutationId } from "./mutation-id.js";
import { utf8ByteLength } from "../util/utf8.js";

const DB_NAME = "ignis-recovery";
const DB_VERSION = 1;
const STORE = "rejected-writes";

export const MAX_ENTRIES = 50;
export const MAX_ENTRY_BYTES = 2 * 1024 * 1024;
export const MAX_TOTAL_BYTES = 16 * 1024 * 1024;
export const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

const CONFLICT_CODES = new Set(["ESTALE", "EEXIST", "EIDEMPOTENCYCONFLICT"]);

// A refusal that leaves the server copy unchanged because it differs from what this client expected.
export function isConflictError(error) {
  return !!error && (CONFLICT_CODES.has(error.code) || error.status === 409);
}

// Codes stored on a buffered entry; ECONFLICT marks a 409 without a code.
export function isConflictCode(code) {
  return CONFLICT_CODES.has(code) || code === "ECONFLICT";
}

// Obsidian config files are machine-written state; only user content is buffered.
export function isRecoverablePath(path) {
  const norm = String(path || "").replace(/^\/+/, "");

  return norm !== "" && !/(^|\/)\.obsidian(\/|$)/.test(norm);
}

function toText(path, data) {
  if (typeof data === "string") {
    return data;
  }

  if (!isTextPath(path)) {
    return null;
  }

  if (data instanceof ArrayBuffer) {
    return new TextDecoder().decode(new Uint8Array(data));
  }

  if (ArrayBuffer.isView(data)) {
    return new TextDecoder().decode(
      new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
    );
  }

  return null;
}

function requestResult(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function openDatabase(idb) {
  return new Promise((resolve, reject) => {
    const request = idb.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = () => {
      const db = request.result;

      if (!db.objectStoreNames.contains(STORE)) {
        db.createObjectStore(STORE, { keyPath: "id" });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error("recovery database blocked"));
  });
}

function runTransaction(db, mode, work) {
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE, mode);
    const store = transaction.objectStore(STORE);
    let result;

    Promise.resolve(work(store)).then((value) => {
      result = value;
    }, reject);
    transaction.oncomplete = () => resolve(result);
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () =>
      reject(transaction.error || new Error("transaction aborted"));
  });
}

function publicEntry(entry) {
  return entry ? { ...entry } : null;
}

export function createRecoveryBuffer({
  indexedDB = globalThis.indexedDB,
  now = () => Date.now(),
  limits = {},
} = {}) {
  const maxEntries = limits.maxEntries ?? MAX_ENTRIES;
  const maxEntryBytes = limits.maxEntryBytes ?? MAX_ENTRY_BYTES;
  const maxTotalBytes = limits.maxTotalBytes ?? MAX_TOTAL_BYTES;
  const maxAgeMs = limits.maxAgeMs ?? MAX_AGE_MS;

  const entries = new Map(); // id -> entry
  const captureSubs = new Set();
  const changeSubs = new Set();
  let dbPromise = null;
  let loadPromise = null;
  let queue = Promise.resolve();

  function database() {
    if (!indexedDB) {
      return Promise.resolve(null);
    }

    if (!dbPromise) {
      dbPromise = openDatabase(indexedDB).catch((error) => {
        console.error("[shim:recovery] IndexedDB unavailable:", error);
        return null;
      });
    }

    return dbPromise;
  }

  // Persistence runs in order; a failure marks the entry memory-only instead of losing it.
  function persist(work) {
    queue = queue
      .then(() => database())
      .then((db) => (db ? runTransaction(db, "readwrite", work) : null))
      .catch((error) => {
        console.error("[shim:recovery] persist failed:", error);
      });

    return queue;
  }

  function emit(subs, ...args) {
    for (const fn of subs) {
      try {
        fn(...args);
      } catch (error) {
        console.error("[shim:recovery] subscriber threw:", error);
      }
    }
  }

  function findByPath(vaultId, path) {
    for (const entry of entries.values()) {
      if (entry.vaultId === vaultId && entry.path === path) {
        return entry;
      }
    }

    return null;
  }

  // Evict oldest entries until count and total bytes fit; the newest capture is never evicted.
  function enforceLimits(keepId) {
    const evicted = [];
    const ordered = Array.from(entries.values()).sort(
      (a, b) => a.rejectedAt - b.rejectedAt,
    );
    let total = ordered.reduce((sum, entry) => sum + entry.bytes, 0);
    let count = ordered.length;

    for (const entry of ordered) {
      if (count <= maxEntries && total <= maxTotalBytes) {
        break;
      }

      if (entry.id === keepId) {
        continue;
      }

      entries.delete(entry.id);
      evicted.push(entry.id);
      total -= entry.bytes;
      count -= 1;
    }

    return evicted;
  }

  function capture({ vaultId = "", path, data, error, encoding } = {}) {
    if (!isRecoverablePath(path)) {
      return null;
    }

    const text = toText(path, data);

    if (text === null || text === undefined) {
      return null;
    }

    const bytes = utf8ByteLength(text);
    const previous = findByPath(vaultId, path);
    const entry = {
      id: createMutationId(),
      vaultId,
      path,
      text,
      bytes,
      encoding: encoding || "utf-8",
      code: error?.code || (isConflictError(error) ? "ECONFLICT" : "EWRITEFAILED"),
      expectedRevision: error?.expectedRevision ?? null,
      actualRevision: error?.actualRevision ?? null,
      rejectedAt: now(),
      persisted: bytes <= maxEntryBytes && !!indexedDB,
    };

    if (previous) {
      entries.delete(previous.id);
    }

    entries.set(entry.id, entry);

    const evicted = enforceLimits(entry.id);
    const removed = previous ? [previous.id, ...evicted] : evicted;

    persist((store) => {
      for (const id of removed) {
        store.delete(id);
      }

      if (entry.persisted) {
        store.put(entry);
      }
    });

    emit(captureSubs, publicEntry(entry));
    emit(changeSubs);

    return publicEntry(entry);
  }

  // Load persisted entries from earlier sessions; drop expired ones.
  function ready() {
    if (loadPromise) {
      return loadPromise;
    }

    loadPromise = database()
      .then((db) =>
        db
          ? runTransaction(db, "readonly", (store) =>
              requestResult(store.getAll()),
            )
          : [],
      )
      .then((stored) => {
        const cutoff = now() - maxAgeMs;
        const expired = [];

        for (const entry of stored || []) {
          if (!entry || typeof entry.text !== "string") {
            continue;
          }

          if (entry.rejectedAt < cutoff) {
            expired.push(entry.id);
            continue;
          }

          const current = findByPath(entry.vaultId, entry.path);

          if (current && current.rejectedAt >= entry.rejectedAt) {
            if (current.id !== entry.id) {
              expired.push(entry.id);
            }
            continue;
          }

          if (current) {
            entries.delete(current.id);
          }

          entries.set(entry.id, entry);
        }

        expired.push(...enforceLimits(null));

        if (expired.length > 0) {
          persist((store) => {
            for (const id of expired) {
              store.delete(id);
            }
          });
        }

        emit(changeSubs);
      })
      .catch((error) => {
        console.error("[shim:recovery] load failed:", error);
      });

    return loadPromise;
  }

  function remove(id) {
    if (!entries.delete(id)) {
      return false;
    }

    persist((store) => {
      store.delete(id);
    });
    emit(changeSubs);

    return true;
  }

  return {
    capture,
    ready,
    remove,
    get(id) {
      return publicEntry(entries.get(id));
    },
    list(vaultId) {
      return Array.from(entries.values())
        .filter((entry) => vaultId === undefined || entry.vaultId === vaultId)
        .sort((a, b) => b.rejectedAt - a.rejectedAt)
        .map(publicEntry);
    },
    totalBytes() {
      let total = 0;

      for (const entry of entries.values()) {
        total += entry.bytes;
      }

      return total;
    },
    onCapture(fn) {
      captureSubs.add(fn);
      return () => captureSubs.delete(fn);
    },
    onChange(fn) {
      changeSubs.add(fn);
      return () => changeSubs.delete(fn);
    },
    // Resolves after queued IndexedDB writes finish.
    flush() {
      return queue;
    },
  };
}

function pad(value) {
  return String(value).padStart(2, "0");
}

// "Folder/Note.md" -> "Folder/Note (conflict 2026-12-28 1712).md"; n > 1 adds " n" inside the parentheses.
export function conflictCopyPath(path, date, n = 1) {
  const slash = path.lastIndexOf("/");
  const dir = slash < 0 ? "" : path.slice(0, slash + 1);
  const base = path.slice(slash + 1);
  const dot = base.lastIndexOf(".");
  const stem = dot > 0 ? base.slice(0, dot) : base;
  const ext = dot > 0 ? base.slice(dot) : "";
  const stamp =
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    ` ${pad(date.getHours())}${pad(date.getMinutes())}`;
  const suffix = n > 1 ? ` ${n}` : "";

  return `${dir}${stem} (conflict ${stamp}${suffix})${ext}`;
}
