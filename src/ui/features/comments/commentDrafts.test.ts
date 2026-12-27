import { describe, expect, it } from "vitest";
import {
  NO_DRAFTS,
  commentDraftKey,
  editCommentDraft,
  readCommentDraft,
  settleCommentDraft,
  inWords,
  NO_FILES,
  readDraftFiles,
  settleDraftFiles,
  writeDraftFiles,
} from "./commentDrafts";

const a1 = commentDraftKey("task|a1", "th1");
const a1Other = commentDraftKey("task|a1", "th2");
const b1 = commentDraftKey("task|b1", "th1");
const a1New = commentDraftKey("task|a1", null);

describe("comment drafts", () => {
  it("keys drafts by subject and thread, so text never crosses either", () => {
    let drafts = editCommentDraft(NO_DRAFTS, a1, "For thread one");
    drafts = editCommentDraft(drafts, b1, "Other subject, same thread id");
    expect(readCommentDraft(drafts, a1)).toBe("For thread one");
    expect(readCommentDraft(drafts, a1Other)).toBe("");
    expect(readCommentDraft(drafts, b1)).toBe("Other subject, same thread id");
    expect(readCommentDraft(drafts, a1New)).toBe("");
    expect(new Set([a1, a1Other, b1, a1New]).size).toBe(4);
  });

  it("returns the same object when nothing changes, and drops emptied drafts", () => {
    const drafts = editCommentDraft(NO_DRAFTS, a1, "x");
    expect(editCommentDraft(drafts, a1, "x")).toBe(drafts);
    expect(editCommentDraft(drafts, a1, "")).toEqual({});
  });

  it("clears a saved draft only when it still holds the sent text", () => {
    const sent = editCommentDraft(NO_DRAFTS, a1, "Ship it");
    expect(readCommentDraft(settleCommentDraft(sent, a1, "Ship it", "saved"), a1)).toBe("");
    // Typed more while the append was in flight: that is a new edit.
    const typedOn = editCommentDraft(sent, a1, "Ship it, then tag");
    expect(readCommentDraft(settleCommentDraft(typedOn, a1, "Ship it", "saved"), a1)).toBe(
      "Ship it, then tag",
    );
  });

  it("keeps the text when a send fails", () => {
    const drafts = editCommentDraft(NO_DRAFTS, a1, "Keep me");
    expect(settleCommentDraft(drafts, a1, "Keep me", "failed")).toBe(drafts);
  });

  it("moves a new thread's unsaved first comment to the opened thread", () => {
    const drafts = editCommentDraft(NO_DRAFTS, a1New, "First words");
    const moved = settleCommentDraft(drafts, a1New, "First words", "failed", a1);
    expect(readCommentDraft(moved, a1New)).toBe("");
    expect(readCommentDraft(moved, a1)).toBe("First words");
    // Never over a draft the target thread already has.
    const occupied = editCommentDraft(drafts, a1, "Already here");
    expect(settleCommentDraft(occupied, a1New, "First words", "failed", a1)).toBe(occupied);
  });
});

describe("the files of a draft", () => {
  const file = (id: string) => ({ id, name: `${id}.pdf`, type: "application/pdf", size: 1 });
  const [one, two, late] = [file("one"), file("two"), file("late")];

  it("go with what was sent, keep what was added meanwhile, and stay when it was refused", () => {
    const files = writeDraftFiles(NO_FILES, a1, [one, two, late]);
    expect(readDraftFiles(settleDraftFiles(files, a1, [one, two], "saved"), a1)).toEqual([late]);
    expect(settleDraftFiles(files, a1, [one, two, late], "saved")).toEqual({});
    expect(settleDraftFiles(files, a1, [one], "failed")).toBe(files);
    expect(settleDraftFiles(files, b1, [one], "saved")).toBe(files);
  });

  it("move to the discussion that was opened, behind the files it already has", () => {
    const files = writeDraftFiles(writeDraftFiles(NO_FILES, a1New, [one]), a1, [two]);
    expect(settleDraftFiles(files, a1New, [one], "failed", a1)).toEqual({ [a1]: [two, one] });
  });

  it("stand for the text only when there is none", () => {
    expect(inWords("Look", [one])).toBe("Look");
    expect(inWords(" ", [one, two])).toBe("one.pdf, two.pdf");
    expect(inWords("", undefined)).toBe("");
  });
});
