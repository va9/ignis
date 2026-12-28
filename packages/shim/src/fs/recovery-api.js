// Recovery actions for refused writes. The buffer keeps the text; this module turns an entry
// into a new sibling note through the revision-checked create path (expectedAbsent).
// It never writes the original path, so the server note stays unchanged.

import { confirmSentOp, forgetSentOp, markSentOp } from "./echo-guard.js";
import { createMutationId } from "./mutation-id.js";
import { conflictCopyPath, isConflictCode } from "./recovery-buffer.js";
import { utf8ByteLength } from "../util/utf8.js";

const MAX_NAME_ATTEMPTS = 20;

export function createRecoveryApi({
  buffer,
  transport,
  metadataCache,
  contentCache,
  fsWatch,
  currentVaultId = () => "",
  now = () => new Date(),
}) {
  // Write one candidate path with a create-only precondition. EEXIST means try the next name.
  async function createOnce(path, text) {
    markSentOp(path, { replyHasStat: true });

    let result;

    try {
      result = await transport.writeFile(path, text, "utf-8", {
        expectedAbsent: true,
        operationId: createMutationId(),
      });
    } catch (error) {
      forgetSentOp(path);
      throw error;
    }

    confirmSentOp(path, result);
    metadataCache.set(path, {
      type: "file",
      size: result?.size ?? utf8ByteLength(text),
      mtime: result?.mtime ?? Date.now(),
      ctime: result?.ctime ?? result?.mtime ?? Date.now(),
      revision: result?.revision,
    });
    contentCache.set(path, text);
    fsWatch?._dispatch("created", path);

    return result;
  }

  async function saveConflictCopy(id) {
    const entry = buffer.get(id);

    if (!entry) {
      const error = new Error("Recovered text not found");
      error.code = "ENOENT";
      throw error;
    }

    const stampDate = now();

    for (let n = 1; n <= MAX_NAME_ATTEMPTS; n++) {
      const candidate = conflictCopyPath(entry.path, stampDate, n);

      if (candidate === entry.path || metadataCache.has(candidate)) {
        continue;
      }

      try {
        await createOnce(candidate, entry.text);
      } catch (error) {
        if (error?.code === "EEXIST") {
          continue;
        }

        throw error;
      }

      buffer.remove(id);

      return { path: candidate };
    }

    const error = new Error("No free conflict-copy name");
    error.code = "EEXIST";
    throw error;
  }

  // Wired to write-durability's give-up hook. Every give-up is kept, not only conflicts: after
  // ENOSPC, EROFS, EACCES or exhausted retries the open editor is the only other copy, and a
  // reload would lose it.
  function captureRejected(path, data, encoding, error) {
    return buffer.capture({
      vaultId: currentVaultId(),
      path,
      data,
      encoding,
      error,
    });
  }

  // A later write of the same path landed (Retry worked, or the user saved again), so text
  // kept after a non-conflict failure is on the server now. Conflict entries stay: their text
  // never reached the note.
  function onWriteSucceeded(path) {
    for (const entry of buffer.list(currentVaultId())) {
      if (entry.path === path && !isConflictCode(entry.code)) {
        buffer.remove(entry.id);
      }
    }
  }

  return {
    captureRejected,
    onWriteSucceeded,
    saveConflictCopy,
    ready: () => buffer.ready(),
    list: () => buffer.list(currentVaultId()),
    get: (id) => buffer.get(id),
    discard: (id) => buffer.remove(id),
    onCapture: (fn) => buffer.onCapture(fn),
    onChange: (fn) => buffer.onChange(fn),
  };
}
