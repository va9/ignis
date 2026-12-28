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

const VAULT_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "vault-route-"));
const DATA_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "vault-route-data-"));
process.env.VAULT_ROOT = VAULT_ROOT;
process.env.DATA_ROOT = DATA_ROOT;

const VAULT_ID = "v";
const RENAMED_ID = "w";
const OTHER_ID = "other";
const SETTINGS_FILE = path.join(DATA_ROOT, "server-settings.json");

const config = require("../config");
const settings = require("../settings");
const bootstrapCache = require("../cache");
const vaultRouter = require("./vault");
const { watcher } = require("@ignis/server-core");
const express = require("express");

let server;
let base;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use("/api/vault", vaultRouter);

  await new Promise((resolve) => {
    server = app.listen(0, resolve);
  });

  base = `http://127.0.0.1:${server.address().port}`;
});

afterAll(async () => {
  await watcher._reset();

  if (server) {
    server.close();
  }

  fs.rmSync(VAULT_ROOT, { recursive: true, force: true });
  fs.rmSync(DATA_ROOT, { recursive: true, force: true });
});

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});

  for (const entry of fs.readdirSync(VAULT_ROOT)) {
    fs.rmSync(path.join(VAULT_ROOT, entry), { recursive: true, force: true });
  }

  fs.mkdirSync(path.join(VAULT_ROOT, VAULT_ID), { recursive: true });
  config.refreshVaults();
  settings.update({ trustedVaults: [] });
  fs.rmSync(SETTINGS_FILE, { force: true });
  fs.rmSync(path.join(DATA_ROOT, "quarantine"), {
    recursive: true,
    force: true,
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

const rename = (vault, name) =>
  fetch(`${base}/api/vault/rename`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ vault, name }),
  });

const remove = (vault) =>
  fetch(`${base}/api/vault/remove?vault=${encodeURIComponent(vault)}`, {
    method: "DELETE",
  });

const refresh = (vault) =>
  fetch(`${base}/api/vault/refresh`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ vault }),
  });

describe("manual refresh", () => {
  it("serves a refresh right after an ordinary crawl", async () => {
    await bootstrapCache.getOrBuild(VAULT_ID);

    expect((await refresh(VAULT_ID)).status).toBe(200);
  });

  it("refuses a second refresh within the cooldown", async () => {
    fs.mkdirSync(path.join(VAULT_ROOT, OTHER_ID), { recursive: true });
    config.refreshVaults();

    expect((await refresh(OTHER_ID)).status).toBe(200);
    expect((await refresh(OTHER_ID)).status).toBe(429);
  });
});

const create = (name) =>
  fetch(`${base}/api/vault/create`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name }),
  });

const quarantineEntries = () => {
  const dir = path.join(DATA_ROOT, "quarantine");

  return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
};

describe("production safety mode on the vault routes", () => {
  it("is on by default", () => {
    expect(config.safetyMode).toBe(true);
  });

  it("refuses vault creation, rename and removal and changes nothing", async () => {
    for (const res of [
      await create("new-vault"),
      await rename(VAULT_ID, RENAMED_ID),
      await remove(VAULT_ID),
    ]) {
      expect(res.status).toBe(403);
      await expect(res.json()).resolves.toMatchObject({ code: "ESAFETYMODE" });
    }

    expect(fs.existsSync(path.join(VAULT_ROOT, "new-vault"))).toBe(false);
    expect(fs.existsSync(path.join(VAULT_ROOT, VAULT_ID))).toBe(true);
    expect(fs.existsSync(path.join(VAULT_ROOT, RENAMED_ID))).toBe(false);
    expect(quarantineEntries()).toEqual([]);
  });

  it("keeps the read and refresh routes available", async () => {
    expect((await fetch(`${base}/api/vault/list`)).status).toBe(200);
    expect(
      (await fetch(`${base}/api/vault/info?vault=${VAULT_ID}`)).status,
    ).toBe(200);
  });
});

describe("vault removal with safety mode off", () => {
  beforeEach(() => {
    config.safetyMode = false;
  });

  afterEach(() => {
    config.safetyMode = true;
  });

  it("moves the vault into the quarantine under DATA_ROOT, never deleting it", async () => {
    fs.writeFileSync(path.join(VAULT_ROOT, VAULT_ID, "keep.md"), "keep me");

    const res = await remove(VAULT_ID);

    expect(res.status).toBe(200);
    expect(fs.existsSync(path.join(VAULT_ROOT, VAULT_ID))).toBe(false);

    const [entry] = quarantineEntries();
    const entryDir = path.join(DATA_ROOT, "quarantine", entry);

    expect(entry).toMatch(
      /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[0-9a-f]{8}$/,
    );
    expect(
      fs.readFileSync(
        path.join(entryDir, "files", VAULT_ID, "keep.md"),
        "utf-8",
      ),
    ).toBe("keep me");
    expect(
      JSON.parse(
        fs.readFileSync(path.join(entryDir, "manifest.json"), "utf-8"),
      ),
    ).toMatchObject({
      state: "quarantined",
      vaultId: VAULT_ID,
      operation: "vault-remove",
    });
  });
});

describe("trusted vaults through the vault routes", () => {
  // Rename and remove are administration routes; they exist only with safety mode off.
  beforeEach(() => {
    config.safetyMode = false;
  });

  afterEach(() => {
    config.safetyMode = true;
  });

  it("reports trust on the vault info fallback", async () => {
    settings.update({ trustedVaults: [VAULT_ID] });

    const info = await (
      await fetch(`${base}/api/vault/info?vault=${VAULT_ID}`)
    ).json();

    expect(info.trustPlugins).toBe(true);
    expect(info.id).toBe(VAULT_ID);
  });

  it("moves a renamed vault's id and keeps the other ids in place", async () => {
    settings.update({ trustedVaults: [VAULT_ID, OTHER_ID] });

    const res = await rename(VAULT_ID, RENAMED_ID);

    expect(res.status).toBe(200);
    expect(settings.get("trustedVaults")).toEqual([RENAMED_ID, OTHER_ID]);
  });

  it("drops a removed vault's id and keeps the other ids in place", async () => {
    settings.update({ trustedVaults: [VAULT_ID, OTHER_ID] });

    const res = await remove(VAULT_ID);

    expect(res.status).toBe(200);
    expect(settings.get("trustedVaults")).toEqual([OTHER_ID]);
  });

  it("writes no settings file when an untrusted vault is renamed", async () => {
    const res = await rename(VAULT_ID, RENAMED_ID);

    expect(res.status).toBe(200);
    expect(fs.existsSync(SETTINGS_FILE)).toBe(false);
  });

  it("writes no settings file when an untrusted vault is removed", async () => {
    const res = await remove(VAULT_ID);

    expect(res.status).toBe(200);
    expect(fs.existsSync(SETTINGS_FILE)).toBe(false);
  });
});
