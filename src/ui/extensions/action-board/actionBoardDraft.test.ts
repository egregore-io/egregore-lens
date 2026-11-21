import { describe, expect, it } from "vitest";
import {
  draftConflicts,
  draftEditorFor,
  editDraft,
  isDraftDirty,
  markDraftSaved,
  reconcileDraftEditor,
} from "./actionBoardDraft";
import { EMPTY_DRAFT, type ActionItem } from "./actionBoardModel";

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
