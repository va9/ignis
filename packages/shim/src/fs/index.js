import { MetadataCache } from "./metadata-cache.js";
import { ContentCache } from "./content-cache.js";
import { transport } from "./transport.js";
import { createFsPromises } from "./promises.js";
import { createFsSync } from "./sync.js";
import { createFsWatch } from "./watch.js";
import { createWatcherClient } from "./watcher-client.js";
import { createFdOps } from "./fd.js";
import { createFsCallbacks } from "./callback.js";
import { realpath, realpathSync } from "./realpath.js";
import { constants } from "./constants.js";
import {
  registerReadTransform,
  removeReadTransform,
  resolvePath,
} from "./transforms.js";
import { hasUnconfirmedWrite } from "./write-coalescer.js";
import {
  hasFailedWrite,
  setRejectedWriteHandler,
  setWriteSucceededHandler,
} from "./write-durability.js";
import { createRecoveryBuffer } from "./recovery-buffer.js";
import { createRecoveryApi } from "./recovery-api.js";
import { wsClient } from "../ws-client.js";

const metadataCache = new MetadataCache();
const contentCache = new ContentCache();
const fsWatch = createFsWatch(transport);

contentCache.retainWhile(
  (path) => hasUnconfirmedWrite(path) || hasFailedWrite(path),
);
contentCache.refuseFillWhile(hasUnconfirmedWrite);

const fsPromises = createFsPromises(metadataCache, contentCache, transport, {
  // The rejected stale create changed no server bytes, but the active Obsidian
  // editor still holds its empty local buffer. Announce the authoritative
  // server copy after the caches are repaired so Obsidian reloads it.
  onCreationCollision(path) {
    fsWatch._dispatch("modified", path);
  },
});
const fsSync = createFsSync(metadataCache, contentCache, transport);
const watcherClient = createWatcherClient(
  metadataCache,
  contentCache,
  fsWatch,
  wsClient,
  transport,
);
const fdOps = createFdOps(metadataCache, contentCache, transport);
const fsCallbacks = createFsCallbacks(fsPromises);

// Refused text survives in a browser-local buffer; the server note is never touched.
const recovery = createRecoveryApi({
  buffer: createRecoveryBuffer(),
  transport,
  metadataCache,
  contentCache,
  fsWatch,
  currentVaultId: () =>
    (typeof window !== "undefined" && window.__currentVaultId) || "",
});

setRejectedWriteHandler(recovery.captureRejected);
setWriteSucceededHandler(recovery.onWriteSucceeded);

export const fsShim = {
  promises: fsPromises,

  ...fsCallbacks,

  existsSync: fsSync.existsSync,
  readFileSync: fsSync.readFileSync,
  writeFileSync: fsSync.writeFileSync,
  unlinkSync: fsSync.unlinkSync,
  accessSync: fsSync.accessSync,
  statSync: fsSync.statSync,
  readdirSync: fsSync.readdirSync,
  lstatSync: fsSync.lstatSync,
  mkdirSync: fsSync.mkdirSync,
  rmdirSync: fsSync.rmdirSync,
  rmSync: fsSync.rmSync,
  renameSync: fsSync.renameSync,
  copyFileSync: fsSync.copyFileSync,
  appendFileSync: fsSync.appendFileSync,
  utimesSync: fsSync.utimesSync,
  lutimesSync: fsSync.lutimesSync,
  chmodSync: fsSync.chmodSync,

  realpath,
  realpathSync,

  open: fdOps.open,
  openSync: fdOps.openSync,
  read: fdOps.read,
  readSync: fdOps.readSync,
  close: fdOps.close,
  closeSync: fdOps.closeSync,
  fstat: fdOps.fstat,
  fstatSync: fdOps.fstatSync,
  futimes: fdOps.futimes,
  futimesSync: fdOps.futimesSync,

  watch: fsWatch.watch,
  constants,

  invalidate(path) {
    contentCache.invalidate(resolvePath(path));
  },

  _recovery: recovery,
  _metadataCache: metadataCache,
  _contentCache: contentCache,
  _watcherClient: watcherClient,
  _registerReadTransform: registerReadTransform,
  _removeReadTransform: removeReadTransform,
};
