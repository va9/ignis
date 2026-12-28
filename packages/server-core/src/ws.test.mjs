import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { createRequire } from "module";
import http from "http";
import path from "path";
import fs from "fs";
import os from "os";

const require = createRequire(import.meta.url);
const { setupWebSocket, heartbeatSweep, isSameOrigin } = require("./ws.js");
const { createHostAllowlist } = require("./host-allowlist.js");
const { WebSocket } = require("ws");
const watcher = require("./watcher.js");

function fakeSocket(isAlive) {
  return { isAlive, ping: vi.fn(), terminate: vi.fn() };
}

describe("ws heartbeat sweep", () => {
  it("terminates a socket that has not ponged since the last sweep", () => {
    const dead = fakeSocket(false);

    heartbeatSweep([dead]);

    expect(dead.terminate).toHaveBeenCalledTimes(1);
    expect(dead.ping).not.toHaveBeenCalled();
  });

  it("pings a live socket and marks it pending until its next pong", () => {
    const alive = fakeSocket(true);

    heartbeatSweep([alive]);

    expect(alive.ping).toHaveBeenCalledTimes(1);
    expect(alive.terminate).not.toHaveBeenCalled();
    expect(alive.isAlive).toBe(false);
  });

  it("terminates the dead and pings the live in the same sweep", () => {
    const dead = fakeSocket(false);
    const alive = fakeSocket(true);

    heartbeatSweep(new Set([dead, alive]));

    expect(dead.terminate).toHaveBeenCalledTimes(1);
    expect(dead.ping).not.toHaveBeenCalled();
    expect(alive.ping).toHaveBeenCalledTimes(1);
    expect(alive.terminate).not.toHaveBeenCalled();
    expect(alive.isAlive).toBe(false);
  });
});

describe("closeVaultSockets", () => {
  let server;
  let wss;
  let base;
  let tmpDir;

  function connect(vaultId) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`${base}/ws?vault=${vaultId}`, {
        origin: base.replace("ws://", "http://"),
      });

      ws.on("open", () => resolve(ws));
      ws.on("error", reject);
    });
  }

  function closeCode(ws) {
    return new Promise((resolve) => ws.on("close", (code) => resolve(code)));
  }

  beforeAll(async () => {
    tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "ws-test-"));

    for (const name of ["vault-a", "vault-b"]) {
      await fs.promises.mkdir(path.join(tmpDir, name));
    }

    server = http.createServer();
    wss = setupWebSocket(server, {
      getVaultPath: (vaultId) => {
        const vaultPath = path.join(tmpDir, vaultId);

        return fs.existsSync(vaultPath) ? vaultPath : null;
      },
    });

    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `ws://127.0.0.1:${server.address().port}`;
  });

  afterAll(async () => {
    await watcher._reset();
    wss.close();
    await new Promise((resolve) => server.close(resolve));
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  });

  it("closes every client of the vault and leaves other vaults connected", async () => {
    const a1 = await connect("vault-a");
    const a2 = await connect("vault-a");
    const b1 = await connect("vault-b");

    const closed = Promise.all([closeCode(a1), closeCode(a2)]);

    wss.closeVaultSockets("vault-a");

    expect(await closed).toEqual([4002, 4002]);
    expect(b1.readyState).toBe(WebSocket.OPEN);

    const bClosed = closeCode(b1);
    b1.close();
    await bClosed;
  });

  it("does nothing for a vault with no clients", () => {
    expect(() => wss.closeVaultSockets("vault-never-connected")).not.toThrow();
  });

  it("ignores a message that is not an object", async () => {
    const ws = await connect("vault-a");
    const ponged = new Promise((resolve) => ws.on("pong", resolve));

    ws.send("null");
    ws.ping();
    await ponged;

    expect(ws.readyState).toBe(WebSocket.OPEN);

    const closed = closeCode(ws);
    ws.close();
    await closed;
  });

  it("survives a refused client sending an invalid frame", async () => {
    const refused = new WebSocket(`${base}/ws?vault=missing`, {
      origin: base.replace("ws://", "http://"),
    });
    const refusedClosed = closeCode(refused);

    refused.on("open", () =>
      refused._socket.write(Buffer.from([0xff, 0xff, 0xff, 0xff])),
    );
    await refusedClosed;

    const fresh = await connect("vault-a");

    expect(fresh.readyState).toBe(WebSocket.OPEN);

    const freshClosed = closeCode(fresh);
    fresh.close();
    await freshClosed;
  });

  it("survives a client sending an invalid frame", async () => {
    const bad = await connect("vault-a");
    const badClosed = closeCode(bad);

    bad._socket.write(Buffer.from([0xff, 0xff, 0xff, 0xff]));
    await badClosed;

    const fresh = await connect("vault-a");

    expect(fresh.readyState).toBe(WebSocket.OPEN);

    const freshClosed = closeCode(fresh);
    fresh.close();
    await freshClosed;
  });
});

describe("isSameOrigin", () => {
  it("accepts the exact origin of the Host header, with default ports", () => {
    expect(isSameOrigin("http://127.0.0.1:8080", "127.0.0.1:8080")).toBe(true);
    expect(isSameOrigin("https://notes.example.com", "notes.example.com")).toBe(
      true,
    );
    expect(
      isSameOrigin("https://notes.example.com", "Notes.Example.com:443"),
    ).toBe(true);
    expect(isSameOrigin("http://[::1]:8080", "[::1]:8080")).toBe(true);
  });

  it("refuses a missing, opaque, malformed or different origin", () => {
    for (const [origin, host] of [
      [undefined, "127.0.0.1:8080"],
      ["null", "127.0.0.1:8080"],
      ["not a url", "127.0.0.1:8080"],
      ["http://evil.example", "127.0.0.1:8080"],
      ["http://127.0.0.1:9999", "127.0.0.1:8080"],
      ["https://notes.example.com", "notes.example.com:80"],
      ["file://", "127.0.0.1"],
      ["http://127.0.0.1:8080/", "127.0.0.1:8080"],
      ["http://127.0.0.1:8080", "127.0.0.1:8080/path"],
      ["http://127.0.0.1:8080", undefined],
    ]) {
      expect(isSameOrigin(origin, host), `${origin} vs ${host}`).toBe(false);
    }
  });
});

describe("origin check defaults", () => {
  let tmpDir;
  const servers = [];

  async function start(opts = {}) {
    const server = http.createServer();
    const wss = setupWebSocket(server, {
      getVaultPath: (vaultId) => path.join(tmpDir, vaultId),
      ...opts,
    });

    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    servers.push({ server, wss });
    return `127.0.0.1:${server.address().port}`;
  }

  // Resolves with "open" when the socket stays open, or the close code.
  function outcome(hostPort, options) {
    return new Promise((resolve) => {
      const ws = new WebSocket(`ws://${hostPort}/ws?vault=vault-a`, options);

      ws.on("error", () => resolve("error"));
      ws.on("close", (code) => resolve(code));
      ws.on("open", () =>
        setTimeout(() => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.close();
            resolve("open");
          }
        }, 100),
      );
    });
  }

  beforeAll(async () => {
    tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "ws-origin-"));
    await fs.promises.mkdir(path.join(tmpDir, "vault-a"));
  });

  afterAll(async () => {
    await watcher._reset();

    for (const { server, wss } of servers) {
      wss.close();
      await new Promise((resolve) => server.close(resolve));
    }

    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  });

  it("accepts the exact same origin when no allowlist is set", async () => {
    const hostPort = await start();

    expect(await outcome(hostPort, { origin: `http://${hostPort}` })).toBe(
      "open",
    );
  });

  it("refuses a cross origin and a missing origin when no allowlist is set", async () => {
    const hostPort = await start({ originAllowlist: [] });

    expect(await outcome(hostPort, { origin: "http://evil.example" })).toBe(
      4003,
    );
    expect(await outcome(hostPort, {})).toBe(4003);
  });

  it("uses an explicit allowlist exactly, including for the same origin", async () => {
    const hostPort = await start({
      originAllowlist: ["https://notes.example.com"],
    });

    expect(
      await outcome(hostPort, { origin: "https://notes.example.com" }),
    ).toBe("open");
    expect(await outcome(hostPort, { origin: `http://${hostPort}` })).toBe(
      4003,
    );
  });
});

describe("host allowlist", () => {
  let server;
  let wss;
  let port;
  let tmpDir;

  function connect(host) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?vault=vault-a`, {
        headers: { Host: host },
        origin: `http://${host}`,
      });

      ws.on("open", () => resolve(ws));
      ws.on("error", reject);
    });
  }

  function closeCode(ws) {
    return new Promise((resolve) => ws.on("close", (code) => resolve(code)));
  }

  beforeAll(async () => {
    tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "ws-host-"));
    await fs.promises.mkdir(path.join(tmpDir, "vault-a"));

    server = http.createServer();
    wss = setupWebSocket(server, {
      getVaultPath: (vaultId) => path.join(tmpDir, vaultId),
      hostAllowlist: createHostAllowlist(["notes.example.com"]),
    });

    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = server.address().port;
  });

  afterAll(async () => {
    await watcher._reset();
    wss.close();
    await new Promise((resolve) => server.close(resolve));
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  });

  it("closes a connection for a host that is not listed", async () => {
    const ws = await connect("evil.example:8080");

    expect(await closeCode(ws)).toBe(4003);
  });

  it("keeps a connection for a listed host", async () => {
    const ws = await connect("notes.example.com:8080");

    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(ws.readyState).toBe(WebSocket.OPEN);

    const closed = closeCode(ws);

    ws.close();
    await closed;
  });
});
