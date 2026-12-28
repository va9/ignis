// Deletion quarantine. Every delete that used to remove data permanently (fs unlink, rmdir, rm,
// vault remove, legacy plugin migration) moves the target here instead:
//
//   DATA_ROOT/quarantine/<UTC timestamp>-<random>/manifest.json
//   DATA_ROOT/quarantine/<UTC timestamp>-<random>/files/<vault-relative path>
//
// The quarantine root must be outside the vault. Nothing here purges entries; restoring or
// purging is an operator task on the host.

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const {
  atomicFile: { atomicWriteFile },
} = require("@ignis/server-core");

const QUARANTINE_DIR = "quarantine";

function quarantineError(message, code = "EQUARANTINE") {
  const error = new Error(message);

  error.code = code;
  return error;
}

function quarantineRoot(dataRoot) {
  return path.join(dataRoot, QUARANTINE_DIR);
}

function realOrResolved(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function isWithin(child, base) {
  if (child === base) {
    return true;
  }

  const prefix = base.endsWith(path.sep) ? base : base + path.sep;
  return child.startsWith(prefix);
}

function assertOutsideVault(root, vaultRoot) {
  const quarantine = realOrResolved(root);
  const vault = realOrResolved(vaultRoot);

  if (isWithin(quarantine, vault) || isWithin(vault, quarantine)) {
    throw quarantineError(
      "The quarantine folder must be outside the vault; move DATA_ROOT out of VAULT_ROOT",
    );
  }
}

function stamp(now) {
  return new Date(now).toISOString().replace(/[:.]/g, "-");
}

async function syncDirectory(dir) {
  let handle;

  try {
    handle = await fs.promises.open(dir, "r");
    await handle.sync();
  } catch (error) {
    if (!["EINVAL", "EISDIR", "EPERM", "ENOTSUP"].includes(error.code)) {
      throw error;
    }
  } finally {
    await handle?.close().catch(() => {});
  }
}

// rel path -> size for every non-directory entry, symlinks not followed.
async function inventory(root) {
  const out = new Map();
  const stat = await fs.promises.lstat(root);

  if (!stat.isDirectory()) {
    out.set("", stat.isSymbolicLink() ? "link" : Number(stat.size));
    return out;
  }

  async function walk(dir, prefix) {
    for (const entry of await fs.promises.readdir(dir, {
      withFileTypes: true,
    })) {
      const abs = path.join(dir, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;

      if (entry.isDirectory()) {
        out.set(`${rel}/`, "dir");
        await walk(abs, rel);
      } else if (entry.isSymbolicLink()) {
        out.set(rel, "link");
      } else {
        out.set(rel, Number((await fs.promises.lstat(abs)).size));
      }
    }
  }

  await walk(root, "");
  return out;
}

function sameInventory(a, b) {
  if (a.size !== b.size) {
    return false;
  }

  for (const [key, value] of a) {
    if (b.get(key) !== value) {
      return false;
    }
  }

  return true;
}

// Cross-device fallback (vault and DATA_ROOT on different mounts): copy, verify, then remove the
// source. The source is removed only after the copy matches it entry for entry.
async function copyThenRemove(source, target) {
  await fs.promises.cp(source, target, {
    recursive: true,
    errorOnExist: true,
    force: false,
    preserveTimestamps: true,
    verbatimSymlinks: true,
  });

  if (!sameInventory(await inventory(source), await inventory(target))) {
    throw quarantineError(
      "Quarantine copy does not match the source; nothing was removed",
    );
  }

  await fs.promises.rm(source, { recursive: true });
}

async function moveToQuarantine({
  dataRoot,
  vaultRoot,
  vaultId,
  absPath,
  relPath,
  operation,
  now = Date.now(),
}) {
  const root = quarantineRoot(dataRoot);

  await fs.promises.mkdir(root, { recursive: true, mode: 0o700 });
  assertOutsideVault(root, vaultRoot);

  const id = `${stamp(now)}-${crypto.randomBytes(4).toString("hex")}`;
  const entryDir = path.join(root, id);
  const name = relPath || String(vaultId);
  const target = path.join(entryDir, "files", ...name.split("/"));

  if (!isWithin(path.resolve(target), path.resolve(entryDir, "files"))) {
    throw quarantineError("Invalid quarantine path", "EINVAL");
  }

  await fs.promises.mkdir(path.dirname(target), {
    recursive: true,
    mode: 0o700,
  });

  const manifest = {
    version: 1,
    id,
    vaultId: String(vaultId),
    path: relPath,
    operation,
    quarantinedAt: new Date(now).toISOString(),
  };
  const manifestFile = path.join(entryDir, "manifest.json");

  await atomicWriteFile(
    manifestFile,
    JSON.stringify({ ...manifest, state: "moving" }),
    "utf-8",
  );

  try {
    await fs.promises.rename(absPath, target);
  } catch (error) {
    if (error.code !== "EXDEV") {
      throw error;
    }

    await copyThenRemove(absPath, target);
  }

  await syncDirectory(path.dirname(absPath));
  await syncDirectory(path.dirname(target));
  await atomicWriteFile(
    manifestFile,
    JSON.stringify({ ...manifest, state: "quarantined" }),
    "utf-8",
  );

  console.log(
    `[quarantine] ${operation} moved a ${relPath ? "vault entry" : "vault"} of "${vaultId}" to quarantine ${id}`,
  );

  return { id, target };
}

module.exports = {
  moveToQuarantine,
  quarantineRoot,
  _test: { copyThenRemove, inventory, assertOutsideVault },
};
