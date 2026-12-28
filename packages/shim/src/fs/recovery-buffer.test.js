import { describe, it, expect, beforeEach } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import {
  conflictCopyPath,
  createRecoveryBuffer,
  isConflictError,
  isRecoverablePath,
} from "./recovery-buffer.js";

const stale = Object.assign(new Error("stale"), {
  code: "ESTALE",
  status: 409,
  expectedRevision: "r1",
  actualRevision: "r2",
});

let idb;
let clock;

function makeBuffer(limits) {
  return createRecoveryBuffer({
    indexedDB: idb,
    now: () => clock,
    limits,
  });
}

beforeEach(() => {
  idb = new IDBFactory();
  clock = Date.UTC(2026, 11, 28, 17, 12);
});

describe("isConflictError", () => {
  it("accepts revision and existence conflicts", () => {
    expect(isConflictError(stale)).toBe(true);
    expect(isConflictError({ code: "EEXIST" })).toBe(true);
    expect(isConflictError({ code: "EIDEMPOTENCYCONFLICT" })).toBe(true);
    expect(isConflictError({ code: "UNKNOWN", status: 409 })).toBe(true);
  });

  it("rejects transport and server failures", () => {
    expect(isConflictError({ code: "ETIMEDOUT" })).toBe(false);
    expect(isConflictError({ code: "EIO", status: 500 })).toBe(false);
    expect(isConflictError(null)).toBe(false);
  });
});

describe("isRecoverablePath", () => {
  it("keeps notes and skips Obsidian config", () => {
    expect(isRecoverablePath("Notes/a.md")).toBe(true);
    expect(isRecoverablePath(".obsidian/workspace.json")).toBe(false);
    expect(isRecoverablePath("x/.obsidian/plugins/p/data.json")).toBe(false);
    expect(isRecoverablePath("")).toBe(false);
  });
});

describe("conflictCopyPath", () => {
  const date = new Date(2026, 11, 28, 17, 12);

  it("names a sibling with a local timestamp", () => {
    expect(conflictCopyPath("Folder/Note.md", date)).toBe(
      "Folder/Note (conflict 2026-12-28 1712).md",
    );
    expect(conflictCopyPath("Note.md", date)).toBe(
      "Note (conflict 2026-12-28 1712).md",
    );
  });

  it("adds a counter for later attempts and handles extensionless names", () => {
    expect(conflictCopyPath("a/b.c/Note.md", date, 3)).toBe(
      "a/b.c/Note (conflict 2026-12-28 1712 3).md",
    );
    expect(conflictCopyPath("README", date)).toBe(
      "README (conflict 2026-12-28 1712)",
    );
    expect(conflictCopyPath(".hidden", date)).toBe(
      ".hidden (conflict 2026-12-28 1712)",
    );
  });
});

describe("capture", () => {
  it("keeps refused text with its conflict details", () => {
    const buffer = makeBuffer();
    const entry = buffer.capture({
      vaultId: "v",
      path: "a.md",
      data: "typed text",
      error: stale,
    });

    expect(entry).toMatchObject({
      vaultId: "v",
      path: "a.md",
      text: "typed text",
      bytes: 10,
      code: "ESTALE",
      expectedRevision: "r1",
      actualRevision: "r2",
      rejectedAt: clock,
    });
    expect(buffer.list("v")).toHaveLength(1);
    expect(buffer.list("other")).toHaveLength(0);
  });

  it("decodes binary data for text files and skips binary files", () => {
    const buffer = makeBuffer();
    const bytes = new TextEncoder().encode("héllo");

    expect(
      buffer.capture({ path: "a.md", data: bytes, error: stale })?.text,
    ).toBe("héllo");
    expect(
      buffer.capture({ path: "img.png", data: bytes, error: stale }),
    ).toBeNull();
  });

  it("skips Obsidian config files", () => {
    const buffer = makeBuffer();

    expect(
      buffer.capture({
        path: ".obsidian/app.json",
        data: "{}",
        error: stale,
      }),
    ).toBeNull();
    expect(buffer.list()).toEqual([]);
  });

  it("replaces an older capture for the same note", () => {
    const buffer = makeBuffer();

    buffer.capture({ vaultId: "v", path: "a.md", data: "one", error: stale });
    clock += 1000;
    buffer.capture({ vaultId: "v", path: "a.md", data: "two", error: stale });

    expect(buffer.list("v").map((e) => e.text)).toEqual(["two"]);
  });

  it("notifies capture subscribers", () => {
    const buffer = makeBuffer();
    const seen = [];

    buffer.onCapture((entry) => seen.push(entry.path));
    buffer.capture({ path: "a.md", data: "x", error: stale });

    expect(seen).toEqual(["a.md"]);
  });
});

describe("bounds", () => {
  it("evicts the oldest entries past the count limit", () => {
    const buffer = makeBuffer({ maxEntries: 2 });

    for (const name of ["a", "b", "c"]) {
      buffer.capture({ path: `${name}.md`, data: name, error: stale });
      clock += 1000;
    }

    expect(buffer.list().map((e) => e.path)).toEqual(["c.md", "b.md"]);
  });

  it("evicts the oldest entries past the byte limit but keeps the newest", () => {
    const buffer = makeBuffer({ maxTotalBytes: 10 });

    buffer.capture({ path: "a.md", data: "12345", error: stale });
    clock += 1000;
    buffer.capture({ path: "b.md", data: "12345", error: stale });
    clock += 1000;
    buffer.capture({ path: "c.md", data: "123456789012", error: stale });

    expect(buffer.list().map((e) => e.path)).toEqual(["c.md"]);
    expect(buffer.totalBytes()).toBe(12);
  });

  it("keeps an oversized entry in memory only", async () => {
    const buffer = makeBuffer({ maxEntryBytes: 4 });

    const entry = buffer.capture({ path: "a.md", data: "too long", error: stale });

    expect(entry.persisted).toBe(false);
    await buffer.flush();

    const reloaded = makeBuffer({ maxEntryBytes: 4 });
    await reloaded.ready();

    expect(reloaded.list()).toEqual([]);
  });
});

describe("persistence", () => {
  it("survives a reload through IndexedDB", async () => {
    const buffer = makeBuffer();

    buffer.capture({ vaultId: "v", path: "a.md", data: "kept", error: stale });
    await buffer.flush();

    const reloaded = makeBuffer();
    await reloaded.ready();

    expect(reloaded.list("v")).toEqual([
      expect.objectContaining({ path: "a.md", text: "kept" }),
    ]);
  });

  it("deletes a removed entry from IndexedDB", async () => {
    const buffer = makeBuffer();
    const entry = buffer.capture({ path: "a.md", data: "x", error: stale });

    expect(buffer.remove(entry.id)).toBe(true);
    await buffer.flush();

    const reloaded = makeBuffer();
    await reloaded.ready();

    expect(reloaded.list()).toEqual([]);
  });

  it("drops entries older than the age limit on load", async () => {
    const buffer = makeBuffer();

    buffer.capture({ path: "old.md", data: "x", error: stale });
    await buffer.flush();

    clock += 31 * 24 * 60 * 60 * 1000;

    const reloaded = makeBuffer();
    await reloaded.ready();

    expect(reloaded.list()).toEqual([]);
  });

  it("keeps working in memory without IndexedDB", async () => {
    const buffer = createRecoveryBuffer({ indexedDB: undefined });

    const entry = buffer.capture({ path: "a.md", data: "x", error: stale });
    await buffer.ready();

    expect(entry.persisted).toBe(false);
    expect(buffer.list()).toHaveLength(1);
  });
});
