// @vitest-environment jsdom
// The reader's comment margin: a counted mark beside a section with comments,
// an add mark on every other block, and both open the panel at the right
// lines (crit's placement). jsdom has no layout, so positions are not tested
// here; the running app is.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CommentThreadView } from "@/ports/comments/CommentsPort";
import { FileCommentMarks } from "./FileCommentMarks";
import type { FileCommentFocus } from "./fileComments";
import type { FileCommentMark } from "./useFileComments";

const PATH = "/repo/docs/plan.md";
const CONTENTS = ["# Plan", "", "Why we ship.", "", "| A | B |", "| - | - |", "| 1 | 2 |"].join("\n");

function thread(alias: string, startLine: number, state: CommentThreadView["state"] = "open"): CommentThreadView {
  return {
    id: alias.toLowerCase(), alias, state, title: null, subjectAlias: null, entryCount: 1, createdAt: 1, closedAt: null,
    location: {
      path: PATH, block: "table", anchor: "| A | B |", startLine, endLine: startLine + 2,
      placedStartLine: startLine, placedEndLine: startLine + 2, state: "placed", changeAlias: null,
    },
  };
}

function Doc() {
  return (
    <div>
      <h1 data-source-start="1" data-source-end="1" data-block-kind="heading">Plan</h1>
      <p data-source-start="3" data-source-end="3" data-block-kind="paragraph">Why we ship.</p>
      <div data-source-start="5" data-source-end="7" data-block-kind="table"><table /></div>
    </div>
  );
}

afterEach(cleanup);

describe("file comment margin", () => {
  it("shows a counted mark for a commented section and add marks elsewhere", () => {
    const marks: FileCommentMark[] = [
      { thread: thread("TH-1", 5), latest: null },
      { thread: thread("TH-2", 6), latest: null },
      { thread: thread("TH-3", 5, "closed"), latest: null },
    ];
    render(
      <FileCommentMarks path={PATH} contents={CONTENTS} marks={marks} focus={null} onFocus={() => undefined}>
        <Doc />
      </FileCommentMarks>,
    );
    const mark = screen.getByRole("button", { name: /^2 comments on this table \(L5–7\)/ });
    expect(mark.textContent).toBe("2");
    expect(screen.getByRole("button", { name: "Comment on this heading (L1)" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Comment on this paragraph (L3)" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Comment on this table/ })).toBeNull();
  });

  it("opens the panel on a section's lines, or on the mark's first open thread", () => {
    const onFocus = vi.fn();
    render(
      <FileCommentMarks
        path={PATH}
        contents={CONTENTS}
        marks={[{ thread: thread("TH-4", 5), latest: null }]}
        focus={null}
        onFocus={onFocus}
      >
        <Doc />
      </FileCommentMarks>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Comment on this paragraph (L3)" }));
    expect(onFocus).toHaveBeenLastCalledWith(expect.objectContaining({
      kind: "place",
      path: PATH,
      block: { start: 3, end: 3, kind: "paragraph" },
      placement: { startLine: 3, endLine: 3, block: "paragraph", anchor: "Why we ship." },
      threadAlias: undefined,
    }));
    fireEvent.click(screen.getByRole("button", { name: /^1 comment on this table/ }));
    expect(onFocus).toHaveBeenLastCalledWith(expect.objectContaining({
      block: { start: 5, end: 7, kind: "table" },
      threadAlias: "TH-4",
    }));
  });

  it("offers a Comment button for words selected in one section and places the highlight on their lines", async () => {
    const onFocus = vi.fn();
    const { container } = render(
      <FileCommentMarks path={PATH} contents={CONTENTS} marks={[]} focus={null} onFocus={onFocus}>
        <Doc />
      </FileCommentMarks>,
    );
    const words = container.querySelector('[data-source-start="3"]')!.firstChild as Text;
    const range = document.createRange();
    range.setStart(words, 4);
    range.setEnd(words, 11);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    fireEvent.pointerUp(container.querySelector(".lens-file-comments-scroll")!);
    const button = await screen.findByRole("button", { name: "Comment on the selected words" });
    fireEvent.click(button);
    expect(onFocus).toHaveBeenLastCalledWith(expect.objectContaining({
      block: { start: 3, end: 3, kind: "paragraph" },
      placement: { startLine: 3, endLine: 3, block: "paragraph", anchor: "Why we ship.", quote: "we ship" },
    }));
    expect(window.getSelection()!.isCollapsed).toBe(true);
    expect(screen.queryByRole("button", { name: "Comment on the selected words" })).toBeNull();
  });

  //: whatever is selected is what the comment is on, also across sections.
  it("comments on a selection that spans two blocks, on the lines from the first to the last", async () => {
    const onFocus = vi.fn();
    const { container } = render(
      <FileCommentMarks path={PATH} contents={CONTENTS} marks={[]} focus={null} onFocus={onFocus}>
        <Doc />
      </FileCommentMarks>,
    );
    const range = document.createRange();
    range.setStart(container.querySelector("h1")!.firstChild!, 1);
    range.setEnd(container.querySelector('[data-source-start="3"]')!.firstChild!, 3);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    fireEvent.pointerUp(container.querySelector(".lens-file-comments-scroll")!);
    fireEvent.click(await screen.findByRole("button", { name: "Comment on the selected words" }));
    expect(onFocus).toHaveBeenLastCalledWith(expect.objectContaining({
      block: { start: 1, end: 1, kind: "heading" },
      placement: { startLine: 1, endLine: 3, block: "heading", anchor: "# Plan\n\nWhy we ship.", quote: "lanWhy" },
    }));
  });

  it("opens a comment asked for from the list at once, without waiting for the text to change", () => {
    const onFocus = vi.fn();
    const marks: FileCommentMark[] = [{ thread: thread("TH-4", 5), latest: null }];
    const doc = <Doc />;
    const at = (focus: FileCommentFocus | null) => (
      <FileCommentMarks path={PATH} contents={CONTENTS} marks={marks} focus={focus} onFocus={onFocus}>{doc}</FileCommentMarks>
    );
    const view = render(at(null));
    expect(onFocus).not.toHaveBeenCalled();
    view.rerender(at({ kind: "thread", path: PATH, threadAlias: "TH-4" }));
    expect(onFocus).toHaveBeenLastCalledWith(expect.objectContaining({
      kind: "place", block: { start: 5, end: 7, kind: "table" }, threadAlias: "TH-4",
    }));
  });

  it("offers no add marks when comments are read-only", () => {
    render(
      <FileCommentMarks path={PATH} contents={CONTENTS} marks={[]} focus={null} onFocus={() => undefined} readOnly>
        <Doc />
      </FileCommentMarks>,
    );
    expect(screen.queryAllByRole("button")).toEqual([]);
  });
});
