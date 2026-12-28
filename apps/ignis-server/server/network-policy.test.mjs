import { describe, it, expect, afterAll } from "vitest";
import { createRequire } from "module";
import { spawnSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";

const require = createRequire(import.meta.url);
const {
  DEFAULT_BIND_ADDRESS,
  isLoopback,
  readBindAddress,
  assertStartupPolicy,
} = require("./network-policy");

const SERVER_ENTRY = require.resolve("./index.js");
const VAULT_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "netpolicy-v-"));
const DATA_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "netpolicy-d-"));

afterAll(() => {
  fs.rmSync(VAULT_ROOT, { recursive: true, force: true });
  fs.rmSync(DATA_ROOT, { recursive: true, force: true });
});

describe("bind address", () => {
  it("defaults to 127.0.0.1", () => {
    expect(DEFAULT_BIND_ADDRESS).toBe("127.0.0.1");
    expect(readBindAddress({})).toBe("127.0.0.1");
    expect(readBindAddress({ BIND_ADDRESS: "  " })).toBe("127.0.0.1");
  });

  it("uses BIND_ADDRESS when set", () => {
    expect(readBindAddress({ BIND_ADDRESS: " 0.0.0.0 " })).toBe("0.0.0.0");
  });

  it("recognizes loopback addresses only", () => {
    for (const address of [
      "127.0.0.1",
      "127.1.2.3",
      "::1",
      "[::1]",
      "localhost",
      "::ffff:127.0.0.1",
    ]) {
      expect(isLoopback(address), address).toBe(true);
    }

    for (const address of [
      "0.0.0.0",
      "::",
      "192.168.1.10",
      "10.0.0.1",
      "::ffff:10.0.0.1",
      "example.com",
      "",
    ]) {
      expect(isLoopback(address), address).toBe(false);
    }
  });
});

describe("startup policy", () => {
  it("allows loopback without WS_ORIGINS", () => {
    expect(() =>
      assertStartupPolicy({ bindAddress: "127.0.0.1", wsOrigins: [] }),
    ).not.toThrow();
  });

  it("refuses a non-loopback bind without WS_ORIGINS", () => {
    for (const bindAddress of ["0.0.0.0", "::", "192.168.1.10"]) {
      expect(
        () => assertStartupPolicy({ bindAddress, wsOrigins: [] }),
        bindAddress,
      ).toThrow(/without WS_ORIGINS/);
    }
  });

  it("allows a non-loopback bind with explicit exact origins", () => {
    expect(() =>
      assertStartupPolicy({
        bindAddress: "0.0.0.0",
        wsOrigins: ["https://notes.example.com"],
      }),
    ).not.toThrow();
  });

  it("refuses an origin entry that is not an exact http(s) origin", () => {
    for (const entry of [
      "*",
      "notes.example.com",
      "https://notes.example.com/",
      "https://notes.example.com/path",
      "ftp://notes.example.com",
    ]) {
      expect(
        () =>
          assertStartupPolicy({ bindAddress: "127.0.0.1", wsOrigins: [entry] }),
        entry,
      ).toThrow(/exact origins/);
    }
  });

  it("makes the real server exit before listening on 0.0.0.0 without WS_ORIGINS", () => {
    const env = { ...process.env };

    delete env.WS_ORIGINS;

    const result = spawnSync(process.execPath, [SERVER_ENTRY], {
      env: {
        ...env,
        VAULT_ROOT,
        DATA_ROOT,
        PORT: "0",
        BIND_ADDRESS: "0.0.0.0",
      },
      encoding: "utf-8",
      timeout: 30000,
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("without WS_ORIGINS");
    expect(result.stdout).not.toContain("Server running");
  });
});
