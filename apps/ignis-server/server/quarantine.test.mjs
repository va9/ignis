import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createRequire } from "module";
import fs from "fs";
import os from "os";
import path from "path";

const require = createRequire(import.meta.url);
const { moveToQuarantine, quarantineRoot, _test } = require("./quarantine");

let dataRoot;
let vaultRoot;

beforeEach(() => {
  dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "quarantine-data-"));
  vaultRoot = fs.mkdtempSync(path.join(os.tmpdir(), "quarantine-vault-"));
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dataRoot, { recursive: true, force: true });
  fs.rmSync(vaultRoot, { recursive: true, force: true });
});

const move = (rel, extra = {}) =>
  moveToQuarantine({
    dataRoot,
    vaultRoot,
    vaultId: "v",
    absPath: path.join(vaultRoot, rel),
    relPath: rel,
    operation: "rm",
    now: Date.UTC(2026, 11, 28, 15, 4, 5, 6),
    ...extra,
  });

describe("moveToQuarantine", () => {
  it("moves a nested folder into a timestamped entry with a manifest", async () => {
    fs.mkdirSync(path.join(vaultRoot, "a/b"), { recursive: true });
    fs.writeFileSync(path.join(vaultRoot, "a/b/n.md"), "text");

    const { id, target } = await move("a");

    expect(id).toMatch(/^2026-12-28T15-04-05-006Z-[0-9a-f]{8}$/);
    expect(target).toBe(path.join(quarantineRoot(dataRoot), id, "files", "a"));
    expect(fs.existsSync(path.join(vaultRoot, "a"))).toBe(false);
    expect(fs.readFileSync(path.join(target, "b/n.md"), "utf-8")).toBe("text");
    expect(
      JSON.parse(
        fs.readFileSync(
          path.join(quarantineRoot(dataRoot), id, "manifest.json"),
          "utf-8",
        ),
      ),
    ).toMatchObject({ state: "quarantined", vaultId: "v", path: "a" });
  });

  it("keeps two deletes of the same path at the same instant apart", async () => {
    fs.writeFileSync(path.join(vaultRoot, "x.md"), "one");
    const first = await move("x.md");
    fs.writeFileSync(path.join(vaultRoot, "x.md"), "two");
    const second = await move("x.md");

    expect(first.id).not.toBe(second.id);
    expect(fs.readFileSync(first.target, "utf-8")).toBe("one");
    expect(fs.readFileSync(second.target, "utf-8")).toBe("two");
  });

  it("refuses a quarantine inside the vault and leaves the file", async () => {
    fs.writeFileSync(path.join(vaultRoot, "x.md"), "keep");

    await expect(
      move("x.md", { dataRoot: path.join(vaultRoot, ".data") }),
    ).rejects.toMatchObject({ code: "EQUARANTINE" });
    expect(fs.readFileSync(path.join(vaultRoot, "x.md"), "utf-8")).toBe("keep");
  });

  it("refuses a vault inside the quarantine folder", () => {
    expect(() =>
      _test.assertOutsideVault(
        dataRoot,
        path.join(dataRoot, "quarantine", "v"),
      ),
    ).toThrow(/outside the vault/);
  });

  it("does not follow a symlink: the link itself is quarantined", async () => {
    const outside = path.join(dataRoot, "outside.md");
    fs.writeFileSync(outside, "outside");
    fs.symlinkSync(outside, path.join(vaultRoot, "link.md"));

    const { target } = await move("link.md");

    expect(fs.lstatSync(target).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(outside, "utf-8")).toBe("outside");
  });
});

describe("cross-device fallback", () => {
  it("copies, verifies, then removes the source", async () => {
    const source = path.join(vaultRoot, "d");
    const target = path.join(dataRoot, "copy");
    fs.mkdirSync(path.join(source, "s"), { recursive: true });
    fs.writeFileSync(path.join(source, "s/f.md"), "data");

    await _test.copyThenRemove(source, target);

    expect(fs.existsSync(source)).toBe(false);
    expect(fs.readFileSync(path.join(target, "s/f.md"), "utf-8")).toBe("data");
  });

  it("is used when rename fails with EXDEV", async () => {
    fs.writeFileSync(path.join(vaultRoot, "x.md"), "moved");
    const rename = fs.promises.rename;
    vi.spyOn(fs.promises, "rename").mockImplementation((from, to) =>
      from === path.join(vaultRoot, "x.md")
        ? Promise.reject(Object.assign(new Error("xdev"), { code: "EXDEV" }))
        : rename(from, to),
    );

    const { target } = await move("x.md");

    expect(fs.existsSync(path.join(vaultRoot, "x.md"))).toBe(false);
    expect(fs.readFileSync(target, "utf-8")).toBe("moved");
  });
});
