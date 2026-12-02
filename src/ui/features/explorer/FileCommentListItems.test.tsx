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
// Earl's shape (TH-171): three numbered items, each with continuation lines.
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

  it("keeps a drifted (outdated) item visible in the margin pinned near its old position", async () => {
    const edited = NUMBERED.replace("1. **Ratify", "1. **A new first item?**\n   New.\n   Yes.\n\n1. **Ratify");
    const marks = [thread(NUMBERED, "TH-2", 7, 9, { block: "list_item", state: "drifted" })];
    render(<Reader doc={edited} marks={marks} />);
    const mark = await screen.findByRole("button", { name: /^1 comment on this item \(L7–9\), its text changed or is gone, outdated$/ });
    expect(mark.getAttribute("data-drift")).toBe("drifted");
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

  it("review control: a removed item's thread stays visible without highlighting the next item", async () => {
    const before = "1. Audit\n2. Send invoice";
    const after = "1. Send invoice";
    const mark = thread(before, "TH-1", 1, 1, { block: "list_item", state: "drifted" });
    const { container } = render(<Reader doc={after} marks={[mark]} />);
    fireEvent.click(await screen.findByRole("button", { name: /1 comment.*outdated/ }));
    expect(container.querySelector(".lens-file-comments-active")).toBeNull();
    // Surviving item remains independently commentable.
    expect(screen.getByRole("button", { name: "Comment on this item (L1)" })).toBeTruthy();
  });

  it("R2 review: an outdated quoted comment never paints matching words in replacement text", async () => {
    const highlights = new Map<string, unknown>();
    vi.stubGlobal("CSS", { ...globalThis.CSS, highlights });
    vi.stubGlobal("Highlight", class { constructor(..._ranges: Range[]) {} });
    try {
      const before = "- Audit scheduled\n- Invoice scheduled";
      const after = "- Invoice scheduled";
      const mark = thread(before, "TH-1", 1, 1, { block: "list_item", quote: "scheduled", state: "drifted" });
      const view = render(<Reader doc={after} marks={[mark]} />);
      try {
        fireEvent.click(await screen.findByRole("button", { name: /1 comment.*outdated/ }));
        expect(highlights.has("lens-file-comment-pending")).toBe(false);
      } finally {
        view.unmount();
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("transitions an open outdated fallback panel back to placed when its exact text returns", async () => {
    const before = "1. Audit\n2. Send invoice";
    const after = "1. Send invoice";
    const onFocus = vi.fn();
    const drifted = thread(before, "TH-1", 1, 1, { block: "list_item", state: "drifted" });
    const view = render(<Reader doc={after} marks={[drifted]} onFocus={onFocus} />);
    fireEvent.click(await screen.findByRole("button", { name: /1 comment.*outdated/ }));
    expect(lastPlace(onFocus)).toMatchObject({ originalOnly: true, threadAlias: "TH-1" });
    const restored = thread(before, "TH-1", 1, 1, { block: "list_item", state: "placed" });
    view.rerender(<Reader doc={before} marks={[restored]} onFocus={onFocus} />);
    await waitFor(() => expect(lastPlace(onFocus).originalOnly).toBeUndefined());
    expect(lastPlace(onFocus)).toMatchObject({ block: { start: 1, end: 1, kind: "list_item", part: true }, threadAlias: "TH-1" });
  });

  it("T-777: waits for the matching file preview revision before transitioning an outdated panel back to placed", async () => {
    const before = "1. Audit\n2. Send invoice";
    const after = "1. Send invoice";
    const onFocus = vi.fn();
    const drifted = thread(before, "TH-1", 1, 1, { block: "list_item", state: "drifted" });
    const view = render(<Reader doc={after} marks={[drifted]} onFocus={onFocus} />);
    fireEvent.click(await screen.findByRole("button", { name: /1 comment.*outdated/ }));
    expect(lastPlace(onFocus)).toMatchObject({ originalOnly: true, threadAlias: "TH-1" });
    const callsAfterOpen = onFocus.mock.calls.length;

    // Restored mark arrives before the preview has refreshed (still showing `after`):
    // must remain originalOnly and never briefly activate `1. Send invoice`.
    const restored = thread(before, "TH-1", 1, 1, { block: "list_item", state: "placed" });
    view.rerender(<Reader doc={after} marks={[restored]} onFocus={onFocus} />);
    expect(onFocus.mock.calls.length).toBe(callsAfterOpen);
    expect(lastPlace(onFocus)).toMatchObject({ originalOnly: true, threadAlias: "TH-1" });

    // Once the preview refreshes to `before`, it transitions cleanly to the restored item.
    view.rerender(<Reader doc={before} marks={[restored]} onFocus={onFocus} />);
    await waitFor(() => expect(lastPlace(onFocus).originalOnly).toBeUndefined());
    expect(lastPlace(onFocus)).toMatchObject({
      block: { start: 1, end: 1, kind: "list_item", part: true },
      placement: { startLine: 1, endLine: 1, anchor: "1. Audit" },
      threadAlias: "TH-1",
    });
  });

  it("T-777: waits for updated preview DOM when contents change ahead of an async DOM re-render", async () => {
    const before = "- Audit scheduled\n- Invoice scheduled";
    const onFocus = vi.fn();
    const restored = thread(before, "TH-1", 1, 1, { block: "list_item", quote: "scheduled", state: "placed" });
    const focusOriginal: FileCommentFocus = {
      kind: "place",
      path: PATH,
      block: { start: 1, end: 1, kind: "list_item" },
      blocks: [],
      originalOnly: true,
      placement: { startLine: 1, endLine: 1, block: "list_item", anchor: "- Audit scheduled", quote: "scheduled" },
      threadAlias: "TH-1",
      threadAliases: ["TH-1"],
      intent: "open",
    };

    // Simulate contents already updated to `before` while rendered DOM still holds `after`.
    const view = render(
      <FileCommentMarks path={PATH} contents={before} marks={[restored]} focus={focusOriginal} onFocus={onFocus}>
        <ul data-source-start="1" data-source-end="1" data-block-kind="list">
          <li data-source-part-start="1" data-source-part-end="1" data-block-kind="list_item">Invoice scheduled</li>
        </ul>
      </FileCommentMarks>,
    );
    expect(onFocus).not.toHaveBeenCalled();

    // Once the DOM catches up with `before`, focus transitions out of originalOnly.
    view.rerender(
      <FileCommentMarks path={PATH} contents={before} marks={[restored]} focus={focusOriginal} onFocus={onFocus}>
        <ul data-source-start="1" data-source-end="2" data-block-kind="list">
          <li data-source-part-start="1" data-source-part-end="1" data-block-kind="list_item">Audit scheduled</li>
          <li data-source-part-start="2" data-source-part-end="2" data-block-kind="list_item">Invoice scheduled</li>
        </ul>
      </FileCommentMarks>,
    );
    await waitFor(() => expect(onFocus).toHaveBeenCalledWith(expect.objectContaining({
      kind: "place",
      threadAlias: "TH-1",
      block: expect.objectContaining({ start: 1, end: 1, kind: "list_item", part: true }),
    })));
    expect(lastPlace(onFocus).originalOnly).toBeUndefined();
  });

  it.each([
    ["an ordered Markdown task", "1. [x] Audit", "1. [ ] Send invoice"],
    ["a literal generic code span", "- Use `Map<K, V>` for lookup", "- Send invoice"],
  ])("T-777 review: follows a restored item with %s in the real preview", async (_label, original, replacement) => {
    const onFocus = vi.fn();
    const drifted = thread(original, "TH-1", 1, 1, { block: "list_item", state: "drifted" });
    const restored = thread(original, "TH-1", 1, 1, { block: "list_item", state: "placed" });
    const view = render(<Reader doc={replacement} marks={[drifted]} onFocus={onFocus} />);
    fireEvent.click(await screen.findByRole("button", { name: /1 comment.*outdated/ }));
    expect(lastPlace(onFocus)).toMatchObject({ originalOnly: true, threadAlias: "TH-1" });

    view.rerender(<Reader doc={original} marks={[restored]} onFocus={onFocus} />);
    await waitFor(() => expect(lastPlace(onFocus).originalOnly).toBeUndefined());
    expect(lastPlace(onFocus)).toMatchObject({
      block: { start: 1, end: 1, kind: "list_item", part: true },
      threadAlias: "TH-1",
    });
  });

  it.each([
    ["overlapping stale text", "Do not audit"],
    ["matching geometry after text-only refresh", "Invoice"],
  ])("T-777 review: follows exact rendered content despite %s", async (_label, staleText) => {
    const original = "- Audit";
    const onFocus = vi.fn();
    const restored = thread(original, "TH-1", 1, 1, { block: "list_item", state: "placed" });
    const marks = [restored];
    const originalOnly: FileCommentFocus = {
      kind: "place",
      path: PATH,
      block: { start: 1, end: 1, kind: "list_item" },
      blocks: [],
      originalOnly: true,
      placement: { startLine: 1, endLine: 1, block: "list_item", anchor: original },
      threadAlias: "TH-1",
      threadAliases: ["TH-1"],
      intent: "open",
    };
    const renderPreview = (text: string) => (
      <FileCommentMarks path={PATH} contents={original} marks={marks} focus={originalOnly} onFocus={onFocus}>
        <ul data-source-start="1" data-source-end="1" data-block-kind="list">
          <li data-source-part-start="1" data-source-part-end="1" data-block-kind="list_item">{text}</li>
        </ul>
      </FileCommentMarks>
    );
    const view = render(renderPreview(staleText));
    expect(onFocus).not.toHaveBeenCalled();

    view.rerender(renderPreview("Audit"));
    await waitFor(() => expect(onFocus).toHaveBeenCalled());
    expect(lastPlace(onFocus).originalOnly).toBeUndefined();
  });

  it("T-777 review: waits for matching data-source-revision witness even when text and geometry match", async () => {
    const original = "- Audit";
    const onFocus = vi.fn();
    const restored = thread(original, "TH-1", 1, 1, { block: "list_item", state: "placed" });
    const marks = [restored];
    const originalOnly: FileCommentFocus = {
      kind: "place",
      path: PATH,
      block: { start: 1, end: 1, kind: "list_item" },
      blocks: [],
      originalOnly: true,
      placement: { startLine: 1, endLine: 1, block: "list_item", anchor: original },
      threadAlias: "TH-1",
      threadAliases: ["TH-1"],
      intent: "open",
    };
    const renderWithWitness = (revision: string) => (
      <FileCommentMarks path={PATH} contents={original} marks={marks} focus={originalOnly} onFocus={onFocus}>
        <div data-source-start="1" data-source-end="1" data-block-kind="list" data-source-revision={revision}>
          <ul>
            <li data-source-part-start="1" data-source-part-end="1" data-block-kind="list_item">Audit</li>
          </ul>
        </div>
      </FileCommentMarks>
    );
    const view = render(renderWithWitness("stale-revision"));
    expect(onFocus).not.toHaveBeenCalled();

    const { sourceRevision } = await import("@/ui/features/comments/fileComments");
    view.rerender(renderWithWitness(sourceRevision(original)));
    await waitFor(() => expect(onFocus).toHaveBeenCalled());
    expect(lastPlace(onFocus).originalOnly).toBeUndefined();
  });

  it("T-783: preserves a scheduled scroll when marks refresh within the 80ms delay, and cancels it if drifted", () => {
    vi.useFakeTimers();
    const scrollIntoView = vi.fn();
    const originalScroll = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scrollIntoView;
    try {
      const doc = "1. Audit\n2. Send invoice";
      const placed1 = thread(doc, "TH-1", 1, 1, { block: "list_item", state: "placed" });
      const placed2 = thread(doc, "TH-1", 1, 1, { block: "list_item", state: "placed" });
      const focusPlaced: FileCommentFocus = {
        kind: "place",
        path: PATH,
        block: { start: 1, end: 1, kind: "list_item", part: true },
        blocks: [],
        placement: { startLine: 1, endLine: 1, block: "list_item", anchor: "1. Audit" },
        threadAlias: "TH-1",
        threadAliases: ["TH-1"],
        intent: "open",
      };
      const view = render(
        <FileCommentMarks path={PATH} contents={doc} marks={[placed1]} focus={focusPlaced} onFocus={vi.fn()}>
          <ol data-source-start="1" data-source-end="2" data-block-kind="list">
            <li data-source-part-start="1" data-source-part-end="1" data-block-kind="list_item">Audit</li>
            <li data-source-part-start="2" data-source-part-end="2" data-block-kind="list_item">Send invoice</li>
          </ol>
        </FileCommentMarks>,
      );

      // A marks refresh arrives at 30ms (inside the 80ms delay): scroll must still fire at 80ms.
      vi.advanceTimersByTime(30);
      view.rerender(
        <FileCommentMarks path={PATH} contents={doc} marks={[placed2]} focus={focusPlaced} onFocus={vi.fn()}>
          <ol data-source-start="1" data-source-end="2" data-block-kind="list">
            <li data-source-part-start="1" data-source-part-end="1" data-block-kind="list_item">Audit</li>
            <li data-source-part-start="2" data-source-part-end="2" data-block-kind="list_item">Send invoice</li>
          </ol>
        </FileCommentMarks>,
      );
      expect(scrollIntoView).not.toHaveBeenCalled();
      vi.advanceTimersByTime(55);
      expect(scrollIntoView).toHaveBeenCalledTimes(1);

      // Conversely, opening another item that drifts within 80ms cancels the pending scroll.
      scrollIntoView.mockClear();
      const placedSecond = thread(doc, "TH-2", 2, 2, { block: "list_item", state: "placed" });
      const driftedSecond = thread(doc, "TH-2", 2, 2, { block: "list_item", state: "drifted" });
      const focusSecond: FileCommentFocus = {
        ...focusPlaced,
        block: { start: 2, end: 2, kind: "list_item", part: true },
        placement: { startLine: 2, endLine: 2, block: "list_item", anchor: "2. Send invoice" },
        threadAlias: "TH-2",
        threadAliases: ["TH-2"],
      };
      view.rerender(
        <FileCommentMarks path={PATH} contents={doc} marks={[placed2, placedSecond]} focus={focusSecond} onFocus={vi.fn()}>
          <ol data-source-start="1" data-source-end="2" data-block-kind="list">
            <li data-source-part-start="1" data-source-part-end="1" data-block-kind="list_item">Audit</li>
            <li data-source-part-start="2" data-source-part-end="2" data-block-kind="list_item">Send invoice</li>
          </ol>
        </FileCommentMarks>,
      );
      vi.advanceTimersByTime(30);
      view.rerender(
        <FileCommentMarks path={PATH} contents={doc} marks={[placed2, driftedSecond]} focus={focusSecond} onFocus={vi.fn()}>
          <ol data-source-start="1" data-source-end="2" data-block-kind="list">
            <li data-source-part-start="1" data-source-part-end="1" data-block-kind="list_item">Audit</li>
            <li data-source-part-start="2" data-source-part-end="2" data-block-kind="list_item">Send invoice</li>
          </ol>
        </FileCommentMarks>,
      );
      vi.advanceTimersByTime(100);
      expect(scrollIntoView).not.toHaveBeenCalled();
      view.unmount();
    } finally {
      Element.prototype.scrollIntoView = originalScroll;
      vi.useRealTimers();
    }
  });

  it("opens a change-log thread link on non-blank blockless Markdown via original-only fallback", async () => {
    const onFocus = vi.fn();
    const mark = thread("- Audit", "TH-1", 1, 1, { block: "list_item", state: "placed" });
    render(
      <FileCommentMarks
        path={PATH}
        contents="---\ntitle: frontmatter only\n---"
        marks={[mark]}
        focus={{ kind: "thread", path: PATH, threadAlias: "TH-1" }}
        onFocus={onFocus}
      >
        <div />
      </FileCommentMarks>,
    );
    await waitFor(() => expect(onFocus).toHaveBeenCalledWith(expect.objectContaining({
      kind: "place",
      originalOnly: true,
      threadAlias: "TH-1",
    })));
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

describe("explicit item comments stay visible across edits until closed", () => {
  const original = "# Plan\n\n- Verify\n\n---\n\n- Confirm\n\n---\n\n- Ship";

  it("keeps an item badge visible when contentHash changes or is unavailable and when outdated", async () => {
    const capture = "sha256:" + "1".repeat(64);
    const item = thread(original, "TH-1", 3, 3, { block: "list_item", contentHash: capture });
    const badge = { name: /1 comment on this item \(L3\)/ };
    const view = render(<Reader doc={original} contentHash={capture} marks={[item]} />);
    fireEvent.click(await screen.findByRole("button", badge));
    expect(view.container.querySelector(".lens-file-comments-active")).not.toBeNull();
    for (const contentHash of ["sha256:" + "2".repeat(64), null]) {
      view.rerender(<Reader doc={original} contentHash={contentHash} marks={[item]} />);
      expect(screen.getByRole("button", badge)).toBeTruthy();
      expect(view.container.querySelector(".lens-file-comments-active")).not.toBeNull();
    }
    const drifted = thread(original, "TH-1", 3, 3, { block: "list_item", state: "drifted", contentHash: capture });
    view.rerender(<Reader doc={original} contentHash={capture} marks={[drifted]} />);
    const outdated = screen.getByRole("button", { name: /1 comment on this item \(L3\), its text changed or is gone, outdated/ });
    expect(outdated.getAttribute("data-drift")).toBe("drifted");
  });

  it("re-anchors a list item on line insertion above and line deletion, and keeps it pinned when anchor text is removed", async () => {
    // Line insertion above moves "- Confirm" from L7 to L9.
    const inserted = "# Plan\n\nIntro line\n\n- Verify\n\n---\n\n- Confirm\n\n---\n\n- Ship";
    const movedDown = thread(original, "TH-1", 7, 7, { block: "list_item" });
    movedDown.thread.location = { ...movedDown.thread.location!, startLine: 9, endLine: 9, state: "placed" };
    const view = render(<Reader doc={inserted} marks={[movedDown]} />);
    expect(await screen.findByRole("button", { name: "1 comment on this item (L9)" })).toBeTruthy();

    // Line deletion above moves "- Confirm" up to L3.
    const deletedAbove = "# Plan\n\n- Confirm\n\n- Ship";
    const movedUp = thread(original, "TH-1", 7, 7, { block: "list_item" });
    movedUp.thread.location = { ...movedUp.thread.location!, startLine: 3, endLine: 3, state: "placed" };
    view.rerender(<Reader doc={deletedAbove} marks={[movedUp]} />);
    expect(await screen.findByRole("button", { name: "1 comment on this item (L3)" })).toBeTruthy();

    // Anchor text completely removed: stays visible as outdated pinned near old position without hijacking the surviving paragraph.
    const removedAnchor = "# Plan\n\nOnly heading and summary remain.";
    const outdated = thread(original, "TH-1", 7, 7, { block: "list_item", state: "drifted", changeAlias: "FC-1" });
    outdated.thread.location = { ...outdated.thread.location!, startLine: 3, endLine: 3, state: "drifted", changeAlias: "FC-1" };
    view.rerender(<Reader doc={removedAnchor} marks={[outdated]} />);
    const pinned = await screen.findByRole("button", { name: /1 comment on this item \(L7\), its text changed or is gone, outdated/ });
    expect(pinned.getAttribute("data-drift")).toBe("drifted");
    expect(screen.getByRole("button", { name: "Comment on this paragraph (L3)" })).toBeTruthy();
  });

  it("keeps an outdated thread visible even when the entire file is emptied", async () => {
    const onFocus = vi.fn();
    const outdated = thread(original, "TH-1", 3, 3, { block: "list_item", state: "drifted", changeAlias: "FC-1" });
    render(<Reader doc="" marks={[outdated]} onFocus={onFocus} />);
    const mark = await screen.findByRole("button", { name: /1 comment on this item \(L3\), its text changed or is gone, outdated/ });
    expect(mark.getAttribute("data-drift")).toBe("drifted");
    fireEvent.click(mark);
    expect(lastPlace(onFocus)).toMatchObject({ originalOnly: true, threadAlias: "TH-1", threadAliases: ["TH-1"] });
  });

  it("re-proves an unsent item choice across unrelated edits and invalidates it only when the item's own text changes", async () => {
    const capture = "sha256:" + "1".repeat(64);
    const changed = "sha256:" + "2".repeat(64);
    const onFocus = vi.fn();
    const view = render(<Reader doc={original} contentHash={capture} onFocus={onFocus} />);
    fireEvent.click(await screen.findByRole("button", { name: "Comment on this item (L3)" }));
    expect(lastPlace(onFocus).placement.contentHash).toBe(capture);
    // Unrelated footer edit keeps the item's exact text proved.
    view.rerender(<Reader doc={original + "\n\nFooter."} contentHash={changed} onFocus={onFocus} />);
    await waitFor(() => expect(lastPlace(onFocus).choice?.proved).toBe(true));
    await waitFor(() => expect(lastPlace(onFocus).placement.contentHash).toBe(changed));
    // Editing the item's own text invalidates the unsent draft's proof until re-picked.
    view.rerender(<Reader doc={original.replace("- Verify", "- Rewritten")} contentHash={changed} onFocus={onFocus} />);
    await waitFor(() => expect(lastPlace(onFocus).choice?.proved).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Comment on this item (L3)" }));
    expect(lastPlace(onFocus).placement.contentHash).toBe(changed);
  });
});
