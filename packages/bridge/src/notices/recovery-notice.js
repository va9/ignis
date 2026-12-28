import { Notice } from "obsidian";
import { writeToClipboard } from "../file-actions.js";

// Shows one persistent Notice per refused write. The server note stays unchanged;
// the user's text lives in the shim's recovery buffer until they act on it.

const CONFLICT_CODES = new Set([
  "ESTALE",
  "EEXIST",
  "EIDEMPOTENCYCONFLICT",
  "ECONFLICT",
]);

function baseName(path) {
  const slash = path.lastIndexOf("/");

  return slash < 0 ? path : path.slice(slash + 1);
}

export function downloadText(text, fileName) {
  const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");

  a.href = url;
  a.download = fileName;
  a.style.display = "none";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// Obsidian hides a Notice on any click inside it. The recovery notice must stay open after
// Copy or Download so the other actions remain reachable, so its buttons stop the click here;
// the actions that finish the recovery close the notice themselves.
function button(label, onClick) {
  const el = document.createElement("button");

  el.textContent = label;
  el.addEventListener("click", (event) => {
    event?.stopPropagation?.();

    return onClick(event);
  });

  return el;
}

export function initRecoveryNotice({
  recovery = window.__ignis?.recovery,
  copy = writeToClipboard,
  download = downloadText,
  reload = () => window.location.reload(),
} = {}) {
  if (!recovery) {
    return () => {};
  }

  const notices = new Map(); // entry id -> Notice

  function close(id) {
    const notice = notices.get(id);

    if (notice) {
      notice.hide();
      notices.delete(id);
    }
  }

  function show(entry) {
    if (!entry || notices.has(entry.id)) {
      return;
    }

    // A newer capture for the same path replaces the older notice.
    for (const [id] of notices) {
      if (!recovery.get(id)) {
        close(id);
      }
    }

    const frag = document.createDocumentFragment();
    const text = document.createElement("div");

    text.textContent = CONFLICT_CODES.has(entry.code || "ECONFLICT")
      ? `Ignis: "${entry.path}" changed on the server, so your edit was not saved. ` +
        "The server copy is unchanged. Your text is kept in this browser."
      : `Ignis: "${entry.path}" could not be saved (${entry.code}). ` +
        "The server copy is unchanged. Your text is kept in this browser.";
    frag.appendChild(text);

    const actions = document.createElement("div");
    actions.className = "ignis-write-failure-actions";

    actions.appendChild(
      button("Copy", async () => {
        const current = recovery.get(entry.id);

        if (!current) {
          return;
        }

        const ok = await copy(current.text);
        new Notice(ok ? "Text copied" : "Copy failed; use Download");
      }),
    );

    actions.appendChild(
      button("Download", () => {
        const current = recovery.get(entry.id);

        if (current) {
          download(current.text, baseName(current.path));
        }
      }),
    );

    actions.appendChild(
      button("Save conflict copy", async () => {
        try {
          const { path } = await recovery.saveConflictCopy(entry.id);

          close(entry.id);
          new Notice(`Saved your text as "${path}"`);
        } catch (e) {
          new Notice(`Could not save a conflict copy: ${e.message}`);
        }
      }),
    );

    actions.appendChild(button("Reload", () => reload()));

    actions.appendChild(
      button("Discard", () => {
        recovery.discard(entry.id);
        close(entry.id);
      }),
    );

    frag.appendChild(actions);

    // Timeout 0 keeps the notice until the user acts.
    notices.set(entry.id, new Notice(frag, 0));
  }

  const unsubCapture = recovery.onCapture(show);

  // An entry removed elsewhere (a later save of the same note landed) closes its notice.
  const unsubChange =
    recovery.onChange?.(() => {
      for (const id of Array.from(notices.keys())) {
        if (!recovery.get(id)) {
          close(id);
        }
      }
    }) || (() => {});

  // Text kept from an earlier session (for example, before a reload) is offered again.
  Promise.resolve(recovery.ready())
    .then(() => {
      for (const entry of recovery.list()) {
        show(entry);
      }
    })
    .catch(() => {});

  return () => {
    unsubCapture();
    unsubChange();

    for (const id of Array.from(notices.keys())) {
      close(id);
    }
  };
}
