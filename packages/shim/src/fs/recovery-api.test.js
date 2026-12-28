import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { ContentCache } from "./content-cache.js";
import { MetadataCache } from "./metadata-cache.js";
import { createFsPromises } from "./promises.js";
import { createFsSync } from "./sync.js";
import { createRecoveryBuffer } from "./recovery-buffer.js";
import { createRecoveryApi } from "./recovery-api.js";
import { _reset as resetCoalescer } from "./write-coalescer.js";
import {
  _reset as resetDurability,
  hasFailedWrite,
  setRejectedWriteHandler,
} from "./write-durability.js";

// In-memory server with the same write preconditions as routes/fs.js:
// expectedAbsent refuses an existing file (EEXIST), expectedRevision refuses a changed file (ESTALE).
function fakeServer() {
  const files = new Map(); // path -> { content, revision }
  let counter = 0;

  function conflict(code, details = {}) {
    return Object.assign(new Error(code), {
      code,
      status: 409,
      permanent: true,
      ...details,
    });
  }

  function put(path, content) {
    const revision = `r${++counter}`;

    files.set(path, { content, revision });

    return { type: "file", size: content.length, mtime: counter, ctime: 1, revision };
  }

  const transport = {
    writeFile: vi.fn(async (path, content, encoding, options = {}) => {
      const current = files.get(path);

      if (options.expectedAbsent && current) {
        throw conflict("EEXIST");
      }

      if (
        !options.expectedAbsent &&
        current &&
        options.expectedRevision !== current.revision
      ) {
        throw conflict("ESTALE", {
          expectedRevision: options.expectedRevision,
          actualRevision: current.revision,
        });
      }

      return put(path, content);
    }),
    stat: vi.fn(async (path) => {
      const current = files.get(path);

      if (!current) {
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      }

      return {
        type: "file",
        size: current.content.length,
        mtime: 1,
        ctime: 1,
        revision: current.revision,
      };
    }),
    readFile: vi.fn(async (path) => files.get(path)?.content),
  };

  return { files, put, transport };
}

let server;
let metadataCache;
let contentCache;
let fsp;
let fsSync;
let buffer;
let recovery;
let fsWatch;

beforeEach(() => {
  server = fakeServer();
  metadataCache = new MetadataCache();
  contentCache = new ContentCache();
  fsWatch = { _dispatch: vi.fn() };
  fsp = createFsPromises(metadataCache, contentCache, server.transport);
  fsSync = createFsSync(metadataCache, contentCache, server.transport);
  buffer = createRecoveryBuffer({ indexedDB: new IDBFactory() });
  recovery = createRecoveryApi({
    buffer,
    transport: server.transport,
    metadataCache,
    contentCache,
    fsWatch,
    currentVaultId: () => "v",
    now: () => new Date(2026, 11, 28, 17, 12),
  });
  setRejectedWriteHandler(recovery.captureRejected);
});

afterEach(() => {
  resetCoalescer();
  resetDurability();
});

// The browser knows revision r1; another client has since written r2.
function staleNote(path = "Note.md") {
  const first = server.put(path, "original");

  metadataCache.set(path, { type: "file", size: 8, mtime: 1, revision: first.revision });
  server.put(path, "newer server text");
}

describe("capture of refused writes", () => {
  it("keeps the typed text when an existing note changed on the server", async () => {
    staleNote();

    await fsp.writeFile("Note.md", "my stale edit", "utf8");

    expect(hasFailedWrite("Note.md")).toBe(true);
    expect(server.files.get("Note.md").content).toBe("newer server text");
    expect(recovery.list()).toEqual([
      expect.objectContaining({
        vaultId: "v",
        path: "Note.md",
        text: "my stale edit",
        code: "ESTALE",
        actualRevision: "r2",
      }),
    ]);
  });

  it("keeps text from a refused synchronous write", async () => {
    staleNote();

    fsSync.writeFileSync("Note.md", "sync edit", "utf8");
    await vi.waitFor(() => expect(recovery.list()).toHaveLength(1));

    expect(recovery.list()[0].text).toBe("sync edit");
    expect(server.files.get("Note.md").content).toBe("newer server text");
  });

  it("keeps non-empty text from a refused stale create", async () => {
    server.put("New.md", "someone else created this");

    await fsp.writeFile("New.md", "typed in a sleeping tab", "utf8");

    expect(recovery.list()).toEqual([
      expect.objectContaining({
        path: "New.md",
        text: "typed in a sleeping tab",
        code: "EEXIST",
      }),
    ]);
    expect(server.files.get("New.md").content).toBe(
      "someone else created this",
    );
    expect(contentCache.get("New.md")).toBe("someone else created this");
  });

  it("does not buffer an empty stale create", async () => {
    server.put("New.md", "server text");

    await fsp.writeFile("New.md", "", "utf8");

    expect(recovery.list()).toEqual([]);
  });

  it("keeps text from a give-up that is not a conflict (disk full, read-only fs)", () => {
    const entry = recovery.captureRejected("a.md", "typed on a full disk", "utf8", {
      code: "ENOSPC",
      status: 500,
    });

    expect(entry).toMatchObject({ path: "a.md", code: "ENOSPC" });
    expect(recovery.list()).toHaveLength(1);
    expect(recovery.list()[0].text).toBe("typed on a full disk");
  });

  it("labels a non-conflict give-up without a code as a write failure", () => {
    recovery.captureRejected("a.md", "x", "utf8", { status: 503 });

    expect(recovery.list()[0].code).toBe("EWRITEFAILED");
  });

  it("still ignores Obsidian config files", () => {
    expect(
      recovery.captureRejected(".obsidian/workspace.json", "{}", "utf8", {
        code: "EROFS",
      }),
    ).toBeNull();
  });

  it("drops a non-conflict entry once a later write of the same note lands", () => {
    recovery.captureRejected("a.md", "x", "utf8", { code: "EROFS" });
    recovery.captureRejected("b.md", "y", "utf8", { code: "EROFS" });

    recovery.onWriteSucceeded("a.md");

    expect(recovery.list().map((e) => e.path)).toEqual(["b.md"]);
  });

  it("keeps a conflict entry when a later write of the same note lands", () => {
    recovery.captureRejected("a.md", "stale", "utf8", {
      code: "ESTALE",
      status: 409,
    });

    recovery.onWriteSucceeded("a.md");

    expect(recovery.list()).toHaveLength(1);
  });
});

describe("saveConflictCopy", () => {
  it("creates a sibling note and leaves the server note unchanged", async () => {
    staleNote("Folder/Note.md");
    await fsp.writeFile("Folder/Note.md", "my stale edit", "utf8");

    const [entry] = recovery.list();
    const result = await recovery.saveConflictCopy(entry.id);

    expect(result.path).toBe("Folder/Note (conflict 2026-12-28 1712).md");
    expect(server.files.get(result.path).content).toBe("my stale edit");
    expect(server.files.get("Folder/Note.md").content).toBe(
      "newer server text",
    );
    expect(recovery.list()).toEqual([]);
    expect(metadataCache.get(result.path)?.revision).toBeDefined();
    expect(contentCache.get(result.path)).toBe("my stale edit");
    expect(fsWatch._dispatch).toHaveBeenCalledWith("created", result.path);
  });

  it("only ever uses the create-only precondition", async () => {
    staleNote();
    await fsp.writeFile("Note.md", "edit", "utf8");
    server.transport.writeFile.mockClear();

    await recovery.saveConflictCopy(recovery.list()[0].id);

    for (const [path, , , options] of server.transport.writeFile.mock.calls) {
      expect(path).not.toBe("Note.md");
      expect(options).toMatchObject({
        expectedAbsent: true,
        operationId: expect.any(String),
      });
      expect(options.expectedRevision).toBeUndefined();
    }
  });

  it("picks the next name when a conflict copy already exists on the server", async () => {
    staleNote();
    server.put("Note (conflict 2026-12-28 1712).md", "earlier copy");
    await fsp.writeFile("Note.md", "edit", "utf8");

    const result = await recovery.saveConflictCopy(recovery.list()[0].id);

    expect(result.path).toBe("Note (conflict 2026-12-28 1712 2).md");
    expect(server.files.get("Note (conflict 2026-12-28 1712).md").content).toBe(
      "earlier copy",
    );
  });

  it("keeps the buffered text when the create fails", async () => {
    staleNote();
    await fsp.writeFile("Note.md", "edit", "utf8");
    server.transport.writeFile.mockRejectedValueOnce(
      Object.assign(new Error("offline"), { code: "ETIMEDOUT" }),
    );

    await expect(
      recovery.saveConflictCopy(recovery.list()[0].id),
    ).rejects.toMatchObject({ code: "ETIMEDOUT" });
    expect(recovery.list()).toHaveLength(1);
    expect(server.files.get("Note.md").content).toBe("newer server text");
  });

  it("rejects an unknown entry", async () => {
    await expect(recovery.saveConflictCopy("missing")).rejects.toMatchObject({
      code: "ENOENT",
    });
  });
});
