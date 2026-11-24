// The file reader's comment margin (C40 port views only): a mark with a
// count beside each rendered section that has comments, an add mark on the
// section under the pointer, and the active section's faint highlight. Marks
// are absolutely placed in the reader's right gutter, so they never move the
// document. Clicking one asks the host to open the thread beside the file.
//
// Each row of a Markdown table (header and body rows) is a section of its
// own, inside its block, and so is a table inside a quote or a list (over its
// own source lines, also when they are all of the container's): their marks
// sit beside the row, a table's at its bottom edge (its header row has its
// own), and no mark covers another. Selecting across rows of one table, or
// Shift on another row's mark (Shift+Enter from the keyboard), comments on
// those rows' lines; from a header row down the comment shows on its table.
//
// What a person picks gets an identity of its own (a choice): exact rows of
// one table, a whole section, or words in a block, with the text that proves
// it. Drafts and recipient choices are kept by that identity, never by line
// numbers. When the document changes, a choice is carried only by proof: the
// unchanged lines around the edit put its exact text, in the same kind of
// rendered section, somewhere, or that text is found in exactly one such
// section. Otherwise it stays as chosen, unproved, and the panel asks the
// person to choose again. Rows are placed exactly (the code view's rule): the
// anchor is the rows' full saved text or nothing.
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
import type { CommentFileBlockKind, CommentFilePlacement } from "@/ports/comments/CommentsPort";
import { CommentAuthorAvatar } from "./CommentThreadParts";
import { exactLinesPlacement } from "./codeLineComments";
import { caretAt, findTextRange, paintHighlight } from "./fileCommentHighlights";
import {
  SOURCE_BLOCK_SELECTOR,
  SOURCE_END_ATTRIBUTE,
  SOURCE_ROW_ATTRIBUTE,
  SOURCE_ROW_SELECTOR,
  SOURCE_START_ATTRIBUTE,
  SOURCE_TABLE_END_ATTRIBUTE,
  SOURCE_TABLE_START_ATTRIBUTE,
  anchorText,
  blockForLine,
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

type Span = { start: number; end: number };

/**
 * A rendered section with where it sits in the document. A table row, and a
 * table inside a quote or a list, also name their section's key (`parent`);
 * rows, and a table section, name their table by its source lines (`table`).
 */
type MeasuredBlock = SourceBlock & { key: string; top: number; height: number; parent?: string };

type PlaceFocus = Extract<FileCommentFocus, { kind: "place" }>;

/** A placement's identity: made when a person picks it, carried only by proof. */
type Choice = {
  id: string;
  /** Exact rows of one table, a whole section (a block, or a table in a quote or a list), or words in a block. */
  kind: "rows" | "section" | "words";
  /** The kind it is stored with: "table" for rows, else its section's. */
  stored: CommentFileBlockKind;
  /** A whole table inside a quote or a list. */
  inner?: boolean;
  start: number;
  end: number;
  /** What proves it: the rows' exact text, the section's anchor, or the words' lines. */
  text: string;
  quote?: string;
  /** The rows' table, by its source lines, where last proved. */
  table?: Span;
  proved: boolean;
};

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

/** Identities are unique in this window, across margins and files. */
let lastChoice = 0;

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

/** A rendered table's own source lines, when it carries them. */
function readTableSpan(table: Element | null): Span | null {
  if (!table) return null;
  const start = Number(table.getAttribute(SOURCE_TABLE_START_ATTRIBUTE));
  const end = Number(table.getAttribute(SOURCE_TABLE_END_ATTRIBUTE));
  return Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 1 && end >= start ? { start, end } : null;
}

/** The section's source lines only, as the panel is opened on them. */
function spanOf(section: SourceBlock): SourceBlock {
  const span: SourceBlock = { start: section.start, end: section.end, kind: section.kind };
  if (section.row) span.row = section.row;
  if (section.inner) span.inner = true;
  return span;
}

/** A rendered section as the panel groups threads by it: also its table's source lines. */
function entryOf(section: SourceBlock): SourceBlock {
  const span = spanOf(section);
  if (section.table) span.table = { start: section.table.start, end: section.table.end };
  return span;
}

type Shape = Pick<SourceBlock, "start" | "end" | "row" | "inner">;

function sameSection(a: Shape, b: Shape): boolean {
  return a.start === b.start && a.end === b.end && Boolean(a.row) === Boolean(b.row) && Boolean(a.inner) === Boolean(b.inner);
}

function samePlacement(a: CommentFilePlacement, b: CommentFilePlacement): boolean {
  return a.startLine === b.startLine && a.endLine === b.endLine && a.block === b.block
    && a.anchor === b.anchor && (a.quote ?? "") === (b.quote ?? "");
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
      && entry.parent === other.parent && entry.table?.start === other.table?.start && entry.table?.end === other.table?.end
      && Math.abs(entry.top - other.top) < 0.5 && Math.abs(entry.height - other.height) < 0.5;
  });
}

/** Lines `start`..`end` exactly, or null when the document has no such lines. */
function exactText(lines: readonly string[], start: number, end: number): string | null {
  if (start < 1 || end < start || end > lines.length) return null;
  return lines.slice(start - 1, end).join("\n");
}

/**
 * Where each line of `before` is in `after`: lines in the unchanged run at
 * the start or at the end keep their place (shifted by the edit between);
 * lines inside the edited middle have none.
 */
function lineMap(before: readonly string[], after: readonly string[]): (line: number) => number | null {
  let head = 0;
  const most = Math.min(before.length, after.length);
  while (head < most && before[head] === after[head]) head += 1;
  let tail = 0;
  while (tail < most - head && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail += 1;
  return (line) => {
    const index = line - 1;
    if (index < head) return line;
    if (index >= before.length - tail) return line + after.length - before.length;
    return null;
  };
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
      const own: MeasuredBlock = { ...span, key, top: rect.top - origin.top, height: rect.height };
      next.push(own);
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
          key: `${key}/${line}`, top: box.top - origin.top, height: box.height, parent: key,
        });
      }
      for (const [table, rows] of tables) {
        const first = rows[0];
        const last = rows[rows.length - 1];
        // The table's own source lines (its delimiter too), else its rows'.
        const read = readTableSpan(table);
        const tableSpan = read && read.start <= first.start && read.end >= last.end && read.start >= span.start && read.end <= span.end
          ? read
          : { start: first.start, end: last.end };
        for (const row of rows) row.table = tableSpan;
        next.push(...rows);
        if (span.kind === "table") {
          // A table standing alone is that section itself.
          own.table = tableSpan;
          continue;
        }
        const box = table?.getBoundingClientRect();
        const top = box && box.height > 0 ? box.top - origin.top : first.top;
        const height = box && box.height > 0 ? box.height : last.top + last.height - first.top;
        next.push({
          start: tableSpan.start, end: tableSpan.end, kind: "table", inner: true, table: tableSpan,
          key: `${key}/table${tableSpan.start}`, top, height, parent: key,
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

  const blocks = useMemo<SourceBlock[]>(() => layout.map(entryOf), [layout]);

  const rowAt = useCallback(
    (line: number) => layout.find((entry) => entry.row && entry.start === line) ?? null,
    [layout],
  );

  /** Rows `first`..`last` of one table, when both are rows of the same table. */
  const rowsBetween = useCallback((first: number, last: number): MeasuredBlock[] | null => {
    const from = rowAt(Math.min(first, last));
    const to = rowAt(Math.max(first, last));
    if (!from || !to || from.parent !== to.parent || from.table?.start !== to.table?.start) return null;
    return layout.filter((entry) => entry.row && entry.parent === from.parent && entry.table?.start === from.table?.start
      && entry.start >= from.start && entry.start <= to.start);
  }, [layout, rowAt]);

  /** A row's table as a section: the table inside a quote or a list, else the section it is. */
  const tableOf = useCallback((row: MeasuredBlock): MeasuredBlock | null => (
    layout.find((entry) => entry.inner && entry.parent === row.parent && entry.table?.start === row.table?.start)
      ?? layout.find((entry) => entry.key === row.parent) ?? null
  ), [layout]);

  /** Where comments on these rows show: one row, the rows, or (from a header row) their table. */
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

  // --- Choices: a placement's identity and its proof -----------------------

  const choices = useRef(new Map<string, Choice>());
  const choicesPath = useRef(path);
  if (choicesPath.current !== path) {
    choicesPath.current = path;
    choices.current = new Map();
  }
  // The text the choices were last proved against.
  const provedOn = useRef<readonly string[] | null>(null);

  /** The section a whole-section choice is, now. */
  const sectionAt = useCallback((choice: Pick<Choice, "stored" | "inner" | "start" | "end">) => layout.find((entry) => (
    !entry.row && entry.start === choice.start && entry.end === choice.end
      && (choice.inner ? entry.inner === true : !entry.inner && entry.kind === choice.stored)
  )) ?? null, [layout]);

  /** The text of a choice of this kind on these lines. */
  const textOf = useCallback((choice: Pick<Choice, "kind" | "stored">, start: number, end: number): string | null => {
    if (choice.kind === "rows") return exactText(lines, start, end);
    if (choice.kind === "words") return end <= lines.length ? anchorText(lines, start, end) : null;
    return end <= lines.length ? blockPlacement(lines, { start, end, kind: choice.stored }).anchor : null;
  }, [lines]);

  /**
   * The rendered structure that makes these lines this kind of choice: a
   * complete run of rows of one actual table (its source lines), the same
   * kind of section, or a section of the stored kind holding the words.
   */
  const structureAt = useCallback((choice: Choice, start: number, end: number): { table?: Span } | null => {
    if (choice.kind === "rows") {
      const rows = rowsBetween(start, end);
      const table = rows?.[0]?.table;
      return rows && rows[0].start === start && rows[rows.length - 1].end === end && table ? { table } : null;
    }
    if (choice.kind === "section") return sectionAt({ ...choice, start, end }) ? {} : null;
    const holder = layout.find((entry) => !entry.parent && entry.kind === choice.stored && entry.start <= start && entry.end >= end);
    return holder ? {} : null;
  }, [layout, rowsBetween, sectionAt]);

  /** Every place this choice's text stands in the right structure now. */
  const placesOf = useCallback((choice: Choice): Span[] => {
    const height = choice.text.split("\n").length;
    const found: Span[] = [];
    const consider = (start: number, end: number) => {
      if (textOf(choice, start, end) === choice.text && structureAt(choice, start, end)) found.push({ start, end });
    };
    if (choice.kind === "rows") {
      for (const entry of layout) if (entry.row) consider(entry.start, entry.start + height - 1);
    } else if (choice.kind === "section") {
      for (const entry of layout) if (!entry.row) consider(entry.start, entry.end);
    } else {
      for (const entry of layout) {
        if (entry.parent || entry.kind !== choice.stored) continue;
        for (let start = entry.start; start + height - 1 <= entry.end; start += 1) consider(start, start + height - 1);
      }
    }
    return found;
  }, [layout, structureAt, textOf]);

  /** Carry every choice to where proof puts it, or mark it unproved. */
  const prove = useCallback(() => {
    const before = provedOn.current;
    const map = before && before !== lines ? lineMap(before, lines) : null;
    provedOn.current = lines;
    for (const choice of choices.current.values()) {
      let start = choice.start;
      let end = choice.end;
      let mapped = true;
      if (map) {
        const from = map(choice.start);
        const to = map(choice.end);
        mapped = from !== null && to !== null && to - from === choice.end - choice.start;
        if (mapped && from !== null && to !== null) {
          start = from;
          end = to;
        }
      }
      if (mapped && textOf(choice, start, end) === choice.text) {
        // Its text is where the unchanged lines put it: proved while it is that kind of section there.
        const structure = structureAt(choice, start, end);
        Object.assign(choice, { start, end, proved: structure !== null }, structure?.table ? { table: structure.table } : {});
        continue;
      }
      const places = placesOf(choice);
      if (places.length === 1) {
        const structure = structureAt(choice, places[0].start, places[0].end);
        Object.assign(choice, { ...places[0], proved: true }, structure?.table ? { table: structure.table } : {});
      } else {
        choice.proved = false;
      }
    }
  }, [lines, placesOf, structureAt, textOf]);

  /**
   * The identity of what a person picks now: the same placement already
   * chosen (same kind, lines, text and words), or an unproved one with this
   * very text chosen again (the person's own proof), else a new one.
   */
  const choose = useCallback((picked: Omit<Choice, "id" | "proved">): Choice => {
    let again: Choice | null = null;
    for (const choice of choices.current.values()) {
      if (choice.kind !== picked.kind || choice.stored !== picked.stored || Boolean(choice.inner) !== Boolean(picked.inner)
        || choice.text !== picked.text || (choice.quote ?? "") !== (picked.quote ?? "")) continue;
      if (choice.proved && choice.start === picked.start && choice.end === picked.end) return choice;
      if (!choice.proved) again = choice;
    }
    if (again) return Object.assign(again, picked, { proved: true });
    const made: Choice = { ...picked, id: `choice-${++lastChoice}`, proved: true };
    choices.current.set(made.id, made);
    return made;
  }, []);

  /** The exact lines of rows: their full saved text, or no anchor when it cannot be stored whole. */
  const rowsPlacement = useCallback(
    (start: number, end: number) => exactLinesPlacement(lines, { start, end, kind: "table" }),
    [lines],
  );

  /** The panel on a choice: where it shows now and what a new thread there is placed on. */
  const focusFor = useCallback((choice: Choice, threadAlias?: string): PlaceFocus | null => {
    const mark = { id: choice.id, proved: choice.proved };
    if (choice.kind === "rows") {
      const rows = rowsBetween(choice.start, choice.end);
      const shown = rows && (choice.quote ? spanOf(rows[0]) : sectionForRows(rows));
      if (!shown) return null;
      const placement = { ...rowsPlacement(choice.start, choice.end), ...(choice.quote ? { quote: choice.quote } : {}) };
      return { kind: "place", path, block: shown, blocks, placement, exact: true, rendered: true, choice: mark, threadAlias };
    }
    if (choice.kind === "section") {
      const section = sectionAt(choice);
      if (!section) return null;
      return { kind: "place", path, block: spanOf(section), blocks, placement: blockPlacement(lines, section), choice: mark, threadAlias };
    }
    const holder = blockForLine(layout.filter((entry) => !entry.parent), choice.start);
    if (!holder) return null;
    const placement: CommentFilePlacement = {
      startLine: choice.start, endLine: choice.end, block: choice.stored, anchor: choice.text,
      ...(choice.quote ? { quote: choice.quote } : {}),
    };
    return { kind: "place", path, block: spanOf(holder), blocks, placement, choice: mark, threadAlias };
  }, [blocks, layout, lines, path, rowsBetween, rowsPlacement, sectionAt, sectionForRows]);

  /** The choice a section's own mark or add mark stands for. */
  const choiceOf = useCallback((section: MeasuredBlock): Choice => (section.row
    ? choose({
      kind: "rows", stored: "table", start: section.start, end: section.end,
      text: exactText(lines, section.start, section.end) ?? "", ...(section.table ? { table: section.table } : {}),
    })
    : choose({
      kind: "section", stored: section.kind, ...(section.inner ? { inner: true } : {}),
      start: section.start, end: section.end, text: blockPlacement(lines, section).anchor,
    })), [choose, lines]);

  // After the text changed, keep the open panel on the same thing: the thread
  // it was opened on, else its choice where proof carries it (else kept as
  // chosen, unproved, for the panel to ask again).
  const focusRef = useRef(focus);
  focusRef.current = focus;
  useEffect(() => {
    if (!layout.length) return;
    prove();
    const current = focusRef.current;
    if (!current || current.path !== path) return;
    const locate = (alias: string) => marks.find((mark) => mark.thread.alias === alias)?.thread.location ?? null;
    if (current.kind === "thread") {
      // Another view (the change log) asked for a thread: open its section.
      const location = locate(current.threadAlias);
      const home = location ? threadHome(layout, location) : null;
      const next = home ? focusFor(choiceOf(home), current.threadAlias) : null;
      if (next) onFocus(next);
      return;
    }
    if (current.kind !== "place") return;
    const sameBlocks = current.blocks.length === blocks.length
      && current.blocks.every((entry, index) => sameSection(entry, blocks[index]));
    const thread = current.threadAlias ? locate(current.threadAlias) : null;
    const { exact: _exact, rendered: _rendered, choice: _choice, ...rest } = current;
    if (thread) {
      // Opened on a thread: shown where it is now; a new thread there is that section's own choice.
      const home = threadHome(layout, thread);
      const next = home ? focusFor(choiceOf(home), current.threadAlias) : null;
      if (!next) return;
      if (sameBlocks && sameSection(next.block, current.block) && current.choice?.id === next.choice?.id
        && current.choice?.proved === next.choice?.proved && samePlacement(next.placement, current.placement)) return;
      onFocus({
        ...rest, ...next,
        ...(current.threadAliases ? { threadAliases: current.threadAliases } : {}),
        ...(current.intent ? { intent: current.intent } : {}),
      });
      return;
    }
    const choice = current.choice ? choices.current.get(current.choice.id) : undefined;
    if (current.choice && choice) {
      const next = choice.proved ? focusFor(choice) : null;
      if (next) {
        if (sameBlocks && sameSection(next.block, current.block) && current.choice.proved
          && samePlacement(next.placement, current.placement)) return;
        onFocus({ ...rest, ...next, ...(current.intent ? { intent: current.intent } : {}) });
        return;
      }
      // Not proved: kept as chosen; the panel asks to choose again.
      if (sameBlocks && current.choice.proved === false) return;
      onFocus({ ...current, blocks, choice: { id: choice.id, proved: false } });
      return;
    }
    if (current.choice) return;
    // A focus without an identity (the code view's exact lines): take it as
    // the person's pick of the same rows, or of the section with its text.
    const { startLine, endLine } = current.placement;
    const rows = rowsBetween(startLine, endLine);
    const exactRows = current.exact && rows && rows[0].start === startLine && rows[rows.length - 1].end === endLine
      && exactText(lines, startLine, endLine) === current.placement.anchor;
    const section = exactRows
      ? null
      : layout.find((entry) => !entry.row && sameSection(entry, current.block))
        ?? layout.find((entry) => !entry.row && blockPlacement(lines, entry).anchor === current.placement.anchor);
    const picked = exactRows && rows
      ? choose({ kind: "rows", stored: "table", start: startLine, end: endLine, text: current.placement.anchor, ...(rows[0].table ? { table: rows[0].table } : {}) })
      : section ? choiceOf(section) : null;
    const next = picked ? focusFor(picked) : null;
    if (next) onFocus({ ...rest, ...next, ...(current.intent ? { intent: current.intent } : {}) });
  }, [blocks, choiceOf, choose, focusFor, layout, lines, marks, onFocus, path, prove, rowsBetween]);

  const open = (section: MeasuredBlock, threadAlias?: string) => {
    const next = focusFor(choiceOf(section), threadAlias);
    if (next) onFocus(next);
  };

  /** Comment on rows `first`..`last` of one table: their exact lines, as one choice. */
  const openRows = (first: number, last: number) => {
    const rows = rowsBetween(first, last);
    if (!rows?.length) return;
    if (rows.length === 1) {
      open(rows[0]);
      return;
    }
    const start = rows[0].start;
    const end = rows[rows.length - 1].end;
    const picked = choose({
      kind: "rows", stored: "table", start, end, text: exactText(lines, start, end) ?? "",
      ...(rows[0].table ? { table: rows[0].table } : {}),
    });
    const next = focusFor(picked);
    if (next) onFocus(next);
  };

  /** A row's mark or add mark: Shift extends the rows being commented on to it. */
  const chooseSection = (section: MeasuredBlock, shift: boolean, threadAlias?: string) => {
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
    // Where the selection ends (not the whole range, which may run through
    // cells scrolled out of sight), kept inside the document's width.
    const origin = content.getBoundingClientRect();
    const ending = (() => {
      if (typeof range.cloneRange === "function") {
        const caret = range.cloneRange();
        caret.collapse(false);
        const rects = typeof caret.getClientRects === "function" ? caret.getClientRects() : null;
        const found = rects && rects.length ? rects[rects.length - 1] : null;
        if (found && (found.top || found.left || found.height)) return found;
      }
      return typeof range.getBoundingClientRect === "function"
        ? range.getBoundingClientRect()
        : (lastRow ?? start).getBoundingClientRect();
    })();
    const width = content.clientWidth || origin.width;
    const left = Math.min(Math.max(ending.right - origin.left, 0), width);
    const top = Math.max(ending.top - origin.top, 0);
    setSelection({ block: target, text, top, left, ...(rows ? { rows } : {}) });
  }, []);
  // The button sits to the left of where the selection ends: never past the
  // document's left edge either, once its drawn width is known.
  const selectRef = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const width = selectRef.current?.offsetWidth ?? 0;
    if (selection && width > 0 && selection.left < width) {
      setSelection((current) => (current === selection ? { ...current, left: width } : current));
    }
  }, [selection]);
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
      const row = rowAt(selection.block.start);
      const quoted = selectionPlacement(lines, selection.block, selection.text).quote;
      const picked = choose({
        kind: "rows", stored: "table", start: selection.block.start, end: selection.block.end,
        text: exactText(lines, selection.block.start, selection.block.end) ?? "",
        ...(quoted ? { quote: quoted } : {}), ...(row?.table ? { table: row.table } : {}),
      });
      const next = focusFor(picked);
      if (next) onFocus(next);
    } else {
      const placement = selectionPlacement(lines, selection.block, selection.text);
      const picked = placement.quote
        ? choose({
          kind: "words", stored: placement.block, start: placement.startLine, end: placement.endLine,
          text: placement.anchor, quote: placement.quote,
        })
        : null;
      const next = picked ? focusFor(picked) : null;
      onFocus(next ?? { kind: "place", path, block: selection.block, blocks, placement });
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
  // any section whose first line is a row last, at its bottom edge too. A
  // control that would overlap the one above it moves down just clear of it.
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
    const first = chosen.block === "table" ? rowAt(chosen.startLine) : null;
    if (first) {
      const rows = layout.filter((entry) => entry.row && entry.parent === first.parent && entry.table?.start === first.table?.start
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
            ref={selectRef}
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
                  onOpen={(shift) => chooseSection(section, shift, firstOpen(threads))}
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
                onClick={(event) => chooseSection(section, event.shiftKey)}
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
