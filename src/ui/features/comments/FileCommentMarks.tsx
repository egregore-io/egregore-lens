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
// Each list item (with its continuation lines and the lists nested in it), a
// quote's paragraph and an item's later paragraph are sections of their own
// too ("parts"), inside their block: the pointer shows the innermost one's
// add mark, and the whole block's moves to its bottom edge when its first
// line is a part's. An item's lead paragraph is the item itself, and the
// item and list keep distinct marks even when the list has only one item.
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
import type { CommentFilePlacement } from "@/ports/comments/CommentsPort";
import { CommentAuthorAvatar } from "./CommentThreadParts";
import { exactLinesPlacement } from "./codeLineComments";
import { keepChoice, lineMap, newChoiceStore, type Choice, type ChoiceStore, type Span } from "./fileCommentChoices";
import { caretAt, findTextRange, paintHighlight } from "./fileCommentHighlights";
import {
  BLOCK_KIND_ATTRIBUTE,
  SOURCE_BLOCK_SELECTOR,
  SOURCE_END_ATTRIBUTE,
  SOURCE_PART_END_ATTRIBUTE,
  SOURCE_PART_SELECTOR,
  SOURCE_PART_START_ATTRIBUTE,
  SOURCE_REVISION_ATTRIBUTE,
  SOURCE_ROW_ATTRIBUTE,
  SOURCE_ROW_SELECTOR,
  SOURCE_START_ATTRIBUTE,
  SOURCE_TABLE_END_ATTRIBUTE,
  SOURCE_TABLE_START_ATTRIBUTE,
  anchorMatchesShownLines,
  detachedListItem,
  blockForLine,
  blockKey,
  blockPlacement,
  innermostPart,
  lineLabel,
  readSourceBlock,
  readSourcePart,
  readSourceRow,
  renderedElementMatchesAnchor,
  sectionName,
  selectionPlacement,
  sourceLines,
  sourceRevision,
  threadHome,
  type FileCommentFocus,
  type SourceBlock,
} from "./fileComments";
import type { FileCommentMark } from "./useFileComments";

/**
 * A rendered section with where it sits in the document. A table row, and a
 * table inside a quote or a list, also name their section's key (`parent`);
 * rows, and a table section, name their table by its source lines (`table`).
 * A part (a list item, an inner paragraph) names its block as `parent` too,
 * and how deep it is among the parts around it (`depth`, 1 for the outermost).
 */
type MeasuredBlock = SourceBlock & { key: string; top: number; height: number; parent?: string; depth?: number };

type PlaceFocus = Extract<FileCommentFocus, { kind: "place" }>;

/**
 * Selected words: inside one section (a block, or one table row), or from
 * the first section they touch to the last (`block` then spans them, as the
 * first one's kind); or a selection across rows of one table (`rows`, their
 * first and last lines). `before`: the first section's rendered text ahead
 * of the selection (which copy of repeated words it is). And where the
 * selection ends.
 */
type PendingSelection = {
  block: SourceBlock;
  text: string;
  before: string;
  top: number;
  left: number;
  rows?: { first: number; last: number };
};

/** A margin control: its section, where it is drawn, and whether at its section's bottom edge. */
type GutterItem = { section: MeasuredBlock; top: number; edge?: "end"; outdated?: readonly FileCommentMark[] };

export const SAVED_HIGHLIGHT = "lens-file-comment";
export const PENDING_HIGHLIGHT = "lens-file-comment-pending";

/** Space kept between two margin controls. */
const CONTROL_GAP = 2;

function sourceElement(node: Node, content: Element): Element | null {
  const element = node instanceof Element ? node : node.parentElement;
  const found = element?.closest(SOURCE_BLOCK_SELECTOR) ?? null;
  return found && content.contains(found) ? found : null;
}

/**
 * The first and last rendered sections a selection touches: the ones its
 * ends are in, else (an end outside every section, such as a gap between
 * two) the nearest section inside it.
 */
function selectedSections(range: Range, content: Element): { first: Element; last: Element } | null {
  let first = sourceElement(range.startContainer, content);
  let last = sourceElement(range.endContainer, content);
  if (!first || !last) {
    const touched = [...content.querySelectorAll(SOURCE_BLOCK_SELECTOR)].filter((element) => {
      try {
        return range.intersectsNode(element);
      } catch {
        return false;
      }
    });
    first ??= touched[0] ?? null;
    last ??= touched.at(-1) ?? null;
  }
  return first && last ? { first, last } : null;
}

/** The rendered text of `section` ahead of where `range` starts (empty when it starts before it). */
function textBefore(range: Range, section: Element): string {
  if (!section.contains(range.startContainer) || typeof document === "undefined") return "";
  const lead = document.createRange();
  lead.setStart(section, 0);
  lead.setEnd(range.startContainer, range.startOffset);
  return lead.toString();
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
  if (section.part) span.part = true;
  return span;
}

/** A rendered section as the panel groups threads by it: also its table's source lines. */
function entryOf(section: SourceBlock): SourceBlock {
  const span = spanOf(section);
  if (section.table) span.table = { start: section.table.start, end: section.table.end };
  return span;
}

type Shape = Pick<SourceBlock, "start" | "end" | "row" | "inner" | "part">;

function sameSection(a: Shape, b: Shape): boolean {
  return a.start === b.start && a.end === b.end && Boolean(a.row) === Boolean(b.row) && Boolean(a.inner) === Boolean(b.inner)
    && Boolean(a.part) === Boolean(b.part);
}

function samePlacement(a: CommentFilePlacement, b: CommentFilePlacement): boolean {
  return a.startLine === b.startLine && a.endLine === b.endLine && a.block === b.block
    && a.contentHash === b.contentHash && a.anchor === b.anchor && (a.quote ?? "") === (b.quote ?? "");
}

/** The rendered element of a section (a row, or rows and tables inside a block, by their first row; a part by its lines). */
function sectionSelector(section: Shape): string {
  if (section.part) {
    return `[${SOURCE_PART_START_ATTRIBUTE}="${section.start}"][${SOURCE_PART_END_ATTRIBUTE}="${section.end}"]`;
  }
  return section.row || section.inner
    ? `[${SOURCE_ROW_ATTRIBUTE}="${section.start}"]`
    : `[${SOURCE_START_ATTRIBUTE}="${section.start}"][${SOURCE_END_ATTRIBUTE}="${section.end}"]`;
}

function sameLayout(a: readonly MeasuredBlock[], b: readonly MeasuredBlock[]): boolean {
  return a.length === b.length && a.every((entry, index) => {
    const other = b[index];
    return entry.key === other.key && entry.kind === other.kind && entry.row === other.row && entry.inner === other.inner
      && entry.part === other.part && entry.depth === other.depth && entry.parent === other.parent && entry.table?.start === other.table?.start && entry.table?.end === other.table?.end
      && Math.abs(entry.top - other.top) < 0.5 && Math.abs(entry.height - other.height) < 0.5;
  });
}

/** Lines `start`..`end` exactly, or null when the document has no such lines. */
function exactText(lines: readonly string[], start: number, end: number): string | null {
  if (start < 1 || end < start || end > lines.length) return null;
  return lines.slice(start - 1, end).join("\n");
}

export type FileCommentMarksProps = {
  path: string;
  /** The source text the rendered blocks were made from. */
  contents: string;
  contentHash?: string | null;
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
  contentHash,
  marks,
  focus: requestedFocus,
  onFocus,
  scrollClassName,
  readOnly = false,
  children,
}: FileCommentMarksProps) {
  const selected = requestedFocus?.kind === "place" && requestedFocus.threadAlias
    ? marks.find(mark => mark.thread.alias === requestedFocus.threadAlias)?.thread.location : null;
  const focus = detachedListItem(selected, contentHash) ? null : requestedFocus;
  const contentRef = useRef<HTMLDivElement>(null);
  const [layout, setLayout] = useState<readonly MeasuredBlock[]>([]);
  const [domRevision, setDomRevision] = useState(0);
  const [hovered, setHovered] = useState<string | null>(null);
  const [hoveredRow, setHoveredRow] = useState<string | null>(null);
  const [hoveredTable, setHoveredTable] = useState<string | null>(null);
  const [hoveredPart, setHoveredPart] = useState<string | null>(null);
  // A margin control's drawn height (0 until one is drawn, and without layout).
  const [controlHeight, setControlHeight] = useState(0);
  const lines = useMemo(() => sourceLines(contents), [contents]);
  const expectedRevision = useMemo(() => sourceRevision(contents), [contents]);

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
      next.push(...measureParts(element, own, origin.top));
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

  useEffect(() => {
    const content = contentRef.current;
    if (!content || typeof MutationObserver === "undefined") return;
    const isOverlay = (node: Node | null) => {
      const element = node instanceof Element ? node : node?.parentElement ?? null;
      return Boolean(element?.closest(".lens-file-comments-gutter, .lens-file-comments-active, .lens-file-comment-select"));
    };
    const observer = new MutationObserver((records) => {
      const relevant = records.some((record) => {
        if (isOverlay(record.target)) return false;
        if (record.type === "attributes" || record.type === "characterData") return true;
        return [...record.addedNodes, ...record.removedNodes].some((node) => !isOverlay(node));
      });
      if (relevant) {
        measure();
        setDomRevision((count) => count + 1);
      }
    });
    observer.observe(content, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: [
        SOURCE_START_ATTRIBUTE,
        SOURCE_END_ATTRIBUTE,
        BLOCK_KIND_ATTRIBUTE,
        SOURCE_REVISION_ATTRIBUTE,
        SOURCE_PART_START_ATTRIBUTE,
        SOURCE_PART_END_ATTRIBUTE,
        SOURCE_ROW_ATTRIBUTE,
        SOURCE_TABLE_START_ATTRIBUTE,
        SOURCE_TABLE_END_ATTRIBUTE,
      ],
    });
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
  // Even if the file is emptied (no measured blocks), keep unplaced marks
  // pinned at the top of the margin so no thread is ever hidden on an edit.
  const { byBlock, unplaced } = useMemo(() => {
    const groups = new Map<string, FileCommentMark[]>();
    const loose: FileCommentMark[] = [];
    for (const mark of marks) {
      const location = mark.thread.location;
      if (!location || location.path !== path) continue;
      const home = threadHome(layout, location, contentHash);
      if (home) {
        groups.set(home.key, [...(groups.get(home.key) ?? []), mark]);
      } else {
        loose.push(mark);
      }
    }
    return { byBlock: groups, unplaced: loose };
  }, [contentHash, layout, marks, path]);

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

  // This reader's picks for this visit of the file. Its host's focus carries
  // them (above the view switch), so a margin mounted again takes them back
  // from there; before any pick they are this margin's own.
  const own = useRef<{ path: string; store: ChoiceStore } | null>(null);
  const carried = focus?.kind === "place" && focus.path === path ? focus.choices : undefined;
  if (!own.current || own.current.path !== path || (carried && own.current.store !== carried)) {
    own.current = { path, store: carried ?? newChoiceStore() };
  }
  const store = own.current.store;

  /** The section a whole-section choice is, now. */
  const sectionAt = useCallback((choice: Pick<Choice, "stored" | "inner" | "part" | "start" | "end">) => layout.find((entry) => (
    !entry.row && entry.start === choice.start && entry.end === choice.end && Boolean(entry.part) === Boolean(choice.part)
      && (choice.inner ? entry.inner === true : !entry.inner && entry.kind === choice.stored)
  )) ?? null, [layout]);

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
    // Words: they start in a section of their kind, and end in it or in a later section.
    const top = layout.filter((entry) => !entry.parent);
    const holder = top.find((entry) => entry.kind === choice.stored && entry.start <= start && entry.end >= start);
    if (!holder) return null;
    return end <= holder.end || top.some((entry) => entry.start <= end && entry.end >= end) ? {} : null;
  }, [layout, rowsBetween, sectionAt]);

  /**
   * Carry every choice by proof only: the unchanged lines around an edit
   * put its lines somewhere, and its full text is there. Anything less loses
   * it for good (no search for its text, no guess between twins); a lost
   * choice comes back only through a new pick. Its rendered structure is
   * judged on a measured document: while that is missing (a fence around a
   * table) it is not proved, and proved again once that same place is rows.
   */
  const prove = useCallback(() => {
    const before = store.provedOn;
    const map = before && before !== lines ? lineMap(before, lines) : null;
    store.provedOn = lines;
    for (const choice of store.choices.values()) {
      if (choice.lost) continue;
      let start = choice.start;
      let end = choice.end;
      if (map) {
        const from = map(choice.start);
        const to = map(choice.end);
        if (from === null || to === null || to - from !== choice.end - choice.start) {
          Object.assign(choice, { proved: false, lost: true });
          continue;
        }
        start = from;
        end = to;
      }
      if (exactText(lines, start, end) !== choice.evidence) {
        Object.assign(choice, { proved: false, lost: true });
        continue;
      }
      choice.start = start;
      choice.end = end;
      if (!layout.length) continue;
      const structure = structureAt(choice, start, end);
      choice.proved = structure !== null;
      if (choice.proved && choice.stored === "list_item") {
        if (contentHash) choice.contentHash = contentHash;
        else delete choice.contentHash;
      }
      if (structure?.table) choice.table = structure.table;
    }
  }, [contentHash, layout.length, lines, store, structureAt]);

  /**
   * The identity of what a person picks now (only ever called for a click
   * or a selection): the same placement already held (same kind, lines,
   * full text and words); else the one lost pick of that very text, brought
   * back by this explicit pick (several: none); else a new one. Never two
   * old picks for one place.
   */
  const pickChoice = useCallback((picked: Omit<Choice, "id" | "proved" | "lost">): Choice => {
    const lost: Choice[] = [];
    for (const choice of store.choices.values()) {
      if (choice.contentHash !== picked.contentHash || choice.kind !== picked.kind || choice.stored !== picked.stored || Boolean(choice.inner) !== Boolean(picked.inner)
        || Boolean(choice.part) !== Boolean(picked.part) || choice.evidence !== picked.evidence || (choice.quote ?? "") !== (picked.quote ?? "")) continue;
      if (choice.lost) {
        lost.push(choice);
        continue;
      }
      if (choice.start === picked.start && choice.end === picked.end) return Object.assign(choice, picked, { proved: true });
    }
    if (lost.length === 1) return Object.assign(lost[0], picked, { proved: true, lost: false });
    return keepChoice(store, { ...picked, proved: true });
  }, [store]);

  /** The exact lines of rows: their full saved text, or no anchor when it cannot be stored whole. */
  const rowsPlacement = useCallback(
    (start: number, end: number) => exactLinesPlacement(lines, { start, end, kind: "table" }),
    [lines],
  );

  /** The panel on a choice: where it shows now and what a new thread there is placed on. */
  const focusFor = useCallback((choice: Choice, threadAlias?: string): PlaceFocus | null => {
    const mark = { provedOn: contents, id: choice.id, proved: choice.proved };
    if (choice.kind === "rows") {
      const rows = rowsBetween(choice.start, choice.end);
      const shown = rows && (choice.quote ? spanOf(rows[0]) : sectionForRows(rows));
      if (!shown) return null;
      const placement = { ...rowsPlacement(choice.start, choice.end), ...(choice.quote ? { quote: choice.quote } : {}) };
      return {
        kind: "place", path, block: shown, blocks, placement, exact: true, rendered: true, choice: mark, choices: store, threadAlias,
      };
    }
    if (choice.kind === "section") {
      const section = sectionAt(choice);
      if (!section) return null;
      return {
        kind: "place", path, block: spanOf(section), blocks, placement: { ...blockPlacement(lines, section), ...(choice.contentHash ? { contentHash: choice.contentHash } : {}) },
        choice: mark, choices: store, threadAlias,
      };
    }
    // Words show on the innermost part holding them (an item), else their block.
    const block = blockForLine(layout.filter((entry) => !entry.parent), choice.start);
    if (!block) return null;
    const holder = innermostPart(layout, block, choice.start, choice.end) ?? block;
    const placement: CommentFilePlacement = {
      startLine: choice.start, endLine: choice.end, block: choice.stored, anchor: choice.anchor ?? choice.evidence,
      ...(choice.quote ? { quote: choice.quote } : {}),
    };
    return { kind: "place", path, block: spanOf(holder), blocks, placement, choice: mark, choices: store, threadAlias };
  }, [blocks, contents, layout, lines, path, rowsBetween, rowsPlacement, sectionAt, sectionForRows, store]);

  /** What a section's own mark or add mark stands for, on its lines now. */
  const sectionPick = useCallback((section: MeasuredBlock): Omit<Choice, "id" | "proved" | "lost"> => {
    const evidence = exactText(lines, section.start, section.end) ?? "";
    return section.row
      ? {
        kind: "rows", stored: "table", start: section.start, end: section.end, evidence,
        ...(section.table ? { table: section.table } : {}),
      }
      : {
        kind: "section", stored: section.kind, ...(section.kind === "list_item" && contentHash ? { contentHash } : {}), ...(section.inner ? { inner: true } : {}),
        ...(section.part ? { part: true } : {}), start: section.start, end: section.end, evidence,
      };
  }, [contentHash, lines]);

  /** The person picked a section (its mark, its add mark, highlighted words in it). */
  const pickSection = useCallback((section: MeasuredBlock): Choice => pickChoice(sectionPick(section)), [pickChoice, sectionPick]);

  /**
   * The display followed a thread to a section the person did not pick (a
   * thread asked for by another view): a pick already held there, or a new
   * one with nothing in it. Never a lost pick brought back, so no draft is
   * ever authorized by following.
   */
  const followSection = useCallback((section: MeasuredBlock): Choice => {
    const wanted = sectionPick(section);
    for (const choice of store.choices.values()) {
      if (!choice.lost && choice.kind === wanted.kind && choice.stored === wanted.stored
        && Boolean(choice.inner) === Boolean(wanted.inner) && Boolean(choice.part) === Boolean(wanted.part)
        && choice.contentHash === wanted.contentHash && choice.evidence === wanted.evidence && !choice.quote
        && choice.start === wanted.start && choice.end === wanted.end) return choice;
    }
    return keepChoice(store, { ...wanted, proved: true });
  }, [sectionPick, store]);

  // After the text changed, keep the open panel on the same thing: the thread
  // it was opened on, else its choice where proof carries it (else kept as
  // chosen, unproved, for the panel to ask again). The code view's exact
  // lines are left as they are: no view switch turns them into something
  // else, and none grants a placement it could not prove.
  const focusRef = useRef(focus);
  focusRef.current = focus;
  // A thread asked for by name (the list, the change log) is opened when it is asked for.
  const asked = focus?.kind === "thread" ? focus : null;
  useEffect(() => {
    prove();
    const current = focusRef.current;
    if (!current || current.path !== path) return;
    const locate = (alias: string) => marks.find((mark) => mark.thread.alias === alias)?.thread.location ?? null;
    const originalFocusFor = (
      location: NonNullable<FileCommentMark["thread"]["location"]>,
      threadAlias: string,
      aliases: readonly string[] = [threadAlias],
    ): PlaceFocus => ({
      kind: "place",
      path,
      block: { start: location.placedStartLine, end: location.placedEndLine, kind: location.block },
      blocks: [],
      originalOnly: true,
      placement: {
        startLine: location.placedStartLine,
        endLine: location.placedEndLine,
        block: location.block,
        anchor: location.anchor,
        ...(location.quote ? { quote: location.quote } : {}),
      },
      threadAlias,
      threadAliases: aliases,
      intent: "open",
    });
    if (current.kind === "thread") {
      // Another view (the change log) asked for a thread: open its section, or
      // the honest original-only panel when outdated or when Markdown has no blocks.
      const location = locate(current.threadAlias);
      if (!location) return;
      if (location.state === "drifted") {
        onFocus(originalFocusFor(location, current.threadAlias));
        return;
      }
      if (layout.length) {
        const home = threadHome(layout, location, contentHash);
        const next = home ? focusFor(followSection(home), current.threadAlias) : originalFocusFor(location, current.threadAlias);
        if (next) onFocus(next);
        return;
      }
      if (!contentRef.current?.querySelector(SOURCE_BLOCK_SELECTOR)) {
        onFocus(originalFocusFor(location, current.threadAlias));
      }
      return;
    }
    if (current.kind !== "place") return;
    if (current.originalOnly) {
      // If an outdated/original-only panel's thread returns to a live block,
      // wait until the shown preview source and rendered DOM prove the restored
      // anchor before leaving original-only mode.
      const thread = current.threadAlias ? locate(current.threadAlias) : null;
      if (
        thread
        && thread.state === "placed"
        && layout.length
        && anchorMatchesShownLines(lines, thread)
      ) {
        const home = threadHome(layout, thread, contentHash);
        const homeCovers = home !== null
          && home.start <= thread.startLine
          && thread.endLine <= home.end
          && (thread.block !== "list_item" || (Boolean(home.part) && home.kind === "list_item"));
        const homeElement = home ? contentRef.current?.querySelector(sectionSelector(home)) ?? null : null;
        const next = home && homeCovers && renderedElementMatchesAnchor(homeElement, thread.anchor, expectedRevision)
          ? focusFor(followSection(home), current.threadAlias)
          : null;
        if (next) onFocus(next);
      }
      return;
    }
    if (!current.choice) return;
    const sameBlocks = current.blocks.length === blocks.length
      && current.blocks.every((entry, index) => sameSection(entry, blocks[index]));
    const thread = current.threadAlias ? locate(current.threadAlias) : null;
    const { exact: _exact, rendered: _rendered, choice: _choice, ...rest } = current;
    if (thread) {
      if (thread.state === "drifted") {
        onFocus(originalFocusFor(thread, current.threadAlias!));
        return;
      }
      if (!layout.length) return;
      // Opened on a thread: the display follows the thread by its alias. A
      // new draft in that panel keeps the panel's own pick, held or not by
      // that pick's own proof: following never picks, proves or revives.
      const home = threadHome(layout, thread, contentHash);
      if (!home) return;
      const own = store.choices.get(current.choice.id);
      const target = own?.proved ? focusFor(own, current.threadAlias) : null;
      const proved = target !== null;
      const shown = spanOf(home);
      const placement = target ? target.placement : current.placement;
      if (sameBlocks && sameSection(shown, current.block) && current.choice.proved === proved
        && samePlacement(placement, current.placement) && current.choice.provedOn === contents) return;
      onFocus({
        ...current, block: shown, blocks, placement,
        choice: { provedOn: contents, id: current.choice.id, proved }, choices: store,
      });
      return;
    }
    const choice = store.choices.get(current.choice.id);
    // Not measured yet: a held choice waits for its document.
    if (choice && !choice.lost && !layout.length) return;
    const next = choice?.proved ? focusFor(choice) : null;
    if (next) {
      if (sameBlocks && sameSection(next.block, current.block) && current.choice.proved
        && samePlacement(next.placement, current.placement) && current.choice.provedOn === contents) return;
      onFocus({ ...rest, ...next, ...(current.intent ? { intent: current.intent } : {}) });
      return;
    }
    // Not proved, lost, or unknown here: kept as chosen; the panel asks to choose again.
    if (sameBlocks && current.choice.proved === false && current.choice.provedOn === contents) return;
    onFocus({ ...current, blocks, choice: { provedOn: contents, id: current.choice.id, proved: false } });
  }, [asked, blocks, contentHash, contents, domRevision, expectedRevision, focusFor, followSection, layout.length, layout, lines, marks, onFocus, path, prove, store]);

  /** The person opened a section (a mark, an add mark, highlighted words): their pick. */
  const open = (section: MeasuredBlock, threadAlias?: string) => {
    const next = focusFor(pickSection(section), threadAlias);
    if (next) onFocus(threadAlias ? next : { ...next, begun: {} });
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
    const picked = pickChoice({
      kind: "rows", stored: "table", start, end, evidence: exactText(lines, start, end) ?? "",
      ...(rows[0].table ? { table: rows[0].table } : {}),
    });
    const next = focusFor(picked);
    if (next) onFocus({ ...next, begun: {} });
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
      const home = threadHome(layout, location, contentHash);
      const element = home ? elementFor(home) : null;
      // Words may run on into later sections: found from the one they start in.
      const range = element ? findTextRange(content, location.quote, element) : null;
      if (home && range) found.push({ range, section: home, alias: mark.thread.alias });
    }
    highlighted.current = found;
    const focusedLocation = focus?.kind === "place" && focus.path === path && focus.threadAlias
      ? marks.find((mark) => mark.thread.alias === focus.threadAlias)?.thread.location
      : null;
    const outdatedFocus = focus?.kind === "place" && (Boolean(focus.originalOnly) || focusedLocation?.state === "drifted");
    const pendingQuote = focus?.kind === "place" && focus.path === path && !outdatedFocus ? focus.placement.quote : undefined;
    const pendingElement = pendingQuote && focus?.kind === "place" ? elementFor(focus.block) : null;
    const pending = pendingElement && pendingQuote ? findTextRange(content, pendingQuote, pendingElement) : null;
    const clearSaved = paintHighlight(SAVED_HIGHLIGHT, found.map((entry) => entry.range));
    const clearPending = paintHighlight(PENDING_HIGHLIGHT, pending ? [pending] : []);
    return () => {
      clearSaved();
      clearPending();
    };
  }, [contentHash, contents, focus, layout, marks, path]);

  // Opening a comment keeps its section in view while the panel takes its room.
  const shown = useRef<string | null>(null);
  const scrollTimer = useRef<{ key: string; timer: number } | null>(null);
  useEffect(() => () => {
    if (scrollTimer.current !== null) {
      window.clearTimeout(scrollTimer.current.timer);
      scrollTimer.current = null;
    }
  }, []);
  useEffect(() => {
    const focusedLocation = focus?.kind === "place" && focus.path === path && focus.threadAlias
      ? marks.find((mark) => mark.thread.alias === focus.threadAlias)?.thread.location
      : null;
    if (focus?.kind !== "place" || focus.path !== path || focus.originalOnly || focusedLocation?.state === "drifted") {
      if (scrollTimer.current !== null) {
        window.clearTimeout(scrollTimer.current.timer);
        scrollTimer.current = null;
      }
      shown.current = null;
      return;
    }
    const kind = focus.block.row ? "row:" : focus.block.inner ? "table:" : focus.block.part ? "part:" : "";
    const key = `${kind}${blockKey(focus.block)}|${focus.threadAlias ?? ""}|${focus.placement.quote ?? ""}`;
    if (key === shown.current || scrollTimer.current?.key === key) return;
    if (scrollTimer.current !== null) {
      window.clearTimeout(scrollTimer.current.timer);
      scrollTimer.current = null;
    }
    const selector = sectionSelector(focus.block);
    const timer = window.setTimeout(() => {
      scrollTimer.current = null;
      shown.current = key;
      contentRef.current?.querySelector(selector)?.scrollIntoView?.({ block: "nearest" });
    }, 80);
    scrollTimer.current = { key, timer };
  }, [focus, marks, path]);

  // Selected words inside one section offer a Comment button beside them.
  const [selection, setSelection] = useState<PendingSelection | null>(null);
  const currentSelection = useCallback((): PendingSelection | null => {
    const content = contentRef.current;
    const selected = typeof window === "undefined" ? null : window.getSelection();
    if (!content || !selected || selected.isCollapsed || selected.rangeCount === 0) {
      return null;
    }
    const range = selected.getRangeAt(0);
    const sections = selectedSections(range, content);
    const start = sections?.first ?? null;
    const opening = start ? readSourceBlock(start) : null;
    const closing = sections ? readSourceBlock(sections.last) : null;
    const text = selected.toString().trim();
    if (!start || !opening || !closing || closing.end < opening.start || !text) {
      return null;
    }
    // Words in one section are placed within it; words running on into
    // later sections, within all of them up to the last.
    const span: SourceBlock = sections!.last === start
      ? opening
      : { start: opening.start, end: Math.max(opening.end, closing.end), kind: opening.kind };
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
    return { block: target, text, before: textBefore(range, start), top, left, ...(rows ? { rows } : {}) };
  }, []);
  const readSelection = useCallback(() => setSelection(currentSelection()), [currentSelection]);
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
      else if (document.documentElement.hasAttribute("data-lens-phone")) readSelection();
    };
    // A drag that began in the document may end anywhere (over the margin,
    // the side pane): the selection is read wherever the button comes up.
    const released = (event: PointerEvent) => {
      const content = contentRef.current;
      if (content && event.target instanceof Node && content.contains(event.target)) return; // the reader's own handler
      const selected = window.getSelection();
      const anchor = selected && !selected.isCollapsed ? selected.anchorNode : null;
      if (content && anchor && content.contains(anchor)) window.setTimeout(readSelection, 0);
    };
    document.addEventListener("selectionchange", collapse);
    document.addEventListener("pointerup", released);
    return () => {
      document.removeEventListener("selectionchange", collapse);
      document.removeEventListener("pointerup", released);
    };
  }, [readSelection]);
  const commentOnSelection = (selection: PendingSelection | null) => {
    if (!selection) return;
    if (selection.rows) {
      openRows(selection.rows.first, selection.rows.last);
    } else if (selection.block.row) {
      // Words in one row: the row's exact line, with the words.
      const row = rowAt(selection.block.start);
      const quoted = selectionPlacement(lines, selection.block, selection.text).quote;
      const picked = pickChoice({
        kind: "rows", stored: "table", start: selection.block.start, end: selection.block.end,
        evidence: exactText(lines, selection.block.start, selection.block.end) ?? "",
        ...(quoted ? { quote: quoted } : {}), ...(row?.table ? { table: row.table } : {}),
      });
      const next = focusFor(picked);
      if (next) onFocus({ ...next, begun: {} });
    } else {
      const placement = selectionPlacement(lines, selection.block, selection.text, selection.before);
      const picked = placement.quote
        ? pickChoice({
          kind: "words", stored: placement.block, start: placement.startLine, end: placement.endLine,
          evidence: exactText(lines, placement.startLine, placement.endLine) ?? "", anchor: placement.anchor,
          quote: placement.quote,
        })
        : null;
      const next = picked ? focusFor(picked) : null;
      onFocus({ ...(next ?? { kind: "place", path, block: selection.block, blocks, placement }), begun: {} });
    }
    window.getSelection()?.removeAllRanges();
    setSelection(null);
  };

  useEffect(() => {
    if (readOnly) return;
    const handle = (event: Event) => {
      if (event.defaultPrevented) return;
      const picked = currentSelection();
      if (!picked) return;
      event.preventDefault();
      if (event.type === "lens:comment-selection") commentOnSelection(picked);
    };
    window.addEventListener("lens:can-comment", handle);
    window.addEventListener("lens:comment-selection", handle);
    return () => {
      window.removeEventListener("lens:can-comment", handle);
      window.removeEventListener("lens:comment-selection", handle);
    };
  }, [readOnly, currentSelection, commentOnSelection]);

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
    const topBlocks: MeasuredBlock[] = [];
    for (const entry of layout) {
      if (entry.parent) inside.set(entry.parent, [...(inside.get(entry.parent) ?? []), entry]);
      else topBlocks.push(entry);
    }
    const edgeOf = (section: MeasuredBlock) => section.top + section.height - controlHeight / 4;
    const out: GutterItem[] = [];
    for (const entry of topBlocks) {
      const parts = inside.get(entry.key) ?? [];
      const atEnd = parts.some((part) => (part.row || part.part) && part.start === entry.start);
      if (!atEnd) out.push({ section: entry, top: entry.top });
      for (const part of parts) {
        out.push(part.inner ? { section: part, top: edgeOf(part), edge: "end" } : { section: part, top: part.top });
      }
      if (atEnd) out.push({ section: entry, top: edgeOf(entry), edge: "end" });
    }
    if (unplaced.length > 0) {
      const byLine = new Map<number, FileCommentMark[]>();
      for (const mark of unplaced) {
        const line = mark.thread.location!.startLine;
        byLine.set(line, [...(byLine.get(line) ?? []), mark]);
      }
      for (const [line, group] of [...byLine.entries()].sort((a, b) => a[0] - b[0])) {
        const firstLocation = group[0]!.thread.location!;
        const near = blockForLine(topBlocks, line);
        const top = near ? near.top : 0;
        out.push({
          section: {
            start: firstLocation.placedStartLine,
            end: firstLocation.placedEndLine,
            kind: firstLocation.block,
            key: `outdated:${line}`,
            top,
            height: 0,
          },
          top,
          outdated: group,
        });
      }
    }
    if (controlHeight > 0) {
      let floor = -Infinity;
      for (const item of [...out].sort((a, b) => a.top - b.top)) {
        item.top = Math.max(item.top, floor);
        floor = item.top + controlHeight + CONTROL_GAP;
      }
    }
    return out;
  }, [controlHeight, layout, unplaced]);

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
    // The innermost part under the pointer: a nested item, not the item around it.
    let part: MeasuredBlock | undefined;
    for (const entry of under ? layout : []) {
      if (entry.parent !== under!.key || !entry.part || !over(entry)) continue;
      if (!part || (entry.depth ?? 0) > (part.depth ?? 0)) part = entry;
    }
    setHovered(under?.key ?? null);
    setHoveredRow(row?.key ?? null);
    setHoveredTable(table?.key ?? null);
    setHoveredPart(part?.key ?? null);
  };

  const placed = focus?.kind === "place" && focus.path === path ? focus : null;
  // The section the panel is open on (its marks show as active).
  const active = placed && !placed.originalOnly ? layout.find((entry) => sameSection(entry, placed.block)) ?? null : null;
  // What is highlighted: the open thread's lines, else the lines being
  // commented on, as rows when they are rows (not all of their table), else
  // the section the panel is open on. An outdated/original-only thread never
  // washes an unrelated surviving block or item.
  const wash = ((): { top: number; height: number } | null => {
    if (!placed || placed.originalOnly) return null;
    const location = placed.threadAlias
      ? marks.find((mark) => mark.thread.alias === placed.threadAlias)?.thread.location
      : null;
    if (location?.state === "drifted") return null;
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
        setHoveredPart(null);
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
            data-placement={selection.top > 40 && !document.documentElement.hasAttribute("data-lens-phone") ? "above" : "below"}
            style={{ top: selection.top, left: selection.left } as CSSProperties}
            aria-label={selectedLabel}
            title={selectedLabel}
            // Keep the selection while the button is pressed.
            onPointerDown={(event) => event.preventDefault()}
            onMouseDown={(event) => event.preventDefault()}
            onClick={(event) => {
              event.stopPropagation();
              commentOnSelection(selection);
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
          {items.map(({ section, top, edge, outdated }) => {
            const style = { top } as CSSProperties;
            if (outdated?.length) {
              const aliases = outdated.map((mark) => mark.thread.alias);
              const firstLocation = outdated[0]!.thread.location!;
              return (
                <BlockMark
                  key={section.key}
                  section={section}
                  threads={outdated}
                  active={Boolean(placed?.originalOnly && placed.threadAlias && aliases.includes(placed.threadAlias))}
                  style={style}
                  onMouseDown={() => undefined}
                  onOpen={() => {
                    const alias = firstOpen(outdated) ?? aliases[0]!;
                    const target = outdated.find((mark) => mark.thread.alias === alias)?.thread.location ?? firstLocation;
                    onFocus({
                      kind: "place",
                      path,
                      block: { start: target.placedStartLine, end: target.placedEndLine, kind: target.block },
                      blocks: [],
                      originalOnly: true,
                      placement: {
                        startLine: target.placedStartLine,
                        endLine: target.placedEndLine,
                        block: target.block,
                        anchor: target.anchor,
                        ...(target.quote ? { quote: target.quote } : {}),
                      },
                      threadAlias: alias,
                      threadAliases: aliases,
                      intent: "open",
                    });
                  }}
                />
              );
            }
            const threads = byBlock.get(section.key);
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
            const hover = section.row ? hoveredRow : section.inner ? hoveredTable : section.part ? hoveredPart : hovered;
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

/**
 * A block's parts, in reading order: its list items (each with its
 * continuation lines and nested lists), its quotes' paragraphs and its items'
 * later paragraphs. An item's lead paragraph is the item, a paragraph outside
 * any item or quote is its block, and a part over all of the lines of the
 * section around it is that section.
 */
function measureParts(element: Element, block: MeasuredBlock, originTop: number): MeasuredBlock[] {
  const out: MeasuredBlock[] = [];
  const kept = new Map<Element, MeasuredBlock>();
  for (const node of element.querySelectorAll(SOURCE_PART_SELECTOR)) {
    const lines = readSourcePart(node);
    if (!lines || lines.start < block.start || lines.end > block.end) continue;
    const item = node.tagName === "LI";
    if (!item) {
      const holder = node.parentElement?.closest("li, blockquote") ?? null;
      if (!holder || !element.contains(holder)) continue;
      if (holder.tagName === "LI" && node.parentElement === holder && holder.firstElementChild === node) continue;
    }
    let around: MeasuredBlock | undefined;
    for (let up = node.parentElement; up && up !== element && !around; up = up.parentElement) around = kept.get(up);
    const enclosing = around ?? block;
    const sameRange = enclosing.start === lines.start && enclosing.end === lines.end;
    // A one-item list has two distinct margin actions at the same source range.
    if (sameRange && (!item || around)) continue;
    const box = node.getBoundingClientRect();
    const part: MeasuredBlock = {
      start: lines.start, end: lines.end, kind: item ? "list_item" : "paragraph", part: true, depth: (around?.depth ?? 0) + 1,
      key: `${block.key}/part${lines.start}-${lines.end}`, top: box.top - originTop, height: box.height, parent: block.key,
    };
    kept.set(node, part);
    out.push(part);
  }
  return out;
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
  if (drift === "drifted") label.push("its text changed or is gone, outdated");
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
