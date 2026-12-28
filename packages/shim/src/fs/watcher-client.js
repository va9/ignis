// Bridges WebSocket file events to the fs shim's metadata/content caches and fs.watch listeners.
// The WebSocket itself is owned by ws-client.js; this module is a consumer.

import {
  isEchoOfSentOp,
  isRecentSentOp,
  markedSince,
  sentOpCount,
} from "./echo-guard.js";
import {
  forgetConfirmedRevision,
  hasUnconfirmedWrite,
} from "./write-coalescer.js";
import { isPathInSubtree, normalize } from "../util/path.js";

const RESYNC_DEBOUNCE_MS = 1000;
const MAX_FOLLOW_UP_RESYNCS = 8;
// Follow-ups back off so a tab that keeps writing does not fetch the full tree every second.
const MAX_FOLLOW_UP_DELAY_MS = 30000;
const METADATA_CHANNEL = "metadata";

function parentDir(path) {
  const lastSlash = path.lastIndexOf("/");

  return lastSlash < 0 ? "" : path.slice(0, lastSlash);
}

export function createWatcherClient(
  metadataCache,
  contentCache,
  fsWatch,
  wsClient,
  transport,
) {
  function hasLocalChange(path) {
    return isRecentSentOp(path) || hasUnconfirmedWrite(path);
  }

  function isOwnWatcherEvent(path, stat) {
    return isEchoOfSentOp(path, stat) || hasUnconfirmedWrite(path);
  }

  function deleteSubtreeExceptUnconfirmed(dir) {
    const norm = normalize(dir);
    const subtree = metadataCache
      .keys()
      .filter((key) => key === norm || key.startsWith(norm + "/"));
    const kept = new Set();

    for (const key of subtree) {
      if (!hasUnconfirmedWrite(key)) {
        continue;
      }

      // keep full parent dir structure
      for (let p = key; p !== norm; p = parentDir(p)) {
        kept.add(p);
      }

      kept.add(norm);
    }

    const removed = subtree.filter((key) => !kept.has(key));

    for (const key of removed) {
      metadataCache.delete(key);
    }

    return removed;
  }

  function handleCreated(msg, isOwnChange = hasLocalChange) {
    const { path, stat } = msg;

    if (!path || isOwnChange(path, stat)) {
      return false;
    }

    if (stat) {
      forgetConfirmedRevision(path);
      metadataCache.set(path, {
        type: "file",
        size: stat.size,
        mtime: stat.mtime,
        ctime: stat.ctime,
        revision: stat.revision,
      });
    }

    contentCache.invalidate(path);
    fsWatch._dispatch("created", path);

    return true;
  }

  function handleFolderCreated(msg) {
    const { path, stat } = msg;

    if (!path || hasLocalChange(path)) {
      return false;
    }

    forgetConfirmedRevision(path);
    metadataCache.set(path, {
      type: "directory",
      revision: stat?.revision,
    });
    fsWatch._dispatch("folder-created", path);

    return true;
  }

  function handleModified(msg, isOwnChange = hasLocalChange) {
    const { path, stat } = msg;

    if (!path || isOwnChange(path, stat)) {
      return false;
    }

    if (stat) {
      forgetConfirmedRevision(path);
      metadataCache.set(path, {
        type: "file",
        size: stat.size,
        mtime: stat.mtime,
        ctime: stat.ctime,
        revision: stat.revision,
      });
    }

    contentCache.invalidate(path);
    fsWatch._dispatch("modified", path);

    return true;
  }

  function handleDeleted(msg) {
    const { path } = msg;

    if (!path) {
      return false;
    }

    if (hasLocalChange(path)) {
      // A delete that races a local write to a path this browser still lists (a stale tab
      // saving as it wakes) is skipped now and must be fetched again once the write settles;
      // otherwise the deleted or renamed-away path stays in the tree for good.
      if (metadataCache.has(path)) {
        deleteSkipped();
      }

      return false;
    }

    if (!metadataCache.has(path)) {
      return false;
    }

    const meta = metadataCache.get(path);
    let removed;

    if (meta && meta.type === "directory") {
      removed = deleteSubtreeExceptUnconfirmed(path);
    } else {
      forgetConfirmedRevision(path);
      metadataCache.delete(path);
      removed = [path];
    }

    for (const key of removed) {
      forgetConfirmedRevision(key);
      contentCache.invalidate(key);
      fsWatch._dispatch("deleted", key);
    }

    return true;
  }

  let appliedEvents = 0;

  function fromSocket(handler) {
    return (msg) => {
      if (handler(msg)) {
        appliedEvents++;
      }
    };
  }

  wsClient.subscribe(
    "created",
    fromSocket((msg) => handleCreated(msg, isOwnWatcherEvent)),
  );
  wsClient.subscribe("folder-created", fromSocket(handleFolderCreated));
  wsClient.subscribe(
    "modified",
    fromSocket((msg) => handleModified(msg, isOwnWatcherEvent)),
  );
  wsClient.subscribe("deleted", fromSocket(handleDeleted));

  let treeEtag = null;
  // True while the cache may be missing a server delete (partial reconcile or a skipped delete
  // event). The next resync then fetches the full tree, and an announcement cannot hide it.
  let treeIncomplete = false;
  let skippedDuringReconcile = false;
  let reconciling = false;
  let resyncTimer = null;
  let followUpResyncs = 0;

  function deleteSkipped() {
    if (reconciling) {
      skippedDuringReconcile = true;
      return;
    }

    treeIncomplete = true;
    followUpResyncs = 0;
    scheduleResync();
  }

  function setTreeEtag(etag) {
    treeEtag = etag;
  }

  // Diffs a full server tree against the cache; each delta goes through the file watcher event handlers.
  function reconcile(tree, pruneMissing = true, markedDuringFetch = []) {
    const fresh = new Set(Object.keys(tree).map(normalize));
    let skippedEntry = false;

    for (const [path, meta] of Object.entries(tree)) {
      const underMarkedPath = markedDuringFetch.some((marked) =>
        isPathInSubtree(path, marked),
      );

      if (underMarkedPath) {
        skippedEntry = true;
        continue;
      }

      const existing = metadataCache.get(path);

      if (!existing) {
        if (meta.type === "directory") {
          handleFolderCreated({ path, stat: meta });
        } else {
          handleCreated({
            path,
            stat: {
              size: meta.size,
              mtime: meta.mtime,
              ctime: meta.ctime,
              revision: meta.revision,
            },
          });
        }
      } else if (
        meta.type === "file" &&
        (existing.revision !== meta.revision ||
          existing.mtime !== meta.mtime ||
          existing.size !== meta.size)
      ) {
        handleModified({
          path,
          stat: {
            size: meta.size,
            mtime: meta.mtime,
            ctime: meta.ctime,
            revision: meta.revision,
          },
        });
      }
    }

    if (!pruneMissing) {
      return skippedEntry;
    }

    // A cache key absent from the fresh tree was deleted while disconnected.
    // The empty root key is preserved because the tree never lists it.
    for (const key of metadataCache.keys()) {
      if (key === "" || fresh.has(key)) {
        continue;
      }

      handleDeleted({ path: key });
    }

    return skippedEntry;
  }

  async function resync() {
    const appliedBefore = appliedEvents;
    const sentOpsBefore = sentOpCount();
    let result;

    try {
      result = await transport.fetchTree(treeIncomplete ? null : treeEtag);
    } catch (e) {
      console.warn("[shim:fs] tree resync failed:", e);

      if (treeIncomplete) {
        scheduleFollowUp();
      }

      return;
    }

    if (result.notModified) {
      return;
    }

    const cacheUnchanged =
      appliedEvents === appliedBefore && sentOpCount() === sentOpsBefore;
    skippedDuringReconcile = false;
    reconciling = true;
    let skippedEntry;

    try {
      skippedEntry = reconcile(
        result.tree,
        cacheUnchanged,
        markedSince(sentOpsBefore),
      );
    } finally {
      reconciling = false;
    }

    // Only update etag on complete reconcile. A reconcile that skipped its delete pass is
    // incomplete too: adopting the etag would make every later resync a 304, so a path deleted
    // or renamed away while this browser was offline would stay in the cache for good.
    treeIncomplete = skippedEntry || !cacheUnchanged || skippedDuringReconcile;

    if (!treeIncomplete) {
      treeEtag = result.etag;
      followUpResyncs = 0;
      return;
    }

    scheduleFollowUp();
  }

  function scheduleFollowUp() {
    if (followUpResyncs >= MAX_FOLLOW_UP_RESYNCS) {
      return;
    }

    followUpResyncs += 1;
    scheduleResync(
      Math.min(
        RESYNC_DEBOUNCE_MS * 2 ** (followUpResyncs - 1),
        MAX_FOLLOW_UP_DELAY_MS,
      ),
    );
  }

  // Coalesce a burst of opens into a single resync once the socket settles.

  function scheduleResync(delay = RESYNC_DEBOUNCE_MS) {
    if (resyncTimer) {
      clearTimeout(resyncTimer);
    }

    resyncTimer = setTimeout(() => {
      resyncTimer = null;
      resync();
    }, delay);
  }

  wsClient.onOpen(() => scheduleResync());

  const metadataChannel = wsClient.channel(METADATA_CHANNEL);

  metadataChannel.subscribe("revision", (msg) => {
    if (treeIncomplete) {
      followUpResyncs = 0;
      scheduleResync();
      return;
    }

    treeEtag = msg.etag;
  });

  metadataChannel.subscribe("replaced", () => {
    if (resyncTimer) {
      clearTimeout(resyncTimer); // drop the resync queued by the socket's open event
      resyncTimer = null;
    }

    resync();
  });

  function connect(vaultId) {
    wsClient.connect(vaultId);
  }

  function disconnect() {
    wsClient.disconnect();
  }

  return {
    connect,
    disconnect,
    setTreeEtag,
  };
}
