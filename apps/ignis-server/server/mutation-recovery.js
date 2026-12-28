// Inspects the vault after an interrupted mutation and decides whether the mutation landed.
//
// The write-ahead journal records, before each mutation, the intended paths, the request
// preconditions, and the state of each path at that moment. After a crash, these handlers compare
// that "before" snapshot with the current disk state. A mutation counts as landed only when its
// preconditions held at prepare time and the disk now shows its exact effect. Anything ambiguous
// counts as not landed: the retry then runs again under the normal revision checks, which is safe.

const crypto = require("crypto");
const fs = require("fs");
const {
  resolveVaultPath,
  creationTime,
  revision: { revisionOfStat },
} = require("@ignis/server-core");

function statPayload(stat, revision = revisionOfStat(stat)) {
  return {
    size: Number(stat.size),
    mtime: Number(stat.mtimeMs),
    ctime: creationTime(stat),
    revision,
  };
}

function sha256(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

// Digest of the bytes a write or append puts on disk. Mirrors atomic-file.js: a string written
// with the "binary" marker is written as UTF-8 by FileHandle.writeFile.
function digestBytes(data, encoding = "utf-8") {
  try {
    const bytes =
      typeof data === "string"
        ? Buffer.from(data, encoding === "binary" ? "utf8" : encoding)
        : data;

    return { sha256: sha256(bytes), length: bytes.length };
  } catch {
    return { sha256: null, length: null };
  }
}

function resolveOrThrow(vaultRoot, rel) {
  const abs = resolveVaultPath(vaultRoot, rel);

  if (!abs) {
    const error = new Error("Journal path is outside the vault");

    error.code = "EACCES";
    throw error;
  }

  return abs;
}

async function statAt(vaultRoot, rel) {
  const abs = resolveOrThrow(vaultRoot, rel);

  try {
    return { abs, stat: await fs.promises.stat(abs) };
  } catch (error) {
    if (error.code === "ENOENT") {
      return { abs, stat: null };
    }

    throw error;
  }
}

function describeStat(stat) {
  if (!stat) {
    return null;
  }

  return {
    kind: stat.isDirectory() ? "d" : "f",
    revision: revisionOfStat(stat),
    size: Number(stat.size),
    dev: String(stat.dev),
    ino: String(stat.ino),
  };
}

async function describePaths(vaultRoot, paths = []) {
  const out = {};

  for (const rel of paths) {
    out[rel] = describeStat((await statAt(vaultRoot, rel)).stat);
  }

  return out;
}

async function revisionsOf(vaultRoot, paths = []) {
  const out = {};

  for (const rel of paths) {
    const { stat } = await statAt(vaultRoot, rel);

    out[rel] = stat ? revisionOfStat(stat) : null;
  }

  return out;
}

async function hashFile(abs, start = 0) {
  const hash = crypto.createHash("sha256");

  await new Promise((resolve, reject) => {
    fs.createReadStream(abs, { start })
      .on("data", (chunk) => hash.update(chunk))
      .on("error", reject)
      .on("end", resolve);
  });

  return hash.digest("hex");
}

function matches(before, expectedRevision) {
  return !!expectedRevision && !!before && before.revision === expectedRevision;
}

function destinationHeld(intent, before) {
  return intent.destExpectedAbsent
    ? before === null
    : matches(before, intent.destRevision);
}

function changed(stat, before) {
  return revisionOfStat(stat) !== (before ? before.revision : null);
}

const NOT_LANDED = null;

// Each handler returns the response the original request would have produced, or null.
const handlers = {
  async writeFile(record, root) {
    const { intent } = record;
    const before = record.before[intent.path];
    const preconditionHeld = intent.expectedAbsent
      ? before === null
      : matches(before, intent.expectedRevision);

    if (!preconditionHeld || !intent.sha256) {
      return NOT_LANDED;
    }

    const { abs, stat } = await statAt(root, intent.path);

    if (!stat || stat.isDirectory() || !changed(stat, before)) {
      return NOT_LANDED;
    }

    if ((await hashFile(abs)) !== intent.sha256) {
      return NOT_LANDED;
    }

    return { ok: true, ...statPayload(stat), buffered: false };
  },

  async appendFile(record, root) {
    const { intent } = record;
    const before = record.before[intent.path];

    if (!matches(before, intent.expectedRevision) || !intent.sha256) {
      return NOT_LANDED;
    }

    const { abs, stat } = await statAt(root, intent.path);

    if (
      !stat ||
      stat.isDirectory() ||
      !changed(stat, before) ||
      Number(stat.size) !== before.size + intent.length
    ) {
      return NOT_LANDED;
    }

    if ((await hashFile(abs, before.size)) !== intent.sha256) {
      return NOT_LANDED;
    }

    return { ok: true, ...statPayload(stat) };
  },

  async mkdir(record, root) {
    const { intent } = record;

    if (record.before[intent.path] !== null) {
      return NOT_LANDED;
    }

    const { stat } = await statAt(root, intent.path);

    if (!stat || !stat.isDirectory()) {
      return NOT_LANDED;
    }

    return { ok: true, revision: revisionOfStat(stat) };
  },

  async rename(record, root) {
    const { intent } = record;
    const source = record.before[intent.from];

    if (
      intent.from === intent.to ||
      !matches(source, intent.sourceRevision) ||
      !destinationHeld(intent, record.before[intent.to])
    ) {
      return NOT_LANDED;
    }

    const from = await statAt(root, intent.from);
    const to = await statAt(root, intent.to);

    if (
      from.stat ||
      !to.stat ||
      String(to.stat.dev) !== source.dev ||
      String(to.stat.ino) !== source.ino
    ) {
      return NOT_LANDED;
    }

    return { ok: true, revision: revisionOfStat(to.stat) };
  },

  async copyFile(record, root) {
    const { intent } = record;
    const source = record.before[intent.src];
    const destBefore = record.before[intent.dest];

    if (
      !matches(source, intent.sourceRevision) ||
      !destinationHeld(intent, destBefore)
    ) {
      return NOT_LANDED;
    }

    const src = await statAt(root, intent.src);
    const dest = await statAt(root, intent.dest);

    if (
      !src.stat ||
      !dest.stat ||
      dest.stat.isDirectory() ||
      revisionOfStat(src.stat) !== source.revision ||
      !changed(dest.stat, destBefore)
    ) {
      return NOT_LANDED;
    }

    if ((await hashFile(src.abs)) !== (await hashFile(dest.abs))) {
      return NOT_LANDED;
    }

    return { ok: true, ...statPayload(dest.stat) };
  },

  async unlink(record, root) {
    return removed(record, root);
  },

  async rmdir(record, root) {
    return removed(record, root);
  },

  async rm(record, root) {
    return removed(record, root);
  },

  async utimes(record, root) {
    const { intent } = record;
    const before = record.before[intent.path];

    if (!matches(before, intent.expectedRevision)) {
      return NOT_LANDED;
    }

    const { stat } = await statAt(root, intent.path);

    if (
      !stat ||
      !changed(stat, before) ||
      typeof intent.mtime !== "number" ||
      Math.abs(stat.mtimeMs - intent.mtime) >= 1
    ) {
      return NOT_LANDED;
    }

    if (stat.isDirectory()) {
      return { type: "directory", revision: revisionOfStat(stat) };
    }

    return {
      type: "file",
      size: stat.size,
      mtime: stat.mtimeMs,
      ctime: creationTime(stat),
      revision: revisionOfStat(stat),
    };
  },
};

async function removed(record, root) {
  const { intent } = record;

  if (!matches(record.before[intent.path], intent.expectedRevision)) {
    return NOT_LANDED;
  }

  const { stat } = await statAt(root, intent.path);

  return stat ? NOT_LANDED : { ok: true };
}

// Returns { landed: true, response, after } or { landed: false }.
async function inspect(record, vaultRoot) {
  const handler = handlers[record.operation];

  if (!handler || !vaultRoot || !record.intent || !record.before) {
    return { landed: false };
  }

  const response = await handler(record, vaultRoot);

  if (!response) {
    return { landed: false };
  }

  return {
    landed: true,
    response,
    after: await revisionsOf(vaultRoot, record.intent.paths),
  };
}

module.exports = {
  digestBytes,
  describePaths,
  revisionsOf,
  inspect,
  statPayload,
  _test: { handlers, hashFile },
};
