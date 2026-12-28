// Write-ahead mutation journal and idempotency receipts.
//
// One record per (vault, operation ID) under DATA_ROOT/mutation-receipts. Each record moves
// through these states, and every transition is an fsynced atomic replace:
//
//   prepared   written before the mutation: request fingerprint, intended paths, preconditions,
//              and the state of each path before the mutation.
//   committed  written after the mutation: resulting revisions and the response. From here on
//              the record is a durable receipt and a retry replays the stored response.
//   responded  written after the response was handed to the socket. Informational.
//   aborted    the mutation did not land. A retry with the same operation ID runs again.
//
// A prepared record that is still prepared when it is read again belongs to an interrupted
// mutation (process crash, failed journal write). Recovery inspects the affected paths
// (mutation-recovery.js) and either finalizes the receipt or marks the record aborted.

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const {
  atomicFile: { atomicWriteFile, removeStaleTempFiles },
  resolveVaultPath,
} = require("@ignis/server-core");
const { inspect, describePaths, revisionsOf } = require("./mutation-recovery");

const RECEIPT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_RECEIPTS_PER_VAULT = 10000;
const CLEANUP_INTERVAL_MS = 60 * 60 * 1000;
const JOURNAL_VERSION = 2;
const JOURNAL_DIR = "mutation-receipts";
const TEMP_PREFIX = ".ignis-tmp-";
const lastCleanup = new Map();

let recoveryReady = Promise.resolve();

function mutationError(message, code) {
  const error = new Error(message);

  error.code = code;
  return error;
}

function validateOperationId(operationId) {
  if (!operationId) {
    throw mutationError(
      "An operation ID is required for this mutation",
      "EIDEMPOTENCYREQUIRED",
    );
  }

  if (
    typeof operationId !== "string" ||
    operationId.length > 128 ||
    !/^[A-Za-z0-9._:-]+$/.test(operationId)
  ) {
    throw mutationError("Invalid operation ID", "EINVAL");
  }
}

function digest(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function fingerprint(operation, input) {
  return digest(JSON.stringify([operation, input]));
}

function journalRoot(dataRoot) {
  return path.join(dataRoot, JOURNAL_DIR);
}

function receiptDir(dataRoot, vaultId) {
  return path.join(journalRoot(dataRoot), digest(String(vaultId)));
}

function receiptPath(dataRoot, vaultId, operationId) {
  return path.join(receiptDir(dataRoot, vaultId), `${digest(operationId)}.json`);
}

async function readReceipt(file) {
  let text;

  try {
    text = await fs.promises.readFile(file, "utf-8");
  } catch (error) {
    if (error.code === "ENOENT") {
      return null;
    }

    throw error;
  }

  try {
    return JSON.parse(text);
  } catch {
    throw mutationError("Mutation receipt is corrupt", "ERECEIPTCORRUPT");
  }
}

function writeRecord(file, record) {
  return atomicWriteFile(file, JSON.stringify(record), "utf-8");
}

// Version 1 receipts have no state; they were written only after a successful mutation.
function isFinal(record) {
  return (
    !record.state ||
    record.state === "committed" ||
    record.state === "responded"
  );
}

async function recoverRecord(file, record, vaultRoot) {
  let result = { landed: false, reason: "not-landed" };

  if (!vaultRoot) {
    result.reason = "vault-unavailable";
  } else {
    try {
      result = await inspect(record, vaultRoot);
      result.reason = result.landed ? undefined : "not-landed";
    } catch (error) {
      // Ambiguous: a retry runs again under the normal revision checks, which is data-safe.
      result = { landed: false, reason: `inspect-failed:${error.code || "EUNKNOWN"}` };
    }
  }

  const now = new Date().toISOString();
  const next = result.landed
    ? {
        ...record,
        state: "committed",
        after: result.after,
        response: result.response,
        recovered: true,
        committedAt: now,
      }
    : { ...record, state: "aborted", reason: result.reason, abortedAt: now };

  await writeRecord(file, next);
  return next;
}

async function cleanupReceipts(dir, now = Date.now()) {
  const previous = lastCleanup.get(dir) || 0;

  if (now - previous < CLEANUP_INTERVAL_MS) {
    return;
  }

  lastCleanup.set(dir, now);
  let entries;

  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") {
      return;
    }

    throw error;
  }

  const receipts = [];

  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) {
      continue;
    }

    const file = path.join(dir, entry.name);
    const stat = await fs.promises.stat(file).catch(() => null);

    if (!stat) {
      continue;
    }

    if (now - stat.mtimeMs > RECEIPT_TTL_MS) {
      await fs.promises.unlink(file).catch(() => {});
      continue;
    }

    receipts.push({ file, mtimeMs: stat.mtimeMs });
  }

  if (receipts.length <= MAX_RECEIPTS_PER_VAULT) {
    return;
  }

  receipts.sort((a, b) => b.mtimeMs - a.mtimeMs);

  await Promise.all(
    receipts
      .slice(MAX_RECEIPTS_PER_VAULT)
      .map(({ file }) => fs.promises.unlink(file).catch(() => {})),
  );
}

// Best effort: the committed record already replays correctly. Skip when the journal directory
// is gone (cleanup or test teardown) so this late write never recreates it.
async function markResponded(file, committed) {
  try {
    await fs.promises.access(path.dirname(file));
    await writeRecord(file, {
      ...committed,
      state: "responded",
      respondedAt: new Date().toISOString(),
    });
  } catch {
    // ignored
  }
}

// intent: { paths: [vault-relative paths], ...operation-specific preconditions }. Without an
// intent (or vaultRoot) the journal still records the request, but an interrupted mutation is
// always recovered as aborted.
async function runIdempotentMutation({
  dataRoot,
  vaultId,
  vaultRoot,
  operationId,
  operation,
  input,
  intent,
  mutate,
}) {
  validateOperationId(operationId);
  await recoveryReady;

  const file = receiptPath(dataRoot, vaultId, operationId);
  const requestFingerprint = fingerprint(operation, input);
  let record = await readReceipt(file);

  // An aborted record means nothing landed, so the operation ID is free to run again.
  if (record && record.state !== "aborted") {
    if (record.fingerprint !== requestFingerprint) {
      throw mutationError(
        "Operation ID was already used for a different mutation",
        "EIDEMPOTENCYCONFLICT",
      );
    }

    // Mutations are serialized per vault, so a prepared record seen here is never in flight.
    if (record.state === "prepared") {
      record = await recoverRecord(file, record, vaultRoot);
    }

    if (isFinal(record)) {
      return record.recovered === true
        ? { replayed: true, recovered: true, response: record.response }
        : { replayed: true, response: record.response };
    }
  }

  const journaled = !!(intent && vaultRoot);
  const prepared = {
    version: JOURNAL_VERSION,
    state: "prepared",
    operation,
    vaultId: String(vaultId),
    fingerprint: requestFingerprint,
    intent: journaled ? intent : null,
    before: journaled ? await describePaths(vaultRoot, intent.paths) : null,
    preparedAt: new Date().toISOString(),
  };

  await writeRecord(file, prepared);

  let result;

  try {
    result = await mutate();
  } catch (error) {
    // Usually a refused precondition (aborted). If the mutation landed before the failure, the
    // receipt is finalized so a retry returns success. If this write fails too, the record
    // stays prepared and the next read or startup recovers it.
    await recoverRecord(file, prepared, journaled ? vaultRoot : null).catch(
      () => {},
    );
    throw error;
  }

  const response = result.response;
  const committed = {
    ...prepared,
    state: "committed",
    after: journaled ? await revisionsOf(vaultRoot, intent.paths) : null,
    response,
    committedAt: new Date().toISOString(),
  };

  await writeRecord(file, committed);
  await cleanupReceipts(path.dirname(file));

  return {
    ...result,
    replayed: false,
    response,
    acknowledge: () => markResponded(file, committed),
  };
}

// A crash inside atomic replacement leaves a sibling temp file (.ignis-tmp-<name>-...) next to
// each target path. The startup pass runs before any mutation, so no writer owns them.
function removeVaultTempFiles(record, vaultRoot) {
  let removed = 0;

  for (const rel of record.intent?.paths || []) {
    const abs = resolveVaultPath(vaultRoot, rel);

    if (!abs) {
      continue;
    }

    try {
      removed += removeStaleTempFiles(abs);
    } catch (error) {
      console.warn(
        `[journal] Could not remove temp files for an interrupted mutation: ${error.code || error.message}`,
      );
    }
  }

  return removed;
}

// Startup pass: finalize or abort every interrupted mutation, and drop temp files left by a
// crash during a journal write or during the vault file's atomic replacement.
// getVaultPath(vaultId) maps a record to its vault directory.
async function recoverJournal({ dataRoot, getVaultPath }) {
  const stats = {
    prepared: 0,
    finalized: 0,
    aborted: 0,
    corrupt: 0,
    temps: 0,
    vaultTemps: 0,
  };
  const root = journalRoot(dataRoot);
  let vaultDirs;

  try {
    vaultDirs = await fs.promises.readdir(root, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") {
      return stats;
    }

    throw error;
  }

  for (const vaultDir of vaultDirs) {
    if (!vaultDir.isDirectory()) {
      continue;
    }

    const dir = path.join(root, vaultDir.name);
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });

    for (const entry of entries) {
      const file = path.join(dir, entry.name);

      if (!entry.isFile()) {
        continue;
      }

      if (entry.name.startsWith(TEMP_PREFIX)) {
        await fs.promises.unlink(file).catch(() => {});
        stats.temps += 1;
        continue;
      }

      if (!entry.name.endsWith(".json")) {
        continue;
      }

      let record;

      try {
        record = await readReceipt(file);
      } catch {
        stats.corrupt += 1;
        continue;
      }

      if (!record || record.state !== "prepared") {
        continue;
      }

      stats.prepared += 1;

      const vaultRoot = record.vaultId ? getVaultPath(record.vaultId) : null;
      const next = await recoverRecord(file, record, vaultRoot);

      stats[next.state === "committed" ? "finalized" : "aborted"] += 1;

      if (vaultRoot) {
        stats.vaultTemps += removeVaultTempFiles(record, vaultRoot);
      }
    }
  }

  return stats;
}

// Mutations wait for the startup recovery pass so they never race it.
function setRecoveryPromise(promise) {
  recoveryReady = Promise.resolve(promise).catch(() => {});
}

module.exports = {
  runIdempotentMutation,
  recoverJournal,
  setRecoveryPromise,
  validateOperationId,
  _test: { fingerprint, receiptPath, readReceipt, cleanupReceipts, lastCleanup },
};
