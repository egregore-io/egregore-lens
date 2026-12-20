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
});
