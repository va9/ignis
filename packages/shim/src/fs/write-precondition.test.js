import { afterEach, describe, expect, it, vi } from "vitest";
import { ContentCache } from "./content-cache.js";
import { MetadataCache } from "./metadata-cache.js";
import { createFsPromises } from "./promises.js";
import { createFsSync } from "./sync.js";
import { _reset as resetCoalescer } from "./write-coalescer.js";
import {
  _reset as resetDurability,
  hasFailedWrite,
  onFailure,
} from "./write-durability.js";

function makeFs() {
  const metadataCache = new MetadataCache();
  const contentCache = new ContentCache();
  const onCreationCollision = vi.fn();
  const transport = {
    writeFile: vi.fn(async () => ({ mtime: 2, size: 1 })),
    stat: vi.fn(async () => ({
      type: "file",
      size: 12,
      mtime: 2,
      ctime: 1,
      revision: "server-r1",
    })),
    readFile: vi.fn(async () => "server note"),
    rename: vi.fn(async () => ({ revision: "server-r2" })),
  };

  return {
    fs: createFsSync(metadataCache, contentCache, transport),
    fsp: createFsPromises(metadataCache, contentCache, transport, {
      onCreationCollision,
    }),
    contentCache,
    metadataCache,
    onCreationCollision,
    transport,
  };
}

afterEach(() => {
  resetCoalescer();
  resetDurability();
});

describe("writeFile creation precondition", () => {
  it("marks an asynchronous cache-miss write as expected absent", async () => {
    const { fsp, transport } = makeFs();

    await fsp.writeFile("new.md", "new", "utf8");

    expect(transport.writeFile).toHaveBeenCalledWith(
      "new.md",
      "new",
      "utf8",
      expect.objectContaining({
        expectedAbsent: true,
        operationId: expect.any(String),
      }),
    );
  });

  it("does not mark an asynchronous overwrite as expected absent", async () => {
    const { fsp, metadataCache, transport } = makeFs();
    metadataCache.set("existing.md", {
      type: "file",
      size: 3,
      mtime: 1,
      revision: "r1",
    });

    await fsp.writeFile("existing.md", "new", "utf8");

    expect(transport.writeFile).toHaveBeenCalledWith(
      "existing.md",
      "new",
      "utf8",
      expect.objectContaining({
        expectedAbsent: false,
        expectedRevision: "r1",
        operationId: expect.any(String),
      }),
    );
  });

  it("marks a synchronous cache-miss write as expected absent", async () => {
    const { fs, transport } = makeFs();

    fs.writeFileSync("new.md", "new", "utf8");
    await vi.waitFor(() => expect(transport.writeFile).toHaveBeenCalled());

    expect(transport.writeFile).toHaveBeenCalledWith(
      "new.md",
      "new",
      "utf8",
      expect.objectContaining({
        expectedAbsent: true,
        operationId: expect.any(String),
      }),
    );
  });

  it("reconciles an existing server note without showing a save failure", async () => {
    const conflict = Object.assign(new Error("file exists"), {
      code: "EEXIST",
      status: 409,
      permanent: true,
    });
    const failed = [];
    const {
      fsp,
      contentCache,
      metadataCache,
      onCreationCollision,
      transport,
    } = makeFs();

    transport.writeFile.mockRejectedValueOnce(conflict);
    onFailure((path) => failed.push(path));

    await fsp.writeFile("note.md", "", "utf8");

    expect(contentCache.get("note.md")).toBe("server note");
    expect(metadataCache.get("note.md")).toMatchObject({
      revision: "server-r1",
      size: 12,
    });
    expect(hasFailedWrite("note.md")).toBe(false);
    expect(failed).toEqual([]);
    expect(onCreationCollision).toHaveBeenCalledWith(
      "note.md",
      expect.objectContaining({ revision: "server-r1" }),
    );
  });

  it("uses the reconciled revision for the next edit and rename", async () => {
    const conflict = Object.assign(new Error("file exists"), {
      code: "EEXIST",
      status: 409,
      permanent: true,
    });
    const { fsp, transport } = makeFs();

    transport.writeFile
      .mockRejectedValueOnce(conflict)
      .mockResolvedValueOnce({
        type: "file",
        size: 6,
        mtime: 3,
        ctime: 1,
        revision: "server-r2",
      });

    await fsp.writeFile("note.md", "", "utf8");
    await fsp.writeFile("note.md", "edited", "utf8");
    await fsp.rename("note.md", "renamed.md");

    expect(transport.writeFile.mock.calls[1][3]).toMatchObject({
      expectedAbsent: false,
      expectedRevision: "server-r1",
    });
    expect(transport.rename).toHaveBeenCalledWith(
      "note.md",
      "renamed.md",
      expect.objectContaining({ sourceRevision: "server-r2" }),
    );
  });

  it("hydrates a collided note even when its folder was absent from the tree", async () => {
    const conflict = Object.assign(new Error("file exists"), {
      code: "EEXIST",
      status: 409,
      permanent: true,
    });
    const { fsp, contentCache, metadataCache, transport } = makeFs();

    transport.writeFile.mockRejectedValueOnce(conflict);

    await fsp.writeFile(".ignored/note.md", "", "utf8");

    expect(transport.stat).toHaveBeenCalledWith(".ignored/note.md");
    expect(transport.readFile).toHaveBeenCalledWith(
      ".ignored/note.md",
      "utf8",
    );
    expect(metadataCache.get(".ignored/note.md")?.revision).toBe("server-r1");
    expect(contentCache.get(".ignored/note.md")).toBe("server note");
  });
});
