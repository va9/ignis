const { createRouter } = require("../async-router");
const fs = require("fs");
const path = require("path");
const { ZipArchive } = require("archiver");
const config = require("../config");
const {
  writeCoalescer,
  watcher,
  encodeContentDispositionFilename,
  resolveVaultPath,
  toVaultRel,
  sanitizeError,
  creationTime,
  revision: { revisionOfStat, statWithRevision, assertRevision, assertAbsent },
  atomicFile: { atomicWriteFile, atomicAppendFile, atomicCopyFile },
} = require("@ignis/server-core");
const {
  getPending,
  estimateSize,
  pendingBuffer,
  flushPending,
  flushPendingSubtree,
  supersedePending,
  supersedePendingSubtree,
} = writeCoalescer;
const bootstrapCache = require("../cache");
const { runIdempotentMutation } = require("../idempotency");
const { digestBytes } = require("../mutation-recovery");
const { moveToQuarantine } = require("../quarantine");

const router = createRouter();
const mutationTails = new Map();

function serializeMutation(vaultId, operation) {
  const previous = mutationTails.get(vaultId) || Promise.resolve();
  const result = previous.then(operation, operation);
  const tail = result.catch(() => {});

  mutationTails.set(vaultId, tail);
  tail.then(() => {
    if (mutationTails.get(vaultId) === tail) {
      mutationTails.delete(vaultId);
    }
  });

  return result;
}

function revisionStatus(error) {
  if (
    error.code === "ESTALE" ||
    error.code === "EEXIST" ||
    error.code === "EIDEMPOTENCYCONFLICT"
  ) {
    return 409;
  }

  if (
    error.code === "EREVISIONREQUIRED" ||
    error.code === "EIDEMPOTENCYREQUIRED"
  ) {
    return 428;
  }

  if (error.code === "EINVAL") {
    return 400;
  }

  if (error.code === "EACCES") {
    return 403;
  }

  if (error.code === "ENOENT") {
    return 404;
  }

  return 500;
}

function operationId(req) {
  return req.body?.operationId || req.query?.operationId;
}

// intent feeds the write-ahead journal: the paths the mutation touches and the preconditions
// recovery needs to decide, after a crash, whether the mutation landed.
function runMutation(req, operation, input, intent, mutate) {
  return serializeMutation(req._vaultId, () =>
    runIdempotentMutation({
      dataRoot: config.dataRoot,
      vaultId: req._vaultId,
      vaultRoot: config.getVaultPath(req._vaultId),
      operationId: operationId(req),
      operation,
      input,
      intent,
      mutate,
    }),
  );
}

function sendMutationResult(req, res, outcome) {
  if (outcome.acknowledge) {
    res.once("finish", outcome.acknowledge);
  }

  res.json(outcome.response);

  if (!outcome.replayed) {
    applyToTree(req, outcome.event);
  }
}

function codeError(message, code) {
  const error = new Error(message);

  error.code = code;
  return error;
}

// Deletes never remove data permanently: the entry moves to DATA_ROOT/quarantine.
async function quarantineEntry(req, resolved, rel, operation) {
  if (!rel) {
    throw codeError("The vault root cannot be deleted", "EACCES");
  }

  await moveToQuarantine({
    dataRoot: config.dataRoot,
    vaultRoot: req._vaultRoot,
    vaultId: req._vaultId,
    absPath: resolved,
    relPath: rel,
    operation,
  });
}

function sendMutationError(res, error) {
  const body = sanitizeError(error);

  if (error.code === "ESTALE") {
    body.expectedRevision = error.expectedRevision;
    body.actualRevision = error.actualRevision;
  }

  res.status(revisionStatus(error)).json(body);
}

function statPayload(stat, revision = revisionOfStat(stat)) {
  return {
    size: Number(stat.size),
    mtime: Number(stat.mtimeMs),
    ctime: creationTime(stat),
    revision,
  };
}

async function assertDestination(absPath, body) {
  if (body.destExpectedAbsent === true) {
    await assertAbsent(absPath);
    return;
  }

  await assertRevision(absPath, body.destRevision);
}

// Resolve the vault root for a request. Reads vault ID from query or body.
function getVaultRoot(req, res) {
  const vaultId = req.query.vault || req.body?.vault || config.defaultVaultId;
  const vaultPath = config.getVaultPath(vaultId);

  if (!vaultPath) {
    res
      .status(404)
      .json({ error: "Vault not found", code: "ENOVAULT", id: vaultId });
    return null;
  }

  req._vaultId = vaultId;
  return vaultPath;
}

function toRelative(vaultRoot, resolved) {
  return toVaultRel(path.relative(vaultRoot, resolved));
}

function isInTrash(p) {
  return p === ".trash" || p.startsWith(".trash/");
}

function isUntracked(p) {
  // .trash is always tracked.
  return watcher.isIgnoredPath(p) && !isInTrash(p);
}

function isApplicable(event) {
  return (
    !isUntracked(event.path) && !(event.toPath && isUntracked(event.toPath))
  );
}

// notify rename to or from untracked directory
async function renameEvent(
  fromPath,
  toPath,
  toResolved,
  movedStat,
  revision,
) {
  const fromUntracked = isUntracked(fromPath);
  const toUntracked = isUntracked(toPath);

  if (fromUntracked === toUntracked) {
    const stat = movedStat
      ? movedStat.isDirectory()
        ? { type: "directory", mtime: movedStat.mtimeMs, revision }
        : {
            type: "file",
            ...statPayload(movedStat, revision),
          }
      : null;

    return { type: "rename", path: fromPath, toPath, stat };
  }

  if (toUntracked) {
    return { type: "deleted", path: fromPath };
  }

  const stat = await fs.promises.stat(toResolved).catch(() => null);

  if (!stat) {
    return [];
  }

  return stat.isDirectory()
    ? { type: "folder-created", path: toPath }
    : { type: "created", path: toPath };
}

async function applyToTree(req, events) {
  if (!req._vaultId) {
    return;
  }

  const vaultId = req._vaultId;
  let batch = null;

  try {
    batch = [].concat(await events).filter(isApplicable);

    if (batch.length === 0) {
      return;
    }

    await bootstrapCache.applyMutation(vaultId, batch);
  } catch (e) {
    const paths = batch ? batch.map((event) => event.path).join(", ") : "";

    console.warn(
      `[bootstrap] route apply failed on vault ${vaultId}${paths ? ` for ${paths}` : ""}:`,
      e.message,
    );
  }
}

function guardPath(req, res, source = "query") {
  const vaultRoot = getVaultRoot(req, res);

  if (!vaultRoot) {
    return null;
  }

  const p = source === "body" ? req.body?.path : req.query.path;

  if (p === undefined || p === null) {
    res.status(400).json({ error: "Missing path parameter", code: "EINVAL" });
    return null;
  }

  if (typeof p !== "string") {
    res.status(400).json({ error: "Invalid path parameter", code: "EINVAL" });
    return null;
  }

  // Empty string = vault root, which is valid
  const resolved = resolveVaultPath(vaultRoot, p);

  if (!resolved) {
    res.status(403).json({ error: "Path traversal rejected", code: "EACCES" });
    return null;
  }

  req._vaultRoot = vaultRoot;
  return resolved;
}

// GET /api/fs/stat?path=...
router.get("/stat", async (req, res) => {
  const resolved = guardPath(req, res);

  if (!resolved) {
    return;
  }

  try {
    // If a coalesced write is pending, report its size instead of stale disk data
    const buffered = getPending(resolved);

    if (buffered) {
      const diskStat = await fs.promises.stat(resolved).catch(() => null);
      const size = estimateSize(buffered.data, buffered.encoding);

      res.json({
        type: "file",
        size,
        mtime: Date.now(),
        ctime: diskStat ? creationTime(diskStat) : Date.now(),
        revision: diskStat ? revisionOfStat(diskStat) : null,
      });

      return;
    }

    const stat = await fs.promises.stat(resolved);

    res.json({
      type: stat.isDirectory() ? "directory" : "file",
      size: stat.size,
      mtime: stat.mtimeMs,
      ctime: creationTime(stat),
      revision: revisionOfStat(stat),
    });
  } catch (e) {
    res.status(e.code === "ENOENT" ? 404 : 500).json(sanitizeError(e));
  }
});

// GET /api/fs/readFile?path=...&encoding=...
router.get("/readFile", async (req, res) => {
  const resolved = guardPath(req, res);

  if (!resolved) {
    return;
  }

  try {
    const stat = await fs.promises.stat(resolved);

    if (stat.isDirectory()) {
      return res.status(400).json({
        error: "EISDIR: illegal operation on a directory",
        code: "EISDIR",
      });
    }

    // Serve buffered content if a coalesced write is pending for this path
    const buffered = getPending(resolved);

    if (buffered) {
      const encoding = req.query.encoding;

      if (encoding === "utf8" || encoding === "utf-8") {
        res.type("text/plain").send(buffered.data);
      } else {
        res.type("application/octet-stream").send(buffered.data);
      }

      return;
    }

    const encoding = req.query.encoding;

    if (encoding === "utf8" || encoding === "utf-8") {
      const data = await fs.promises.readFile(resolved, "utf-8");

      res.type("text/plain").send(data);
    } else {
      const data = await fs.promises.readFile(resolved);

      res.type("application/octet-stream").send(data);
    }
  } catch (e) {
    res.status(e.code === "ENOENT" ? 404 : 500).json(sanitizeError(e));
  }
});

// POST /api/fs/writeFile { path, content, encoding?, base64?, expectedAbsent?, expectedRevision?, vault? }
router.post("/writeFile", async (req, res) => {
  const resolved = guardPath(req, res, "body");

  if (!resolved) {
    return;
  }

  const hasEncoding = req.body.encoding != null;

  if (
    typeof req.body.content !== "string" ||
    (hasEncoding && typeof req.body.encoding !== "string")
  ) {
    return res
      .status(400)
      .json({ error: "Invalid content parameter", code: "EINVAL" });
  }

  try {
    const encoding = req.body.encoding || "utf-8";
    let data = req.body.content;

    if (req.body.base64) {
      data = Buffer.from(req.body.content, "base64");
    }

    const expectedAbsent = req.body.expectedAbsent === true;
    const rel = toRelative(req._vaultRoot, resolved);
    const outcome = await runMutation(
      req,
      "writeFile",
      {
        path: rel,
        content: req.body.content,
        encoding,
        base64: req.body.base64 === true,
        expectedAbsent,
        expectedRevision: req.body.expectedRevision || null,
      },
      {
        paths: [rel],
        path: rel,
        expectedAbsent,
        expectedRevision: req.body.expectedRevision || null,
        ...digestBytes(data, encoding),
      },
      async () => {
        const result = await supersedePending(resolved, async () => {
        if (expectedAbsent) {
          await assertAbsent(resolved);
        } else {
          await assertRevision(resolved, req.body.expectedRevision);
        }

        await atomicWriteFile(resolved, data, encoding);

        const { stat, revision } = await statWithRevision(resolved);
        return statPayload(stat, revision);
        });

        return {
          // Revision-checked writes commit atomically before the response. They
          // cannot use the legacy delayed buffer because an idempotency receipt
          // must never claim that data reached disk before it actually did.
          response: { ok: true, ...result, buffered: false },
          event: {
            type: expectedAbsent ? "created" : "modified",
            path: rel,
            stat: result,
          },
        };
      },
    );

    sendMutationResult(req, res, outcome);
  } catch (e) {
    sendMutationError(res, e);
  }
});

// POST /api/fs/appendFile { path, content, base64?, expectedRevision, vault? }
router.post("/appendFile", async (req, res) => {
  const resolved = guardPath(req, res, "body");

  if (!resolved) {
    return;
  }

  if (typeof req.body.content !== "string") {
    return res
      .status(400)
      .json({ error: "Invalid content parameter", code: "EINVAL" });
  }

  try {
    const data = req.body.base64
      ? Buffer.from(req.body.content, "base64")
      : req.body.content;

    const rel = toRelative(req._vaultRoot, resolved);
    const outcome = await runMutation(
      req,
      "appendFile",
      {
        path: rel,
        content: req.body.content,
        base64: req.body.base64 === true,
        expectedRevision: req.body.expectedRevision || null,
      },
      {
        paths: [rel],
        path: rel,
        expectedRevision: req.body.expectedRevision || null,
        ...digestBytes(data, req.body.base64 ? "binary" : "utf-8"),
      },
      async () => {
        await assertRevision(resolved, req.body.expectedRevision);
        await flushPending(resolved);
        await atomicAppendFile(
          resolved,
          data,
          req.body.base64 ? "binary" : "utf-8",
        );

        const { stat, revision } = await statWithRevision(resolved);
        const result = statPayload(stat, revision);

        return {
          response: { ok: true, ...result },
          event: { type: "modified", path: rel, stat: result },
        };
      },
    );

    sendMutationResult(req, res, outcome);
  } catch (e) {
    sendMutationError(res, e);
  }
});

// POST /api/fs/mkdir { path, recursive?, vault? }
router.post("/mkdir", async (req, res) => {
  const resolved = guardPath(req, res, "body");

  if (!resolved) {
    return;
  }

  try {
    const rel = toRelative(req._vaultRoot, resolved);
    const outcome = await runMutation(
      req,
      "mkdir",
      { path: rel, recursive: req.body.recursive === true },
      { paths: [rel], path: rel },
      async () => {
        const result = await supersedePending(resolved, async () => {
        await fs.promises.mkdir(resolved, { recursive: !!req.body.recursive });
        const { stat, revision } = await statWithRevision(resolved);
        return { mtime: stat.mtimeMs, revision };
        });

        return {
          response: { ok: true, revision: result.revision },
          event: {
            type: "folder-created",
            path: rel,
            stat: { mtime: result.mtime, revision: result.revision },
          },
        };
      },
    );

    sendMutationResult(req, res, outcome);
  } catch (e) {
    res.status(500).json(sanitizeError(e));
  }
});

// POST /api/fs/rename { oldPath, newPath, vault? }
router.post("/rename", async (req, res) => {
  const vaultRoot = getVaultRoot(req, res);

  if (!vaultRoot) {
    return;
  }

  if (!req.body?.oldPath || !req.body?.newPath) {
    return res
      .status(400)
      .json({ error: "Missing oldPath or newPath", code: "EINVAL" });
  }

  if (
    typeof req.body.oldPath !== "string" ||
    typeof req.body.newPath !== "string"
  ) {
    return res
      .status(400)
      .json({ error: "Invalid oldPath or newPath", code: "EINVAL" });
  }

  const oldResolved = resolveVaultPath(vaultRoot, req.body.oldPath);
  const newResolved = resolveVaultPath(vaultRoot, req.body.newPath);

  if (!oldResolved || !newResolved) {
    return res.status(403).json({ error: "Invalid path", code: "EACCES" });
  }

  try {
    const oldRel = toRelative(vaultRoot, oldResolved);
    const newRel = toRelative(vaultRoot, newResolved);
    const outcome = await runMutation(
      req,
      "rename",
      {
        oldPath: oldRel,
        newPath: newRel,
        sourceRevision: req.body.sourceRevision || null,
        destRevision: req.body.destRevision || null,
        destExpectedAbsent: req.body.destExpectedAbsent === true,
      },
      {
        paths: [oldRel, newRel],
        from: oldRel,
        to: newRel,
        sourceRevision: req.body.sourceRevision || null,
        destRevision: req.body.destRevision || null,
        destExpectedAbsent: req.body.destExpectedAbsent === true,
      },
      async () => {
        await assertRevision(oldResolved, req.body.sourceRevision);
        await flushPendingSubtree(oldResolved);

        const result = await supersedePending(newResolved, async () => {
          if (oldResolved !== newResolved) {
            await assertDestination(newResolved, req.body);
          }

          await fs.promises.rename(oldResolved, newResolved);
          const { stat, revision } = await statWithRevision(newResolved);

          return { revision, stat };
        });

        return {
          response: { ok: true, revision: result.revision },
          event: await renameEvent(
            oldRel,
            newRel,
            newResolved,
            result.stat,
            result.revision,
          ),
        };
      },
    );

    sendMutationResult(req, res, outcome);
  } catch (e) {
    sendMutationError(res, e);
  }
});

// POST /api/fs/copyFile { src, dest, vault? }
router.post("/copyFile", async (req, res) => {
  const vaultRoot = getVaultRoot(req, res);

  if (!vaultRoot) {
    return;
  }

  if (!req.body?.src || !req.body?.dest) {
    return res
      .status(400)
      .json({ error: "Missing src or dest", code: "EINVAL" });
  }

  if (typeof req.body.src !== "string" || typeof req.body.dest !== "string") {
    return res
      .status(400)
      .json({ error: "Invalid src or dest", code: "EINVAL" });
  }

  const srcResolved = resolveVaultPath(vaultRoot, req.body.src);
  const destResolved = resolveVaultPath(vaultRoot, req.body.dest);

  if (!srcResolved || !destResolved) {
    return res.status(403).json({ error: "Invalid path", code: "EACCES" });
  }

  try {
    const srcRel = toRelative(vaultRoot, srcResolved);
    const destRel = toRelative(vaultRoot, destResolved);
    const outcome = await runMutation(
      req,
      "copyFile",
      {
        src: srcRel,
        dest: destRel,
        sourceRevision: req.body.sourceRevision || null,
        destRevision: req.body.destRevision || null,
        destExpectedAbsent: req.body.destExpectedAbsent === true,
      },
      {
        paths: [srcRel, destRel],
        src: srcRel,
        dest: destRel,
        sourceRevision: req.body.sourceRevision || null,
        destRevision: req.body.destRevision || null,
        destExpectedAbsent: req.body.destExpectedAbsent === true,
      },
      async () => {
        await assertRevision(srcResolved, req.body.sourceRevision);
        await flushPending(srcResolved);

        const result = await supersedePending(destResolved, async () => {
          await assertDestination(destResolved, req.body);
          await atomicCopyFile(srcResolved, destResolved);

          const { stat, revision } = await statWithRevision(destResolved);
          return statPayload(stat, revision);
        });

        return {
          response: { ok: true, ...result },
          event: { type: "modified", path: destRel, stat: result },
        };
      },
    );

    sendMutationResult(req, res, outcome);
  } catch (e) {
    sendMutationError(res, e);
  }
});

// DELETE /api/fs/unlink?path=...
router.delete("/unlink", async (req, res) => {
  const resolved = guardPath(req, res);

  if (!resolved) {
    return;
  }

  const rel = toRelative(req._vaultRoot, resolved);

  try {
    const outcome = await runMutation(
      req,
      "unlink",
      { path: rel, expectedRevision: req.query.expectedRevision || null },
      {
        paths: [rel],
        path: rel,
        expectedRevision: req.query.expectedRevision || null,
      },
      async () => {
        await supersedePending(resolved, async () => {
          await assertRevision(resolved, req.query.expectedRevision);

          if ((await fs.promises.lstat(resolved)).isDirectory()) {
            throw codeError("EISDIR: illegal operation on a directory, unlink", "EISDIR");
          }

          await quarantineEntry(req, resolved, rel, "unlink");
        });

        return {
          response: { ok: true },
          event: { type: "deleted", path: rel },
        };
      },
    );

    sendMutationResult(req, res, outcome);
  } catch (e) {
    sendMutationError(res, e);
  }
});

// DELETE /api/fs/rmdir?path=...
router.delete("/rmdir", async (req, res) => {
  const resolved = guardPath(req, res);

  if (!resolved) {
    return;
  }

  try {
    const rel = toRelative(req._vaultRoot, resolved);
    const outcome = await runMutation(
      req,
      "rmdir",
      { path: rel, expectedRevision: req.query.expectedRevision || null },
      {
        paths: [rel],
        path: rel,
        expectedRevision: req.query.expectedRevision || null,
      },
      async () => {
        await supersedePendingSubtree(resolved, async () => {
          await assertRevision(resolved, req.query.expectedRevision);

          if (!(await fs.promises.lstat(resolved)).isDirectory()) {
            throw codeError("ENOTDIR: not a directory, rmdir", "ENOTDIR");
          }

          if ((await fs.promises.readdir(resolved)).length > 0) {
            throw codeError("ENOTEMPTY: directory not empty, rmdir", "ENOTEMPTY");
          }

          await quarantineEntry(req, resolved, rel, "rmdir");
        });

        return {
          response: { ok: true },
          event: { type: "deleted", path: rel },
        };
      },
    );

    sendMutationResult(req, res, outcome);
  } catch (e) {
    sendMutationError(res, e);
  }
});

// DELETE /api/fs/rm?path=...&recursive=true
router.delete("/rm", async (req, res) => {
  const resolved = guardPath(req, res);

  if (!resolved) {
    return;
  }

  try {
    const recursive = req.query.recursive === "true";
    const rel = toRelative(req._vaultRoot, resolved);
    const outcome = await runMutation(
      req,
      "rm",
      {
        path: rel,
        recursive,
        expectedRevision: req.query.expectedRevision || null,
      },
      {
        paths: [rel],
        path: rel,
        expectedRevision: req.query.expectedRevision || null,
      },
      async () => {
        const remove = async () => {
          await assertRevision(resolved, req.query.expectedRevision);

          if (!recursive && (await fs.promises.lstat(resolved)).isDirectory()) {
            throw codeError("Path is a directory", "ERR_FS_EISDIR");
          }

          await quarantineEntry(req, resolved, rel, "rm");
        };

        if (recursive) {
          await supersedePendingSubtree(resolved, remove);
        } else {
          await supersedePending(resolved, remove);
        }

        return {
          response: { ok: true },
          event: { type: "deleted", path: rel },
        };
      },
    );

    sendMutationResult(req, res, outcome);
  } catch (e) {
    sendMutationError(res, e);
  }
});

router.get("/access", async (req, res) => {
  const resolved = guardPath(req, res);

  if (!resolved) {
    return;
  }

  try {
    await fs.promises.access(resolved);

    res.json({ ok: true });
  } catch (e) {
    res.status(e.code === "ENOENT" ? 404 : 500).json(sanitizeError(e));
  }
});

// POST /api/fs/utimes { path, atime, mtime, vault? }
router.post("/utimes", async (req, res) => {
  const resolved = guardPath(req, res, "body");

  if (!resolved) {
    return;
  }

  try {
    const rel = toRelative(req._vaultRoot, resolved);
    const outcome = await runMutation(
      req,
      "utimes",
      {
        path: rel,
        atime: req.body.atime,
        mtime: req.body.mtime,
        expectedRevision: req.body.expectedRevision || null,
      },
      {
        paths: [rel],
        path: rel,
        mtime: req.body.mtime,
        expectedRevision: req.body.expectedRevision || null,
      },
      async () => {
        if (!req.body.expectedRevision) {
          // Preserve the usual ENOENT response for a missing path. Existing
          // paths still require an explicit revision before mutation.
          await fs.promises.stat(resolved);
        }

        await assertRevision(resolved, req.body.expectedRevision);
        await flushPending(resolved);
        await fs.promises.utimes(
          resolved,
          req.body.atime / 1000,
          req.body.mtime / 1000,
        );

        const stat = await fs.promises.stat(resolved);

        if (stat.isDirectory()) {
          const revision = revisionOfStat(stat);

          return {
            response: { type: "directory", revision },
            event: {
              type: "folder-created",
              path: rel,
              stat: { mtime: stat.mtimeMs, revision },
            },
          };
        }

        const times = {
          size: stat.size,
          mtime: stat.mtimeMs,
          ctime: creationTime(stat),
          revision: revisionOfStat(stat),
        };

        return {
          response: { type: "file", ...times },
          event: { type: "modified", path: rel, stat: times },
        };
      },
    );

    sendMutationResult(req, res, outcome);
  } catch (e) {
    sendMutationError(res, e);
  }
});

// POST /api/fs/batch-read { paths, vault } - bulk read text file contents
// Used by the indexer pre-fetcher to avoid N round trips during startup.
router.post("/batch-read", async (req, res) => {
  const vaultRoot = getVaultRoot(req, res);

  if (!vaultRoot) {
    return;
  }

  const paths = Array.isArray(req.body?.paths) ? req.body.paths : [];

  // The indexer prefetcher (the only caller) batches at 50, so a much larger list is not legitimate.
  if (paths.length > 1000) {
    return res
      .status(400)
      .json({ error: "too many paths in batch-read", code: "EINVAL" });
  }

  if (paths.some((relPath) => typeof relPath !== "string")) {
    return res
      .status(400)
      .json({ error: "Invalid path in batch-read", code: "EINVAL" });
  }

  if (paths.length === 0) {
    return res.json({ files: {} });
  }

  const files = {};

  await Promise.all(
    paths.map(async (relPath) => {
      const resolved = resolveVaultPath(vaultRoot, relPath);

      if (!resolved) {
        return;
      }

      try {
        const buffered = getPending(resolved);

        if (buffered) {
          if (typeof buffered.data === "string") {
            files[relPath] = buffered.data;
          } else if (
            buffered.encoding === "utf8" ||
            buffered.encoding === "utf-8"
          ) {
            files[relPath] = buffered.data.toString("utf-8");
          }
          return;
        }

        const data = await fs.promises.readFile(resolved, "utf-8");
        files[relPath] = data;
      } catch {
        // Skip unreadable files silently. The client falls back to a
        // normal readFile when a path isn't in the response.
      }
    }),
  );

  res.json({ files });
});

// GET /api/fs/tree?vault=... returns the full recursive file tree with metadata
router.get("/tree", async (req, res) => {
  const vaultRoot = getVaultRoot(req, res);

  if (!vaultRoot) {
    return;
  }

  try {
    // grab the tree from the bootstrap cache.
    const entry = await bootstrapCache.getOrBuild(req._vaultId);

    if (!entry) {
      return res
        .status(404)
        .json({ error: "Vault not found", code: "ENOVAULT" });
    }

    res.setHeader("Cache-Control", "no-store");
    res.setHeader("ETag", entry.etag);

    if (req.headers["if-none-match"] === entry.etag) {
      return res.status(304).end();
    }

    res.json(entry.response.tree);
  } catch (e) {
    res.status(500).json(sanitizeError(e));
  }
});

// GET /api/fs/download?path=...&vault=...
router.get("/download", async (req, res) => {
  const resolved = guardPath(req, res);

  if (!resolved) {
    return;
  }

  try {
    const filename = path.basename(resolved);
    const buffered = getPending(resolved);

    if (buffered) {
      const body = pendingBuffer(buffered.data, buffered.encoding);

      res.setHeader(
        "Content-Disposition",
        encodeContentDispositionFilename(filename),
      );
      res.setHeader("Content-Type", "application/octet-stream");
      return res.send(body);
    }

    const stat = await fs.promises.stat(resolved);

    if (stat.isDirectory()) {
      return res
        .status(400)
        .json({ error: "Use /download-zip for directories", code: "EISDIR" });
    }

    res.setHeader(
      "Content-Disposition",
      encodeContentDispositionFilename(filename),
    );
    res.sendFile(resolved);
  } catch (e) {
    res.status(e.code === "ENOENT" ? 404 : 500).json(sanitizeError(e));
  }
});

// GET /api/fs/download-zip?path=...&vault=...
router.get("/download-zip", async (req, res) => {
  const resolved = guardPath(req, res);

  if (!resolved) {
    return;
  }

  try {
    const stat = await fs.promises.stat(resolved);

    if (!stat.isDirectory()) {
      return res
        .status(400)
        .json({ error: "Not a directory", code: "ENOTDIR" });
    }

    // Persist buffered writes under the directory so archiver reads current bytes from disk.
    await flushPendingSubtree(resolved);

    const folderName = path.basename(resolved);
    res.setHeader("Content-Type", "application/zip");
    res.setHeader(
      "Content-Disposition",
      encodeContentDispositionFilename(folderName + ".zip"),
    );

    const archive = new ZipArchive({ zlib: { level: 5 } });

    archive.on("error", (err) => {
      res.status(500).end();
    });

    archive.pipe(res);
    // Skip symlinked entries so the zip cannot carry a link that escapes the vault on extraction.
    archive.directory(resolved, folderName, (entry) =>
      entry.stats && entry.stats.isSymbolicLink() ? false : entry,
    );
    archive.finalize();
  } catch (e) {
    res.status(e.code === "ENOENT" ? 404 : 500).json(sanitizeError(e));
  }
});

module.exports = router;
