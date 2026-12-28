import {
  describe,
  it,
  expect,
  vi,
  beforeAll,
  afterAll,
  beforeEach,
  afterEach,
} from "vitest";
import { createRequire } from "module";
import path from "path";
import fs from "fs";
import os from "os";

const require = createRequire(import.meta.url);

// setup test vault
const VAULT_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "fs-route-test-"));
process.env.VAULT_ROOT = VAULT_ROOT;
const DATA_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "fs-route-data-"));
process.env.DATA_ROOT = DATA_ROOT;
const VAULT_ID = "v";
const vaultDir = path.join(VAULT_ROOT, VAULT_ID);
fs.mkdirSync(vaultDir, { recursive: true });

const config = require("../config");
config.refreshVaults();
const fsRouter = require("./fs");
const bootstrapCache = require("../cache");
const { writeCoalescer, watcher } = require("@ignis/server-core");
const express = require("express");

// Window must exceed two sequential localhost round-trips so the second write to a path buffers.
const WINDOW = 400;
writeCoalescer.configure({ writeCoalesceMs: WINDOW });

let server;
let base;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use("/api/fs", fsRouter);

  await new Promise((resolve) => {
    server = app.listen(0, resolve);
  });

  base = `http://127.0.0.1:${server.address().port}`;
});

afterAll(() => {
  if (server) {
    server.close();
  }

  writeCoalescer._reset();
  fs.rmSync(VAULT_ROOT, { recursive: true, force: true });
  fs.rmSync(DATA_ROOT, { recursive: true, force: true });
});

beforeEach(() => {
  writeCoalescer._reset();
  bootstrapCache.invalidateAll(); // start from a cold cache

  for (const entry of fs.readdirSync(vaultDir)) {
    fs.rmSync(path.join(vaultDir, entry), { recursive: true, force: true });
  }

  fs.rmSync(path.join(DATA_ROOT, "mutation-receipts"), {
    recursive: true,
    force: true,
  });
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const u = (p) => `${base}/api/fs/${p}`;
const q = (p) => `vault=${VAULT_ID}&path=${encodeURIComponent(p)}`;
const onDisk = (p) => fs.readFileSync(path.join(vaultDir, p), "utf-8");
const exists = (p) => fs.existsSync(path.join(vaultDir, p));
const abs = (p) => path.join(vaultDir, p);

let operationCounter = 0;
const nextOperationId = () => `test-${++operationCounter}`;
const postJson = (p, body) =>
  fetch(u(p), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      vault: VAULT_ID,
      ...body,
      operationId: Object.hasOwn(body, "operationId")
        ? body.operationId
        : nextOperationId(),
    }),
  });

const getRevision = async (p) => {
  const res = await fetch(u(`stat?${q(p)}`));

  if (res.status === 404) {
    return null;
  }

  expect(res.ok).toBe(true);
  return (await res.json()).revision;
};
const writeFile = async (p, content, options = {}) => {
  if (
    options.expectedAbsent === undefined &&
    options.expectedRevision === undefined
  ) {
    const revision = !p || p.includes("..") ? null : await getRevision(p);
    options = revision
      ? { ...options, expectedRevision: revision }
      : { ...options, expectedAbsent: true };
  }

  return postJson("writeFile", { path: p, content, ...options });
};
const mkdir = (p) => postJson("mkdir", { path: p });
const rename = async (oldPath, newPath, options = {}) => {
  const sourceRevision =
    options.sourceRevision ??
    (typeof oldPath !== "string" || !oldPath || oldPath.includes("..")
      ? "invalid"
      : await getRevision(oldPath));
  const destRevision =
    options.destRevision ??
    (typeof newPath !== "string" || !newPath || newPath.includes("..")
      ? null
      : await getRevision(newPath));

  return postJson("rename", {
    oldPath,
    newPath,
    sourceRevision,
    ...(destRevision
      ? { destRevision }
      : { destExpectedAbsent: true }),
    ...options,
  });
};
const copyFile = async (src, dest, options = {}) => {
  const sourceRevision =
    options.sourceRevision ??
    (typeof src !== "string" || !src || src.includes("..")
      ? "invalid"
      : await getRevision(src));
  const destRevision =
    options.destRevision ??
    (typeof dest !== "string" || !dest || dest.includes("..")
      ? null
      : await getRevision(dest));

  return postJson("copyFile", {
    src,
    dest,
    sourceRevision,
    ...(destRevision
      ? { destRevision }
      : { destExpectedAbsent: true }),
    ...options,
  });
};
const appendFile = async (p, content, options = {}) =>
  postJson("appendFile", {
    path: p,
    content,
    expectedRevision: options.expectedRevision ?? (await getRevision(p)),
    ...options,
  });
const remove = async (route, p, extra = "", options = {}) => {
  const expectedRevision =
    options.expectedRevision ?? (await getRevision(p));

  return fetch(
    u(`${route}?${q(p)}&expectedRevision=${encodeURIComponent(expectedRevision)}&operationId=${nextOperationId()}${extra}`),
    { method: "DELETE" },
  );
};
const unlink = (p, options) => remove("unlink", p, "", options);
const rmdir = (p, options) => remove("rmdir", p, "", options);
const rmRecursive = (p, options) =>
  remove("rm", p, "&recursive=true", options);

const settle = async () => {
  await sleep(30);
  await bootstrapCache.applyMutation(VAULT_ID, []); // wait for queue
};

// Seed a buffered write: first write hits disk, second is held in the coalescer buffer.
async function bufferWrite(p, first, second) {
  await writeFile(p, first);
  await writeCoalescer.writeCoalesced(abs(p), first, "utf-8");
  await writeCoalescer.writeCoalesced(abs(p), second, "utf-8");
  expect(writeCoalescer.getPending(abs(p))).not.toBeNull();
}

describe("revision-checked writeFile reply (WRITE_COALESCE_MS > 0)", () => {
  it("commits each mutation before replying", async () => {
    const onDiskReply = await (await writeFile("reply.md", "v1")).json();
    const secondReply = await (await writeFile("reply.md", "v2")).json();

    expect(onDiskReply.buffered).toBe(false);
    expect(secondReply.buffered).toBe(false);
    expect(secondReply.mtime).toBe(fs.statSync(abs("reply.md")).mtimeMs);
    expect(onDisk("reply.md")).toBe("v2");
  });
});

describe("fs route handlers reconcile the coalescer buffer (WRITE_COALESCE_MS > 0)", () => {
  it("unlink does not resurrect a deleted file", async () => {
    await bufferWrite("x.md", "v1", "v2");

    expect((await unlink("x.md")).ok).toBe(true);
    await sleep(WINDOW + 200);

    expect(exists("x.md")).toBe(false);
  });

  it("rename drops the destination buffer so it cannot clobber the renamed-in file", async () => {
    await writeFile("a.md", "AAAA");
    await bufferWrite("b.md", "b1", "b2b2");

    expect((await rename("a.md", "b.md")).ok).toBe(true);
    await sleep(WINDOW + 200);

    expect(onDisk("b.md")).toBe("AAAA");
    expect(exists("a.md")).toBe(false);
  });

  it("a failed rmdir keeps the buffered writes for files that survive", async () => {
    await mkdir("d");
    await bufferWrite("d/f.md", "v1", "v2new");

    expect((await rmdir("d")).ok).toBe(false); // ENOTEMPTY
    await sleep(WINDOW + 200);

    expect(onDisk("d/f.md")).toBe("v2new");
  });

  it("copyFile copies the buffered source content, not stale disk", async () => {
    await bufferWrite("s.md", "s1", "s2x");

    expect((await copyFile("s.md", "dest.md")).ok).toBe(true);

    expect(onDisk("dest.md")).toBe("s2x");
  });

  it("appendFile appends onto the buffered content without losing the append", async () => {
    await bufferWrite("x.md", "base1", "base2");

    expect((await appendFile("x.md", "APP")).ok).toBe(true);
    await sleep(WINDOW + 200);

    expect(onDisk("x.md")).toBe("base2APP");
  });

  it("download serves the buffered content, not stale disk", async () => {
    await bufferWrite("x.md", "v1", "v2download");

    const body = await (await fetch(u(`download?${q("x.md")}`))).text();

    expect(body).toBe("v2download");
  });

  it("download serves a pending binary-encoded string as the utf-8 bytes that flush to disk", async () => {
    const p = abs("bin.md");
    const s = "ab" + String.fromCodePoint(0x00e9);

    await writeCoalescer.writeCoalesced(p, "v1", "utf-8");
    await writeCoalescer.writeCoalesced(p, s, "binary");
    expect(writeCoalescer.getPending(p)).not.toBeNull();

    const body = Buffer.from(
      await (await fetch(u(`download?${q("bin.md")}`))).arrayBuffer(),
    );

    expect(body).toEqual(Buffer.from(s, "utf-8"));
  });

  it("tree reports the buffered size, not stale disk", async () => {
    await bufferWrite("x.md", "v1", "v2tree");

    const tree = await (await fetch(u(`tree?vault=${VAULT_ID}`))).json();

    expect(tree["x.md"].size).toBe(Buffer.byteLength("v2tree"));
  });

  it("download-zip flushes buffered writes so the archive holds current bytes", async () => {
    await mkdir("d");
    await bufferWrite("d/f.md", "v1", "v2zip");

    await (await fetch(u(`download-zip?${q("d")}`))).arrayBuffer();

    // flush-before-zip persists the buffer immediately, before the debounce window elapses.
    expect(onDisk("d/f.md")).toBe("v2zip");
    expect(writeCoalescer.getPending(abs("d/f.md"))).toBeNull();
  });
});

describe("appendFile route", () => {
  it("appends base64 content as bytes", async () => {
    fs.writeFileSync(abs("a.bin"), Buffer.from([1, 2]));

    const res = await postJson("appendFile", {
      path: "a.bin",
      content: Buffer.from([3, 255]).toString("base64"),
      base64: true,
      expectedRevision: await getRevision("a.bin"),
    });

    expect(res.ok).toBe(true);
    expect([...fs.readFileSync(abs("a.bin"))]).toEqual([1, 2, 3, 255]);
  });
});

describe("writeFile creation precondition", () => {
  it("creates a missing file when the client expects it to be absent", async () => {
    const res = await writeFile("new.md", "new content", {
      expectedAbsent: true,
    });

    expect(res.ok).toBe(true);
    expect(onDisk("new.md")).toBe("new content");
  });

  it("does not overwrite a file created while the client cache was stale", async () => {
    fs.writeFileSync(abs("wake-race.md"), "content from another client");

    const res = await writeFile("wake-race.md", "", {
      expectedAbsent: true,
    });

    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toMatchObject({ code: "ESTALE" });
    expect(onDisk("wake-race.md")).toBe("content from another client");
  });
});

describe("deletes go to the quarantine, never permanent removal", () => {
  const quarantined = () => {
    const root = path.join(DATA_ROOT, "quarantine");

    if (!fs.existsSync(root)) {
      return [];
    }

    return fs.readdirSync(root).map((id) => ({
      id,
      manifest: JSON.parse(
        fs.readFileSync(path.join(root, id, "manifest.json"), "utf-8"),
      ),
      files: path.join(root, id, "files"),
    }));
  };

  beforeEach(() => {
    fs.rmSync(path.join(DATA_ROOT, "quarantine"), {
      recursive: true,
      force: true,
    });
  });

  it("unlink moves the file into a timestamped quarantine entry outside the vault", async () => {
    await writeFile("notes/gone.md", "keep these bytes", {
      expectedAbsent: true,
    });
    const res = await unlink("notes/gone.md");

    expect(res.ok).toBe(true);
    expect(exists("notes/gone.md")).toBe(false);

    const [entry] = quarantined();
    expect(entry.id).toMatch(/^\d{4}-\d{2}-\d{2}T[\d-]+Z-[0-9a-f]{8}$/);
    expect(entry.manifest).toMatchObject({
      state: "quarantined",
      vaultId: VAULT_ID,
      path: "notes/gone.md",
      operation: "unlink",
    });
    expect(
      fs.readFileSync(path.join(entry.files, "notes/gone.md"), "utf-8"),
    ).toBe("keep these bytes");
    expect(entry.files.startsWith(vaultDir)).toBe(false);
  });

  it("recursive rm moves the whole folder", async () => {
    fs.mkdirSync(abs("tree/deep"), { recursive: true });
    fs.writeFileSync(abs("tree/deep/a.md"), "a");
    fs.writeFileSync(abs("tree/b.md"), "b");

    const res = await rmRecursive("tree");

    expect(res.ok).toBe(true);
    expect(exists("tree")).toBe(false);

    const [entry] = quarantined();
    expect(entry.manifest.operation).toBe("rm");
    expect(
      fs.readFileSync(path.join(entry.files, "tree/deep/a.md"), "utf-8"),
    ).toBe("a");
    expect(fs.readFileSync(path.join(entry.files, "tree/b.md"), "utf-8")).toBe(
      "b",
    );
  });

  it("rmdir moves an empty folder and still refuses a non-empty one", async () => {
    fs.mkdirSync(abs("empty"));
    fs.mkdirSync(abs("full"));
    fs.writeFileSync(abs("full/x.md"), "x");

    expect((await rmdir("empty")).ok).toBe(true);
    const refused = await rmdir("full");

    expect(refused.ok).toBe(false);
    expect(exists("empty")).toBe(false);
    expect(fs.readFileSync(abs("full/x.md"), "utf-8")).toBe("x");
    expect(quarantined().map((e) => e.manifest.path)).toEqual(["empty"]);
  });

  it("unlink of a folder and non-recursive rm of a folder are refused", async () => {
    fs.mkdirSync(abs("dir"));

    expect((await unlink("dir")).ok).toBe(false);
    expect((await remove("rm", "dir", "&recursive=false")).ok).toBe(false);
    expect(exists("dir")).toBe(true);
    expect(quarantined()).toEqual([]);
  });

  it("refuses deleting the vault root", async () => {
    const res = await rmRecursive("");

    expect(res.status).toBe(403);
    expect(fs.existsSync(vaultDir)).toBe(true);
    expect(quarantined()).toEqual([]);
  });

  it("a stale delete moves nothing", async () => {
    await writeFile("s.md", "current", { expectedAbsent: true });
    const res = await unlink("s.md", { expectedRevision: "v1:f:stale" });

    expect(res.status).toBe(409);
    expect(onDisk("s.md")).toBe("current");
    expect(quarantined()).toEqual([]);
  });
});

describe("idempotent mutation replay", () => {
  it("returns the original write response without applying the update twice", async () => {
    const request = {
      path: "note.md",
      content: "one update",
      expectedAbsent: true,
      operationId: "lost-write-response",
    };

    const first = await postJson("writeFile", request);
    const firstBody = await first.json();
    const firstStat = fs.statSync(abs("note.md"));
    const replay = await postJson("writeFile", request);

    expect(first.ok).toBe(true);
    expect(replay.ok).toBe(true);
    await expect(replay.json()).resolves.toEqual(firstBody);
    expect(onDisk("note.md")).toBe("one update");
    expect(fs.statSync(abs("note.md")).mtimeMs).toBe(firstStat.mtimeMs);
  });

  it("does not append twice when the first response is lost", async () => {
    await writeFile("log.md", "base");
    const request = {
      path: "log.md",
      content: "+once",
      expectedRevision: await getRevision("log.md"),
      operationId: "lost-append-response",
    };

    const first = await postJson("appendFile", request);
    const firstBody = await first.json();
    const replay = await postJson("appendFile", request);

    expect(first.ok).toBe(true);
    expect(replay.ok).toBe(true);
    await expect(replay.json()).resolves.toEqual(firstBody);
    expect(onDisk("log.md")).toBe("base+once");
  });

  it("replays the original success when the server died before the receipt was written", async () => {
    const { _test: journal } = require("../idempotency");
    const request = {
      path: "crash.md",
      content: "landed before the crash",
      expectedAbsent: true,
      operationId: "crash-before-receipt",
    };

    const first = await postJson("writeFile", request);
    const firstBody = await first.json();
    const receipt = journal.receiptPath(DATA_ROOT, VAULT_ID, request.operationId);
    const record = JSON.parse(fs.readFileSync(receipt, "utf-8"));

    // Rewind the journal to the state a crash leaves: prepared, no response.
    fs.writeFileSync(
      receipt,
      JSON.stringify({ ...record, state: "prepared", response: undefined }),
    );

    const replay = await postJson("writeFile", request);

    expect(first.ok).toBe(true);
    expect(replay.status).toBe(200);
    await expect(replay.json()).resolves.toEqual(firstBody);
    expect(onDisk("crash.md")).toBe("landed before the crash");
    expect(JSON.parse(fs.readFileSync(receipt, "utf-8"))).toMatchObject({
      recovered: true,
    });
  });

  it("rejects an operation ID reused for different content", async () => {
    const first = await postJson("writeFile", {
      path: "note.md",
      content: "first",
      expectedAbsent: true,
      operationId: "reused-operation",
    });
    const reused = await postJson("writeFile", {
      path: "note.md",
      content: "different",
      expectedAbsent: true,
      operationId: "reused-operation",
    });

    expect(first.ok).toBe(true);
    expect(reused.status).toBe(409);
    await expect(reused.json()).resolves.toMatchObject({
      code: "EIDEMPOTENCYCONFLICT",
    });
    expect(onDisk("note.md")).toBe("first");
  });

  it("requires an operation ID before any mutation", async () => {
    const response = await fetch(u("writeFile"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        vault: VAULT_ID,
        path: "note.md",
        content: "must not land",
        expectedAbsent: true,
      }),
    });

    expect(response.status).toBe(428);
    await expect(response.json()).resolves.toMatchObject({
      code: "EIDEMPOTENCYREQUIRED",
    });
    expect(exists("note.md")).toBe(false);
  });
});

describe("mutation revision preconditions", () => {
  it("rejects a stale edit and preserves the newer content", async () => {
    await writeFile("note.md", "original");
    const sharedRevision = await getRevision("note.md");

    const first = await writeFile("note.md", "newer", {
      expectedRevision: sharedRevision,
    });
    const stale = await writeFile("note.md", "stale", {
      expectedRevision: sharedRevision,
    });

    expect(first.ok).toBe(true);
    expect(stale.status).toBe(409);
    await expect(stale.json()).resolves.toMatchObject({
      code: "ESTALE",
      expectedRevision: sharedRevision,
    });
    expect(onDisk("note.md")).toBe("newer");
  });

  it("serializes simultaneous edits that share one revision", async () => {
    await writeFile("note.md", "original");
    const sharedRevision = await getRevision("note.md");
    const contents = ["client one", "client two"];

    const responses = await Promise.all(
      contents.map((content) =>
        postJson("writeFile", {
          path: "note.md",
          content,
          expectedRevision: sharedRevision,
        }),
      ),
    );

    expect(responses.map((res) => res.status).sort()).toEqual([200, 409]);
    const winner = responses.findIndex((res) => res.status === 200);
    expect(onDisk("note.md")).toBe(contents[winner]);
  });

  it("requires a revision for an existing-file write", async () => {
    fs.writeFileSync(abs("note.md"), "original");

    const res = await postJson("writeFile", {
      path: "note.md",
      content: "unconditional",
    });

    expect(res.status).toBe(428);
    await expect(res.json()).resolves.toMatchObject({
      code: "EREVISIONREQUIRED",
    });
    expect(onDisk("note.md")).toBe("original");
  });

  it("rejects a stale append", async () => {
    await writeFile("note.md", "original");
    const staleRevision = await getRevision("note.md");
    await writeFile("note.md", "newer", {
      expectedRevision: staleRevision,
    });

    const res = await appendFile("note.md", " stale", {
      expectedRevision: staleRevision,
    });

    expect(res.status).toBe(409);
    expect(onDisk("note.md")).toBe("newer");
  });

  it("rejects a rename when its source changed", async () => {
    await writeFile("source.md", "original");
    const staleRevision = await getRevision("source.md");
    await writeFile("source.md", "newer", {
      expectedRevision: staleRevision,
    });

    const res = await rename("source.md", "dest.md", {
      sourceRevision: staleRevision,
    });

    expect(res.status).toBe(409);
    expect(onDisk("source.md")).toBe("newer");
    expect(exists("dest.md")).toBe(false);
  });

  it("rejects a rename when its destination changed", async () => {
    await writeFile("source.md", "source");
    await writeFile("dest.md", "old destination");
    const staleDestination = await getRevision("dest.md");
    await writeFile("dest.md", "new destination", {
      expectedRevision: staleDestination,
    });

    const res = await rename("source.md", "dest.md", {
      destRevision: staleDestination,
      destExpectedAbsent: false,
    });

    expect(res.status).toBe(409);
    expect(onDisk("source.md")).toBe("source");
    expect(onDisk("dest.md")).toBe("new destination");
  });

  it("rejects a copy when its source changed", async () => {
    await writeFile("source.md", "original");
    const staleSource = await getRevision("source.md");
    await writeFile("source.md", "newer", {
      expectedRevision: staleSource,
    });

    const res = await copyFile("source.md", "dest.md", {
      sourceRevision: staleSource,
    });

    expect(res.status).toBe(409);
    expect(exists("dest.md")).toBe(false);
  });

  it("rejects a copy when its destination changed", async () => {
    await writeFile("source.md", "source");
    await writeFile("dest.md", "old destination");
    const staleDestination = await getRevision("dest.md");
    await writeFile("dest.md", "new destination", {
      expectedRevision: staleDestination,
    });

    const res = await copyFile("source.md", "dest.md", {
      destRevision: staleDestination,
      destExpectedAbsent: false,
    });

    expect(res.status).toBe(409);
    expect(onDisk("dest.md")).toBe("new destination");
  });

  it("rejects a stale delete", async () => {
    await writeFile("note.md", "original");
    const staleRevision = await getRevision("note.md");
    await writeFile("note.md", "newer", {
      expectedRevision: staleRevision,
    });

    const res = await unlink("note.md", { expectedRevision: staleRevision });

    expect(res.status).toBe(409);
    expect(onDisk("note.md")).toBe("newer");
  });

  it("rejects stale timestamps", async () => {
    await writeFile("note.md", "original");
    const staleRevision = await getRevision("note.md");
    await writeFile("note.md", "newer", {
      expectedRevision: staleRevision,
    });

    const res = await postJson("utimes", {
      path: "note.md",
      atime: Date.now(),
      mtime: Date.now(),
      expectedRevision: staleRevision,
    });

    expect(res.status).toBe(409);
  });
});

describe("tree route root responses come from the bootstrap cache", () => {
  const getTree = async (query) => (await fetch(u(`tree?${query}`))).json();

  it("includes a file written through the writeFile route", async () => {
    await writeFile("fresh.md", "hello");

    const tree = await getTree(`vault=${VAULT_ID}`);

    expect(tree["fresh.md"]).toMatchObject({ type: "file" });
  });

  it("serves the tree it holds when a file appears outside the HTTP routes", async () => {
    await writeFile("seed.md", "seed");
    await getTree(`vault=${VAULT_ID}`);

    // Windows directory mtime granularity is coarser than back-to-back writes.
    await sleep(50);
    fs.writeFileSync(abs("direct.md"), "direct");

    const logs = [];
    const spy = vi.spyOn(console, "log").mockImplementation((...args) => {
      logs.push(args.join(" "));
    });
    let stale;

    try {
      stale = await getTree(`vault=${VAULT_ID}`);
    } finally {
      spy.mockRestore();
    }

    expect(stale["direct.md"]).toBeUndefined();
    expect(logs.filter((l) => l.includes("build files="))).toEqual([]);

    await bootstrapCache.reconcileVault(VAULT_ID);

    const healed = await getTree(`vault=${VAULT_ID}`);

    expect(healed["direct.md"]).toMatchObject({ type: "file" });
    expect(healed["seed.md"]).toMatchObject({ type: "file" });
  });

  it("serves two concurrent root requests from one build", async () => {
    await writeFile("dedup.md", "x");

    const logs = [];
    const spy = vi.spyOn(console, "log").mockImplementation((...args) => {
      logs.push(args.join(" "));
    });
    let first, second;

    try {
      [first, second] = await Promise.all([
        getTree(`vault=${VAULT_ID}`),
        getTree(`vault=${VAULT_ID}`),
      ]);
    } finally {
      spy.mockRestore();
    }

    expect(first["dedup.md"]).toMatchObject({ type: "file" });
    expect(second).toEqual(first);
    expect(logs.filter((l) => l.includes("[bootstrap]"))).toHaveLength(1);
  });
});

describe("tree route conditional fetch via ETag", () => {
  const getTree = (query, headers) =>
    fetch(u(`tree?${query}`), headers ? { headers } : undefined);

  it("returns an ETag header on the root tree", async () => {
    await writeFile("etag-seed.md", "hi");

    const res = await getTree(`vault=${VAULT_ID}`);

    expect(res.status).toBe(200);
    expect(res.headers.get("etag")).toBeTruthy();
  });

  it("returns 304 with an empty body when If-None-Match matches", async () => {
    await writeFile("etag-match.md", "hi");

    const first = await getTree(`vault=${VAULT_ID}`);
    const etag = first.headers.get("etag");
    await first.json();

    const second = await getTree(`vault=${VAULT_ID}`, {
      "If-None-Match": etag,
    });

    expect(second.status).toBe(304);
    expect(second.headers.get("etag")).toBe(etag);
    expect(await second.text()).toBe("");
  });

  it("serves 200 with the new file and a changed ETag after a write", async () => {
    await writeFile("base.md", "hi");

    const first = await getTree(`vault=${VAULT_ID}`);
    const oldEtag = first.headers.get("etag");
    await first.json();

    await writeFile("added.md", "new");
    await settle();

    const second = await getTree(`vault=${VAULT_ID}`, {
      "If-None-Match": oldEtag,
    });
    const tree = await second.json();
    const newEtag = second.headers.get("etag");

    expect(second.status).toBe(200);
    expect(tree["added.md"]).toMatchObject({ type: "file" });
    expect(newEtag).not.toBe(oldEtag);
  });
});

describe("mutation routes apply to a watched vault's tree", () => {
  const treeRes = (headers) =>
    fetch(u(`tree?vault=${VAULT_ID}`), headers ? { headers } : undefined);
  const tree = async () => (await treeRes()).json();

  let logs;

  function captureLogs() {
    logs = [];

    return vi.spyOn(console, "log").mockImplementation((...args) => {
      logs.push(args.join(" "));
    });
  }

  const crawlLines = () => logs.filter((l) => l.includes("build files="));

  beforeEach(() => {
    bootstrapCache.invalidateAll();
    vi.spyOn(watcher, "isWatching").mockReturnValue(true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("shows a written file without crawling the vault", async () => {
    await tree();

    const spy = captureLogs();

    try {
      await writeFile("applied.md", "hello");
      await settle();

      expect((await tree())["applied.md"]).toMatchObject({
        type: "file",
        size: 5,
      });
    } finally {
      spy.mockRestore();
    }

    expect(crawlLines()).toEqual([]);
  });

  it("skips a write to a path no watcher reports on", async () => {
    const before = await treeRes();
    await before.json();

    const spy = captureLogs();
    let after;

    try {
      expect((await writeFile(".git/index", "gitdata")).ok).toBe(true);
      await settle();

      after = await treeRes();
    } finally {
      spy.mockRestore();
    }

    expect(exists(".git/index")).toBe(true);
    expect((await after.json())[".git/index"]).toBeUndefined();
    expect(after.headers.get("etag")).toBe(before.headers.get("etag"));
    expect(crawlLines()).toEqual([]);
  });

  it("adds a file renamed out of an ignored folder to the tree", async () => {
    watcher.configure({ ignoredPaths: ["@eaDir"] });

    try {
      await tree();
      await writeFile("@eaDir/moved.md", "m");
      await writeFile("kept/anchor.md", "k");
      await settle();
      expect((await tree())["@eaDir/moved.md"]).toBeUndefined();

      expect((await rename("@eaDir/moved.md", "kept/moved.md")).ok).toBe(true);
      await settle();

      expect((await tree())["kept/moved.md"]).toBeDefined();
    } finally {
      watcher.configure({ ignoredPaths: [".git"] });
    }
  });

  it("drops a file renamed into an ignored folder from the tree", async () => {
    watcher.configure({ ignoredPaths: ["@eaDir"] });

    try {
      await tree();
      await mkdir("@eaDir");
      await writeFile("kept/leaving.md", "l");
      await settle();
      expect((await tree())["kept/leaving.md"]).toBeDefined();

      expect((await rename("kept/leaving.md", "@eaDir/leaving.md")).ok).toBe(
        true,
      );
      await settle();

      expect((await tree())["kept/leaving.md"]).toBeUndefined();
    } finally {
      watcher.configure({ ignoredPaths: [".git"] });
    }
  });

  it("keeps a file trashed into an ignored .trash in the tree", async () => {
    watcher.configure({ ignoredPaths: [".trash"] });

    try {
      await tree();
      await mkdir(".trash");
      await writeFile("kept/x.md", "first");
      await settle();

      expect((await rename("kept/x.md", ".trash/x.md")).ok).toBe(true);
      await settle();

      const trashed = await tree();

      expect(trashed[".trash/x.md"]).toBeDefined();
      expect(trashed["kept/x.md"]).toBeUndefined();

      expect((await rename(".trash/x.md", "kept/x.md")).ok).toBe(true);
      await settle();

      const restored = await tree();

      expect(restored["kept/x.md"]).toBeDefined();
      expect(restored[".trash/x.md"]).toBeUndefined();
    } finally {
      watcher.configure({ ignoredPaths: [".git"] });
    }
  });

  it("skips a write to a path a configured pattern covers", async () => {
    watcher.configure({ ignoredPaths: ["@eaDir"] });

    const before = await treeRes();
    await before.json();

    const spy = captureLogs();
    let after;

    try {
      expect((await writeFile("@eaDir/thumb.jpg", "jpg")).ok).toBe(true);
      await settle();

      after = await treeRes();
    } finally {
      spy.mockRestore();
      watcher.configure({ ignoredPaths: [".git"] });
    }

    expect(exists("@eaDir/thumb.jpg")).toBe(true);
    expect((await after.json())["@eaDir/thumb.jpg"]).toBeUndefined();
    expect(after.headers.get("etag")).toBe(before.headers.get("etag"));
    expect(crawlLines()).toEqual([]);
  });

  it("materializes the directories a deep write passes through", async () => {
    await tree();

    const spy = captureLogs();
    let current;

    try {
      await writeFile("a/b/c.md", "c");
      await settle();

      current = await tree();
    } finally {
      spy.mockRestore();
    }

    expect(current["a"]).toMatchObject({ type: "directory" });
    expect(current["a/b"]).toMatchObject({ type: "directory" });
    expect(current["a/b/c.md"]).toMatchObject({ type: "file" });
    expect(crawlLines()).toEqual([]);
  });

  it("advances the ETag once per mutation and holds it in between", async () => {
    const first = await treeRes();
    await first.json();

    const spy = captureLogs();
    let second, third, repeat;

    try {
      await writeFile("etag-a.md", "a");
      await settle();

      second = await treeRes();
      await second.json();

      await unlink("etag-a.md");
      await settle();

      third = await treeRes();
      await third.json();

      repeat = await treeRes({ "If-None-Match": third.headers.get("etag") });
    } finally {
      spy.mockRestore();
    }

    const etags = [first, second, third].map((r) => r.headers.get("etag"));

    expect(new Set(etags).size).toBe(3);
    expect(repeat.status).toBe(304);
    expect(crawlLines()).toEqual([]);
  });

  it("keeps the confirmed size until a pending legacy write flushes", async () => {
    await tree();

    const spy = captureLogs();
    let node;

    try {
      await bufferWrite("x.md", "v1", "v2buffered");
      await settle();

      node = (await tree())["x.md"];
    } finally {
      spy.mockRestore();
    }

    expect(node.size).toBe(Buffer.byteLength("v1"));
    expect(fs.statSync(abs("x.md")).size).toBe(Buffer.byteLength("v1"));
    expect(crawlLines()).toEqual([]);
  });

  it("moves a renamed subtree", async () => {
    await tree();
    await writeFile("src/deep/note.md", "note");
    await settle();

    const spy = captureLogs();
    let current;

    try {
      expect((await rename("src", "dst")).ok).toBe(true);
      await settle();

      current = await tree();
    } finally {
      spy.mockRestore();
    }

    expect(crawlLines()).toEqual([]);
    expect(current["dst"]).toMatchObject({ type: "directory" });
    expect(current["dst/deep"]).toMatchObject({ type: "directory" });
    expect(current["dst/deep/note.md"]).toMatchObject({ type: "file" });
    expect(
      Object.keys(current).filter((k) => k === "src" || k.startsWith("src/")),
    ).toEqual([]);
  });

  it("sweeps a recursively removed directory out of the tree", async () => {
    await tree();
    await writeFile("d/one.md", "one");
    await writeFile("d/sub/two.md", "two");
    await settle();

    expect((await tree())["d/sub/two.md"]).toMatchObject({ type: "file" });

    const spy = captureLogs();
    let current;

    try {
      expect((await rmRecursive("d")).ok).toBe(true);
      await settle();

      current = await tree();
    } finally {
      spy.mockRestore();
    }

    expect(crawlLines()).toEqual([]);
    expect(
      Object.keys(current).filter((k) => k === "d" || k.startsWith("d/")),
    ).toEqual([]);
  });
});

describe("bootstrap cache walkTree", () => {
  it("reports the buffered size for a pending coalesced write", async () => {
    const p = abs("x.md");

    await writeCoalescer.writeCoalesced(p, "v1", "utf-8");
    await writeCoalescer.writeCoalesced(p, "v2bootstrap", "utf-8");
    expect(writeCoalescer.getPending(p)).not.toBeNull();

    const { tree } = await bootstrapCache.walkTree(vaultDir);

    expect(tree["x.md"].size).toBe(Buffer.byteLength("v2bootstrap"));
  });
});

describe("utimes route", () => {
  const TOUCHED_MS = 1783339200123;
  const utimes = async (p, mtime, options = {}) =>
    postJson("utimes", {
      path: p,
      atime: mtime,
      mtime,
      expectedRevision: options.expectedRevision ?? (await getRevision(p)),
      ...options,
    });

  beforeEach(() => {
    bootstrapCache.invalidateAll();
    vi.spyOn(watcher, "isWatching").mockReturnValue(true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("answers 404 for a path that does not exist", async () => {
    const res = await utimes("missing.md", TOUCHED_MS);

    expect(res.status).toBe(404);
    expect((await res.json()).code).toBe("ENOENT");
  });

  it("returns the times the touch left on disk", async () => {
    await writeFile("touched.md", "hello");

    const res = await utimes("touched.md", TOUCHED_MS);
    const body = await res.json();
    const stat = fs.statSync(abs("touched.md"));

    expect(body).toMatchObject({
      type: "file",
      size: 5,
      mtime: stat.mtimeMs,
    });
    expect(Math.round(body.mtime)).toBe(TOUCHED_MS);
    expect(typeof body.ctime).toBe("number");
  });

  it("lands after a buffered write, so the touched mtime holds", async () => {
    await bufferWrite("buffered.md", "v1", "v2");

    expect((await utimes("buffered.md", TOUCHED_MS)).ok).toBe(true);
    await sleep(WINDOW + 200);

    expect(onDisk("buffered.md")).toBe("v2");
    expect(Math.round(fs.statSync(abs("buffered.md")).mtimeMs)).toBe(
      TOUCHED_MS,
    );
  });

  it("leaves a touched dir a dir in the tree", async () => {
    await mkdir("d");
    await writeFile("d/f.md", "x");
    await fetch(u(`tree?vault=${VAULT_ID}`)).then((r) => r.json());

    expect((await utimes("d", TOUCHED_MS)).ok).toBe(true);
    await settle();

    const tree = await fetch(u(`tree?vault=${VAULT_ID}`)).then((r) => r.json());

    expect(tree["d"]).toMatchObject({ type: "directory" });
  });
});

describe("the fs routes' own 4xx answers carry a code", () => {
  async function answer(res) {
    return { status: res.status, code: (await res.json()).code };
  }

  it("an unknown vault is ENOVAULT", async () => {
    const res = await fetch(u("stat?vault=missing&path=a.md"));

    expect(await answer(res)).toEqual({ status: 404, code: "ENOVAULT" });
  });

  it("a missing path is EINVAL", async () => {
    const res = await fetch(u(`stat?vault=${VAULT_ID}`));

    expect(await answer(res)).toEqual({ status: 400, code: "EINVAL" });
  });

  it("a path outside the vault is EACCES", async () => {
    const res = await writeFile("../escape.md", "x");

    expect(await answer(res)).toEqual({ status: 403, code: "EACCES" });
  });

  it("rename without both paths is EINVAL, outside the vault is EACCES", async () => {
    expect(await answer(await rename("a.md", ""))).toEqual({
      status: 400,
      code: "EINVAL",
    });
    expect(await answer(await rename("a.md", "../b.md"))).toEqual({
      status: 403,
      code: "EACCES",
    });
  });

  it("copyFile without both paths is EINVAL, outside the vault is EACCES", async () => {
    expect(await answer(await copyFile("", "b.md"))).toEqual({
      status: 400,
      code: "EINVAL",
    });
    expect(await answer(await copyFile("../a.md", "b.md"))).toEqual({
      status: 403,
      code: "EACCES",
    });
  });

  it("a path that is not a string is EINVAL", async () => {
    const invalid = { status: 400, code: "EINVAL" };
    const asArray = `vault=${VAULT_ID}&path[]=a.md`;

    expect(await answer(await fetch(u(`stat?${asArray}`)))).toEqual(invalid);
    expect(await answer(await postJson("writeFile", { path: 5 }))).toEqual(
      invalid,
    );
    expect(await answer(await rename(5, "b.md"))).toEqual(invalid);
    expect(await answer(await rename("a.md", ["b.md"]))).toEqual(invalid);
    expect(await answer(await copyFile({ a: 1 }, "b.md"))).toEqual(invalid);
    expect(await answer(await copyFile("a.md", 5))).toEqual(invalid);
    expect(await answer(await postJson("batch-read", { paths: [5] }))).toEqual(
      invalid,
    );
  });

  it("a vault id that is not a string is ENOVAULT", async () => {
    const res = await fetch(u(`stat?vault[]=${VAULT_ID}&path=a.md`));

    expect(await answer(res)).toEqual({ status: 404, code: "ENOVAULT" });
  });

  it("write content or encoding that is not a string is EINVAL", async () => {
    const invalid = { status: 400, code: "EINVAL" };
    const objectContent = {
      path: "a.md",
      content: { length: 8 },
      base64: true,
    };
    const objectEncoding = {
      path: "a.md",
      content: "x",
      encoding: { flag: "a" },
    };

    expect(await answer(await postJson("writeFile", objectContent))).toEqual(
      invalid,
    );
    expect(await answer(await postJson("writeFile", objectEncoding))).toEqual(
      invalid,
    );
    expect(await answer(await postJson("appendFile", objectContent))).toEqual(
      invalid,
    );
    expect(exists("a.md")).toBe(false);
  });

  it("an oversized batch-read is EINVAL", async () => {
    const paths = Array.from({ length: 1001 }, (_, i) => `n${i}.md`);
    const res = await postJson("batch-read", { paths });

    expect(await answer(res)).toEqual({ status: 400, code: "EINVAL" });
  });

  it("downloading a folder is EISDIR, zipping a file is ENOTDIR", async () => {
    fs.mkdirSync(abs("d"));
    fs.writeFileSync(abs("f.md"), "x");

    expect(await answer(await fetch(u(`download?${q("d")}`)))).toEqual({
      status: 400,
      code: "EISDIR",
    });
    expect(await answer(await fetch(u(`download-zip?${q("f.md")}`)))).toEqual({
      status: 400,
      code: "ENOTDIR",
    });
  });
});
