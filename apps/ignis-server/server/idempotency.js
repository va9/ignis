const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { atomicFile: { atomicWriteFile } } = require("@ignis/server-core");

const RECEIPT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_RECEIPTS_PER_VAULT = 10000;
const CLEANUP_INTERVAL_MS = 60 * 60 * 1000;
const lastCleanup = new Map();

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

function receiptDir(dataRoot, vaultId) {
  return path.join(dataRoot, "mutation-receipts", digest(String(vaultId)));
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

async function runIdempotentMutation({
  dataRoot,
  vaultId,
  operationId,
  operation,
  input,
  mutate,
}) {
  validateOperationId(operationId);

  const file = receiptPath(dataRoot, vaultId, operationId);
  const requestFingerprint = fingerprint(operation, input);
  const receipt = await readReceipt(file);

  if (receipt) {
    if (receipt.fingerprint !== requestFingerprint) {
      throw mutationError(
        "Operation ID was already used for a different mutation",
        "EIDEMPOTENCYCONFLICT",
      );
    }

    return { replayed: true, response: receipt.response };
  }

  const result = await mutate();
  const response = result.response;
  const stored = {
    version: 1,
    operation,
    fingerprint: requestFingerprint,
    response,
    completedAt: new Date().toISOString(),
  };

  await atomicWriteFile(file, JSON.stringify(stored), "utf-8");
  await cleanupReceipts(path.dirname(file));

  return { ...result, replayed: false, response };
}

module.exports = {
  runIdempotentMutation,
  validateOperationId,
  _test: { fingerprint, receiptPath, cleanupReceipts, lastCleanup },
};
