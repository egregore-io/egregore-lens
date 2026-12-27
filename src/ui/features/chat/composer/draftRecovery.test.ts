// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ComposerDraft } from "./ComposerDraft";
import { forgetDraft, protectDraft } from "./draftRecovery";

describe("desktop renderer draft recovery", () => {
  const original = window.lensElectron;
  const draftUnsafe = vi.fn();
  beforeEach(() => {
    window.lensElectron = { draftUnsafe } as unknown as Window["lensElectron"];
    draftUnsafe.mockReset();
  });
  afterEach(() => {
    window.lensElectron = original;
    vi.restoreAllMocks();
    window.sessionStorage.clear();
  });

  it("restores only text to the same chat after loss of the renderer", () => {
    const original = new ComposerDraft();
    const stop = protectDraft(original, "viewer/session");
    original.setText("unsubmitted draft");
    stop?.();
    original.dispose();
    const other = new ComposerDraft();
    protectDraft(other, "other/session");
    expect(other.getSnapshot().text).toBe("");
    const fresh = new ComposerDraft();
    protectDraft(fresh, "viewer/session");
    expect(fresh.getSnapshot()).toMatchObject({ text: "unsubmitted draft", submitting: false, held: false });
    expect(fresh.attemptId).toBeNull();
    expect(draftUnsafe).not.toHaveBeenCalled();
    fresh.setText("");
    expect(window.sessionStorage.length).toBe(0);
  });

  it("keeps a newer in-memory edit and removes the copy on a move", () => {
    const draft = new ComposerDraft();
    draft.setText("newer");
    window.sessionStorage.setItem("lens:draft:v1:chat", "older");
    protectDraft(draft, "chat");
    expect(draft.getSnapshot().text).toBe("newer");
    forgetDraft("chat");
    expect(window.sessionStorage.length).toBe(0);
  });

  it("suppresses recovery for unsaved text, attachments and in-flight sends", () => {
    const draft = new ComposerDraft();
    const stop = protectDraft(draft, null);
    draft.setText("unbound");
    expect(draftUnsafe).toHaveBeenLastCalledWith(draft.id, true);
    stop?.();
    protectDraft(draft, "chat");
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

  it("fails closed on storage errors and sends only the opaque id and flag", () => {
    const draft = new ComposerDraft();
    protectDraft(draft, "chat");
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("quota"); });
    draft.setText("private");
    expect(draftUnsafe.mock.calls).toEqual([[draft.id, true]]);
  });

  it("signals durable restart veto when localStorage fails while sessionStorage stays writable", () => {
    const durableDraftUnsafe = vi.fn();
    window.lensElectron = { draftUnsafe, durableDraftUnsafe } as unknown as Window["lensElectron"];
    const draft = new ComposerDraft();
    protectDraft(draft, "chat-quota");
    const origSetItem = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, k: string, v: string) {
      if (this === window.localStorage) throw new DOMException("quota", "QuotaExceededError");
      return origSetItem.call(this, k, v);
    });

    draft.setText("only in sessionStorage");
    // Renderer reload remains safe (sessionStorage saved it), while whole-app restart is vetoed.
    expect(draftUnsafe).not.toHaveBeenCalled();
    expect(durableDraftUnsafe.mock.calls).toEqual([[true]]);

    // Discarding or sending clears the restart veto.
    draft.setText("");
    expect(durableDraftUnsafe.mock.calls).toEqual([[true], [false]]);

    // After a renderer reload while localStorage is still over quota, restoring from sessionStorage
    // immediately retries durable persistence and re-establishes the veto.
    durableDraftUnsafe.mockReset();
    window.sessionStorage.setItem("lens:draft:v1:chat-quota-reload", "survived reload");
    const restored = new ComposerDraft();
    protectDraft(restored, "chat-quota-reload");
    expect(restored.getSnapshot().text).toBe("survived reload");
    expect(durableDraftUnsafe.mock.calls).toEqual([[true]]);
    restored.setText("");
    expect(durableDraftUnsafe.mock.calls).toEqual([[true], [false]]);
  });

  describe("after Lens was closed", () => {
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
    /** Another start of Lens: the storage of the window is gone, the one of the computer is not. */
    async function start() {
      window.sessionStorage.clear();
      vi.resetModules();
      const { protectDraft: protect, forgetDraft: forget } = await import("./draftRecovery");
      const { ComposerDraft: Draft } = await import("./ComposerDraft");
      const open = async (chat: string, typed = "") => {
        const draft = new Draft();
        protect(draft, chat);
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
      (await first.open("cleared")).setText("one");
      (await first.open("cleared")).setText("");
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
