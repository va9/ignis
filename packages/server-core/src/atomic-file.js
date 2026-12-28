const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

function tempPathFor(absPath) {
  return path.join(
    path.dirname(absPath),
    `.ignis-tmp-${path.basename(absPath)}-${process.pid}-${crypto.randomUUID()}`,
  );
}

async function syncDirectory(dir) {
  let handle;

  try {
    handle = await fs.promises.open(dir, "r");
    await handle.sync();
  } catch (error) {
    if (![
      "EINVAL",
      "EISDIR",
      "EPERM",
      "ENOTSUP",
    ].includes(error.code)) {
      throw error;
    }
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function replaceFromTemp(absPath, populate) {
  const dir = path.dirname(absPath);
  const temp = tempPathFor(absPath);
  let handle;

  await fs.promises.mkdir(dir, { recursive: true });

  try {
    handle = await fs.promises.open(temp, "wx", 0o600);
    await populate(handle, temp);
    await handle.sync();
    await handle.close();
    handle = null;
    await fs.promises.rename(temp, absPath);
    await syncDirectory(dir);
  } catch (error) {
    await handle?.close().catch(() => {});
    await fs.promises.unlink(temp).catch(() => {});
    throw error;
  }
}

async function atomicWriteFile(absPath, data, encoding) {
  const existing = await fs.promises.stat(absPath).catch(() => null);

  await replaceFromTemp(absPath, async (handle) => {
    await handle.writeFile(
      data,
      encoding === "binary" ? undefined : { encoding },
    );

    if (existing) {
      await handle.chmod(existing.mode);
    }
  });
}

async function atomicAppendFile(absPath, data, encoding = "utf-8") {
  const existing = await fs.promises.stat(absPath);

  await replaceFromTemp(absPath, async (handle) => {
    const source = await fs.promises.open(absPath, "r");

    try {
      await copyHandle(source, handle);
    } finally {
      await source.close().catch(() => {});
    }

    await handle.writeFile(
      data,
      encoding === "binary" ? undefined : { encoding },
    );
    await handle.chmod(existing.mode);
  });
}

async function atomicCopyFile(src, dest) {
  const sourceStat = await fs.promises.stat(src);

  await replaceFromTemp(dest, async (handle) => {
    const source = await fs.promises.open(src, "r");

    try {
      await copyHandle(source, handle);
    } finally {
      await source.close().catch(() => {});
    }

    await handle.chmod(sourceStat.mode);
  });
}

async function copyHandle(source, destination) {
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  let position = 0;

  while (true) {
    const { bytesRead } = await source.read(buffer, 0, buffer.length, position);

    if (bytesRead === 0) {
      return;
    }

    await destination.write(buffer, 0, bytesRead, null);
    position += bytesRead;
  }
}

function syncDirectorySync(dir) {
  let fd;

  try {
    fd = fs.openSync(dir, "r");
    fs.fsyncSync(fd);
  } catch (error) {
    if (!["EINVAL", "EISDIR", "EPERM", "ENOTSUP"].includes(error.code)) {
      throw error;
    }
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

// Synchronous same-directory replace for small state files: write a temp file, fsync, rename, fsync the directory.
// A crash at any point leaves either the old file or the new one, never a partial file.
function atomicWriteFileSync(absPath, data, { mode = 0o600 } = {}) {
  const dir = path.dirname(absPath);
  const temp = tempPathFor(absPath);
  const bytes = Buffer.isBuffer(data) ? data : Buffer.from(String(data), "utf-8");
  let fd;

  fs.mkdirSync(dir, { recursive: true });

  try {
    fd = fs.openSync(temp, "wx", mode);

    for (let offset = 0; offset < bytes.length; ) {
      offset += fs.writeSync(fd, bytes, offset, bytes.length - offset);
    }

    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(temp, absPath);
  } catch (error) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }

    try {
      fs.unlinkSync(temp);
    } catch {}

    throw error;
  }

  syncDirectorySync(dir);
}

// Temp files left by a crash before rename; safe to delete once no writer is running.
function removeStaleTempFiles(absPath) {
  const dir = path.dirname(absPath);
  const prefix = `.ignis-tmp-${path.basename(absPath)}-`;
  let removed = 0;

  for (const name of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    if (name.startsWith(prefix)) {
      fs.rmSync(path.join(dir, name), { force: true });
      removed += 1;
    }
  }

  return removed;
}

module.exports = {
  atomicWriteFile,
  atomicAppendFile,
  atomicCopyFile,
  atomicWriteFileSync,
  removeStaleTempFiles,
};
