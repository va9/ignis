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
import fs from "fs";
import os from "os";
import path from "path";

const require = createRequire(import.meta.url);

const VAULT_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "safety-vaults-"));
const DATA_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "safety-data-"));
process.env.VAULT_ROOT = VAULT_ROOT;
process.env.DATA_ROOT = DATA_ROOT;
delete process.env.IGNIS_SAFETY_MODE;
fs.mkdirSync(path.join(VAULT_ROOT, "v"), { recursive: true });

const express = require("express");
const config = require("./config");
config.refreshVaults();
const settings = require("./settings");
const safetyMode = require("./safety-mode");
const { createRouter } = require("./async-router");
const { mountRoutes } = require("./plugins/headless-sync/routes");
const pluginsRouter = require("./routes/plugins");
const settingsRouter = require("./routes/settings");
const execRouter = require("./routes/exec");

const calls = [];
const record = (name) =>
  vi.fn(async () => {
    calls.push(name);
    return { status: "running" };
  });
const fakePlugin = {
  getCtx: () => ({
    dataDir: DATA_ROOT,
    log: () => {},
    config,
    getEnabledVaults: () => ["v"],
  }),
  getObStatus: () => ({ installed: false }),
  getSyncManager: () => ({
    setupSync: record("setup"),
    configureSync: record("config"),
    startSync: record("start"),
    stopSync: record("stop"),
    unlinkVault: record("unlink"),
    createRemoteVault: record("create-remote-vault"),
    getState: () => ({ status: "running" }),
    getLogs: () => [],
    getAllStates: () => ({}),
  }),
};

let server;
let base;

beforeAll(async () => {
  const app = express();
  const syncRouter = createRouter();

  mountRoutes(syncRouter, fakePlugin);
  app.use(express.json());
  app.use("/api/ext/headless-sync", syncRouter);
  app.use("/api/plugins", pluginsRouter);
  app.use("/api/settings", settingsRouter);
  app.use("/api/exec", execRouter);

  await new Promise((resolve) => {
    server = app.listen(0, "127.0.0.1", resolve);
  });

  base = `http://127.0.0.1:${server.address().port}`;
});

afterAll(() => {
  server?.close();
  fs.rmSync(VAULT_ROOT, { recursive: true, force: true });
  fs.rmSync(DATA_ROOT, { recursive: true, force: true });
});

beforeEach(() => {
  calls.length = 0;
  config.safetyMode = true;
});

afterEach(() => {
  config.safetyMode = true;
  vi.restoreAllMocks();
});

const post = (p, body = {}) =>
  fetch(`${base}${p}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

async function expectRefused(res) {
  expect(res.status).toBe(403);
  await expect(res.json()).resolves.toMatchObject({ code: "ESAFETYMODE" });
}

describe("headless-sync administration in safety mode", () => {
  const adminPosts = [
    ["/login", { token: "t" }],
    ["/logout", {}],
    ["/setup", { vaultId: "v", remoteVault: "r" }],
    ["/config", { vaultId: "v" }],
    ["/start", { vaultId: "v" }],
    ["/stop", { vaultId: "v" }],
    ["/unlink", { vaultId: "v" }],
    ["/create-remote-vault", { name: "n" }],
  ];

  for (const [route, body] of adminPosts) {
    it(`refuses POST ${route}`, async () => {
      await expectRefused(await post(`/api/ext/headless-sync${route}`, body));
    });
  }

  it("refuses GET /remote-vaults", async () => {
    await expectRefused(
      await fetch(`${base}/api/ext/headless-sync/remote-vaults`),
    );
  });

  it("never reaches the sync manager or writes a token", async () => {
    for (const [route, body] of adminPosts) {
      await post(`/api/ext/headless-sync${route}`, body);
    }

    expect(calls).toEqual([]);
    expect(fs.readdirSync(DATA_ROOT)).not.toContain("auth.json");
  });

  it("keeps status, logs and the state list readable", async () => {
    for (const route of ["/status", "/logs?vaultId=v", "/vaults"]) {
      expect(
        (await fetch(`${base}/api/ext/headless-sync${route}`)).status,
      ).toBe(200);
    }
  });

  it("serves the administration routes again with safety mode off", async () => {
    config.safetyMode = false;

    const res = await post("/api/ext/headless-sync/start", { vaultId: "v" });

    expect(res.status).toBe(200);
    expect(calls).toEqual(["start"]);
  });
});

describe("server plugin administration in safety mode", () => {
  it("refuses enable and disable", async () => {
    await expectRefused(
      await post("/api/plugins/headless-sync/enable", { vault: "v" }),
    );
    await expectRefused(
      await post("/api/plugins/headless-sync/disable", { vault: "v" }),
    );
  });

  it("keeps the plugin list readable", async () => {
    expect((await fetch(`${base}/api/plugins`)).status).toBe(200);
  });
});

describe("command execution in safety mode", () => {
  it("refuses even if the bridge was enabled at startup", async () => {
    const original = config.childProcessEnabled;
    config.childProcessEnabled = true;

    try {
      const res = await post("/api/exec", { vault: "v", binary: "x" });

      expect(res.status).toBe(403);
      await expect(res.json()).resolves.toMatchObject({
        code: "EXEC_DISABLED",
      });
    } finally {
      config.childProcessEnabled = original;
    }
  });
});

describe("proxy-widening settings in safety mode", () => {
  beforeEach(() => {
    config.safetyMode = false;
    settings.update({ proxyMode: "allowlist", proxyAllowlist: ["a.example"] });
    config.safetyMode = true;
  });

  afterEach(() => {
    fs.rmSync(path.join(DATA_ROOT, "server-settings.json"), { force: true });
    settings.update({});
  });

  it("refuses widening the proxy mode", async () => {
    await expectRefused(await post("/api/settings", { proxyMode: "any" }));
    expect(settings.get("proxyMode")).toBe("allowlist");
  });

  it("refuses adding a host to the active allowlist", async () => {
    await expectRefused(
      await post("/api/settings", {
        proxyAllowlist: ["a.example", "b.example"],
      }),
    );
    expect(settings.get("proxyAllowlist")).toEqual(["a.example"]);
  });

  it("allows narrowing", async () => {
    expect((await post("/api/settings", { proxyAllowlist: [] })).status).toBe(
      200,
    );
    expect(
      (await post("/api/settings", { proxyMode: "disabled" })).status,
    ).toBe(200);
    expect(settings.get("proxyMode")).toBe("disabled");
  });

  it("allows other settings", async () => {
    expect((await post("/api/settings", { tabTitle: "vault" })).status).toBe(
      200,
    );
  });
});

describe("proxyWideningReason", () => {
  const current = { proxyMode: "allowlist", proxyAllowlist: ["a"] };

  it("flags a wider mode and a new active allowlist host only", () => {
    expect(
      safetyMode.proxyWideningReason({ proxyMode: "any" }, current),
    ).toBeTruthy();
    expect(
      safetyMode.proxyWideningReason({ proxyAllowlist: ["a", "b"] }, current),
    ).toBeTruthy();
    expect(
      safetyMode.proxyWideningReason({ proxyMode: "disabled" }, current),
    ).toBeNull();
    expect(
      safetyMode.proxyWideningReason(
        { proxyAllowlist: ["b"] },
        { proxyMode: "disabled", proxyAllowlist: [] },
      ),
    ).toBeNull();
  });
});
