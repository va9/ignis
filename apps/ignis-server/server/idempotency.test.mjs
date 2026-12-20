import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createRequire } from "module";
import fs from "fs";
import os from "os";
import path from "path";

const require = createRequire(import.meta.url);
const { runIdempotentMutation, _test } = require("./idempotency");

let dataRoot;

beforeEach(() => {
  dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ignis-idempotency-"));
  _test.lastCleanup.clear();
});

afterEach(() => {
  fs.rmSync(dataRoot, { recursive: true, force: true });
});

function run(operationId, input, mutate) {
  return runIdempotentMutation({
    dataRoot,
    vaultId: "vault",
    operationId,
    operation: "writeFile",
    input,
    mutate,
  });
}

describe("idempotent mutation receipts", () => {
  it("returns the stored response without running a replay", async () => {
    let runs = 0;
    const mutate = async () => {
      runs += 1;
      return { response: { ok: true, revision: "r1" }, event: "fresh" };
    };

    const first = await run("op-1", { path: "a.md", content: "x" }, mutate);
    const replay = await run("op-1", { path: "a.md", content: "x" }, mutate);

    expect(first).toMatchObject({ replayed: false, event: "fresh" });
    expect(replay).toEqual({
      replayed: true,
      response: { ok: true, revision: "r1" },
    });
    expect(runs).toBe(1);
  });

  it("reads the replay receipt from disk", async () => {
    await run("op-disk", { path: "a.md", content: "x" }, async () => ({
      response: { ok: true },
    }));

    const receipt = _test.receiptPath(dataRoot, "vault", "op-disk");
    expect(fs.existsSync(receipt)).toBe(true);

    const replay = await run(
      "op-disk",
      { path: "a.md", content: "x" },
      async () => {
        throw new Error("must not run");
      },
    );

    expect(replay).toMatchObject({ replayed: true, response: { ok: true } });
  });

  it("rejects reuse of an operation ID for different input", async () => {
    await run("op-2", { path: "a.md", content: "x" }, async () => ({
      response: { ok: true },
    }));

    await expect(
      run("op-2", { path: "a.md", content: "y" }, async () => ({
        response: { ok: true },
      })),
    ).rejects.toMatchObject({ code: "EIDEMPOTENCYCONFLICT" });
  });

  it("requires a safe operation ID", async () => {
    await expect(run(null, {}, async () => ({}))).rejects.toMatchObject({
      code: "EIDEMPOTENCYREQUIRED",
    });
    await expect(run("../bad", {}, async () => ({}))).rejects.toMatchObject({
      code: "EINVAL",
    });
  });
});
