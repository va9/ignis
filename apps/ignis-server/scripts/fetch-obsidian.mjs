// Build-time Obsidian fetch for the container image.
// Downloads the pinned Obsidian app bundle, refuses it unless its SHA-256 matches the pin,
// then unpacks it. Any failure exits non-zero, so `docker build` fails.
//
// usage: node fetch-obsidian.mjs <version> <sha256-hex> <out-dir>

import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import zlib from "node:zlib";
import { extractAll } from "@electron/asar";

const VERSION_PATTERN = /^\d+\.\d+\.\d+$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;

export function releaseUrl(version) {
  return `https://github.com/obsidianmd/obsidian-releases/releases/download/v${version}/obsidian-${version}.asar.gz`;
}

export function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function verifyChecksum(bytes, expected) {
  const actual = sha256Hex(bytes);

  if (actual !== expected) {
    throw new Error(
      `Obsidian checksum mismatch: expected sha256 ${expected}, got ${actual}`,
    );
  }

  return actual;
}

// Verify, gunzip and unpack an .asar.gz into outDir; check the unpacked version.
export function unpackVerified(gzBytes, { version, sha256, outDir }) {
  verifyChecksum(gzBytes, sha256);

  const work = fs.mkdtempSync(path.join(os.tmpdir(), "obsidian-"));
  const asarPath = path.join(work, "obsidian.asar");

  try {
    fs.writeFileSync(asarPath, zlib.gunzipSync(gzBytes));
    fs.rmSync(outDir, { recursive: true, force: true });
    extractAll(asarPath, outDir);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }

  if (!fs.existsSync(path.join(outDir, "index.html"))) {
    throw new Error("Obsidian bundle has no index.html");
  }

  const unpacked = JSON.parse(
    fs.readFileSync(path.join(outDir, "package.json"), "utf-8"),
  ).version;

  if (unpacked !== version) {
    throw new Error(
      `Obsidian bundle reports version ${unpacked}, expected ${version}`,
    );
  }

  fs.writeFileSync(path.join(outDir, ".obsidian-version"), `${version}\n`);
}

async function main([version, sha256, outDir]) {
  if (!VERSION_PATTERN.test(version || "")) {
    throw new Error(`invalid Obsidian version: ${version}`);
  }

  if (!SHA256_PATTERN.test(sha256 || "")) {
    throw new Error("expected a lowercase hex SHA-256 checksum");
  }

  if (!outDir) {
    throw new Error("missing output directory");
  }

  const url = releaseUrl(version);

  console.log(`[fetch-obsidian] downloading ${url}`);

  const res = await fetch(url, { redirect: "follow" });

  if (!res.ok) {
    throw new Error(`download failed: HTTP ${res.status}`);
  }

  const bytes = Buffer.from(await res.arrayBuffer());

  unpackVerified(bytes, { version, sha256, outDir });
  console.log(
    `[fetch-obsidian] Obsidian ${version} verified (sha256 ${sha256}) and unpacked to ${outDir}`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`[fetch-obsidian] ERROR: ${error.message}`);
    process.exit(1);
  });
}
