import { afterEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "module";
import fs from "fs";
import os from "os";
import path from "path";

const require = createRequire(import.meta.url);
const {
  atomicWriteFile,
  atomicAppendFile,
  atomicCopyFile,
} = require("./atomic-file.js");

const roots = [];

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ignis-atomic-"));
  roots.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();

  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe("atomic file mutations", () => {
  it("replaces a file without leaving a temporary file", async () => {
    const dir = tempDir();
    const target = path.join(dir, "note.md");
    fs.writeFileSync(target, "old");

    await atomicWriteFile(target, "new", "utf-8");

    expect(fs.readFileSync(target, "utf-8")).toBe("new");
    expect(fs.readdirSync(dir)).toEqual(["note.md"]);
  });

  it("keeps the original file if the final rename fails", async () => {
    const dir = tempDir();
    const target = path.join(dir, "note.md");
    fs.writeFileSync(target, "original");
    vi.spyOn(fs.promises, "rename").mockRejectedValueOnce(
      Object.assign(new Error("injected rename failure"), { code: "EIO" }),
    );

    await expect(
      atomicWriteFile(target, "replacement", "utf-8"),
    ).rejects.toMatchObject({ code: "EIO" });

    expect(fs.readFileSync(target, "utf-8")).toBe("original");
    expect(fs.readdirSync(dir)).toEqual(["note.md"]);
  });

  it("appends through a replacement file", async () => {
    const dir = tempDir();
    const target = path.join(dir, "note.md");
    fs.writeFileSync(target, "first");

    await atomicAppendFile(target, " second", "utf-8");

    expect(fs.readFileSync(target, "utf-8")).toBe("first second");
  });

  it("copies through a replacement file", async () => {
    const dir = tempDir();
    const source = path.join(dir, "source.bin");
    const target = path.join(dir, "target.bin");
    fs.writeFileSync(source, Buffer.from([0, 1, 2, 255]));
    fs.writeFileSync(target, "old");

    await atomicCopyFile(source, target);

    expect(fs.readFileSync(target)).toEqual(Buffer.from([0, 1, 2, 255]));
  });
});
