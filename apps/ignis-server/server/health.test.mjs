import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createRequire } from "module";
import fs from "fs";
import os from "os";
import path from "path";

const require = createRequire(import.meta.url);
const express = require("express");
const { createHealthHandler } = require("./health");
const { createHostGuard } = require("./host-guard");
const { createHostAllowlist } = require("@ignis/server-core");

const assets = fs.mkdtempSync(path.join(os.tmpdir(), "ignis-health-"));
let ready = false;
let server;
let base;

beforeAll(async () => {
  const app = express();

  app.get("/healthz", createHealthHandler({ assetsPath: assets, isReady: () => ready }));
  app.use(createHostGuard(createHostAllowlist(["ignis.example.com"])));

  await new Promise((resolve) => {
    server = app.listen(0, "127.0.0.1", resolve);
  });
  base = `http://127.0.0.1:${server.address().port}`;
});

afterAll(() => {
  server?.close();
  fs.rmSync(assets, { recursive: true, force: true });
});

describe("/healthz", () => {
  it("is unavailable until journal recovery finished and Obsidian is present", async () => {
    let res = await fetch(`${base}/healthz`);

    expect(res.status).toBe(503);

    ready = true;
    res = await fetch(`${base}/healthz`);
    expect(res.status).toBe(503);

    fs.writeFileSync(path.join(assets, "index.html"), "<html></html>");
    res = await fetch(`${base}/healthz`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok" });
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("answers a loopback probe even when ALLOWED_HOSTS excludes it", async () => {
    expect((await fetch(`${base}/healthz`)).status).toBe(200);
    expect((await fetch(`${base}/api/version`)).status).toBe(403);
  });
});
