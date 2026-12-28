import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const notices = [];

vi.mock("obsidian", () => ({
  Notice: class {
    constructor(message, timeout) {
      this.message = message;
      this.timeout = timeout;
      this.hidden = false;
      notices.push(this);
    }

    hide() {
      this.hidden = true;
    }
  },
}));

vi.mock("../file-actions.js", () => ({ writeToClipboard: vi.fn() }));

const { initRecoveryNotice } = await import("./recovery-notice.js");

// Minimal DOM: enough for createDocumentFragment, createElement and button clicks.
function fakeElement(tag) {
  const listeners = new Map();

  return {
    tag,
    children: [],
    textContent: "",
    className: "",
    appendChild(child) {
      this.children.push(child);
      return child;
    },
    addEventListener(type, fn) {
      listeners.set(type, fn);
    },
    click(event) {
      return listeners.get("click")?.(event);
    },
  };
}

function buttons(notice) {
  const actions = notice.message.children.find(
    (c) => c.className === "ignis-write-failure-actions",
  );

  return Object.fromEntries(actions.children.map((b) => [b.textContent, b]));
}

function fakeRecovery(entries = []) {
  const store = new Map(entries.map((e) => [e.id, e]));
  let onCapture = null;

  return {
    store,
    capture(entry) {
      store.set(entry.id, entry);
      onCapture?.(entry);
    },
    ready: vi.fn(async () => {}),
    list: () => Array.from(store.values()),
    get: (id) => store.get(id) || null,
    discard: vi.fn((id) => store.delete(id)),
    saveConflictCopy: vi.fn(async (id) => {
      store.delete(id);
      return { path: "Note (conflict 2026-12-28 1712).md" };
    }),
    onCapture: (fn) => {
      onCapture = fn;
      return () => {
        onCapture = null;
      };
    },
  };
}

const entry = {
  id: "e1",
  path: "Folder/Note.md",
  text: "my stale edit",
};

beforeEach(() => {
  notices.length = 0;
  globalThis.document = {
    createDocumentFragment: () => fakeElement("#fragment"),
    createElement: (tag) => fakeElement(tag),
  };
});

afterEach(() => {
  delete globalThis.document;
});

describe("recovery notice", () => {
  it("shows a persistent notice with every action when text is captured", () => {
    const recovery = fakeRecovery();

    initRecoveryNotice({ recovery });
    recovery.capture(entry);

    expect(notices).toHaveLength(1);
    expect(notices[0].timeout).toBe(0);
    expect(notices[0].message.children[0].textContent).toContain(
      "Folder/Note.md",
    );
    expect(Object.keys(buttons(notices[0]))).toEqual([
      "Copy",
      "Download",
      "Save conflict copy",
      "Reload",
      "Discard",
    ]);
  });

  it("Copy writes the buffered text to the clipboard", async () => {
    const recovery = fakeRecovery();
    const copy = vi.fn(async () => true);

    initRecoveryNotice({ recovery, copy });
    recovery.capture(entry);
    await buttons(notices[0]).Copy.click();

    expect(copy).toHaveBeenCalledWith("my stale edit");
    expect(recovery.store.has("e1")).toBe(true);
  });

  it("Download saves the buffered text under the note's file name", () => {
    const recovery = fakeRecovery();
    const download = vi.fn();

    initRecoveryNotice({ recovery, download });
    recovery.capture(entry);
    buttons(notices[0]).Download.click();

    expect(download).toHaveBeenCalledWith("my stale edit", "Note.md");
    expect(recovery.store.has("e1")).toBe(true);
  });

  it("Save conflict copy creates the sibling and closes the notice", async () => {
    const recovery = fakeRecovery();

    initRecoveryNotice({ recovery });
    recovery.capture(entry);
    await buttons(notices[0])["Save conflict copy"].click();

    expect(recovery.saveConflictCopy).toHaveBeenCalledWith("e1");
    expect(notices[0].hidden).toBe(true);
    expect(notices.at(-1).message).toContain("conflict 2026-12-28 1712");
  });

  it("keeps the notice open when the conflict copy fails", async () => {
    const recovery = fakeRecovery();

    recovery.saveConflictCopy.mockRejectedValueOnce(new Error("offline"));
    initRecoveryNotice({ recovery });
    recovery.capture(entry);
    await buttons(notices[0])["Save conflict copy"].click();

    expect(notices[0].hidden).toBe(false);
    expect(recovery.store.has("e1")).toBe(true);
    expect(notices.at(-1).message).toContain("offline");
  });

  it("Discard removes the buffered text and closes the notice", () => {
    const recovery = fakeRecovery();

    initRecoveryNotice({ recovery });
    recovery.capture(entry);
    buttons(notices[0]).Discard.click();

    expect(recovery.discard).toHaveBeenCalledWith("e1");
    expect(notices[0].hidden).toBe(true);
  });

  it("offers text kept from an earlier session after load", async () => {
    const recovery = fakeRecovery([entry]);

    initRecoveryNotice({ recovery });
    await vi.waitFor(() => expect(notices).toHaveLength(1));

    expect(recovery.ready).toHaveBeenCalled();
  });

  it("says the note changed on the server for a conflict", () => {
    const recovery = fakeRecovery();
    initRecoveryNotice({ recovery });

    recovery.capture({ ...entry, code: "ESTALE" });

    expect(notices[0].message.children[0].textContent).toContain(
      "changed on the server",
    );
  });

  it("names the error for a write that failed without a conflict", () => {
    const recovery = fakeRecovery();
    initRecoveryNotice({ recovery });

    recovery.capture({ ...entry, code: "ENOSPC" });

    const text = notices[0].message.children[0].textContent;
    expect(text).toContain("could not be saved (ENOSPC)");
    expect(text).not.toContain("changed on the server");
  });

  it("closes the notice when its entry is removed elsewhere", () => {
    const recovery = fakeRecovery();
    let changed = null;
    recovery.onChange = (fn) => {
      changed = fn;
      return () => {};
    };
    initRecoveryNotice({ recovery });

    recovery.capture({ ...entry, code: "EROFS" });
    recovery.store.delete(entry.id);
    changed();

    expect(notices[0].hidden).toBe(true);
  });

  it("keeps the notice open after Copy and Download so the other actions stay reachable", async () => {
    const recovery = fakeRecovery();
    const download = vi.fn();
    initRecoveryNotice({ recovery, download, copy: vi.fn(async () => true) });

    recovery.capture({ ...entry, code: "ESTALE" });
    const notice = notices[0];
    const actions = buttons(notice);

    for (const label of ["Copy", "Download"]) {
      const event = { stopPropagation: vi.fn() };
      await actions[label].click(event);

      // Obsidian closes a notice when a click bubbles up to it.
      expect(event.stopPropagation).toHaveBeenCalled();
    }

    expect(notice.hidden).toBe(false);
    expect(download).toHaveBeenCalledTimes(1);
  });

  it("hides open notices on unload", () => {
    const recovery = fakeRecovery();
    const dispose = initRecoveryNotice({ recovery });

    recovery.capture(entry);
    dispose();

    expect(notices[0].hidden).toBe(true);
  });
});
