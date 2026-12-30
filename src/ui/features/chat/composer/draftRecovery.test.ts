// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { ComposerDraft } from "./ComposerDraft";
import { forgetDraft, protectDraft, useDraftRecovery } from "./draftRecovery";

describe("desktop renderer draft recovery", () => {
  const original = window.lensElectron;
  const draftUnsafe = vi.fn();
  const cleanups: Array<() => void> = [];
  const protect = (draft: ComposerDraft, identity: string | null) => {
    const stop = protectDraft(draft, identity);
    if (stop) cleanups.push(stop);
    return stop;
  };
  beforeEach(() => {
    window.lensElectron = { draftUnsafe } as unknown as Window["lensElectron"];
    draftUnsafe.mockReset();
  });
  afterEach(() => {
    while (cleanups.length) cleanups.pop()?.();
    window.lensElectron = original;
    vi.restoreAllMocks();
    window.sessionStorage.clear();
  });

  it("restores only text to the same chat after loss of the renderer", () => {
    const original = new ComposerDraft();
    const stop = protect(original, "viewer/session");
    original.setText("unsubmitted draft");
    stop?.();
    original.dispose();
    const other = new ComposerDraft();
    protect(other, "other/session");
    expect(other.getSnapshot().text).toBe("");
    const fresh = new ComposerDraft();
    protect(fresh, "viewer/session");
    expect(fresh.getSnapshot()).toMatchObject({ text: "unsubmitted draft", submitting: false, held: false });
    expect(fresh.attemptId).toBeNull();
    expect(draftUnsafe).not.toHaveBeenCalled();
    fresh.setText("");
    expect(window.sessionStorage.length).toBe(0);
  });

  it("moves the old tab checkpoint into the shared editor once, then honours a clear after undock", async () => {
    const draft = new ComposerDraft();
    localStorage.clear();
    sessionStorage.setItem("lens:draft:v1:viewer/tab/session", "previous words");
    const rail = renderHook(() => useDraftRecovery(draft, "viewer/session", "viewer/rail/session"));
    const pane = renderHook(() => useDraftRecovery(draft, "viewer/session", "viewer/tab/session"));
    await act(async () => {});
    expect(draft.getSnapshot().text).toBe("previous words");
    expect(sessionStorage.getItem("lens:draft:v1:viewer/tab/session")).toBeNull();
    expect(sessionStorage.getItem("lens:draft:v1:viewer/session")).toBe("previous words");
    rail.unmount();
    draft.setText("");
    pane.unmount();
    expect(localStorage.length).toBe(0);
    const reopened = new ComposerDraft();
    sessionStorage.setItem("lens:draft:v1:viewer/other/session", "older");
    const again = renderHook(() => useDraftRecovery(reopened, "viewer/session", "viewer/tab/session"));
    await act(async () => {});
    expect(reopened.getSnapshot().text).toBe("");
    reopened.setText("newer");
    const other = renderHook(() => useDraftRecovery(reopened, "viewer/session", "viewer/other/session"));
    expect(reopened.getSnapshot().text).toBe("newer");
    other.unmount();
    again.unmount();
  });

  it("keeps a newer in-memory edit and removes the copy on a move even after release", () => {
    window.localStorage.clear();
    const draft = new ComposerDraft();
    draft.setText("newer");
    window.sessionStorage.setItem("lens:draft:v1:chat", "older");
    const stop = protect(draft, "chat");
    expect(draft.getSnapshot().text).toBe("newer");
    forgetDraft("chat");
    stop?.();
    expect(window.sessionStorage.length).toBe(0);
    expect(window.localStorage.length).toBe(0);
  });

  it("suppresses recovery for unsaved text, attachments and in-flight sends", () => {
    const draft = new ComposerDraft();
    const stop = protect(draft, null);
    draft.setText("unbound");
    expect(draftUnsafe).toHaveBeenLastCalledWith(draft.id, true);
    stop?.();
    protect(draft, "chat");
    draft.beginAttempt();
    draft.setText("");
    expect(draftUnsafe).toHaveBeenLastCalledWith(draft.id, true);
    draft.setSubmitting(false);
    expect(draftUnsafe).toHaveBeenLastCalledWith(draft.id, false);
    draft.addAttachment({ id: "image" } as Parameters<ComposerDraft["addAttachment"]>[0]);
    expect(draftUnsafe).toHaveBeenLastCalledWith(draft.id, true);
    draft.removeAttachment("image");
    expect(draftUnsafe).toHaveBeenLastCalledWith(draft.id, false);
    draft.setText("x".repeat(65537));
    expect(draftUnsafe).toHaveBeenLastCalledWith(draft.id, true);
    expect(window.sessionStorage.length).toBe(0);
    draft.setText("short again");
    expect(draftUnsafe).toHaveBeenLastCalledWith(draft.id, false);
  });

  it("throttles synchronous storage writes to at most 250ms and flushes immediately on focusout and pagehide", () => {
    vi.useFakeTimers();
    try {
      const draft = new ComposerDraft();
      const setItem = vi.spyOn(Storage.prototype, "setItem");
      protect(draft, "chat-debounce");
      setItem.mockClear();

      draft.setText("a");
      draft.setText("ab");
      draft.setText("abc");
      expect(setItem).not.toHaveBeenCalled();

      vi.advanceTimersByTime(250);
      expect(window.sessionStorage.getItem("lens:draft:v1:chat-debounce")).toBe("abc");
      expect(setItem).toHaveBeenCalled();

      setItem.mockClear();
      draft.setText("abcd");
      expect(setItem).not.toHaveBeenCalled();
      document.dispatchEvent(new Event("focusout"));
      expect(window.sessionStorage.getItem("lens:draft:v1:chat-debounce")).toBe("abcd");

      setItem.mockClear();
      draft.setText("abcde");
      expect(setItem).not.toHaveBeenCalled();
      window.dispatchEvent(new Event("pagehide"));
      expect(window.sessionStorage.getItem("lens:draft:v1:chat-debounce")).toBe("abcde");
    } finally {
      vi.useRealTimers();
    }
  });

  it("restores continuously typed text after a sudden window kill at 600ms with no unload event", async () => {
    vi.useFakeTimers();
    try {
      vi.resetModules();
      window.localStorage.clear();
      window.sessionStorage.clear();
      const flushStorage = vi.fn(() => true);
      window.lensElectron = { draftUnsafe, flushStorage } as unknown as Window["lensElectron"];
      const { protectDraft: freshProtect } = await import("./draftRecovery");
      const { ComposerDraft: FreshDraft } = await import("./ComposerDraft");

      const draft = new FreshDraft();
      freshProtect(draft, "chat-kill");
      // Type continuously every 100ms for 400ms (never pausing long enough for a trailing debounce).
      draft.setText("h");
      vi.advanceTimersByTime(100);
      draft.setText("he");
      vi.advanceTimersByTime(100);
      draft.setText("hel");
      vi.advanceTimersByTime(100);
      draft.setText("hell");
      vi.advanceTimersByTime(100);
      draft.setText("hello");
      // Advance 200ms more -> 600ms total since first keystroke; no pagehide/beforeunload/focusout.
      vi.advanceTimersByTime(200);
      // Both sessionStorage/localStorage checkpoint and disk flush must have run by 600ms.
      expect(flushStorage).toHaveBeenCalled();
      // Simulate killing the window process abruptly: sessionStorage is wiped, localStorage remains.
      window.sessionStorage.clear();
      vi.resetModules();
      vi.useRealTimers();
      const { protectDraft: reopenProtect } = await import("./draftRecovery");
      const { ComposerDraft: ReopenDraft } = await import("./ComposerDraft");
      const restored = new ReopenDraft();
      const stopRestored = reopenProtect(restored, "chat-kill");
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(restored.getSnapshot().text).toBe("hello");
      stopRestored?.();
    } finally {
      window.localStorage.clear();
      vi.useRealTimers();
    }
  });

  it("fails closed on storage errors and keeps veto latched across further edits until a retry succeeds", () => {
    vi.useFakeTimers();
    try {
      const draft = new ComposerDraft();
      protect(draft, "chat");
      const setItemSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
        throw new Error("quota");
      });
      draft.setText("private");
      window.dispatchEvent(new Event("pagehide"));
      expect(draftUnsafe.mock.calls).toEqual([[draft.id, true]]);

      // A second ordinary keystroke before the retry succeeds must NOT clear the veto.
      draft.setText("private updated");
      expect(draftUnsafe.mock.calls).toEqual([[draft.id, true]]);

      // Restoring storage lets the scheduled retry persist and only then clears the veto.
      setItemSpy.mockRestore();
      vi.advanceTimersByTime(500);
      expect(window.sessionStorage.getItem("lens:draft:v1:chat")).toBe("private updated");
      expect(draftUnsafe.mock.calls).toEqual([[draft.id, true], [draft.id, false]]);

      // Start empty -> fail write -> restore storage -> clear draft clears veto via retry.
      draftUnsafe.mockClear();
      const emptyDraft = new ComposerDraft();
      protect(emptyDraft, "chat-clear");
      const failClear = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
        throw new Error("quota");
      });
      emptyDraft.setText("temp");
      window.dispatchEvent(new Event("pagehide"));
      expect(draftUnsafe.mock.calls).toEqual([[emptyDraft.id, true]]);
      failClear.mockRestore();
      emptyDraft.setText("");
      expect(draftUnsafe.mock.calls).toEqual([[emptyDraft.id, true], [emptyDraft.id, false]]);

      // Saved draft -> fail edit -> restore storage -> undo back to saved text clears veto on persistence.
      draftUnsafe.mockClear();
      const undoDraft = new ComposerDraft();
      protect(undoDraft, "chat-undo");
      undoDraft.setText("saved");
      window.dispatchEvent(new Event("pagehide"));
      expect(window.sessionStorage.getItem("lens:draft:v1:chat-undo")).toBe("saved");
      const failEdit = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
        throw new Error("quota");
      });
      undoDraft.setText("saved more");
      window.dispatchEvent(new Event("pagehide"));
      expect(draftUnsafe.mock.calls).toEqual([[undoDraft.id, true]]);
      failEdit.mockRestore();
      undoDraft.setText("saved");
      vi.advanceTimersByTime(500);
      expect(draftUnsafe.mock.calls).toEqual([[undoDraft.id, true], [undoDraft.id, false]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("signals durable restart veto when localStorage fails while sessionStorage stays writable", () => {
    const durableDraftUnsafe = vi.fn();
    window.lensElectron = { draftUnsafe, durableDraftUnsafe } as unknown as Window["lensElectron"];
    const draft = new ComposerDraft();
    protect(draft, "chat-quota");
    const origSetItem = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, k: string, v: string) {
      if (this === window.localStorage) throw new DOMException("quota", "QuotaExceededError");
      return origSetItem.call(this, k, v);
    });

    draft.setText("only in sessionStorage");
    window.dispatchEvent(new Event("pagehide"));
    // Renderer reload remains safe (sessionStorage saved it), while whole-app restart is vetoed.
    expect(draftUnsafe).not.toHaveBeenCalled();
    expect(durableDraftUnsafe.mock.calls).toEqual([[true]]);

    // Discarding or sending clears the restart veto immediately.
    draft.setText("");
    expect(durableDraftUnsafe.mock.calls).toEqual([[true], [false]]);

    // After a renderer reload while localStorage is still over quota, restoring from sessionStorage
    // immediately retries durable persistence and re-establishes the veto.
    durableDraftUnsafe.mockReset();
    window.sessionStorage.setItem("lens:draft:v1:chat-quota-reload", "survived reload");
    const restored = new ComposerDraft();
    protect(restored, "chat-quota-reload");
    expect(restored.getSnapshot().text).toBe("survived reload");
    expect(durableDraftUnsafe.mock.calls).toEqual([[true]]);
    restored.setText("");
    expect(durableDraftUnsafe.mock.calls).toEqual([[true], [false]]);
  });

  describe("after Lens was closed", () => {
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
    /** Another start of Lens: the storage of the window is gone, the one of the computer is not. */
    async function start() {
      window.dispatchEvent(new Event("pagehide"));
      window.sessionStorage.clear();
      vi.resetModules();
      const { protectDraft: protect, forgetDraft: forget } = await import("./draftRecovery");
      const { ComposerDraft: Draft } = await import("./ComposerDraft");
      const open = async (chat: string, typed = "") => {
        const draft = new Draft();
        const stop = protect(draft, chat);
        if (stop) cleanups.push(stop);
        if (typed) draft.setText(typed);
        await settle();
        return draft;
      };
      return { open, forget };
    }
    beforeEach(() => window.localStorage.clear());

    it("puts the text back into the box of the same chat, and does not send it", async () => {
      (await (await start()).open("viewer/session")).setText("Half a sentence");
      const next = await start();
      expect((await next.open("viewer/other")).getSnapshot().text).toBe("");
      const draft = await next.open("viewer/session");
      expect(draft.getSnapshot()).toMatchObject({ text: "Half a sentence", submitting: false, held: false });
      expect(draft.attemptId).toBeNull();
      // It is kept again until it is sent or cleared.
      expect((await (await start()).open("viewer/session")).getSnapshot().text).toBe("Half a sentence");
    });

    it("has nothing to put back once the text was sent or cleared, or went to another window", async () => {
      const first = await start();
      const cleared = await first.open("cleared");
      cleared.setText("one");
      cleared.setText("");
      const sent = await first.open("sent", "two");
      sent.setText("");
      await first.open("moved", "three");
      first.forget("moved");
      const next = await start();
      for (const chat of ["cleared", "sent", "moved"]) expect((await next.open(chat)).getSnapshot().text).toBe("");
    });

    it("keeps what was typed in the meantime, and nothing twice", async () => {
      await (await start()).open("chat", "Before");
      expect((await (await start()).open("chat", "After")).getSnapshot().text).toBe("Before\n\nAfter");
      await (await start()).open("same", "Same words");
      expect((await (await start()).open("same", "Same words")).getSnapshot().text).toBe("Same words");
    });
  });
});
