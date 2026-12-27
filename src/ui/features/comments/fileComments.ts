// File-reader comments (crit's model): where a new comment is placed, and
// which rendered block an existing comment belongs to now.
//
// A source-mapped renderer marks each rendered top-level block with the
// source lines it came from (`data-source-start`/`data-source-end`, 1-based
// inclusive) and what it is (`data-block-kind`). Comments are placed on
// those lines; nothing here reads a file.
//
// A Markdown table row is one source line, so each rendered row also carries
// its line (`data-source-row`) and is a section of its own: a row comment is
// an ordinary placement on that line (block `table`, the row's source as the
// anchor), relocated by the same anchors as any other.
//
// Inside a block, a list item (its continuation lines and any list nested in
// it), a quote's paragraph and an item's later paragraph also carry their own
// lines (`data-source-part-start`/`-end`) and are sections of their own (a
// "part"): a comment on one is an ordinary placement on its lines (block
// `list_item` for an item, `paragraph` for a paragraph). The stored kind distinguishes an
// item from a whole list even when both originally covered the same lines.
import type {
  CommentFileBlockKind,
  CommentFilePlacement,
  CommentThreadView,
} from "@/ports/comments/CommentsPort";
import type { ChoiceStore } from "./fileCommentChoices";

export const SOURCE_START_ATTRIBUTE = "data-source-start";
export const SOURCE_END_ATTRIBUTE = "data-source-end";
export const BLOCK_KIND_ATTRIBUTE = "data-block-kind";
export const SOURCE_REVISION_ATTRIBUTE = "data-source-revision";
export const SOURCE_BLOCK_SELECTOR = `[${SOURCE_START_ATTRIBUTE}]`;
/** A table row's 1-based source line (inside a block that carries its span). */
export const SOURCE_ROW_ATTRIBUTE = "data-source-row";
export const SOURCE_ROW_SELECTOR = `[${SOURCE_ROW_ATTRIBUTE}]`;
/** A Markdown table's own source lines (1-based, inclusive), on its `table` element. */
export const SOURCE_TABLE_START_ATTRIBUTE = "data-source-table-start";
export const SOURCE_TABLE_END_ATTRIBUTE = "data-source-table-end";
/** A list item's or an inner paragraph's own source lines (1-based, inclusive), inside a block. */
export const SOURCE_PART_START_ATTRIBUTE = "data-source-part-start";
export const SOURCE_PART_END_ATTRIBUTE = "data-source-part-end";
export const SOURCE_PART_SELECTOR = `[${SOURCE_PART_START_ATTRIBUTE}]`;

/** Stored bounds (the backend allows a little more). */
export const ANCHOR_MAX_CHARS = 5000;
export const QUOTE_MAX_CHARS = 1000;

const BLOCK_KINDS = new Set<CommentFileBlockKind>([
  "paragraph", "heading", "list", "table", "code", "image", "blockquote", "html", "rule", "math", "block", "component",
]);

/**
 * One rendered block's source lines. `row`: a table's header or body row
 * inside a block (one line), or adjacent body rows being commented on.
 * `inner`: a table inside a quote or a list, over its own source lines
 * (also when they are all of the container's); a table that is a block of
 * its own is that block. `table`: the source lines of the table a row,
 * rows or a table section belong to. `part`: a list item (kind `list_item`) or
 * a paragraph (kind `paragraph`) inside a block, over its own source lines.
 */
export type SourceBlock = {
  start: number;
  end: number;
  kind: CommentFileBlockKind;
  row?: "header" | "body";
  inner?: true;
  part?: true;
  table?: { start: number; end: number };
};

export type FileCommentPlace = Extract<FileCommentFocus, { kind: "place" }>;

export type FileCommentFocus =
  | {
      kind: "place";
      path: string;
      block: SourceBlock;
      /** The rendered blocks at the time, so threads map to blocks the same way. */
      blocks: readonly SourceBlock[];
      /** Where a new comment goes: the block, or a highlight inside it. */
      placement: CommentFilePlacement;
      /** Expand this thread when the panel opens. */
      threadAlias?: string;
      /**
       * The placement is the exact text of its lines in the saved file (the
       * code view's line comments): a new thread is refused unless the file
       * still holds that text there.
       */
      exact?: boolean;
      /** A detached discussion shown at its original range in the panel only. */
      originalOnly?: boolean;
      /**
       * Chosen in the rendered document (table rows): the placement is still
       * exact, and the panel shows the threads whose section `block` is,
       * grouped by `blocks`, not the code view's threads that start in it.
       */
      rendered?: boolean;
      /**
       * The placement's own identity in the rendered document, made when a
       * person picks it: drafts and recipient choices are kept by it. It is
       * carried to new lines only by proof (its full text, in the same kind
       * of rendered section, where the unchanged lines around an edit put
       * it). `proved: false` keeps the placement as chosen and refuses a new
       * thread until the person chooses again; `provedOn` is the document it
       * was proved on, and any other document shown refuses it too.
       */
      choice?: { id: string; proved: boolean; provedOn: string };
      /**
       * This reader's picks for this visit of the file (opaque, kept by the
       * margin): carried by the host's focus, above the view switch, so they
       * outlive the margin being unmounted and end with the visit.
       */
      choices?: ChoiceStore;
      /**
       * Opened on these threads (a range's Open comments): the panel shows
       * exactly this set, by identity, wherever their comments are now.
       */
      threadAliases?: readonly string[];
      /** What the action that opened it asked for: a new comment, or the threads there. */
      intent?: "create" | "open";
      /**
       * Set by the press that begins a new comment, an object of its own per
       * press: its comment box takes the focus once, and not again when the
       * place is carried on through a change of the file.
       */
      begun?: object;
      /** Set when what was written goes on at another place than where it began: the place it is kept under. */
      scope?: string;
    }
  | { kind: "changes"; path: string; changeAlias?: string }
  /** Open this thread's block (resolved by the margin, which knows the blocks). */
  | { kind: "thread"; path: string; threadAlias: string };

const BLOCK_NAMES: Record<SourceBlock["kind"], string> = {
  paragraph: "paragraph",
  heading: "heading",
  list: "list",
  list_item: "item",
  table: "table",
  code: "code block",
  image: "image",
  blockquote: "quote",
  html: "block",
  rule: "divider",
  math: "formula",
  block: "block",
  component: "component",
  file: "whole file",
};

/** What the reader calls a rendered section of this kind. */
export function blockName(kind: SourceBlock["kind"]): string {
  return BLOCK_NAMES[kind] ?? "block";
}

/** What the reader calls this section: its kind's name, a table's row, or a list's item. */
export function sectionName(block: Pick<SourceBlock, "kind" | "row">): string {
  if (block.row === "header") return "header row";
  return block.row ? "row" : blockName(block.kind);
}

export function blockKey(block: Pick<SourceBlock, "start" | "end">): string {
  return `${block.start}-${block.end}`;
}

export function sourceLines(contents: string): string[] {
  return contents.replace(/\r\n?/g, "\n").split("\n");
}

/** A rendered block element's source span, or null when it carries none. */
export function readSourceBlock(element: Element): SourceBlock | null {
  const start = Number(element.getAttribute(SOURCE_START_ATTRIBUTE));
  const end = Number(element.getAttribute(SOURCE_END_ATTRIBUTE));
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start) return null;
  const kind = element.getAttribute(BLOCK_KIND_ATTRIBUTE) as CommentFileBlockKind | null;
  return { start, end, kind: kind && BLOCK_KINDS.has(kind) ? kind : "block" };
}

/** A rendered table row element's source line, or null when it carries none. */
export function readSourceRow(element: Element): number | null {
  const line = Number(element.getAttribute(SOURCE_ROW_ATTRIBUTE));
  return Number.isSafeInteger(line) && line >= 1 ? line : null;
}

/** A rendered part's own source lines (a list item, an inner paragraph), or null when it carries none. */
export function readSourcePart(element: Element): { start: number; end: number } | null {
  const start = Number(element.getAttribute(SOURCE_PART_START_ATTRIBUTE));
  const end = Number(element.getAttribute(SOURCE_PART_END_ATTRIBUTE));
  return Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 1 && end >= start ? { start, end } : null;
}

/** Lines `start`..`end` as one anchor, cut on a line boundary to fit. */
export function anchorText(lines: readonly string[], start: number, end: number): string {
  // null until the first line: a leading blank line is text of its own.
  let out: string | null = null;
  for (const line of lines.slice(start - 1, end)) {
    const next: string = out === null ? line : `${out}\n${line}`;
    if (next.length > ANCHOR_MAX_CHARS) return out ?? line.slice(0, ANCHOR_MAX_CHARS);
    out = next;
  }
  return out ?? "";
}

/** A comment on a whole block. */
export function blockPlacement(lines: readonly string[], block: SourceBlock): CommentFilePlacement {
  const anchor = anchorText(lines, block.start, block.end);
  return {
    startLine: block.start,
    endLine: block.end,
    block: block.kind,
    anchor: anchor.trim() ? anchor : `(${block.kind})`,
  };
}

// Rendered words and source lines are compared as the same characters with
// markup set aside on both sides: the marks that inline Markdown may or may
// not have rendered (emphasis, code, strike, table pipes, brackets, escapes)
// and all whitespace (soft breaks, list and cell boundaries, joins between
// sections). Removing the marks from both sides, not only the source, keeps
// words that really hold them (`after_receipt`, `a|b`) comparable.
const INLINE_MARKS = /==|[[\]*_`~|\\]/g;
// Only the source holds these: a line's block markers, link targets,
// entities, tags, and lines that render no text at all. Lines inside a code
// fence are shown as they are, so only the inline marks are set aside there.
const QUOTE_MARKERS = /^\s*(?:>\s?)+/;
const LINE_MARKER = /^\s*(?:#{1,6}(?=\s|$)|(?:[-+*]|\d+[.)])(?=\s)(?:\s+\[[ xX]\](?=\s))?)/;
const TEXTLESS_LINE = /^\s*(?:(?:[-*_=]\s*){3,}|\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?)\s*$/;
const FENCE = /^\s*(?:>\s?)*\s*(`{3,}|~{3,})/;
const LINK_TARGET = /\]\([^)]*\)/g;
const TAG = /<\/?[A-Za-z][^>]*>/g;
const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " ", "#39": "'" };
const ENTITY = /&(amp|lt|gt|quot|apos|nbsp|#39);/g;

/** Text as compared: no inline marks, no whitespace, lower case. */
export function comparableText(text: string): string {
  return text.replace(INLINE_MARKS, "").replace(/\s+/g, "").toLowerCase();
}

/**
 * Lines `start`..`end` as compared with rendered text, each line's own. Raw
 * HTML tags are set aside only on request (`tags`): a code span such as
 * `Map<K, V>` shows its brackets.
 */
function comparableLines(lines: readonly string[], start: number, end: number, tags: boolean): string[] {
  const out: string[] = [];
  let fence: string | null = null;
  for (let line = start; line <= end; line += 1) {
    const text = lines[line - 1] ?? "";
    const opens = FENCE.exec(text);
    if (fence !== null) {
      if (opens && opens[1][0] === fence[0] && opens[1].length >= fence.length) {
        fence = null;
        out.push("");
      } else {
        out.push(comparableText(text));
      }
      continue;
    }
    if (opens) {
      fence = opens[1];
      // Its info string (a language) may be shown as the block's label.
      out.push(comparableText(text.slice(opens.index + opens[0].length)));
      continue;
    }
    if (TEXTLESS_LINE.test(text)) {
      out.push("");
      continue;
    }
    let body = text.replace(QUOTE_MARKERS, "").replace(LINE_MARKER, "").replace(LINK_TARGET, "");
    body = body.replace(ENTITY, (_, name: string) => ENTITIES[name] ?? "");
    out.push(comparableText(tags ? body.replace(TAG, "") : body));
  }
  return out;
}

/**
 * A highlight: the lines that hold the selected words (crit stores the lines
 * and the exact quote). `block` is the selection's sections: one, or from
 * the first it touches to the last. `before` is the rendered text of the
 * first section ahead of the selection, so repeated words are placed on the
 * copy that was selected. Only words that cannot be found in the source
 * cover all of the sections' lines, still with their quote.
 */
export function selectionPlacement(
  lines: readonly string[],
  block: SourceBlock,
  selected: string,
  before = "",
): CommentFilePlacement {
  const quote = selected.trim().slice(0, QUOTE_MAX_CHARS);
  const whole = { ...blockPlacement(lines, block), ...(quote ? { quote } : {}) };
  const needle = comparableText(selected);
  if (!needle) return whole;
  // The selected copy comes after as many copies as the text before it holds.
  const lead = comparableText(before);
  const rendered = lead + needle;
  let earlier = 0;
  for (let at = rendered.indexOf(needle); at >= 0 && at < lead.length; at = rendered.indexOf(needle, at + 1)) earlier += 1;
  const place = (tags: boolean): { startLine: number; endLine: number } | null => {
    // The sections' lines as compared, with the line each character came from.
    let haystack = "";
    const lineOf: number[] = [];
    comparableLines(lines, block.start, block.end, tags).forEach((text, index) => {
      haystack += text;
      for (let char = 0; char < text.length; char += 1) lineOf.push(block.start + index);
    });
    let found = -1;
    for (let at = haystack.indexOf(needle), copy = 0; at >= 0; at = haystack.indexOf(needle, at + 1), copy += 1) {
      found = at;
      if (copy === earlier) break;
    }
    if (found < 0) return null;
    const startLine = lineOf[found] ?? block.start;
    return { startLine, endLine: lineOf[found + needle.length - 1] ?? startLine };
  };
  const at = place(false) ?? place(true);
  if (!at) return whole;
  const { startLine, endLine } = at;
  return {
    startLine,
    endLine,
    block: block.kind,
    anchor: anchorText(lines, startLine, endLine) || whole.anchor,
    quote,
  };
}

/** The rendered block a source line belongs to now: its own, else the next, else the last. */
export function blockForLine<T extends Pick<SourceBlock, "start" | "end">>(
  blocks: readonly T[],
  line: number,
): T | null {
  let next: T | null = null;
  for (const block of blocks) {
    if (block.start <= line && line <= block.end) return block;
    if (block.start > line && (next === null || block.start < next.start)) next = block;
  }
  return next ?? blocks.at(-1) ?? null;
}

type Section = Pick<SourceBlock, "start" | "end" | "row" | "inner" | "part"> & { kind?: CommentFileBlockKind };

/**
 * The innermost part of `block` holding all of lines `start`..`end` (the
 * smallest; a nested item is smaller than the item holding it), or null.
 */
export function innermostPart<T extends Section>(
  blocks: readonly T[],
  block: Pick<SourceBlock, "start" | "end">,
  start: number,
  end: number,
  kind?: CommentFileBlockKind,
): T | null {
  let found: T | null = null;
  for (const entry of blocks) {
    if (!entry.part || (kind && entry.kind !== kind) || entry.start < block.start || entry.end > block.end) continue;
    if (entry.start > start || entry.end < end) continue;
    if (!found || entry.end - entry.start < found.end - found.start) found = entry;
  }
  return found;
}

/**
 * File comment threads never detach or disappear on file edits; they only
 * leave when explicitly closed. Kept exported for callers expecting the symbol.
 */
export function detachedListItem(
  _location: { block?: CommentFileBlockKind; state?: string; contentHash?: string } | null | undefined,
  _contentHash?: string | null,
): boolean {
  return false;
}

/**
 * The section a comment on these lines shows on now: the table row its first
 * line is (several rows show on the first), else its block. Several lines
 * from a header row down are that table's: a table inside a quote or a list
 * while they stay within it, else (and for a table that is a whole block)
 * the block, so a table comment stays the table's when rows are added under
 * it. An unquoted list or quote stays on its block. An item or paragraph
 * belongs to the innermost matching part containing the anchor, falling back
 * to the nearest enclosing block when the original item was edited or removed
 * so an outdated thread is never hidden.
 */
export function threadHome<T extends Section>(
  blocks: readonly T[],
  location: { startLine: number; endLine: number; block?: CommentFileBlockKind; quote?: string; state?: string; contentHash?: string },
  _contentHash?: string | null,
): T | null {
  // An outdated (drifted) thread's text is gone: it never claims whatever
  // unrelated block or item now sits at its old line number; the margin pins
  // an independent Outdated badge near its former position instead.
  if (location.state === "drifted") return null;
  // A comment stored on another kind (a whole quote or list) is its block's,
  // even on the very lines of a table it holds.
  const tableKind = location.block === undefined || location.block === "table";
  const row = tableKind ? blocks.find((block) => block.row && block.start === location.startLine) : undefined;
  if (row && !(row.row === "header" && location.endLine > location.startLine)) return row;
  if (row) {
    const table = blocks.find((block) => block.inner && block.start === location.startLine && location.endLine <= block.end);
    if (table) return table;
  }
  const block = blockForLine(blocks.filter((entry) => !entry.row && !entry.inner && !entry.part), location.startLine);
  if (!block) return null;
  // A highlight follows its words. An explicit section follows its stored
  // kind when that part still exists, else falls back to the enclosing block
  // so an edited or outdated thread stays visible near its old position.
  if (location.quote) return innermostPart(blocks, block, location.startLine, location.endLine) ?? block;
  if (location.block === "list_item") {
    return innermostPart(blocks, block, location.startLine, location.endLine, "list_item")
      ?? innermostPart(blocks, block, location.startLine, location.startLine, "list_item")
      ?? block;
  }
  if (location.block === "paragraph") {
    return innermostPart(blocks, block, location.startLine, location.endLine, location.block) ?? block;
  }
  return block;
}

/**
 * The thread belongs to `block` (where its comment is now). On rows (one, or
 * adjacent ones): the row threads that start in them.
 */
export function threadInBlock(
  thread: CommentThreadView,
  block: Section,
  blocks: readonly Section[],
  contentHash?: string | null,
): boolean {
  const location = thread.location;
  if (!location) return false;
  const home = threadHome(blocks, location, contentHash);
  if (!home) return false;
  if (block.row) return Boolean(home.row) && home.start >= block.start && home.start <= block.end;
  const same = home.start === block.start && home.end === block.end;
  if (block.inner) return Boolean(home.inner) && same;
  if (block.part) return Boolean(home.part) && same;
  return !home.row && !home.inner && !home.part && same;
}

/** A comment on the file as a whole. Its text can change without taking the comment's place away. */
export function wholeFilePlace(path: string, contents: string): FileCommentPlace {
  const block: SourceBlock = { start: 1, end: Math.max(1, sourceLines(contents).length), kind: "file" };
  return { kind: "place", path, block, blocks: [block], intent: "create",
    placement: { startLine: block.start, endLine: block.end, block: "file", anchor: "The whole file" } };
}

export function lineLabel(start: number, end: number): string {
  return start === end ? `L${start}` : `L${start}–${end}`;
}

const ORDERED_LIST_MARKER = /^(\s*(?:>\s?)*)([0-9]{1,9})([.)])(?=\s|$)/;

/** A ticked item is the same item, as in the store's own rule (`file_anchors.py`). */
const TICKED = /^((?:>\s?)*(?:(?:[-+*]|[0-9]{1,9}[.)])\s)+\[)[xX](?=\]\s)/;

function normalizeAnchorSpaces(line: string): string {
  return line.trim().replace(/\s+/g, " ").replace(TICKED, "$1 ");
}

/**
 * True when `location`'s saved anchor text matches `lines` at
 * `location.startLine..location.endLine` (exact, whitespace-normalized with
 * the state of check boxes set aside, or renumbered ordered-list marker for a
 * `list_item` whose ordinal is not quoted). Prevents a restored anchor arriving ahead of a preview refresh from
 * switching an open `originalOnly` panel onto a stale block.
 */
export function anchorMatchesShownLines(
  lines: readonly string[],
  location: {
    startLine: number;
    endLine: number;
    anchor: string;
    block?: CommentFileBlockKind;
    quote?: string;
  },
): boolean {
  const { startLine, endLine, anchor, block, quote } = location;
  if (startLine < 1 || endLine < startLine || endLine > lines.length) return false;
  const target = sourceLines(anchor);
  while (target.length > 1 && target[target.length - 1] === "") target.pop();
  if (!target.length) return false;
  const shown = lines.slice(startLine - 1, endLine);
  if (shown.length < target.length) return false;
  const slice = shown.slice(0, target.length);
  if (slice.every((line, index) => line === target[index])) return true;
  const normalTarget = target.map(normalizeAnchorSpaces);
  const normalSlice = slice.map(normalizeAnchorSpaces);
  if (normalSlice.every((line, index) => line === normalTarget[index])) return true;
  if (block === "list_item") {
    const marker = ORDERED_LIST_MARKER.exec(target[0] ?? "");
    const quoteAt = quote ? anchor.indexOf(quote) : -1;
    const digitsStart = marker ? marker[1].length : -1;
    const digitsEnd = marker ? digitsStart + marker[2].length : -1;
    const quotedNumber = Boolean(
      quote && marker && quoteAt >= 0 && quoteAt < digitsEnd && quoteAt + quote.length > digitsStart,
    );
    if (marker && !quotedNumber) {
      const targetHead = normalTarget[0].replace(ORDERED_LIST_MARKER, "$1#$3");
      const sliceHead = normalSlice[0].replace(ORDERED_LIST_MARKER, "$1#$3");
      if (sliceHead === targetHead && normalSlice.slice(1).every((line, index) => line === normalTarget[index + 1])) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Deterministic revision witness for rendered preview source text, stamped on
 * `SourceMappedMarkdown` blocks via `data-source-revision` so `FileCommentMarks`
 * can verify that rendered DOM came from the exact `contents` revision.
 */
export function sourceRevision(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193);
    h2 = Math.imul(h2 ^ (code + i), 0x85ebca6b);
  }
  return `${text.length}:${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

/**
 * True when a rendered DOM section proves the restored anchor against the
 * current preview revision:
 * 1. If the rendered block carries a renderer-owned `data-source-revision`
 *    witness, require exact revision equality with `expectedRevision`.
 * 2. Otherwise (custom/synthetic preview DOM without a revision attribute),
 *    require exact comparable text equality (never substring containment),
 *    checking raw code/brackets first before falling back to stripped HTML tags.
 */
export function renderedElementMatchesAnchor(
  element: Element | null,
  anchor: string,
  expectedRevision?: string,
): boolean {
  if (!element) return false;
  const renderedRevision = element
    .closest(`[${SOURCE_REVISION_ATTRIBUTE}]`)
    ?.getAttribute(SOURCE_REVISION_ATTRIBUTE);
  if (renderedRevision !== null && renderedRevision !== undefined) {
    return expectedRevision !== undefined && renderedRevision === expectedRevision;
  }
  const target = sourceLines(anchor);
  while (target.length > 1 && target[target.length - 1] === "") target.pop();
  const expectedRaw = comparableLines(target, 1, target.length, false).join("");
  const expectedStripped = comparableLines(target, 1, target.length, true).join("");
  if (!expectedRaw && !expectedStripped) return true;
  const actual = comparableText(element.textContent ?? "");
  return actual === expectedRaw || actual === expectedStripped;
}
