import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { createRequire } from "module";
import fs from "fs";
import os from "os";
import path from "path";

const require = createRequire(import.meta.url);

const DATA_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "proxy-defaults-"));
process.env.DATA_ROOT = DATA_ROOT;
delete process.env.IGNIS_SAFETY_MODE;

const dns = require("dns");
const config = require("../../config");
const settings = require("../../settings");
const proxyRouter = require("./index");
const express = require("express");

const realLookup = dns.promises.lookup;
let server;
let base;

beforeAll(async () => {
  const app = express();

  app.use(express.json());
  app.use("/api/proxy", proxyRouter);

  await new Promise((resolve) => {
    server = app.listen(0, "127.0.0.1", resolve);
  });

  base = `http://127.0.0.1:${server.address().port}`;
  // Public answer, so only the access mode can refuse; no request leaves the machine.
  dns.promises.lookup = async () => [{ address: "93.184.216.34", family: 4 }];
});

afterAll(() => {
  dns.promises.lookup = realLookup;
  server?.close();
  fs.rmSync(DATA_ROOT, { recursive: true, force: true });
});

beforeEach(() => {
  // Settings persist across tests in memory; reset to the shipped defaults.
  config.safetyMode = false;
  settings.update({
    proxyMode: settings.DEFAULTS.proxyMode,
    proxyAllowlist: settings.DEFAULTS.proxyAllowlist,
  });
  config.safetyMode = true;
});

const proxy = (url) =>
  fetch(`${base}/api/proxy`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ url, method: "GET" }),
  });

describe("fail-closed proxy defaults", () => {
  it("refuses every host with the default settings (disabled)", async () => {
    expect(settings.DEFAULTS.proxyMode).toBe("disabled");
    expect(settings.get("proxyMode")).toBe("disabled");

    const res = await proxy("https://api.github.com/");

    expect(res.status).toBe(403);
    await expect(res.json()).resolves.toMatchObject({ code: "disabled" });
  });

  it("refuses an empty allowlist", async () => {
    config.safetyMode = false;
    settings.update({ proxyMode: "allowlist", proxyAllowlist: [] });
    config.safetyMode = true;

    const res = await proxy("https://api.github.com/");

    expect(res.status).toBe(403);
    await expect(res.json()).resolves.toMatchObject({ code: "allowlist" });
  });

  it("refuses an unlisted host in allowlist mode", async () => {
    config.safetyMode = false;
    settings.update({
      proxyMode: "allowlist",
      proxyAllowlist: ["releases.obsidian.md"],
    });
    config.safetyMode = true;

    const res = await proxy("https://api.github.com/");

    expect(res.status).toBe(403);
    await expect(res.json()).resolves.toMatchObject({
      code: "allowlist",
      host: "api.github.com",
    });
  });

  it("refuses proxyMode any while production safety mode is on", async () => {
    config.safetyMode = false;
    settings.update({ proxyMode: "any" });
    config.safetyMode = true;

    const res = await proxy("https://api.github.com/");

    expect(res.status).toBe(403);
    await expect(res.json()).resolves.toMatchObject({ code: "disabled" });
  });
});
