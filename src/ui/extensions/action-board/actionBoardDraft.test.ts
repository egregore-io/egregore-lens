import { describe, expect, it } from "vitest";
import {
  beginDraftSave,
  draftConflicts,
  draftEditorFor,
  editDraft,
  isDraftDirty,
  markDraftSaved,
  reconcileDraftEditor,
  settleDraftSave,
  unacceptedEditedFields,
} from "./actionBoardDraft";
import { EMPTY_DRAFT, normalizeActionItem, type ActionItem } from "./actionBoardModel";

function item(patch: Partial<ActionItem> = {}): ActionItem {
  return {
    ...EMPTY_DRAFT,
    id: "a1",
    title: "Plan",
    labels: ["one"],
    createdAt: 1,
    updatedAt: 1,
    ...patch,
  };
}

describe("Action Board draft ownership", () => {
  it("returns the same editor when a refresh changes nothing the editor shows", () => {
    const editor = draftEditorFor(item());
    expect(reconcileDraftEditor(editor, item({ updatedAt: 99 }))).toBe(editor);
  });

  it("treats array and object fields by value, so an equal echo is not a conflict", () => {
    const edited = editDraft(draftEditorFor(item()), { labels: ["one", "two"] });
    const saved = markDraftSaved(edited, edited.draft);
    const typedAgain = editDraft(saved, { labels: ["one", "two", "three"] });

    const echoed = reconcileDraftEditor(typedAgain, item({ labels: ["one", "two"], updatedAt: 5 }));

    expect(echoed.draft.labels).toEqual(["one", "two", "three"]);
    expect(draftConflicts(echoed)).toEqual([]);
    expect(isDraftDirty(echoed)).toBe(true);
  });

  it("clears a conflict when the other writer lands on the user's own text", () => {
    const edited = editDraft(draftEditorFor(item()), { title: "Same" });
    const converged = reconcileDraftEditor(edited, item({ title: "Same", updatedAt: 5 }));

    expect(draftConflicts(converged)).toEqual([]);
    expect(isDraftDirty(converged)).toBe(false);
  });

  it("clears a conflict once the user types the other writer's value", () => {
    const edited = editDraft(draftEditorFor(item()), { title: "Mine" });
    const conflicted = reconcileDraftEditor(edited, item({ title: "Theirs", updatedAt: 5 }));
    expect(draftConflicts(conflicted)).toEqual([{ field: "title", otherValue: "Theirs" }]);

    const resolved = editDraft(conflicted, { title: "Theirs" });
    expect(draftConflicts(resolved)).toEqual([]);
    expect(editDraft(resolved, { title: "Mine again" }).conflicts.size).toBe(0);
  });

  it("starts over from the store when the selection moves to another item", () => {
    const edited = editDraft(draftEditorFor(item()), { title: "Unsaved" });
    const next = reconcileDraftEditor(edited, item({ id: "a2", title: "Other" }));

    expect(next.itemId).toBe("a2");
    expect(next.draft.title).toBe("Other");
    expect(isDraftDirty(next)).toBe(false);
  });
});

describe("a refused save", () => {
  it("gives the saved fields back to the user so they stay unsaved", () => {
    const stored = normalizeActionItem({ id: "a1", title: "Plan", trackId: "t1", egregoreProjectId: "p1" })!;
    const before = editDraft(draftEditorFor(stored), { trackId: "t2" });
    const failed = settleDraftSave(beginDraftSave(before, before.draft, 1), 1, "refused");
    expect(isDraftDirty(failed)).toBe(true);
    expect(failed.draft.trackId).toBe("t2");
    // The store still holds the old value; a refresh must not replace the user's.
    expect(reconcileDraftEditor(failed, stored).draft.trackId).toBe("t2");
  });
});

describe("overlapping saves", () => {
  it("ignores the store's echo of an older save while a newer one is out", () => {
    const stored = normalizeActionItem({ id: "a1", title: "Original" })!;
    let editor = editDraft(draftEditorFor(stored), { title: "First" });
    editor = beginDraftSave(editor, editor.draft, 1);
    editor = editDraft(editor, { title: "Second" });
    editor = beginDraftSave(editor, editor.draft, 2);
    // Save 1 lands; its echo must not pull the field back to "First".
    editor = reconcileDraftEditor(settleDraftSave(editor, 1, "accepted"), { ...stored, title: "First" });
    expect(editor.draft.title).toBe("Second");
    // Save 2 is refused: the user keeps "Second", unsaved, over the stored "First".
    editor = settleDraftSave(editor, 2, "refused");
    expect(editor.draft.title).toBe("Second");
    expect(editor.base.title).toBe("First");
    expect(isDraftDirty(editor)).toBe(true);
  });

  it("never lets a superseded refusal undo a newer accepted save or the user's later typing", () => {
    const stored = normalizeActionItem({ id: "a1", title: "Original", description: "" })!;
    let editor = editDraft(draftEditorFor(stored), { title: "First" });
    editor = beginDraftSave(editor, editor.draft, 1);
    editor = editDraft(editor, { description: "New description" });
    editor = beginDraftSave(editor, editor.draft, 2);
    editor = settleDraftSave(editor, 2, "accepted");
    editor = editDraft(editor, { title: "Original" });
    expect(isDraftDirty(editor)).toBe(true);
    // Save 1 is refused after save 2 (which also carried "First") was accepted.
    editor = settleDraftSave(editor, 1, "refused");
    expect(editor.base.title).toBe("First");
    expect(editor.draft.title).toBe("Original");
    expect(isDraftDirty(editor)).toBe(true);
    // A refresh of the accepted row (only updatedAt changed) keeps the user's title.
    editor = reconcileDraftEditor(editor, {
      ...stored,
      title: "First",
      description: "New description",
      updatedAt: 3,
    });
    expect(editor.draft.title).toBe("Original");
    expect(isDraftDirty(editor)).toBe(true);
  });

  it("walks a refusal back past earlier refused saves and keeps the user's edit from any of them", () => {
    const stored = normalizeActionItem({ id: "a1", title: "Original", description: "" })!;
    let editor = editDraft(draftEditorFor(stored), { title: "First" });
    editor = beginDraftSave(editor, editor.draft, 1);
    editor = editDraft(editor, { description: "More" });
    editor = beginDraftSave(editor, editor.draft, 2);
    editor = settleDraftSave(editor, 1, "refused");
    // Save 2 still owns the title it carried: nothing moved yet.
    expect(editor.base.title).toBe("First");
    editor = settleDraftSave(editor, 2, "refused");
    expect(editor.base.title).toBe("Original");
    expect(editor.base.description).toBe("");
    expect(editor.draft).toMatchObject({ title: "First", description: "More" });
    expect(isDraftDirty(editor)).toBe(true);
    expect(editor.saves).toEqual([]);
  });
});

describe("three-save rollback restores the nearest accepted result", () => {
  // The backend normalises what it accepts: a title gains a "*" and the
  // completion time is its own, so an accepted result never equals what was sent.
  const stored = normalizeActionItem({ id: "a1", title: "Original", completedAt: null })!;
  const acceptedAs = (title: string, completedAt: number) => ({ ...stored, title: `${title}*`, completedAt });

  function threeSaves() {
    let editor = draftEditorFor(stored);
    for (const [index, text] of ["A", "B", "C"].entries()) {
      editor = editDraft(editor, { title: text });
      editor = beginDraftSave(editor, editor.draft, index + 1);
    }
    return editor;
  }

  it("accept 1, accept 2, refuse 3: the base is save 2's accepted result", () => {
    let editor = threeSaves();
    editor = settleDraftSave(editor, 1, "accepted", acceptedAs("A", 101));
    editor = settleDraftSave(editor, 2, "accepted", acceptedAs("B", 102));
    editor = settleDraftSave(editor, 3, "refused");
    expect(editor.base).toMatchObject({ title: "B*", completedAt: 102 });
    expect(editor.draft).toMatchObject({ title: "C", completedAt: 102 });
    expect(isDraftDirty(editor)).toBe(true);
  });

  it("accept 1, refuse 2, refuse 3: the base is save 1's accepted result", () => {
    let editor = threeSaves();
    editor = settleDraftSave(editor, 1, "accepted", acceptedAs("A", 101));
    editor = settleDraftSave(editor, 2, "refused");
    editor = settleDraftSave(editor, 3, "refused");
    expect(editor.base).toMatchObject({ title: "A*", completedAt: 101 });
    expect(editor.draft).toMatchObject({ title: "C", completedAt: 101 });
    expect(isDraftDirty(editor)).toBe(true);
  });

  it("refuse 1, accept 2, refuse 3: the base is save 2's accepted result", () => {
    let editor = threeSaves();
    editor = settleDraftSave(editor, 1, "refused");
    editor = settleDraftSave(editor, 2, "accepted", acceptedAs("B", 102));
    editor = settleDraftSave(editor, 3, "refused");
    expect(editor.base).toMatchObject({ title: "B*", completedAt: 102 });
    expect(editor.draft).toMatchObject({ title: "C", completedAt: 102 });
    expect(isDraftDirty(editor)).toBe(true);
  });

  it("keeps newer ownership: an older accepted result never moves a field a newer save holds", () => {
    let editor = threeSaves();
    editor = settleDraftSave(editor, 1, "accepted", acceptedAs("A", 101));
    expect(editor.base).toMatchObject({ title: "C", completedAt: null });
    editor = settleDraftSave(editor, 3, "accepted", acceptedAs("C", 103));
    editor = settleDraftSave(editor, 2, "refused");
    expect(editor.base).toMatchObject({ title: "C*", completedAt: 103 });
    expect(isDraftDirty(editor)).toBe(false);
  });

  it("carries unaccepted edits from overlapping pending or refused saves without re-sending accepted fields", () => {
    const base = normalizeActionItem({ id: "a1", title: "Original", description: "", acceptance_criteria: "" })!;
    let editor = editDraft(draftEditorFor(base), { title: "First" });
    editor = beginDraftSave(editor, editor.draft, 1);
    editor = editDraft(editor, { description: "More" });
    expect([...unacceptedEditedFields(editor)].sort()).toEqual(["description", "title"]);

    // Save 1 is refused while Save 2 is still pending; a third edit still carries title + description + acceptance_criteria.
    editor = beginDraftSave(editor, editor.draft, 2);
    editor = settleDraftSave(editor, 1, "refused");
    editor = editDraft(editor, { acceptance_criteria: "Third" });
    expect([...unacceptedEditedFields(editor)].sort()).toEqual([
      "acceptance_criteria",
      "description",
      "title",
    ]);

    // Once Save 2 is accepted (having carried title + description), a later edit sends only the new field.
    editor = settleDraftSave(editor, 2, "accepted", { ...base, title: "First", description: "More" });
    expect([...unacceptedEditedFields(editor)]).toEqual(["acceptance_criteria"]);
  });
});
