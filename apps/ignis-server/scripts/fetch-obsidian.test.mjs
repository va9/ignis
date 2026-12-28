import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { createPackage } from "@electron/asar";
import {
  releaseUrl,
  sha256Hex,
  unpackVerified,
  verifyChecksum,
} from "./fetch-obsidian.mjs";

const roots = [];

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fetch-obsidian-"));

  roots.push(dir);

  return dir;
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// A tiny stand-in for the Obsidian bundle: index.html plus package.json.
async function fakeBundle(version) {
  const src = tempDir();
  const asar = path.join(tempDir(), "app.asar");

  fs.writeFileSync(path.join(src, "index.html"), "<html></html>");
  fs.writeFileSync(
    path.join(src, "package.json"),
    JSON.stringify({ name: "obsidian", version }),
  );
  await createPackage(src, asar);

  return zlib.gzipSync(fs.readFileSync(asar));
}

describe("fetch-obsidian", () => {
  it("builds the official release URL", () => {
    expect(releaseUrl("1.15.1")).toBe(
      "https://github.com/obsidianmd/obsidian-releases/releases/download/v1.15.1/obsidian-1.15.1.asar.gz",
    );
  });

  it("refuses bytes whose SHA-256 does not match the pin", () => {
    const bytes = Buffer.from("tampered");

    expect(() => verifyChecksum(bytes, "0".repeat(64))).toThrow(
      /checksum mismatch/,
    );
    expect(verifyChecksum(bytes, sha256Hex(bytes))).toBe(sha256Hex(bytes));
  });

  it("unpacks a verified bundle and stamps the version", async () => {
    const gz = await fakeBundle("1.15.1");
    const outDir = path.join(tempDir(), "obsidian-app");

    unpackVerified(gz, { version: "1.15.1", sha256: sha256Hex(gz), outDir });

    expect(fs.readFileSync(path.join(outDir, "index.html"), "utf-8")).toBe(
      "<html></html>",
    );
    expect(
      fs.readFileSync(path.join(outDir, ".obsidian-version"), "utf-8"),
    ).toBe("1.15.1\n");
  });

  it("unpacks nothing when the checksum is wrong", async () => {
    const gz = await fakeBundle("1.15.1");
    const outDir = path.join(tempDir(), "obsidian-app");

    expect(() =>
      unpackVerified(gz, { version: "1.15.1", sha256: "f".repeat(64), outDir }),
    ).toThrow(/checksum mismatch/);
    expect(fs.existsSync(outDir)).toBe(false);
  });

  it("refuses a bundle that reports another version", async () => {
    const gz = await fakeBundle("1.16.0");
    const outDir = path.join(tempDir(), "obsidian-app");

    expect(() =>
      unpackVerified(gz, { version: "1.15.1", sha256: sha256Hex(gz), outDir }),
    ).toThrow(/reports version 1.16.0/);
  });
});
