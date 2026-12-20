const fs = require("fs");

function valueOf(value) {
  return String(value ?? 0);
}

function revisionOfStat(stat) {
  if (!stat) {
    return null;
  }

  const kind = stat.isDirectory() ? "d" : "f";
  return [
    "v1",
    kind,
    valueOf(stat.dev),
    valueOf(stat.ino),
    valueOf(stat.size),
    valueOf(stat.mtimeMs),
    valueOf(stat.ctimeMs),
  ].join(":");
}

async function statWithRevision(absPath) {
  const stat = await fs.promises.stat(absPath);

  return { stat, revision: revisionOfStat(stat) };
}

function staleRevisionError(expected, actual) {
  const error = new Error("File changed since this client last read it");

  error.code = "ESTALE";
  error.expectedRevision = expected ?? null;
  error.actualRevision = actual ?? null;

  return error;
}

function revisionRequiredError() {
  const error = new Error("A file revision is required for this operation");

  error.code = "EREVISIONREQUIRED";

  return error;
}

async function assertRevision(absPath, expectedRevision) {
  if (!expectedRevision) {
    throw revisionRequiredError();
  }

  let actual;

  try {
    actual = (await statWithRevision(absPath)).revision;
  } catch (error) {
    if (error.code === "ENOENT") {
      throw staleRevisionError(expectedRevision, null);
    }

    throw error;
  }

  if (actual !== expectedRevision) {
    throw staleRevisionError(expectedRevision, actual);
  }

  return actual;
}

async function assertAbsent(absPath) {
  try {
    const actual = (await statWithRevision(absPath)).revision;
    throw staleRevisionError(null, actual);
  } catch (error) {
    if (error.code === "ENOENT") {
      return;
    }

    throw error;
  }
}

module.exports = {
  revisionOfStat,
  statWithRevision,
  assertRevision,
  assertAbsent,
  staleRevisionError,
  revisionRequiredError,
};
