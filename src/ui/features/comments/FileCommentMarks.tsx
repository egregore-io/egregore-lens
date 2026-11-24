// The file reader's comment margin (C40 port views only): a mark with a
// count beside each rendered section that has comments, an add mark on the
// section under the pointer, and the active section's faint highlight. Marks
// are absolutely placed in the reader's right gutter, so they never move the
// document. Clicking one asks the host to open the thread beside the file.
//
// Each row of a Markdown table (header and body rows) is a section of its
// own, inside its block: its marks sit beside the row. A table's own marks
// (any section whose first line is a row) sit at its bottom edge instead, so
// they never cover the header row's. Selecting across rows of one table, or
// Shift on another row's mark (Shift+Enter from the keyboard), comments on
// those rows' lines; from the header row down it is the table's.
import "./file-comments.css";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { CircleCheck, MessageCircle, MessageSquarePlus, PencilLine, TriangleAlert } from "lucide-react";
import { CommentAuthorAvatar } from "./CommentThreadParts";
import { caretAt, findTextRange, paintHighlight } from "./fileCommentHighlights";
import {
  SOURCE_BLOCK_SELECTOR,
  SOURCE_END_ATTRIBUTE,
  SOURCE_ROW_ATTRIBUTE,
  SOURCE_ROW_SELECTOR,
  SOURCE_START_ATTRIBUTE,
  blockKey,
  blockPlacement,
  lineLabel,
  readSourceBlock,
  readSourceRow,
  sectionName,
  selectionPlacement,
  sourceLines,
  threadHome,
  type FileCommentFocus,
  type SourceBlock,
} from "./fileComments";
import type { FileCommentMark } from "./useFileComments";

/**
 * A rendered section with where it sits in the document. A table row also
 * names the section it is in (`parent`) and which of that section's tables.
 */
type MeasuredBlock = SourceBlock & { key: string; top: number; height: number; parent?: string; table?: number };

/**
 * Selected words inside one section (a block, or one table row), or a
 * selection across rows of one table (`rows`, their first and last lines),
 * and where the selection ends.
 */
type PendingSelection = {
  block: SourceBlock;
  text: string;
  top: number;
  left: number;
  rows?: { first: number; last: number };
};

export const SAVED_HIGHLIGHT = "lens-file-comment";
export const PENDING_HIGHLIGHT = "lens-file-comment-pending";

function sourceElement(node: Node, content: Element): Element | null {
  const element = node instanceof Element ? node : node.parentElement;
  const found = element?.closest(SOURCE_BLOCK_SELECTOR) ?? null;
  return found && content.contains(found) ? found : null;
}

/** The table row `node` is in, inside `section`. */
function rowElement(node: Node, section: Element): Element | null {
  const element = node instanceof Element ? node : node.parentElement;
  const found = element?.closest(SOURCE_ROW_SELECTOR) ?? null;
  return found && section.contains(found) ? found : null;
}

/** The section's source lines only, as the panel and placements take them. */
function spanOf(block: SourceBlock): SourceBlock {
  return block.row
    ? { start: block.start, end: block.end, kind: block.kind, row: block.row }
    : { start: block.start, end: block.end, kind: block.kind };
}

function sameSection(a: Pick<SourceBlock, "start" | "end" | "row">, b: Pick<SourceBlock, "start" | "end" | "row">): boolean {
  return a.start === b.start && a.end === b.end && Boolean(a.row) === Boolean(b.row);
}

/** The rendered element of a section (a row by its line, rows by the first, others by their span). */
function sectionSelector(block: Pick<SourceBlock, "start" | "end" | "row">): string {
  return block.row
    ? `[${SOURCE_ROW_ATTRIBUTE}="${block.start}"]`
    : `[${SOURCE_START_ATTRIBUTE}="${block.start}"][${SOURCE_END_ATTRIBUTE}="${block.end}"]`;
}

function sameLayout(a: readonly MeasuredBlock[], b: readonly MeasuredBlock[]): boolean {
  return a.length === b.length && a.every((block, index) => {
    const other = b[index];
    return block.key === other.key && block.kind === other.kind && block.row === other.row
      && block.parent === other.parent && block.table === other.table
      && Math.abs(block.top - other.top) < 0.5 && Math.abs(block.height - other.height) < 0.5;
  });
}

export type FileCommentMarksProps = {
  path: string;
  /** The source text the rendered blocks were made from. */
  contents: string;
  marks: readonly FileCommentMark[];
  focus: FileCommentFocus | null;
  onFocus: (focus: FileCommentFocus) => void;
  /** Classes of the scrolling document (the host's reader surface). */
  scrollClassName?: string;
  /** No add marks (a read-only or unavailable store). */
  readOnly?: boolean;
  /** The source-mapped rendering. */
  children: ReactNode;
};

export function FileCommentMarks({
  path,
  contents,
  marks,
  focus,
  onFocus,
  scrollClassName,
  readOnly = false,
  children,
}: FileCommentMarksProps) {
  const contentRef = useRef<HTMLDivElement>(null);
  const [layout, setLayout] = useState<readonly MeasuredBlock[]>([]);
  const [hovered, setHovered] = useState<string | null>(null);
  const [hoveredRow, setHoveredRow] = useState<string | null>(null);
  const lines = useMemo(() => sourceLines(contents), [contents]);

  const measure = useCallback(() => {
    const content = contentRef.current;
    if (!content) return;
    const origin = content.getBoundingClientRect();
    const next: MeasuredBlock[] = [];
    for (const element of content.querySelectorAll(SOURCE_BLOCK_SELECTOR)) {
      const span = readSourceBlock(element);
      if (!span) continue;
      const rect = element.getBoundingClientRect();
      const key = blockKey(span);
      next.push({ ...span, key, top: rect.top - origin.top, height: rect.height });
      // Its table rows, each one line inside it.
      const tables = new Map<Element | null, number>();
      const seen = new Set<number>();
      for (const row of element.querySelectorAll(SOURCE_ROW_SELECTOR)) {
        const line = readSourceRow(row);
        if (line === null || line < span.start || line > span.end || seen.has(line)) continue;
        seen.add(line);
        const table = row.closest("table");
        if (!tables.has(table)) tables.set(table, tables.size);
        const box = row.getBoundingClientRect();
        next.push({
          start: line, end: line, kind: "table", row: row.closest("thead") ? "header" : "body",
          key: `${key}/${line}`, top: box.top - origin.top, height: box.height, parent: key, table: tables.get(table),
        });
      }
    }
    setLayout((previous) => (sameLayout(previous, next) ? previous : next));
  }, []);

  useLayoutEffect(() => {
    measure();
  }, [measure, contents, marks]);

  useEffect(() => {
    const content = contentRef.current;
    if (!content || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => measure());
    observer.observe(content);
    return () => observer.disconnect();
  }, [measure]);

  // A comment belongs to the section its text is in now (a table row when it
  // starts on one).
  const byBlock = useMemo(() => {
    const groups = new Map<string, FileCommentMark[]>();
    for (const mark of marks) {
      const location = mark.thread.location;
      if (!location || location.path !== path) continue;
      const home = threadHome(layout, location);
      if (!home) continue;
      groups.set(home.key, [...(groups.get(home.key) ?? []), mark]);
    }
    return groups;
  }, [layout, marks, path]);

  const blocks = useMemo<SourceBlock[]>(() => layout.map(spanOf), [layout]);

  /** Rows `first`..`last` of one table, when both are rows of the same table. */
  const rowsBetween = useCallback((first: number, last: number): MeasuredBlock[] | null => {
    const from = layout.find((block) => block.row && block.start === Math.min(first, last));
    const to = layout.find((block) => block.row && block.start === Math.max(first, last));
    if (!from || !to || from.parent !== to.parent || from.table !== to.table) return null;
    return layout.filter((block) => block.row && block.parent === from.parent && block.table === from.table
      && block.start >= from.start && block.start <= to.start);
  }, [layout]);

  // After the text changed, keep the open panel on the same block: follow
  // its thread, else the section with the same lines' text.
  const focusRef = useRef(focus);
  focusRef.current = focus;
  useEffect(() => {
    const current = focusRef.current;
    if (!current || current.path !== path || !layout.length) return;
    if (current.kind === "thread") {
      // Another view (the change log) asked for a thread: open its section.
      const location = marks.find((mark) => mark.thread.alias === current.threadAlias)?.thread.location;
      const home = location ? threadHome(layout, location) : null;
      if (!home) return;
      const span = spanOf(home);
      onFocus({
        kind: "place", path, block: span, blocks, placement: blockPlacement(lines, span), threadAlias: current.threadAlias,
      });
      return;
    }
    if (current.kind !== "place") return;
    // Adjacent rows are no one section: they are there while both ends are rows of one table.
    const rowRange = Boolean(current.block.row) && current.block.start !== current.block.end;
    const sameSpan: SourceBlock | undefined = rowRange
      ? (rowsBetween(current.block.start, current.block.end) ? current.block : undefined)
      : layout.find((block) => sameSection(block, current.block));
    const sameBlocks = current.blocks.length === blocks.length
      && current.blocks.every((block, index) => sameSection(block, blocks[index]));
    if (sameSpan && sameBlocks) return;
    const thread = current.threadAlias
      ? marks.find((mark) => mark.thread.alias === current.threadAlias)?.thread.location
      : null;
    const home = thread
      ? threadHome(layout, thread)
      : layout.find((block) => blockPlacement(lines, block).anchor === current.placement.anchor) ?? sameSpan;
    if (!home) return;
    const placement = current.placement.quote ? current.placement : blockPlacement(lines, home);
    // A rendered block's placement, no longer the code view's exact lines.
    const { exact: _exact, ...rest } = current;
    onFocus({ ...rest, block: spanOf(home), blocks, placement });
  }, [blocks, layout, lines, marks, onFocus, path, rowsBetween]);

  const open = (block: MeasuredBlock, threadAlias?: string) => {
    const span = spanOf(block);
    onFocus({ kind: "place", path, block: span, blocks, placement: blockPlacement(lines, span), threadAlias });
  };

  /**
   * Comment on rows `first`..`last` of one table (their lines). From the
   * header row down the comment is the table's (its section's), so the panel
   * opens there; otherwise on the rows.
   */
  const openRows = (first: number, last: number) => {
    const rows = rowsBetween(first, last);
    if (!rows?.length) return;
    const top = rows[0];
    const bottom = rows[rows.length - 1];
    if (top === bottom) {
      open(top);
      return;
    }
    const placement = blockPlacement(lines, { start: top.start, end: bottom.end, kind: "table" });
    const owner = top.row === "header" ? layout.find((block) => block.key === top.parent) : null;
    const block: SourceBlock = owner ? spanOf(owner) : { start: top.start, end: bottom.end, kind: "table", row: "body" };
    onFocus({ kind: "place", path, block, blocks, placement });
  };

  /** A row's mark or add mark: Shift extends the rows being commented on to it. */
  const choose = (block: MeasuredBlock, shift: boolean, threadAlias?: string) => {
    const chosen = focus?.kind === "place" && focus.path === path && !focus.exact ? focus.placement : null;
    const from = shift && block.row && chosen && rowsBetween(chosen.startLine, chosen.endLine) ? chosen : null;
    if (from && rowsBetween(from.startLine, block.start)) {
      openRows(Math.min(from.startLine, block.start), Math.max(from.endLine, block.end));
      return;
    }
    open(block, threadAlias);
  };

  // Highlighted words stay highlighted: every open, located comment with a
  // quote, plus the words of a highlight being written. Painted with the
  // Custom Highlight API, so the document's elements never change.
  const highlighted = useRef<{ range: Range; block: MeasuredBlock; alias: string }[]>([]);
  useEffect(() => {
    const content = contentRef.current;
    if (!content) return;
    const elementFor = (block: SourceBlock) =>
      content.querySelector(sectionSelector(block));
    const found: { range: Range; block: MeasuredBlock; alias: string }[] = [];
    for (const mark of marks) {
      const location = mark.thread.location;
      if (!location?.quote || location.path !== path || location.state === "drifted" || mark.thread.state !== "open") continue;
      const home = threadHome(layout, location);
      const element = home ? elementFor(home) : null;
      const range = element ? findTextRange(element, location.quote) : null;
      if (home && range) found.push({ range, block: home, alias: mark.thread.alias });
    }
    highlighted.current = found;
    const pendingQuote = focus?.kind === "place" && focus.path === path ? focus.placement.quote : undefined;
    const pendingElement = pendingQuote && focus?.kind === "place" ? elementFor(focus.block) : null;
    const pending = pendingElement && pendingQuote ? findTextRange(pendingElement, pendingQuote) : null;
    const clearSaved = paintHighlight(SAVED_HIGHLIGHT, found.map((entry) => entry.range));
    const clearPending = paintHighlight(PENDING_HIGHLIGHT, pending ? [pending] : []);
    return () => {
      clearSaved();
      clearPending();
    };
  }, [contents, focus, layout, marks, path]);

  // Opening a comment keeps its section in view while the panel takes its room.
  const shown = useRef<string | null>(null);
  useEffect(() => {
    if (focus?.kind !== "place" || focus.path !== path) {
      shown.current = null;
      return;
    }
    const key = `${focus.block.row ? "row:" : ""}${blockKey(focus.block)}|${focus.threadAlias ?? ""}|${focus.placement.quote ?? ""}`;
    if (key === shown.current) return;
    shown.current = key;
    const selector = sectionSelector(focus.block);
    const timer = window.setTimeout(() => {
      contentRef.current?.querySelector(selector)?.scrollIntoView?.({ block: "nearest" });
    }, 80);
    return () => window.clearTimeout(timer);
  }, [focus, path]);

  // Selected words inside one section offer a Comment button beside them.
  const [selection, setSelection] = useState<PendingSelection | null>(null);
  const readSelection = useCallback(() => {
    const content = contentRef.current;
    const selected = typeof window === "undefined" ? null : window.getSelection();
    if (!content || !selected || selected.isCollapsed || selected.rangeCount === 0) {
      setSelection(null);
      return;
    }
    const range = selected.getRangeAt(0);
    const start = sourceElement(range.startContainer, content);
    const end = sourceElement(range.endContainer, content);
    const span = start && start === end ? readSourceBlock(start) : null;
    const text = selected.toString().trim();
    if (!start || !span || !text) {
      setSelection(null);
      return;
    }
    // Inside a table: words in one row are that row's; across rows of one
    // table, the rows themselves.
    const firstRow = rowElement(range.startContainer, start);
    const lastRow = rowElement(range.endContainer, start);
    const first = firstRow ? readSourceRow(firstRow) : null;
    const last = lastRow ? readSourceRow(lastRow) : null;
    let target: SourceBlock = span;
    let rows: PendingSelection["rows"];
    if (firstRow && lastRow && first !== null && last !== null) {
      if (firstRow === lastRow) {
        target = { start: first, end: first, kind: "table", row: firstRow.closest("thead") ? "header" : "body" };
      } else if (firstRow.closest("table") === lastRow.closest("table")) {
        rows = { first: Math.min(first, last), last: Math.max(first, last) };
      }
    }
    // Where the selection ends (its section when a range cannot be measured).
    const rect = typeof range.getBoundingClientRect === "function"
      ? range.getBoundingClientRect()
      : (lastRow ?? start).getBoundingClientRect();
    const origin = content.getBoundingClientRect();
    setSelection({ block: target, text, top: rect.top - origin.top, left: rect.right - origin.left, ...(rows ? { rows } : {}) });
  }, []);
  useEffect(() => {
    const collapse = () => {
      const selected = window.getSelection();
      if (!selected || selected.isCollapsed) setSelection(null);
    };
    document.addEventListener("selectionchange", collapse);
    return () => document.removeEventListener("selectionchange", collapse);
  }, []);
  const commentOnSelection = () => {
    if (!selection) return;
    if (selection.rows) {
      openRows(selection.rows.first, selection.rows.last);
    } else {
      onFocus({
        kind: "place", path, block: selection.block, blocks,
        placement: selectionPlacement(lines, selection.block, selection.text),
      });
    }
    window.getSelection()?.removeAllRanges();
    setSelection(null);
  };

  // A click on highlighted words opens their thread.
  const openHighlight = (event: ReactMouseEvent<HTMLDivElement>) => {
    const selected = window.getSelection();
    if (selected && !selected.isCollapsed) return;
    const caret = caretAt(event.clientX, event.clientY);
    if (!caret) return;
    const hit = highlighted.current.find(({ range }) => {
      try {
        return range.isPointInRange(caret.node, caret.offset)
          && !(caret.node === range.endContainer && caret.offset === range.endOffset);
      } catch {
        return false;
      }
    });
    if (hit) open(hit.block, hit.alias);
  };

  const track = (event: ReactPointerEvent<HTMLDivElement>) => {
    const content = contentRef.current;
    if (!content) return;
    const y = event.clientY - content.getBoundingClientRect().top;
    const over = (block: MeasuredBlock) => y >= block.top && y < block.top + Math.max(block.height, 1);
    const under = layout.find((block) => !block.row && over(block));
    const row = under ? layout.find((block) => block.parent === under.key && over(block)) : undefined;
    setHovered(under?.key ?? null);
    setHoveredRow(row?.key ?? null);
  };

  const placed = focus?.kind === "place" && focus.path === path ? focus : null;
  // The section the panel is open on (its marks show as active).
  const active = placed ? layout.find((block) => sameSection(block, placed.block)) ?? null : null;
  // What is highlighted: the open thread's lines, else the lines being
  // commented on, as rows when they are rows (not all of a table), else the
  // section the panel is open on.
  const wash = ((): { top: number; height: number } | null => {
    if (!placed) return null;
    const location = placed.threadAlias
      ? marks.find((mark) => mark.thread.alias === placed.threadAlias)?.thread.location
      : null;
    const chosen = location && location.path === path ? location : placed.placement;
    const first = layout.find((block) => block.row && block.start === chosen.startLine);
    if (first) {
      const rows = layout.filter((block) => block.row && block.parent === first.parent && block.table === first.table
        && block.start >= first.start && block.start <= chosen.endLine);
      const owner = layout.find((block) => block.key === first.parent);
      const whole = owner && chosen.startLine === owner.start && chosen.endLine >= owner.end;
      const last = rows[rows.length - 1] ?? first;
      if (!whole) return { top: first.top, height: last.top + last.height - first.top };
    }
    return active ? { top: active.top, height: active.height } : null;
  })();

  // The margin, in reading order: each section, then its rows. A table's own
  // marks (its first line is a row) come after its rows, at its bottom edge.
  const items = useMemo(() => {
    const rowsOf = new Map<string, MeasuredBlock[]>();
    for (const entry of layout) {
      if (entry.parent) rowsOf.set(entry.parent, [...(rowsOf.get(entry.parent) ?? []), entry]);
    }
    const out: { block: MeasuredBlock; top: number; edge?: "end" }[] = [];
    for (const entry of layout) {
      if (entry.row) continue;
      const rows = rowsOf.get(entry.key) ?? [];
      const atEnd = rows.some((row) => row.start === entry.start);
      if (!atEnd) out.push({ block: entry, top: entry.top });
      for (const row of rows) out.push({ block: row, top: row.top });
      if (atEnd) out.push({ block: entry, top: entry.top + entry.height, edge: "end" });
    }
    return out;
  }, [layout]);

  const selectedLabel = selection?.rows ? "Comment on the selected rows" : "Comment on the selected words";

  return (
    <div
      className={["lens-file-comments-scroll", scrollClassName].filter(Boolean).join(" ")}
      onPointerMove={track}
      onPointerLeave={() => {
        setHovered(null);
        setHoveredRow(null);
      }}
      onPointerUp={() => window.setTimeout(readSelection, 0)}
      onKeyUp={(event) => {
        if (event.shiftKey) readSelection();
      }}
      onClick={openHighlight}
    >
      <div ref={contentRef} className="lens-file-comments-content">
        {children}
        {selection && !readOnly ? (
          <button
            type="button"
            className="lens-file-comment-select"
            data-placement={selection.top > 40 ? "above" : "below"}
            style={{ top: selection.top, left: selection.left } as CSSProperties}
            aria-label={selectedLabel}
            title={selectedLabel}
            // Keep the selection while the button is pressed.
            onPointerDown={(event) => event.preventDefault()}
            onMouseDown={(event) => event.preventDefault()}
            onClick={(event) => {
              event.stopPropagation();
              commentOnSelection();
            }}
          >
            <MessageSquarePlus aria-hidden="true" />
            <span>Comment</span>
          </button>
        ) : null}
        {wash ? (
          <div
            className="lens-file-comments-active"
            aria-hidden="true"
            style={{ top: wash.top, height: wash.height } as CSSProperties}
          />
        ) : null}
        <div className="lens-file-comments-gutter" role="group" aria-label="Comments in the margin">
          {items.map(({ block, top, edge }) => {
            const threads = byBlock.get(block.key);
            const style = { top } as CSSProperties;
            // Shift-click on a row would also extend the document's text selection.
            const keepSelection = (event: ReactMouseEvent) => {
              if (event.shiftKey && block.row) event.preventDefault();
            };
            if (threads?.length) {
              return (
                <BlockMark
                  key={block.key}
                  block={block}
                  threads={threads}
                  active={active?.key === block.key}
                  edge={edge}
                  style={style}
                  onMouseDown={keepSelection}
                  onOpen={(shift) => choose(block, shift, firstOpen(threads))}
                />
              );
            }
            if (readOnly) return null;
            const label = `Comment on this ${sectionName(block)} (${lineLabel(block.start, block.end)})`;
            const shown = block.row ? hoveredRow === block.key : hovered === block.key;
            return (
              <button
                key={block.key}
                type="button"
                className="lens-file-comment-add"
                data-visible={shown || active?.key === block.key ? "true" : "false"}
                data-edge={edge}
                style={style}
                aria-label={label}
                title={label}
                onMouseDown={keepSelection}
                onClick={(event) => choose(block, event.shiftKey)}
              >
                <MessageSquarePlus aria-hidden="true" />
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}

function firstOpen(threads: readonly FileCommentMark[]): string | undefined {
  return (threads.find((mark) => mark.thread.state === "open") ?? threads[0])?.thread.alias;
}

function BlockMark({
  block,
  threads,
  active,
  edge,
  style,
  onMouseDown,
  onOpen,
}: {
  block: MeasuredBlock;
  threads: readonly FileCommentMark[];
  active: boolean;
  /** Drawn at the section's bottom edge (its first line is a table row with marks of its own). */
  edge?: "end";
  style: CSSProperties;
  onMouseDown: (event: ReactMouseEvent) => void;
  /** `shift`: Shift was held (a click, or Enter or Space from the keyboard). */
  onOpen: (shift: boolean) => void;
}) {
  const openThreads = threads.filter((mark) => mark.thread.state === "open");
  const shown = openThreads.length ? openThreads : threads;
  const latest = shown
    .map((mark) => mark.latest)
    .filter((entry) => entry !== null)
    .sort((a, b) => b.createdAt - a.createdAt)[0] ?? null;
  const drift = shown.some((mark) => mark.thread.location?.state === "drifted")
    ? "drifted"
    : shown.some((mark) => mark.thread.location?.state === "edited") ? "edited" : undefined;
  const fromAgent = latest?.author.kind === "agent" || latest?.author.kind === "reply_door";
  const count = shown.length;
  const label = [
    `${count} ${count === 1 ? "comment" : "comments"} on this ${sectionName(block)} (${lineLabel(block.start, block.end)})`,
  ];
  if (!openThreads.length) label.push("resolved");
  if (drift === "drifted") label.push("its text changed or is gone");
  if (drift === "edited") label.push("its text was edited");
  if (latest) label.push(latest.author.kind === "user" ? "last from you" : `last from ${latest.author.label || "an agent"}`);
  const Icon = drift === "drifted"
    ? TriangleAlert
    : drift === "edited" ? PencilLine : openThreads.length ? MessageCircle : CircleCheck;
  return (
    <button
      type="button"
      className="lens-file-comment-mark"
      data-state={openThreads.length ? "open" : "resolved"}
      data-drift={drift}
      data-turn={openThreads.length && fromAgent ? "you" : undefined}
      data-active={active ? "true" : undefined}
      style={style}
      aria-label={label.join(", ")}
      title={latest ? `${latest.author.label || "Agent"}: ${latest.body}` : label.join(", ")}
      data-edge={edge}
      onMouseDown={onMouseDown}
      onClick={(event) => onOpen(event.shiftKey)}
    >
      {fromAgent && latest && !drift ? <CommentAuthorAvatar author={latest.author} /> : <Icon aria-hidden="true" />}
      <span className="lens-file-comment-count">{count}</span>
    </button>
  );
}
