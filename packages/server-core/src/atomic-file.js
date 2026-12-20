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

module.exports = { atomicWriteFile, atomicAppendFile, atomicCopyFile };
