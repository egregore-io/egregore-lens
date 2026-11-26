// @vitest-environment jsdom
// Comments on one item of a list in the Files reader, through the real
// wrappers: the reader's source-mapped Markdown inside the comment margin. A
// list item (its continuation lines and any nested list under it), the
// paragraphs of a quote and an item's later paragraphs are sections of their
// own inside their block; the whole list stays one comment away. jsdom has no
// layout: positions come from a set 30 px per source line, read from the
// elements' own source attributes.
import { useState } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CommentThreadView } from "@/ports/comments/CommentsPort";
import {
  FileCommentMarks,
  type FileCommentFocus,
  type FileCommentMark,
} from "@/ui/features/comments/fileReader";
import { SourceMappedMarkdown } from "./SourceMappedMarkdown";

const PATH = "/repo/docs/decisions.md";
// Owner's shape (TH-171): three numbered items, each with continuation lines.
const NUMBERED = [
  "## Decisions", // 1
  "",
  "1. **Ratify the editor door?**", // 3
  "   Plugins must declare it.", // 4
  "   **Recommendation: Yes.**", // 5
  "",
  "2. **Open mixed line endings read-only?**", // 7
  "   Pure files stay editable.", // 8
  "   **Recommendation: Yes.**", // 9
  "",
  "3. **Keep Vim behind the switch?**", // 11
  "   Menu stays on.", // 12
  "   **Recommendation: Yes.**", // 13
  "",
  "Done.", // 15
].join("\n");

const NESTED = [
  "- Build", // 1
  "  - Compile the core", // 2
  "  - Link the plugins", // 3
  "- Ship", // 4
].join("\n");

const LOOSE = [
  "1. Lead paragraph of the item.", // 1
  "",
  "   A second paragraph inside the item.", // 3
  "",
  "2. Another item.", // 5
].join("\n");

const QUOTE = [
  "> First quoted paragraph.", // 1
  ">",
  "> Second quoted paragraph.", // 3
].join("\n");

const TASKS = [
  "- [ ] Write the spec", // 1
  "- [x] Review the spec", // 2
].join("\n");

const LINE = 30;

function box(top: number, height: number): DOMRect {
  return { top, height, bottom: top + height, left: 0, right: 600, width: 600, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
}

function spanBox(element: Element, startName: string, endName: string): DOMRect | null {
  const start = element.getAttribute(startName);
  if (!start) return null;
  const end = Number(element.getAttribute(endName));
  return box((Number(start) - 1) * LINE, (end - Number(start) + 1) * LINE);
}

beforeEach(() => {
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function rect(this: Element) {
    return spanBox(this, "data-source-part-start", "data-source-part-end")
      ?? spanBox(this, "data-source-start", "data-source-end")
      ?? box(0, 0);
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.getSelection()?.removeAllRanges();
});

function lineText(doc: string, start: number, end: number): string {
  return doc.split("\n").slice(start - 1, end).join("\n");
}

function thread(
  doc: string,
  alias: string,
  startLine: number,
  endLine: number,
  extra: Partial<NonNullable<CommentThreadView["location"]>> = {},
): FileCommentMark {
  return {
    latest: null,
    thread: {
      id: alias.toLowerCase(), alias, state: "open", title: null, subjectAlias: null, entryCount: 1, createdAt: 1, closedAt: null,
      location: {
        path: PATH, block: "list", anchor: lineText(doc, startLine, endLine), startLine, endLine,
        placedStartLine: startLine, placedEndLine: endLine, state: "placed", changeAlias: null, ...extra,
      },
    },
  };
}

function Reader({
  doc,
  contentHash,
  marks = [],
  onFocus = () => undefined,
}: {
  doc: string;
  contentHash?: string | null;
  marks?: FileCommentMark[];
  onFocus?: (focus: FileCommentFocus) => void;
}) {
  const [focus, setFocus] = useState<FileCommentFocus | null>(null);
  return (
    <FileCommentMarks
      path={PATH}
      contents={doc}
      contentHash={contentHash}
      marks={marks}
      focus={focus}
      onFocus={(next) => {
        onFocus(next);
        setFocus(next);
      }}
    >
      <SourceMappedMarkdown markdown={doc} />
    </FileCommentMarks>
  );
}

type Place = Extract<FileCommentFocus, { kind: "place" }>;

function lastPlace(onFocus: ReturnType<typeof vi.fn>): Place {
  return onFocus.mock.lastCall![0] as Place;
}

function activeBox(container: HTMLElement): [string | undefined, string | undefined] {
  const active = container.querySelector<HTMLElement>(".lens-file-comments-active");
  return [active?.style.top, active?.style.height];
}

/** The pointer over source line `line` (its middle). */
function hover(container: HTMLElement, line: number) {
  fireEvent.pointerMove(container.querySelector(".lens-file-comments-scroll")!, { clientY: (line - 1) * LINE + LINE / 2 });
}

describe("comments on one list item", () => {
  it("marks each rendered item with its own source lines, continuation lines included", () => {
    const { container } = render(<SourceMappedMarkdown markdown={NUMBERED} />);
    const items = [...container.querySelectorAll("li")].map((item) => [
      item.getAttribute("data-source-part-start"), item.getAttribute("data-source-part-end"),
    ]);
    expect(items).toEqual([["3", "5"], ["7", "9"], ["11", "13"]]);
  });

  it("comments on the second numbered item: its lines only, its text as the anchor, the highlight on it alone", async () => {
    const onFocus = vi.fn();
    const { container } = render(<Reader doc={NUMBERED} onFocus={onFocus} />);
    fireEvent.click(await screen.findByRole("button", { name: "Comment on this item (L7–9)" }));
    const focus = lastPlace(onFocus);
    expect(focus.placement).toStrictEqual({ startLine: 7, endLine: 9, block: "list_item", anchor: lineText(NUMBERED, 7, 9) });
    expect(focus.block).toEqual({ start: 7, end: 9, kind: "list_item", part: true });
    await waitFor(() => expect(activeBox(container)).toEqual([`${6 * LINE}px`, `${3 * LINE}px`]));
  });

  it("shows the add control of the item under the pointer, not the others", async () => {
    const { container } = render(<Reader doc={NUMBERED} />);
    const second = await screen.findByRole("button", { name: "Comment on this item (L7–9)" });
    const first = screen.getByRole("button", { name: "Comment on this item (L3–5)" });
    hover(container, 8);
    expect(second.getAttribute("data-visible")).toBe("true");
    expect(first.getAttribute("data-visible")).toBe("false");
  });

  it("keeps the whole list one comment away, at the list's bottom edge", async () => {
    const onFocus = vi.fn();
    render(<Reader doc={NUMBERED} onFocus={onFocus} />);
    const list = await screen.findByRole("button", { name: "Comment on this list (L3–13)" });
    expect(list.getAttribute("data-edge")).toBe("end");
    fireEvent.click(list);
    expect(lastPlace(onFocus).placement).toEqual(expect.objectContaining({ startLine: 3, endLine: 13, block: "list" }));
  });

  it("keeps a comment already stored on the whole list on the list, and an item's on its item", async () => {
    const marks = [thread(NUMBERED, "TH-171", 3, 13), thread(NUMBERED, "TH-2", 7, 9, { block: "list_item" })];
    render(<Reader doc={NUMBERED} marks={marks} />);
    expect(await screen.findByRole("button", { name: /^1 comment on this list \(L3–13\)/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /^1 comment on this item \(L7–9\)/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Comment on this item (L3–5)" })).toBeTruthy();
  });

  it("leaves a drifted item detached when its former text moves down four lines", async () => {
    const edited = NUMBERED.replace("1. **Ratify", "1. **A new first item?**\n   New.\n   Yes.\n\n1. **Ratify");
    const marks = [thread(NUMBERED, "TH-2", 7, 9, { block: "list_item", state: "drifted" })];
    render(<Reader doc={edited} marks={marks} />);
    await screen.findByRole("button", { name: "Comment on this item (L11–13)" });
    expect(screen.queryByRole("button", { name: /^1 comment on this item/ })).toBeNull();
  });

  it("comments on the innermost item of a nested list, and on the parent with its sub-list", async () => {
    const onFocus = vi.fn();
    const { container } = render(<Reader doc={NESTED} onFocus={onFocus} />);
    const inner = await screen.findByRole("button", { name: "Comment on this item (L3)" });
    hover(container, 3);
    expect(inner.getAttribute("data-visible")).toBe("true");
    expect(screen.getByRole("button", { name: "Comment on this item (L1–3)" }).getAttribute("data-visible")).toBe("false");
    fireEvent.click(inner);
    expect(lastPlace(onFocus).placement).toStrictEqual({ startLine: 3, endLine: 3, block: "list_item", anchor: lineText(NESTED, 3, 3) });
    fireEvent.click(screen.getByRole("button", { name: "Comment on this item (L1–3)" }));
    expect(lastPlace(onFocus).placement).toEqual(expect.objectContaining({ startLine: 1, endLine: 3, block: "list_item" }));
    fireEvent.click(screen.getByRole("button", { name: "Comment on this item (L4)" }));
    expect(lastPlace(onFocus).placement).toEqual(expect.objectContaining({ startLine: 4, endLine: 4 }));
  });

  it("does the same for a bulleted list and a task list", async () => {
    const onFocus = vi.fn();
    render(<Reader doc={TASKS} onFocus={onFocus} />);
    fireEvent.click(await screen.findByRole("button", { name: "Comment on this item (L2)" }));
    expect(lastPlace(onFocus).placement).toStrictEqual({ startLine: 2, endLine: 2, block: "list_item", anchor: "- [x] Review the spec" });
  });

  it("comments on a later paragraph inside an item, and on the item from its lead paragraph", async () => {
    const onFocus = vi.fn();
    render(<Reader doc={LOOSE} onFocus={onFocus} />);
    fireEvent.click(await screen.findByRole("button", { name: "Comment on this paragraph (L3)" }));
    expect(lastPlace(onFocus).placement).toStrictEqual({
      startLine: 3, endLine: 3, block: "paragraph", anchor: lineText(LOOSE, 3, 3),
    });
    // The lead paragraph is the item itself: no section of its own.
    expect(screen.queryByRole("button", { name: "Comment on this paragraph (L1)" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Comment on this item (L1–3)" }));
    expect(lastPlace(onFocus).placement).toEqual(expect.objectContaining({ startLine: 1, endLine: 3, block: "list_item" }));
  });

  it("comments on one paragraph of a quote", async () => {
    const onFocus = vi.fn();
    render(<Reader doc={QUOTE} onFocus={onFocus} />);
    fireEvent.click(await screen.findByRole("button", { name: "Comment on this paragraph (L3)" }));
    expect(lastPlace(onFocus).placement).toStrictEqual({
      startLine: 3, endLine: 3, block: "paragraph", anchor: "> Second quoted paragraph.",
    });
    expect(screen.getByRole("button", { name: "Comment on this quote (L1–3)" })).toBeTruthy();
  });

  it("places selected words inside an item as a highlight, shown on that item", async () => {
    const onFocus = vi.fn();
    const { container } = render(<Reader doc={NUMBERED} onFocus={onFocus} />);
    await screen.findByRole("button", { name: "Comment on this item (L7–9)" });
    const words = [...container.querySelectorAll("li")][1]!;
    const text = [...words.childNodes].flatMap((node) => [node, ...node.childNodes])
      .find((node): node is Text => node instanceof Text && node.data.includes("Pure files"))!;
    const range = document.createRange();
    range.setStart(text, text.data.indexOf("Pure"));
    range.setEnd(text, text.data.indexOf("Pure") + "Pure files".length);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    fireEvent.pointerUp(container.querySelector(".lens-file-comments-scroll")!);
    fireEvent.click(await screen.findByRole("button", { name: "Comment on the selected words" }));
    const focus = lastPlace(onFocus);
    expect(focus.placement).toEqual(expect.objectContaining({ startLine: 8, endLine: 8, quote: "Pure files" }));
    expect(focus.block).toEqual({ start: 7, end: 9, kind: "list_item", part: true });
    await waitFor(() => expect(activeBox(container)).toEqual([`${6 * LINE}px`, `${3 * LINE}px`]));
  });
});

describe("explicit item comments on a changed revision", () => {
  const original = "# Plan\n\n- Verify\n\n---\n\n- Verify\n\n---\n\n- Verify";
  it("hides a placed badge immediately on a changed or unavailable digest and never revives observed drift after undo", async () => {
    const capture = "sha256:" + "1".repeat(64);
    const item = thread(original, "TH-1", 3, 3, { block: "list_item", contentHash: capture });
    const badge = { name: /1 comment on this item \(L3\)/ };
    const view = render(<Reader doc={original} contentHash={capture} marks={[item]} />);
    fireEvent.click(await screen.findByRole("button", badge));
    expect(view.container.querySelector(".lens-file-comments-active")).not.toBeNull();
    for (const contentHash of ["sha256:" + "2".repeat(64), null]) {
      view.rerender(<Reader doc={original} contentHash={contentHash} marks={[item]} />);
      expect(screen.queryByRole("button", badge)).toBeNull();
      expect(view.container.querySelector(".lens-file-comments-active")).toBeNull();
    }
    const drifted = thread(original, "TH-1", 3, 3, { block: "list_item", state: "drifted", contentHash: capture });
    view.rerender(<Reader doc={original} contentHash={capture} marks={[drifted]} />);
    expect(screen.queryByRole("button", badge)).toBeNull();
  });

  it("keeps an unsent explicit item's captured digest when the displayed bytes change", async () => {
    const capture = "sha256:" + "1".repeat(64);
    const changed = "sha256:" + "2".repeat(64);
    const onFocus = vi.fn();
    const view = render(<Reader doc={original} contentHash={capture} onFocus={onFocus} />);
    fireEvent.click(await screen.findByRole("button", { name: "Comment on this item (L3)" }));
    expect(lastPlace(onFocus).placement.contentHash).toBe(capture);
    view.rerender(<Reader doc={original} contentHash={changed} onFocus={onFocus} />);
    await waitFor(() => expect(lastPlace(onFocus).choice?.proved).toBe(false));
    expect(lastPlace(onFocus).placement.contentHash).toBe(capture);
    fireEvent.click(screen.getByRole("button", { name: "Comment on this item (L3)" }));
    expect(lastPlace(onFocus).placement.contentHash).toBe(changed);
  });

  it.each([
    ["deleting an indistinguishable list", "# Plan\n\n- Verify\n\n---\n\n- Verify"],
    ["appending an unrelated footer", original + "\n\nRelease notes."],
  ])("removes the open item's mark and highlight after %s", async (_label, changed) => {
    const item = thread(original, "TH-1", 3, 3, { block: "list_item" });
    const whole = thread(original, "TH-2", 3, 3);
    const view = render(<Reader doc={original} marks={[item, whole]} />);
    fireEvent.click(await screen.findByRole("button", { name: /1 comment on this item \(L3\)/ }));
    expect(view.container.querySelector(".lens-file-comments-active")).not.toBeNull();
    const drifted = thread(original, "TH-1", 3, 3, { block: "list_item", state: "drifted", changeAlias: "FC-1" });
    view.rerender(<Reader doc={changed} marks={[drifted, whole]} />);
    await waitFor(() => expect(screen.queryByRole("button", { name: /comment on this item \(L3\)/ })).toBeNull());
    expect(view.container.querySelector(".lens-file-comments-active")).toBeNull();
    expect(screen.getByRole("button", { name: /1 comment on this list \(L3\)/ })).toBeTruthy();
  });
});
