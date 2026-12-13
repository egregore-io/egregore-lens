// @vitest-environment jsdom
// Comments on selected words in the Files reader's rendered Markdown,
// through the real wrappers (the source-mapped Markdown inside the comment
// margin): whatever is selected is what the comment is placed on, its own
// lines and its words, never a whole section in its place (Owner, 2026-11-25:
// "it forces me to a section by section commenting, and the highlight and
// comment doesnt work").
import { useState } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FileCommentMarks,
  type FileCommentFocus,
  type FileCommentMark,
} from "@/ui/features/comments/fileReader";
import { findTextRange } from "@/ui/features/comments/fileCommentHighlights";
import { SourceMappedMarkdown } from "./SourceMappedMarkdown";

const PATH = "/repo/docs/design.md";
const DOC = [
  "## 9. Risks", // 1
  "",
  "- Hook scripts that are not safe to repeat will misbehave after a restart. after_receipt is already", // 3
  "  documented as at-least-once; the custom output script is not, and its documentation must say so.", // 4
  "- Not in this design: the permission relay itself.", // 5
  "",
  "**Q1. After-receipt notes (read receipts, emoji reactions and the like).**", // 7
  "Today a hook can add a note to a message after it arrives.", // 8
  "Question: keep saving it in both, or only in the Gateway?", // 9
  "- a. Only the Gateway (recommended).", // 10
  "- b. Keep both.", // 11
  "",
  "We ship it on Monday.", // 13
  "Then we ship it again.", // 14
].join("\n");
const LINES = DOC.split("\n");
const LINE = 30;

function box(top: number, height: number): DOMRect {
  return { top, height, bottom: top + height, left: 0, right: 600, width: 600, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
}

beforeEach(() => {
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function rect(this: Element) {
    const start = this.getAttribute("data-source-start");
    if (start) {
      const end = Number(this.getAttribute("data-source-end"));
      return box((Number(start) - 1) * LINE, (end - Number(start) + 1) * LINE);
    }
    return box(0, 0);
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.getSelection()?.removeAllRanges();
});

function Reader({ onFocus, marks = [] }: { onFocus: (focus: FileCommentFocus) => void; marks?: FileCommentMark[] }) {
  const [focus, setFocus] = useState<FileCommentFocus | null>(null);
  return (
    <FileCommentMarks
      path={PATH}
      contents={DOC}
      marks={marks}
      focus={focus}
      onFocus={(next) => {
        onFocus(next);
        setFocus(next);
      }}
    >
      <SourceMappedMarkdown markdown={DOC} />
    </FileCommentMarks>
  );
}

/** The rendered text node holding `words` (its `nth` one), and where they start in it. */
function textAt(container: HTMLElement, words: string, nth = 0): { node: Text; offset: number } {
  const walker = document.createTreeWalker(container.querySelector(".lens-file-comments-content")!, NodeFilter.SHOW_TEXT);
  let seen = 0;
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    let from = 0;
    for (;;) {
      const offset = node.data.indexOf(words, from);
      if (offset < 0) break;
      if (seen === nth) return { node, offset };
      seen += 1;
      from = offset + 1;
    }
  }
  throw new Error(`no rendered text "${words}"`);
}

/** Select from the start of `from` to the end of `to` (each its `nth` rendered copy), as a mouse would. */
function select(container: HTMLElement, from: string, to: string = from, nth: { from?: number; to?: number } = {}) {
  const start = textAt(container, from, nth.from);
  const end = textAt(container, to, nth.to ?? nth.from);
  const range = document.createRange();
  range.setStart(start.node, start.offset);
  range.setEnd(end.node, end.offset + to.length);
  window.getSelection()!.removeAllRanges();
  window.getSelection()!.addRange(range);
  fireEvent.pointerUp(container.querySelector(".lens-file-comments-scroll")!);
}

function placedOn(onFocus: ReturnType<typeof vi.fn>) {
  const focus = onFocus.mock.lastCall![0] as Extract<FileCommentFocus, { kind: "place" }>;
  expect(focus.kind).toBe("place");
  return focus;
}

function anchor(start: number, end: number) {
  return LINES.slice(start - 1, end).join("\n");
}

describe("comments on selected words in the rendered reader", () => {
  it("offers a phone pill and handles Android Comment without a pointer release", async () => {
    document.documentElement.dataset.lensPhone = "true";
    try {
      const onFocus = vi.fn();
      const { container } = render(<Reader onFocus={onFocus} />);
      await screen.findByRole("button", { name: "Comment on this list (L3–5)" });
      const { node, offset } = textAt(container, "after_receipt");
      const range = document.createRange();
      range.setStart(node, offset);
      range.setEnd(node, offset + "after_receipt".length);
      window.getSelection()!.addRange(range);
      fireEvent(document, new Event("selectionchange"));
      const pill = await screen.findByRole("button", { name: "Comment on the selected words" });
      expect(pill.dataset.placement).toBe("below");
      const dispatch = (name: string) => fireEvent(window, new Event(name, { cancelable: true }));
      expect(dispatch("lens:can-comment")).toBe(false);
      expect(onFocus).not.toHaveBeenCalled();
      expect(dispatch("lens:comment-selection")).toBe(false);
      expect(placedOn(onFocus).placement).toMatchObject({ startLine: 3, quote: "after_receipt" });
      expect(dispatch("lens:comment-selection")).toBe(true);
    } finally {
      delete document.documentElement.dataset.lensPhone;
    }
  });
  it("places words with an underscore on the line that holds them, not on the whole list", async () => {
    const onFocus = vi.fn();
    const { container } = render(<Reader onFocus={onFocus} />);
    await screen.findByRole("button", { name: "Comment on this list (L3–5)" });
    select(container, "after_receipt is already");
    fireEvent.click(await screen.findByRole("button", { name: "Comment on the selected words" }));
    expect(placedOn(onFocus).placement).toStrictEqual({
      startLine: 3, endLine: 3, block: "list", anchor: anchor(3, 3), quote: "after_receipt is already",
    });
  });

  it("places words that run onto the next source line on both lines", async () => {
    const onFocus = vi.fn();
    const { container } = render(<Reader onFocus={onFocus} />);
    await screen.findByRole("button", { name: "Comment on this list (L3–5)" });
    select(container, "after_receipt", "at-least-once");
    fireEvent.click(await screen.findByRole("button", { name: "Comment on the selected words" }));
    expect(placedOn(onFocus).placement).toMatchObject({ startLine: 3, endLine: 4, block: "list", anchor: anchor(3, 4) });
  });

  it("places one line of a paragraph that spans several lines on that line alone", async () => {
    const onFocus = vi.fn();
    const { container } = render(<Reader onFocus={onFocus} />);
    await screen.findByRole("button", { name: "Comment on this paragraph (L7–9)" });
    select(container, "Today a hook can add a note");
    fireEvent.click(await screen.findByRole("button", { name: "Comment on the selected words" }));
    expect(placedOn(onFocus).placement).toStrictEqual({
      startLine: 8, endLine: 8, block: "paragraph", anchor: anchor(8, 8), quote: "Today a hook can add a note",
    });
  });

  it("places repeated words where they were selected, not on their first copy", async () => {
    const onFocus = vi.fn();
    const { container } = render(<Reader onFocus={onFocus} />);
    await screen.findByRole("button", { name: "Comment on this paragraph (L13–14)" });
    select(container, "ship it", "ship it", { from: 1 });
    fireEvent.click(await screen.findByRole("button", { name: "Comment on the selected words" }));
    expect(placedOn(onFocus).placement).toStrictEqual({
      startLine: 14, endLine: 14, block: "paragraph", anchor: anchor(14, 14), quote: "ship it",
    });
  });

  it("comments on words selected across two sections, on exactly the lines that hold them", async () => {
    const onFocus = vi.fn();
    const { container } = render(<Reader onFocus={onFocus} />);
    await screen.findByRole("button", { name: "Comment on this paragraph (L7–9)" });
    select(container, "Question: keep", "Only the Gateway");
    fireEvent.click(await screen.findByRole("button", { name: "Comment on the selected words" }));
    const focus = placedOn(onFocus);
    expect(focus.placement).toMatchObject({ startLine: 9, endLine: 10, block: "paragraph", anchor: anchor(9, 10) });
    expect(focus.placement.quote).toMatch(/^Question: keep saving it in both, or only in the Gateway\?\s+a\. Only the Gateway$/);
    // Shown with the section it starts in, and a pick that holds (a new comment can be saved there).
    expect(focus.block).toEqual({ start: 7, end: 9, kind: "paragraph" });
    await waitFor(() => expect((onFocus.mock.lastCall![0] as Extract<FileCommentFocus, { kind: "place" }>).choice?.proved).toBe(true));
  });

  it("finds highlighted words from the section they start in, across sections and through marks", async () => {
    const { container } = render(<Reader onFocus={() => undefined} />);
    await screen.findByRole("button", { name: "Comment on this paragraph (L7–9)" });
    const content = container.querySelector(".lens-file-comments-content")!;
    const paragraph = container.querySelector('[data-source-start="7"]')!;
    const across = findTextRange(content, "Question: keep saving it in both, or only in the Gateway?\n\na. Only the Gateway", paragraph);
    expect(across?.toString()).toMatch(/^Question: keep saving it in both, or only in the Gateway\?\s*a\. Only the Gateway$/);
    // Quoted from the source view, with its marks.
    expect(findTextRange(content, "**Q1. After-receipt notes", paragraph)?.toString()).toBe("Q1. After-receipt notes");
    expect(findTextRange(content, "after_receipt is already")?.toString()).toBe("after_receipt is already");
    // Words that are only elsewhere are not this section's, and a margin control's text is never the document's.
    expect(findTextRange(content, "Gateway", container.querySelector('[data-source-start="3"]')!)).toBeNull();
    expect(findTextRange(content, "Comment on the selected")).toBeNull();
  });

  it("offers the Comment when the mouse is released outside the reader after selecting in it", async () => {
    const onFocus = vi.fn();
    const { container } = render(<Reader onFocus={onFocus} />);
    await screen.findByRole("button", { name: "Comment on this paragraph (L7–9)" });
    const start = textAt(container, "Today a hook");
    const range = document.createRange();
    range.setStart(start.node, start.offset);
    range.setEnd(start.node, start.offset + "Today a hook".length);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    fireEvent.pointerUp(document.body);
    fireEvent.click(await screen.findByRole("button", { name: "Comment on the selected words" }));
    expect(placedOn(onFocus).placement).toMatchObject({ startLine: 8, endLine: 8, quote: "Today a hook" });
  });

  it("keeps the whole section one click away", async () => {
    const onFocus = vi.fn();
    render(<Reader onFocus={onFocus} />);
    fireEvent.click(await screen.findByRole("button", { name: "Comment on this list (L3–5)" }));
    expect(placedOn(onFocus).placement).toStrictEqual({ startLine: 3, endLine: 5, block: "list", anchor: anchor(3, 5) });
  });
});
