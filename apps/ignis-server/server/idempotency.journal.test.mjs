import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createRequire } from "module";
import { spawnSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";

const require = createRequire(import.meta.url);
const {
  runIdempotentMutation,
  recoverJournal,
  _test,
} = require("./idempotency");
const { digestBytes, statPayload } = require("./mutation-recovery");
const { revision: { revisionOfStat } } = require("@ignis/server-core");

const IDEMPOTENCY_MODULE = require.resolve("./idempotency");
const SERVER_CORE_MODULE = require.resolve("@ignis/server-core");
const VAULT_ID = "vault";

let dataRoot;
let vaultRoot;

beforeEach(() => {
  dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ignis-journal-data-"));
  vaultRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ignis-journal-vault-"));
  _test.lastCleanup.clear();
});

afterEach(() => {
  fs.rmSync(dataRoot, { recursive: true, force: true });
  fs.rmSync(vaultRoot, { recursive: true, force: true });
});

const abs = (rel) => path.join(vaultRoot, rel);
const revisionOf = (rel) => revisionOfStat(fs.statSync(abs(rel)));
const recordOf = (operationId) =>
  JSON.parse(
    fs.readFileSync(_test.receiptPath(dataRoot, VAULT_ID, operationId), "utf-8"),
  );
const recover = () =>
  recoverJournal({
    dataRoot,
    getVaultPath: (id) => (id === VAULT_ID ? vaultRoot : null),
  });

// The same request shapes the fs routes pass to the journal.
function writeRequest(rel, content, precondition) {
  return {
    operation: "writeFile",
    input: {
      path: rel,
      content,
      encoding: "utf-8",
      base64: false,
      expectedAbsent: precondition.expectedAbsent === true,
      expectedRevision: precondition.expectedRevision || null,
    },
    intent: {
      paths: [rel],
      path: rel,
      expectedAbsent: precondition.expectedAbsent === true,
      expectedRevision: precondition.expectedRevision || null,
      ...digestBytes(content, "utf-8"),
    },
  };
}

function run(operationId, request, mutate) {
  return runIdempotentMutation({
    dataRoot,
    vaultId: VAULT_ID,
    vaultRoot,
    operationId,
    ...request,
    mutate,
  });
}

// Runs one mutation in a child process and kills it with SIGKILL at the chosen point:
// "before-commit" dies before touching the vault, "after-commit" dies after the vault file is
// atomically replaced but before the journal receipt is written.
function crashChild(operationId, request, { phase, file, content }) {
  const script = `
    const { runIdempotentMutation } = require(${JSON.stringify(IDEMPOTENCY_MODULE)});
    const { atomicFile } = require(${JSON.stringify(SERVER_CORE_MODULE)});
    const spec = JSON.parse(process.env.CRASH_SPEC);

    runIdempotentMutation({
      ...spec.request,
      dataRoot: spec.dataRoot,
      vaultId: spec.vaultId,
      vaultRoot: spec.vaultRoot,
      operationId: spec.operationId,
      mutate: async () => {
        if (spec.phase === "after-commit") {
          await atomicFile.atomicWriteFile(spec.file, spec.content, "utf-8");
        }

        process.kill(process.pid, "SIGKILL");
        await new Promise(() => {});
      },
    });
  `;
  const result = spawnSync(process.execPath, ["-e", script], {
    env: {
      ...process.env,
      CRASH_SPEC: JSON.stringify({
        dataRoot,
        vaultRoot,
        vaultId: VAULT_ID,
        operationId,
        request,
        phase,
        file,
        content,
      }),
    },
    encoding: "utf-8",
    timeout: 20000,
  });

  expect(result.signal).toBe("SIGKILL");
}

describe("write-ahead journal states", () => {
  it("moves prepared -> committed -> responded around a mutation", async () => {
    const request = writeRequest("a.md", "hello", { expectedAbsent: true });
    let seenDuringMutation;

    const outcome = await run("op-states", request, async () => {
      seenDuringMutation = recordOf("op-states");
      fs.writeFileSync(abs("a.md"), "hello");
      return { response: { ok: true, revision: revisionOf("a.md") } };
    });

    expect(seenDuringMutation).toMatchObject({
      state: "prepared",
      operation: "writeFile",
      vaultId: VAULT_ID,
      intent: { paths: ["a.md"], expectedAbsent: true },
      before: { "a.md": null },
    });
    expect(recordOf("op-states")).toMatchObject({
      state: "committed",
      after: { "a.md": revisionOf("a.md") },
      response: outcome.response,
    });

    await outcome.acknowledge();
    expect(recordOf("op-states").state).toBe("responded");

    const replay = await run("op-states", request, async () => {
      throw new Error("must not run");
    });
    expect(replay).toEqual({ replayed: true, response: outcome.response });
  });

  it("marks a refused mutation aborted and lets the operation ID run again", async () => {
    fs.writeFileSync(abs("a.md"), "someone else");
    const request = writeRequest("a.md", "mine", { expectedAbsent: true });
    const refused = Object.assign(new Error("exists"), { code: "ESTALE" });

    await expect(
      run("op-refused", request, async () => {
        throw refused;
      }),
    ).rejects.toBe(refused);
    expect(recordOf("op-refused")).toMatchObject({
      state: "aborted",
      reason: "not-landed",
    });

    fs.rmSync(abs("a.md"));
    const retry = await run("op-refused", request, async () => {
      fs.writeFileSync(abs("a.md"), "mine");
      return { response: { ok: true } };
    });
    expect(retry.replayed).toBe(false);
    expect(fs.readFileSync(abs("a.md"), "utf-8")).toBe("mine");
  });

  it("finalizes the receipt when the mutation landed before it threw", async () => {
    const request = writeRequest("a.md", "landed", { expectedAbsent: true });

    await expect(
      run("op-late-error", request, async () => {
        fs.writeFileSync(abs("a.md"), "landed");
        throw new Error("stat failed after write");
      }),
    ).rejects.toThrow("stat failed after write");

    const replay = await run("op-late-error", request, async () => {
      throw new Error("must not run");
    });
    expect(replay).toMatchObject({
      replayed: true,
      recovered: true,
      response: { ok: true, revision: revisionOf("a.md"), buffered: false },
    });
  });
});

describe("crash recovery (SIGKILL in a child process)", () => {
  it("finalizes the original success after a crash between filesystem commit and receipt", async () => {
    const request = writeRequest("note.md", "committed text", {
      expectedAbsent: true,
    });

    crashChild("op-crash-after", request, {
      phase: "after-commit",
      file: abs("note.md"),
      content: "committed text",
    });

    expect(fs.readFileSync(abs("note.md"), "utf-8")).toBe("committed text");
    expect(recordOf("op-crash-after").state).toBe("prepared");

    await expect(recover()).resolves.toMatchObject({
      prepared: 1,
      finalized: 1,
      aborted: 0,
    });

    const stat = fs.statSync(abs("note.md"));
    expect(recordOf("op-crash-after")).toMatchObject({
      state: "committed",
      recovered: true,
      after: { "note.md": revisionOfStat(stat) },
    });

    // Retry after restart: the original success, not EEXIST/ESTALE, and no second write.
    const replay = await run("op-crash-after", request, async () => {
      throw new Error("must not run");
    });
    expect(replay).toEqual({
      replayed: true,
      recovered: true,
      response: { ok: true, ...statPayload(stat), buffered: false },
    });
    expect(fs.statSync(abs("note.md")).mtimeMs).toBe(stat.mtimeMs);
  });

  it("aborts a crash before filesystem commit, then runs the retry normally", async () => {
    fs.writeFileSync(abs("note.md"), "old text");
    const before = revisionOf("note.md");
    const request = writeRequest("note.md", "new text", {
      expectedRevision: before,
    });

    crashChild("op-crash-before", request, { phase: "before-commit" });

    expect(fs.readFileSync(abs("note.md"), "utf-8")).toBe("old text");
    await expect(recover()).resolves.toMatchObject({
      prepared: 1,
      finalized: 0,
      aborted: 1,
    });
    expect(recordOf("op-crash-before").state).toBe("aborted");

    const retry = await run("op-crash-before", request, async () => {
      fs.writeFileSync(abs("note.md"), "new text");
      return { response: { ok: true, revision: revisionOf("note.md") } };
    });
    expect(retry.replayed).toBe(false);
    expect(fs.readFileSync(abs("note.md"), "utf-8")).toBe("new text");
  });

  it("recovers on the retry itself when no startup pass ran", async () => {
    const request = writeRequest("lazy.md", "text", { expectedAbsent: true });

    crashChild("op-lazy", request, {
      phase: "after-commit",
      file: abs("lazy.md"),
      content: "text",
    });

    const replay = await run("op-lazy", request, async () => {
      throw new Error("must not run");
    });
    expect(replay).toMatchObject({ replayed: true, recovered: true });
    expect(replay.response.revision).toBe(revisionOf("lazy.md"));
  });

  it("aborts when another writer changed the file after the crash", async () => {
    const request = writeRequest("note.md", "mine", { expectedAbsent: true });

    crashChild("op-overwritten", request, {
      phase: "after-commit",
      file: abs("note.md"),
      content: "mine",
    });
    fs.writeFileSync(abs("note.md"), "someone else");

    await expect(recover()).resolves.toMatchObject({ aborted: 1 });
  });

  it("aborts when the record's vault is gone and removes journal temp files", async () => {
    const request = writeRequest("note.md", "text", { expectedAbsent: true });

    crashChild("op-no-vault", request, { phase: "before-commit" });
    const dir = path.dirname(_test.receiptPath(dataRoot, VAULT_ID, "x"));
    fs.writeFileSync(path.join(dir, ".ignis-tmp-left-behind"), "partial");

    const stats = await recoverJournal({ dataRoot, getVaultPath: () => null });
    expect(stats).toMatchObject({ aborted: 1, temps: 1 });
    expect(recordOf("op-no-vault")).toMatchObject({
      state: "aborted",
      reason: "vault-unavailable",
    });
    expect(fs.existsSync(path.join(dir, ".ignis-tmp-left-behind"))).toBe(false);
  });
});

describe("partial temp files from a crash during atomic replacement", () => {
  // Crash with the temp file half written (never renamed): the note keeps its old text and the
  // startup pass removes the orphaned temp next to it.
  function crashMidReplace(operationId, request, rel) {
    const script = `
      const fs = require("fs");
      const path = require("path");
      const { runIdempotentMutation } = require(${JSON.stringify(IDEMPOTENCY_MODULE)});
      const spec = JSON.parse(process.env.CRASH_SPEC);

      runIdempotentMutation({
        ...spec.request,
        dataRoot: spec.dataRoot,
        vaultId: spec.vaultId,
        vaultRoot: spec.vaultRoot,
        operationId: spec.operationId,
        mutate: async () => {
          const target = path.join(spec.vaultRoot, spec.rel);
          const temp = path.join(path.dirname(target), ".ignis-tmp-" + path.basename(target) + "-1-crash");
          fs.writeFileSync(temp, "half of the new te");
          process.kill(process.pid, "SIGKILL");
          await new Promise(() => {});
        },
      });
    `;
    const result = spawnSync(process.execPath, ["-e", script], {
      env: {
        ...process.env,
        CRASH_SPEC: JSON.stringify({
          dataRoot,
          vaultRoot,
          vaultId: VAULT_ID,
          operationId,
          request,
          rel,
        }),
      },
      encoding: "utf-8",
      timeout: 20000,
    });

    expect(result.signal).toBe("SIGKILL");
  }

  it("keeps the old note and removes the orphaned temp at startup", async () => {
    fs.mkdirSync(abs("dir"));
    fs.writeFileSync(abs("dir/note.md"), "old text");
    fs.writeFileSync(abs("dir/other.md"), "unrelated");
    fs.writeFileSync(abs("dir/.ignis-tmp-other.md-1-keep"), "not ours");
    const request = writeRequest("dir/note.md", "new text", {
      expectedRevision: revisionOf("dir/note.md"),
    });

    crashMidReplace("op-mid-replace", request, "dir/note.md");

    expect(fs.readdirSync(abs("dir"))).toContain(".ignis-tmp-note.md-1-crash");

    await expect(recover()).resolves.toMatchObject({
      prepared: 1,
      aborted: 1,
      vaultTemps: 1,
    });

    expect(fs.readFileSync(abs("dir/note.md"), "utf-8")).toBe("old text");
    expect(fs.readdirSync(abs("dir")).sort()).toEqual([
      ".ignis-tmp-other.md-1-keep",
      "note.md",
      "other.md",
    ]);
  });
});

// Each operation: perform it, then rewind the record to "prepared" to reproduce the on-disk
// state of a crash between filesystem commit and receipt.
async function crashAfter(operationId, request, mutateDisk) {
  await run(operationId, request, async () => {
    mutateDisk();
    return { response: { ok: true } };
  });

  const file = _test.receiptPath(dataRoot, VAULT_ID, operationId);
  const record = recordOf(operationId);

  fs.writeFileSync(
    file,
    JSON.stringify({
      ...record,
      state: "prepared",
      after: undefined,
      response: undefined,
    }),
  );
}

function op(operation, input, intent) {
  return { operation, input, intent };
}

describe("recovery per operation", () => {
  it("append: landed only when the appended bytes follow the old content", async () => {
    fs.writeFileSync(abs("log.md"), "base");
    const intent = {
      paths: ["log.md"],
      path: "log.md",
      expectedRevision: revisionOf("log.md"),
      ...digestBytes("+tail", "utf-8"),
    };

    await crashAfter("append", op("appendFile", { n: 1 }, intent), () =>
      fs.appendFileSync(abs("log.md"), "+tail"),
    );
    await expect(recover()).resolves.toMatchObject({ finalized: 1 });
    expect(recordOf("append").response).toMatchObject({
      ok: true,
      size: 9,
      revision: revisionOf("log.md"),
    });
  });

  it("append: aborted when different bytes landed", async () => {
    fs.writeFileSync(abs("log.md"), "base");
    const intent = {
      paths: ["log.md"],
      path: "log.md",
      expectedRevision: revisionOf("log.md"),
      ...digestBytes("+tail", "utf-8"),
    };

    await crashAfter("append-other", op("appendFile", { n: 2 }, intent), () =>
      fs.appendFileSync(abs("log.md"), "+xxxx"),
    );
    await expect(recover()).resolves.toMatchObject({ aborted: 1 });
  });

  it("rename: landed when the source inode now sits at the destination", async () => {
    fs.writeFileSync(abs("a.md"), "x");
    const intent = {
      paths: ["a.md", "b.md"],
      from: "a.md",
      to: "b.md",
      sourceRevision: revisionOf("a.md"),
      destRevision: null,
      destExpectedAbsent: true,
    };

    await crashAfter("rename", op("rename", { n: 3 }, intent), () =>
      fs.renameSync(abs("a.md"), abs("b.md")),
    );
    await recover();
    expect(recordOf("rename")).toMatchObject({
      state: "committed",
      response: { ok: true, revision: revisionOf("b.md") },
    });
  });

  it("rename: aborted when the source is still in place", async () => {
    fs.writeFileSync(abs("a.md"), "x");
    const intent = {
      paths: ["a.md", "b.md"],
      from: "a.md",
      to: "b.md",
      sourceRevision: revisionOf("a.md"),
      destRevision: null,
      destExpectedAbsent: true,
    };

    await crashAfter("rename-not", op("rename", { n: 4 }, intent), () => {});
    await expect(recover()).resolves.toMatchObject({ aborted: 1 });
  });

  it("copy: landed when the destination has the source bytes", async () => {
    fs.writeFileSync(abs("src.md"), "copy me");
    const intent = {
      paths: ["src.md", "dst.md"],
      src: "src.md",
      dest: "dst.md",
      sourceRevision: revisionOf("src.md"),
      destRevision: null,
      destExpectedAbsent: true,
    };

    await crashAfter("copy", op("copyFile", { n: 5 }, intent), () =>
      fs.copyFileSync(abs("src.md"), abs("dst.md")),
    );
    await expect(recover()).resolves.toMatchObject({ finalized: 1 });
  });

  it("unlink, rmdir and rm: landed when the path is gone", async () => {
    fs.writeFileSync(abs("f.md"), "x");
    fs.mkdirSync(abs("empty"));
    fs.mkdirSync(abs("tree/sub"), { recursive: true });
    const removal = (rel) => ({
      paths: [rel],
      path: rel,
      expectedRevision: revisionOf(rel),
    });

    await crashAfter("unlink", op("unlink", { n: 6 }, removal("f.md")), () =>
      fs.rmSync(abs("f.md")),
    );
    await crashAfter("rmdir", op("rmdir", { n: 7 }, removal("empty")), () =>
      fs.rmdirSync(abs("empty")),
    );
    await crashAfter("rm", op("rm", { n: 8 }, removal("tree")), () => {});

    await expect(recover()).resolves.toMatchObject({
      finalized: 2,
      aborted: 1,
    });
    expect(recordOf("unlink").response).toEqual({ ok: true });
    expect(recordOf("rm").state).toBe("aborted");
  });

  it("mkdir: landed only when the directory did not exist before", async () => {
    await crashAfter(
      "mkdir",
      op("mkdir", { n: 9 }, { paths: ["dir"], path: "dir" }),
      () => fs.mkdirSync(abs("dir")),
    );
    await expect(recover()).resolves.toMatchObject({ finalized: 1 });
  });

  it("utimes: landed when the requested mtime is on disk", async () => {
    fs.writeFileSync(abs("t.md"), "x");
    const mtime = 1700000000000;
    const intent = {
      paths: ["t.md"],
      path: "t.md",
      mtime,
      expectedRevision: revisionOf("t.md"),
    };

    await crashAfter("utimes", op("utimes", { n: 10 }, intent), () =>
      fs.utimesSync(abs("t.md"), mtime / 1000, mtime / 1000),
    );
    await recover();
    expect(recordOf("utimes")).toMatchObject({
      state: "committed",
      response: { type: "file", mtime },
    });
  });

  it("aborts a prepared record whose precondition did not hold", async () => {
    fs.writeFileSync(abs("a.md"), "x");
    const request = writeRequest("a.md", "x", {
      expectedRevision: "v1:f:stale",
    });

    await crashAfter("stale", request, () => {});
    await expect(recover()).resolves.toMatchObject({ aborted: 1 });
  });

  it("skips a corrupt record without failing the pass", async () => {
    const file = _test.receiptPath(dataRoot, VAULT_ID, "corrupt");

    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "{not json");
    await expect(recover()).resolves.toMatchObject({ corrupt: 1 });
  });
});
