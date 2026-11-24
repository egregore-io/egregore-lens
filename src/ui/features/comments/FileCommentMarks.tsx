// The file reader's comment margin (C40 port views only): a mark with a
// count beside each rendered section that has comments, an add mark on the
// section under the pointer, and the active section's faint highlight. Marks
// are absolutely placed in the reader's right gutter, so they never move the
// document. Clicking one asks the host to open the thread beside the file.
//
// Each row of a Markdown table (header and body rows) is a section of its
// own, inside its block, and so is a table inside a quote or a list: their
// marks sit beside the row, a table's at its bottom edge (its header row has
// its own), so no mark covers another. Selecting across rows of one table, or
// Shift on another row's mark (Shift+Enter from the keyboard), comments on
// those rows' lines; from a header row down the comment shows on its table.
//
// Rows are placed exactly (the code view's rule): the anchor is the rows'
// full saved text or nothing, and the panel refuses lines that cannot be
// stored whole or no longer hold that text. What a person chose stays what
// they chose: a refresh moves it only with its exact text, found once, and
// never widens it to the section it shows on.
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
import type { CommentFilePlacement } from "@/ports/comments/CommentsPort";
import { CommentAuthorAvatar } from "./CommentThreadParts";
import { exactLinesPlacement } from "./codeLineComments";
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
 * A rendered section with where it sits in the document. A table row, and a
 * table inside a quote or a list, also name their section's key (`parent`)
 * and which of its tables they belong to (`tableIndex`).
 */
type MeasuredBlock = SourceBlock & {
  key: string;
  top: number;
  height: number;
  parent?: string;
  tableIndex?: number;
};

type PlaceFocus = Extract<FileCommentFocus, { kind: "place" }>;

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

/** A margin control: its section, where it is drawn, and whether at its section's bottom edge. */
type GutterItem = { section: MeasuredBlock; top: number; edge?: "end" };

export const SAVED_HIGHLIGHT = "lens-file-comment";
export const PENDING_HIGHLIGHT = "lens-file-comment-pending";

/** Space kept between two margin controls. */
const CONTROL_GAP = 2;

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
function spanOf(section: SourceBlock): SourceBlock {
  const span: SourceBlock = { start: section.start, end: section.end, kind: section.kind };
  if (section.row) span.row = section.row;
  if (section.inner) span.inner = true;
  return span;
}

type Shape = Pick<SourceBlock, "start" | "end" | "row" | "inner">;

function sameSection(a: Shape, b: Shape): boolean {
  return a.start === b.start && a.end === b.end && Boolean(a.row) === Boolean(b.row) && Boolean(a.inner) === Boolean(b.inner);
}

/** The rendered element of a section (a row, or rows and tables inside a block, by their first row). */
function sectionSelector(section: Shape): string {
  return section.row || section.inner
    ? `[${SOURCE_ROW_ATTRIBUTE}="${section.start}"]`
    : `[${SOURCE_START_ATTRIBUTE}="${section.start}"][${SOURCE_END_ATTRIBUTE}="${section.end}"]`;
}

function sameLayout(a: readonly MeasuredBlock[], b: readonly MeasuredBlock[]): boolean {
  return a.length === b.length && a.every((entry, index) => {
    const other = b[index];
    return entry.key === other.key && entry.kind === other.kind && entry.row === other.row && entry.inner === other.inner
      && entry.parent === other.parent && entry.tableIndex === other.tableIndex
      && Math.abs(entry.top - other.top) < 0.5 && Math.abs(entry.height - other.height) < 0.5;
  });
}

/**
 * Where the exact lines of `placement` are in `lines` now: still where they
 * were, else the one other place they are. Null when they are gone, appear
 * more than once, or were never stored (no anchor): nothing to follow.
 */
function relocatedLines(lines: readonly string[], placement: CommentFilePlacement): { start: number; end: number } | null {
  if (!placement.anchor) return null;
  const target = placement.anchor.split("\n");
  const at = (index: number) => target.every((text, offset) => lines[index + offset] === text);
  if (at(placement.startLine - 1)) return { start: placement.startLine, end: placement.startLine + target.length - 1 };
  const found: number[] = [];
  for (let index = 0; index + target.length <= lines.length && found.length < 2; index += 1) {
    if (at(index)) found.push(index);
  }
  return found.length === 1 ? { start: found[0] + 1, end: found[0] + target.length } : null;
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
  const [hoveredTable, setHoveredTable] = useState<string | null>(null);
  // A margin control's drawn height (0 until one is drawn, and without layout).
  const [controlHeight, setControlHeight] = useState(0);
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
      // Its tables' rows, each one line inside it, table by table.
      const tables = new Map<Element | null, MeasuredBlock[]>();
      const seen = new Set<number>();
      for (const row of element.querySelectorAll(SOURCE_ROW_SELECTOR)) {
        const line = readSourceRow(row);
        if (line === null || line < span.start || line > span.end || seen.has(line)) continue;
        seen.add(line);
        const table = row.closest("table");
        const rows = tables.get(table) ?? [];
        if (!tables.has(table)) tables.set(table, rows);
        const box = row.getBoundingClientRect();
        rows.push({
          start: line, end: line, kind: "table", row: row.closest("thead") ? "header" : "body",
          key: `${key}/${line}`, top: box.top - origin.top, height: box.height, parent: key, tableIndex: tables.size - 1,
        });
      }
      for (const rows of tables.values()) {
        next.push(...rows);
        const first = rows[0];
        const last = rows[rows.length - 1];
        // A table inside a quote or a list (not all of it) is a section of its own.
        if (first.start === span.start && last.end === span.end) continue;
        next.push({
          start: first.start, end: last.end, kind: "table", inner: true, key: `${key}/table${first.tableIndex}`,
          top: first.top, height: last.top + last.height - first.top, parent: key, tableIndex: first.tableIndex,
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

  // Controls never overlap: the margin learns a control's height once one is drawn.
  useLayoutEffect(() => {
    const sample = contentRef.current?.querySelector(".lens-file-comments-gutter > button");
    const height = sample ? sample.getBoundingClientRect().height : 0;
    if (Math.abs(height - controlHeight) > 0.5) setControlHeight(height);
  });

  // A comment belongs to the section its text is in now (a table row when it
  // starts on one, a table inside a quote for a range from its header row).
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
    const from = layout.find((entry) => entry.row && entry.start === Math.min(first, last));
    const to = layout.find((entry) => entry.row && entry.start === Math.max(first, last));
    if (!from || !to || from.parent !== to.parent || from.tableIndex !== to.tableIndex) return null;
    return layout.filter((entry) => entry.row && entry.parent === from.parent && entry.tableIndex === from.tableIndex
      && entry.start >= from.start && entry.start <= to.start);
  }, [layout]);

  /** A row's table as a section: the table inside its block, else the section it is. */
  const tableOf = useCallback((row: MeasuredBlock): MeasuredBlock | null => (
    layout.find((entry) => entry.inner && entry.parent === row.parent && entry.tableIndex === row.tableIndex)
      ?? layout.find((entry) => entry.key === row.parent) ?? null
  ), [layout]);

  /** Where comments on rows `first`..`last` show: one row, the rows, or (from a header row) their table. */
  const sectionForRows = useCallback((rows: readonly MeasuredBlock[]): SourceBlock | null => {
    const first = rows[0];
    const last = rows[rows.length - 1];
    if (!first || !last) return null;
    if (first === last) return spanOf(first);
    if (first.row === "header") {
      const table = tableOf(first);
      return table ? spanOf(table) : null;
    }
    return { start: first.start, end: last.end, kind: "table", row: "body" };
  }, [tableOf]);

  /** The exact lines of rows: their full saved text, or no anchor when it cannot be stored whole. */
  const rowsPlacement = useCallback(
    (start: number, end: number) => exactLinesPlacement(lines, { start, end, kind: "table" }),
    [lines],
  );

  /** The panel on a section: rows exactly, other sections as their block. */
  const focusOn = useCallback((section: MeasuredBlock, threadAlias?: string): PlaceFocus => {
    const span = spanOf(section);
    return section.row
      ? { kind: "place", path, block: span, blocks, placement: rowsPlacement(span.start, span.end), exact: true, rendered: true, threadAlias }
      : { kind: "place", path, block: span, blocks, placement: blockPlacement(lines, span), threadAlias };
  }, [blocks, lines, path, rowsPlacement]);

  // After the text changed, keep the open panel on the same thing: the thread
  // it was opened on, the exact rows a person chose (moved only with their
  // text, else kept for the panel to ask again), else the section with the
  // same lines' text.
  const focusRef = useRef(focus);
  focusRef.current = focus;
  useEffect(() => {
    const current = focusRef.current;
    if (!current || current.path !== path || !layout.length) return;
    const locate = (alias: string) => marks.find((mark) => mark.thread.alias === alias)?.thread.location ?? null;
    if (current.kind === "thread") {
      // Another view (the change log) asked for a thread: open its section.
      const location = locate(current.threadAlias);
      const home = location ? threadHome(layout, location) : null;
      if (home) onFocus(focusOn(home, current.threadAlias));
      return;
    }
    if (current.kind !== "place") return;
    const sameBlocks = current.blocks.length === blocks.length
      && current.blocks.every((entry, index) => sameSection(entry, blocks[index]));
    const thread = current.threadAlias ? locate(current.threadAlias) : null;
    if (current.exact && !thread) {
      const rendered = current.rendered === true;
      const at = relocatedLines(lines, current.placement);
      const rows = at ? rowsBetween(at.start, at.end) : null;
      const onRows = rows?.length && rows[0].start === at?.start && rows[rows.length - 1].end === at?.end;
      if (!rendered && !onRows) {
        // The code view's exact lines that are not table rows: a rendered block's placement.
        const home = layout.find((entry) => !entry.row && sameSection(entry, current.block))
          ?? layout.find((entry) => !entry.row && blockPlacement(lines, entry).anchor === current.placement.anchor);
        if (!home) return;
        const { exact: _exact, ...rest } = current;
        onFocus({ ...rest, block: spanOf(home), blocks, placement: blockPlacement(lines, home) });
        return;
      }
      // Lines a person chose: kept as chosen, moved only with their exact text found once.
      const section = onRows && rows ? sectionForRows(rows) : null;
      const placement = at && at.start !== current.placement.startLine
        ? { ...current.placement, startLine: at.start, endLine: at.end }
        : current.placement;
      const nextBlock = section ?? current.block;
      if (rendered && sameBlocks && placement === current.placement && sameSection(nextBlock, current.block)) return;
      onFocus({ ...current, rendered: true, block: nextBlock, blocks, placement });
      return;
    }
    const sameSpan = layout.find((entry) => sameSection(entry, current.block));
    if (sameSpan && sameBlocks) return;
    const home = thread
      ? threadHome(layout, thread)
      : layout.find((entry) => !entry.row && blockPlacement(lines, entry).anchor === current.placement.anchor) ?? sameSpan;
    if (!home) return;
    const next = focusOn(home, current.threadAlias);
    const placement = current.placement.quote ? current.placement : next.placement;
    const { exact: _exact, rendered: _rendered, ...rest } = current;
    onFocus({ ...rest, ...(next.exact ? { exact: true, rendered: true } : {}), block: next.block, blocks, placement });
  }, [blocks, focusOn, layout, lines, marks, onFocus, path, rowsBetween, sectionForRows]);

  const open = (section: MeasuredBlock, threadAlias?: string) => onFocus(focusOn(section, threadAlias));

  /** Comment on rows `first`..`last` of one table: their exact lines, shown where such a comment shows. */
  const openRows = (first: number, last: number) => {
    const rows = rowsBetween(first, last);
    const section = rows ? sectionForRows(rows) : null;
    if (!rows?.length || !section) return;
    if (rows.length === 1) {
      open(rows[0]);
      return;
    }
    const placement = rowsPlacement(rows[0].start, rows[rows.length - 1].end);
    onFocus({ kind: "place", path, block: section, blocks, placement, exact: true, rendered: true });
  };

  /** A row's mark or add mark: Shift extends the rows being commented on to it. */
  const choose = (section: MeasuredBlock, shift: boolean, threadAlias?: string) => {
    const placed = focus?.kind === "place" && focus.path === path && (!focus.exact || focus.rendered) ? focus.placement : null;
    const from = shift && section.row && placed && rowsBetween(placed.startLine, placed.endLine) ? placed : null;
    if (from && rowsBetween(from.startLine, section.start)) {
      openRows(Math.min(from.startLine, section.start), Math.max(from.endLine, section.end));
      return;
    }
    open(section, threadAlias);
  };

  // Highlighted words stay highlighted: every open, located comment with a
  // quote, plus the words of a highlight being written. Painted with the
  // Custom Highlight API, so the document's elements never change.
  const highlighted = useRef<{ range: Range; section: MeasuredBlock; alias: string }[]>([]);
  useEffect(() => {
    const content = contentRef.current;
    if (!content) return;
    const elementFor = (section: Shape) => {
      const found = content.querySelector(sectionSelector(section));
      return section.inner ? found?.closest("table") ?? null : found;
    };
    const found: { range: Range; section: MeasuredBlock; alias: string }[] = [];
    for (const mark of marks) {
      const location = mark.thread.location;
      if (!location?.quote || location.path !== path || location.state === "drifted" || mark.thread.state !== "open") continue;
      const home = threadHome(layout, location);
      const element = home ? elementFor(home) : null;
      const range = element ? findTextRange(element, location.quote) : null;
      if (home && range) found.push({ range, section: home, alias: mark.thread.alias });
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
    const kind = focus.block.row ? "row:" : focus.block.inner ? "table:" : "";
    const key = `${kind}${blockKey(focus.block)}|${focus.threadAlias ?? ""}|${focus.placement.quote ?? ""}`;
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
    } else if (selection.block.row) {
      // Words in one row: the row's exact line, with the words.
      const quoted = selectionPlacement(lines, selection.block, selection.text).quote;
      const placement = { ...rowsPlacement(selection.block.start, selection.block.end), ...(quoted ? { quote: quoted } : {}) };
      onFocus({ kind: "place", path, block: selection.block, blocks, placement, exact: true, rendered: true });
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
    if (hit) open(hit.section, hit.alias);
  };

  // The margin, in reading order: each section, then its tables' rows, each
  // table's own marks after its rows at its bottom edge (a quarter above it),
  // any section whose first line is a row last, at its bottom edge too. A control
  // that would overlap the one above it moves down just clear of it.
  const items = useMemo<GutterItem[]>(() => {
    const inside = new Map<string, MeasuredBlock[]>();
    for (const entry of layout) {
      if (entry.parent) inside.set(entry.parent, [...(inside.get(entry.parent) ?? []), entry]);
    }
    const edgeOf = (section: MeasuredBlock) => section.top + section.height - controlHeight / 4;
    const out: GutterItem[] = [];
    for (const entry of layout) {
      if (entry.parent) continue;
      const parts = inside.get(entry.key) ?? [];
      const atEnd = parts.some((part) => part.row && part.start === entry.start);
      if (!atEnd) out.push({ section: entry, top: entry.top });
      for (const part of parts) {
        out.push(part.inner ? { section: part, top: edgeOf(part), edge: "end" } : { section: part, top: part.top });
      }
      if (atEnd) out.push({ section: entry, top: edgeOf(entry), edge: "end" });
    }
    if (controlHeight > 0) {
      let floor = -Infinity;
      for (const item of [...out].sort((a, b) => a.top - b.top)) {
        item.top = Math.max(item.top, floor);
        floor = item.top + controlHeight + CONTROL_GAP;
      }
    }
    return out;
  }, [controlHeight, layout]);

  const track = (event: ReactPointerEvent<HTMLDivElement>) => {
    const content = contentRef.current;
    if (!content) return;
    // On a margin control: keep what shows it.
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest(".lens-file-comments-gutter button")) return;
    const y = event.clientY - content.getBoundingClientRect().top;
    // A section reaches down to its own control at its bottom edge.
    const reach = new Map(items.filter((item) => item.edge).map((item) => [item.section.key, item.top + controlHeight]));
    const over = (section: MeasuredBlock) => y >= section.top
      && y < Math.max(section.top + Math.max(section.height, 1), reach.get(section.key) ?? -Infinity);
    const under = layout.find((entry) => !entry.parent && over(entry));
    const row = under ? layout.find((entry) => entry.parent === under.key && entry.row && over(entry)) : undefined;
    const table = under ? layout.find((entry) => entry.parent === under.key && entry.inner && over(entry)) : undefined;
    setHovered(under?.key ?? null);
    setHoveredRow(row?.key ?? null);
    setHoveredTable(table?.key ?? null);
  };

  const placed = focus?.kind === "place" && focus.path === path ? focus : null;
  // The section the panel is open on (its marks show as active).
  const active = placed ? layout.find((entry) => sameSection(entry, placed.block)) ?? null : null;
  // What is highlighted: the open thread's lines, else the lines being
  // commented on, as rows when they are rows (not all of their table), else
  // the section the panel is open on.
  const wash = ((): { top: number; height: number } | null => {
    if (!placed) return null;
    const location = placed.threadAlias
      ? marks.find((mark) => mark.thread.alias === placed.threadAlias)?.thread.location
      : null;
    const chosen = location && location.path === path ? location : placed.placement;
    const first = layout.find((entry) => entry.row && entry.start === chosen.startLine);
    if (first) {
      const rows = layout.filter((entry) => entry.row && entry.parent === first.parent && entry.tableIndex === first.tableIndex
        && entry.start >= first.start && entry.start <= chosen.endLine);
      const table = tableOf(first);
      const last = rows[rows.length - 1] ?? first;
      if (table && chosen.startLine === table.start && chosen.endLine >= table.end) {
        return { top: table.top, height: table.height };
      }
      return { top: first.top, height: last.top + last.height - first.top };
    }
    return active ? { top: active.top, height: active.height } : null;
  })();

  const selectedLabel = selection?.rows ? "Comment on the selected rows" : "Comment on the selected words";

  return (
    <div
      className={["lens-file-comments-scroll", scrollClassName].filter(Boolean).join(" ")}
      onPointerMove={track}
      onPointerLeave={() => {
        setHovered(null);
        setHoveredRow(null);
        setHoveredTable(null);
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
          {items.map(({ section, top, edge }) => {
            const threads = byBlock.get(section.key);
            const style = { top } as CSSProperties;
            // Shift-click on a row would also extend the document's text selection.
            const keepSelection = (event: ReactMouseEvent) => {
              if (event.shiftKey && section.row) event.preventDefault();
            };
            if (threads?.length) {
              return (
                <BlockMark
                  key={section.key}
                  section={section}
                  threads={threads}
                  active={active?.key === section.key}
                  edge={edge}
                  style={style}
                  onMouseDown={keepSelection}
                  onOpen={(shift) => choose(section, shift, firstOpen(threads))}
                />
              );
            }
            if (readOnly) return null;
            const label = `Comment on this ${sectionName(section)} (${lineLabel(section.start, section.end)})`;
            const hover = section.row ? hoveredRow : section.inner ? hoveredTable : hovered;
            return (
              <button
                key={section.key}
                type="button"
                className="lens-file-comment-add"
                data-visible={hover === section.key || active?.key === section.key ? "true" : "false"}
                data-edge={edge}
                style={style}
                aria-label={label}
                title={label}
                onMouseDown={keepSelection}
                onClick={(event) => choose(section, event.shiftKey)}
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
  section,
  threads,
  active,
  edge,
  style,
  onMouseDown,
  onOpen,
}: {
  section: MeasuredBlock;
  threads: readonly FileCommentMark[];
  active: boolean;
  /** Drawn at the section's bottom edge (a table: its first line is a row with marks of its own). */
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
    `${count} ${count === 1 ? "comment" : "comments"} on this ${sectionName(section)} (${lineLabel(section.start, section.end)})`,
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
