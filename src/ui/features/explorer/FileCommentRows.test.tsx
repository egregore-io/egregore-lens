// @vitest-environment jsdom
// Comments on a table row in the Files reader, through the real wrappers: the
// reader's source-mapped Markdown inside the comment margin. A row is one
// source line, so a row comment is an ordinary file comment on that line
// (block `table`, the row's source as its anchor); whole-table comments stay
// on the table. jsdom has no layout: positions come from a set 30 px per
// source line, read from the elements' own source attributes.
import { useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CommentThreadView } from "@/ports/comments/CommentsPort";
import {
  FileCommentMarks,
  type FileCommentFocus,
  type FileCommentMark,
} from "@/ui/features/comments/fileReader";
import { SourceMappedMarkdown } from "./SourceMappedMarkdown";

const PATH = "/repo/docs/plan.md";
const DOC = [
  "# Plan", // 1
  "",
  "| Step | Owner |", // 3: header row
  "| ---- | ----- |", // 4: delimiter
  "| Build | Alpha |", // 5
  "| Test | Grace |", // 6
  "| Ship | Linus |", // 7
  "",
  "Done.", // 9
].join("\n");
const LINE = 30;

function box(top: number, height: number): DOMRect {
  return { top, height, bottom: top + height, left: 0, right: 600, width: 600, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
}

beforeEach(() => {
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function rect(this: Element) {
    const row = this.getAttribute("data-source-row");
    if (row) return box((Number(row) - 1) * LINE, LINE);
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

function thread(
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
        path: PATH, block: "table", anchor: DOC.split("\n").slice(startLine - 1, endLine).join("\n"), startLine, endLine,
        placedStartLine: startLine, placedEndLine: endLine, state: "placed", changeAlias: null, ...extra,
      },
    },
  };
}

function Reader({
  marks = [],
  onFocus = () => undefined,
  initial = null,
  readOnly = false,
}: {
  marks?: FileCommentMark[];
  onFocus?: (focus: FileCommentFocus) => void;
  initial?: FileCommentFocus | null;
  readOnly?: boolean;
}) {
  const [focus, setFocus] = useState<FileCommentFocus | null>(initial);
  return (
    <FileCommentMarks
      path={PATH}
      contents={DOC}
      marks={marks}
      focus={focus}
      readOnly={readOnly}
      onFocus={(next) => {
        onFocus(next);
        setFocus(next);
      }}
    >
      <SourceMappedMarkdown markdown={DOC} />
    </FileCommentMarks>
  );
}

const ROW = (line: number, row: "header" | "body" = "body") => ({ start: line, end: line, kind: "table", row });

function placeOn(start: number, end: number) {
  return { startLine: start, endLine: end, block: "table", anchor: DOC.split("\n").slice(start - 1, end).join("\n") };
}

function textOf(container: HTMLElement, line: number, cell: number): Text {
  return container.querySelector(`[data-source-row="${line}"]`)!.querySelectorAll("td, th")[cell]!.firstChild as Text;
}

function select(start: Text, startOffset: number, end: Text, endOffset: number, container: HTMLElement) {
  const range = document.createRange();
  range.setStart(start, startOffset);
  range.setEnd(end, endOffset);
  window.getSelection()!.removeAllRanges();
  window.getSelection()!.addRange(range);
  fireEvent.pointerUp(container.querySelector(".lens-file-comments-scroll")!);
}

describe("comments on table rows", () => {
  it("review: an unrelated paragraph appearing cannot grow my header-to-first-row draft into a whole-table comment", async () => {
    let measured = ()=>{};
    vi.stubGlobal("ResizeObserver", class { constructor(callback:()=>void){measured=callback} observe(){} disconnect(){} unobserve(){} });
    const placed = vi.fn();
    function Live({md}:{md:string}) {
      const [focus,setFocus] = useState<FileCommentFocus|null>(null);
      return <FileCommentMarks path={PATH} contents={md} marks={[]} focus={focus} onFocus={next=>{placed(next);setFocus(next);}}>
        <SourceMappedMarkdown markdown={md}/>
      </FileCommentMarks>;
    }
    const pane = render(<Live md={DOC}/>);
    fireEvent.click(await screen.findByRole("button",{name:"Comment on this header row (L3)"}));
    fireEvent.click(screen.getByRole("button",{name:"Comment on this row (L5)"}),{shiftKey:true});
    expect(placed.mock.lastCall![0].placement).toEqual(placeOn(3,5));
    pane.rerender(<Live md={DOC+"\n\nUnrelated note"}/>);
    await screen.findByText("Unrelated note");
    act(()=>measured());
    vi.unstubAllGlobals();
    expect(placed.mock.lastCall![0].placement).toEqual(placeOn(3,5));
  });
  it("gives the header row and every body row its own comment control, never the delimiter, and keeps the table's", async () => {
    render(<Reader />);
    expect(await screen.findByRole("button", { name: "Comment on this header row (L3)" })).toBeTruthy();
    for (const line of [5, 6, 7]) {
      expect(screen.getByRole("button", { name: `Comment on this row (L${line})` })).toBeTruthy();
    }
    expect(screen.queryByRole("button", { name: /\(L4\)/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Comment on this table (L3–7)" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Comment on this paragraph (L9)" })).toBeTruthy();
  });

  it("opens the panel on the row's own line with the row's source as the anchor (no new placement shape)", async () => {
    const onFocus = vi.fn();
    render(<Reader onFocus={onFocus} />);
    fireEvent.click(await screen.findByRole("button", { name: "Comment on this row (L6)" }));
    const focus = onFocus.mock.lastCall![0] as Extract<FileCommentFocus, { kind: "place" }>;
    expect(focus).toEqual(expect.objectContaining({ kind: "place", path: PATH, block: ROW(6), threadAlias: undefined }));
    expect(focus.placement).toStrictEqual(placeOn(6, 6));
    fireEvent.click(screen.getByRole("button", { name: "Comment on this header row (L3)" }));
    expect(onFocus.mock.lastCall![0]).toEqual(expect.objectContaining({ block: ROW(3, "header"), placement: placeOn(3, 3) }));
    // The whole table is still one comment away.
    fireEvent.click(screen.getByRole("button", { name: "Comment on this table (L3–7)" }));
    expect(onFocus.mock.lastCall![0]).toEqual(expect.objectContaining({
      block: { start: 3, end: 7, kind: "table" }, placement: placeOn(3, 7),
    }));
  });

  it("counts a row's comments on the row and keeps whole-table comments on the table", async () => {
    const onFocus = vi.fn();
    const marks = [
      thread("TH-1", 6, 6),
      thread("TH-2", 5, 5, { quote: "Alpha" }),
      thread("TH-3", 3, 7),
      // A whole-table comment placed again after a row was appended under it.
      thread("TH-4", 3, 6),
    ];
    render(<Reader marks={marks} onFocus={onFocus} />);
    const row = await screen.findByRole("button", { name: /^1 comment on this row \(L6\)/ });
    expect(row.textContent).toBe("1");
    expect(screen.getByRole("button", { name: /^1 comment on this row \(L5\)/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /^2 comments on this table \(L3–7\)/ }).textContent).toBe("2");
    expect(screen.getByRole("button", { name: "Comment on this header row (L3)" })).toBeTruthy();
    fireEvent.click(row);
    expect(onFocus.mock.lastCall![0]).toEqual(expect.objectContaining({ block: ROW(6), threadAlias: "TH-1" }));
  });

  it("highlights the selected thread's row, a range thread's rows, and the whole table for a table thread", async () => {
    const marks = [thread("TH-1", 6, 6), thread("TH-5", 5, 7), thread("TH-3", 3, 7)];
    const { container } = render(<Reader marks={marks} />);
    const active = () => container.querySelector<HTMLElement>(".lens-file-comments-active");
    fireEvent.click(await screen.findByRole("button", { name: /^1 comment on this row \(L6\)/ }));
    await waitFor(() => expect([active()?.style.top, active()?.style.height]).toEqual([`${5 * LINE}px`, `${LINE}px`]));
    fireEvent.click(screen.getByRole("button", { name: /^1 comment on this row \(L5\)/ }));
    await waitFor(() => expect([active()?.style.top, active()?.style.height]).toEqual([`${4 * LINE}px`, `${3 * LINE}px`]));
    fireEvent.click(screen.getByRole("button", { name: /^1 comment on this table \(L3–7\)/ }));
    await waitFor(() => expect([active()?.style.top, active()?.style.height]).toEqual([`${2 * LINE}px`, `${5 * LINE}px`]));
  });

  it("draws each row's control beside its row and the table's own at the table's bottom edge, clear of the header row", async () => {
    render(<Reader marks={[thread("TH-1", 6, 6)]} />);
    const header = await screen.findByRole("button", { name: "Comment on this header row (L3)" });
    expect(header.style.top).toBe(`${2 * LINE}px`);
    expect(screen.getByRole("button", { name: /^1 comment on this row \(L6\)/ }).style.top).toBe(`${5 * LINE}px`);
    const table = screen.getByRole("button", { name: "Comment on this table (L3–7)" });
    expect(table.getAttribute("data-edge")).toBe("end");
    expect(table.style.top).toBe(`${7 * LINE}px`);
    // Other sections keep their place at their top.
    expect(screen.getByRole("button", { name: "Comment on this paragraph (L9)" }).style.top).toBe(`${8 * LINE}px`);
  });

  it("comments on adjacent rows chosen by selecting across them, on those rows' lines", async () => {
    const onFocus = vi.fn();
    const { container } = render(<Reader onFocus={onFocus} />);
    await screen.findByRole("button", { name: "Comment on this row (L5)" });
    select(textOf(container, 5, 0), 1, textOf(container, 6, 1), 3, container);
    fireEvent.click(await screen.findByRole("button", { name: "Comment on the selected rows" }));
    expect(onFocus.mock.lastCall![0]).toEqual(expect.objectContaining({ block: { start: 5, end: 6, kind: "table", row: "body" } }));
    expect((onFocus.mock.lastCall![0] as Extract<FileCommentFocus, { kind: "place" }>).placement).toStrictEqual(placeOn(5, 6));
    const active = container.querySelector<HTMLElement>(".lens-file-comments-active");
    expect([active?.style.top, active?.style.height]).toEqual([`${4 * LINE}px`, `${2 * LINE}px`]);
    // From the header row down: the table's (where the new thread will show), on the chosen lines.
    select(textOf(container, 3, 0), 0, textOf(container, 5, 0), 2, container);
    fireEvent.click(await screen.findByRole("button", { name: "Comment on the selected rows" }));
    expect(onFocus.mock.lastCall![0]).toEqual(expect.objectContaining({
      block: { start: 3, end: 7, kind: "table" }, placement: placeOn(3, 5),
    }));
  });

  it("extends the chosen row to another row with Shift (click or Shift+Enter on its control)", async () => {
    const onFocus = vi.fn();
    render(<Reader onFocus={onFocus} />);
    fireEvent.click(await screen.findByRole("button", { name: "Comment on this row (L7)" }));
    // Keyboard activation of a button is a click carrying the modifier keys.
    fireEvent.click(screen.getByRole("button", { name: "Comment on this row (L5)" }), { shiftKey: true });
    expect(onFocus.mock.lastCall![0]).toEqual(expect.objectContaining({
      block: { start: 5, end: 7, kind: "table", row: "body" }, placement: placeOn(5, 7),
    }));
    // A plain click starts over on one row.
    fireEvent.click(screen.getByRole("button", { name: "Comment on this row (L6)" }));
    expect(onFocus.mock.lastCall![0]).toEqual(expect.objectContaining({ block: ROW(6), placement: placeOn(6, 6) }));
  });

  it("places words selected inside one row as a highlight on that row", async () => {
    const onFocus = vi.fn();
    const { container } = render(<Reader onFocus={onFocus} />);
    await screen.findByRole("button", { name: "Comment on this row (L6)" });
    const grace = textOf(container, 6, 1);
    select(grace, 0, grace, 5, container);
    fireEvent.click(await screen.findByRole("button", { name: "Comment on the selected words" }));
    expect(onFocus.mock.lastCall![0]).toEqual(expect.objectContaining({
      block: ROW(6), placement: { ...placeOn(6, 6), quote: "Grace" },
    }));
  });

  it("shows the existing drift and edit marks on the row a comment was left on", async () => {
    const marks = [
      thread("TH-6", 6, 6, { state: "drifted", anchor: "| Test | Grace Hopper |", changeAlias: "FC-1" }),
      thread("TH-7", 7, 7, { state: "edited", anchor: "| Ship | Linus T |", changeAlias: "FC-1" }),
    ];
    render(<Reader marks={marks} />);
    expect(
      await screen.findByRole("button", { name: /^1 comment on this table \(L6\), its text changed or is gone, outdated/ }),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: /^1 comment on this row \(L7\), its text was edited/ })).toBeTruthy();
  });

  it("offers no row controls when comments are read-only, and still shows a row's comments", async () => {
    render(<Reader marks={[thread("TH-1", 6, 6)]} readOnly />);
    expect(await screen.findByRole("button", { name: /^1 comment on this row \(L6\)/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Comment on/ })).toBeNull();
  });
});
