// The source of one rendered list item: which lines of a message it came
// from and its text as the author wrote it, for answering it item by item.
//
// The Markdown renderer splits a message into sections and parses each on
// its own, so a list item's parsed position counts lines from the start of
// its section. Each section's first line is found the way the Files reader
// finds it (explorer/markdownSourceSpans.ts): the sections are contiguous,
// so one starts where the previous one ended. The renderer receives the
// message with bare paths linked, which never adds or removes a line, so the
// item's text is cut from the message as written, never from the linked copy.
//
// What an item is comes from the parsed tree only (its lines, its parent,
// its nested lists); `listItemText` turns that into text, and the same
// function checks it again from the message itself when the item is picked.
import { Lexer, type Token } from "marked";
import { parseMarkdownIntoBlocks } from "streamdown";
import { linkifyBareLocalFilePaths } from "@/ui/features/chat/rendering/MarkdownPathLink";

/** Lines, 1-based and inclusive. */
export type LineRange = { start: number; end: number };

/** One answerable list item of a message. */
export type ListItemSourceText = {
  /** Unset for list items. Prose blocks carry no list marker. */
  kind?: "paragraph" | "heading";
  /** The item's own lines in the message's shown text (1-based, inclusive). */
  start: number;
  end: number;
  /** 1 for a top-level item, 2 for one nested a level under it. */
  depth: 1 | 2;
  /** Its marker as written: "3.", "3)", "-", "*" or "+". */
  marker: string;
  /** A nested item: its parent item's first line. */
  parentStart?: number;
  /** A top-level item: the lines of its nested lists inside its own lines, left out of its text. */
  omitted?: readonly LineRange[];
  /**
   * The item as written, marker included. A top-level item leaves out its
   * nested lists (those items are answered on their own) but keeps its own
   * words after them; a nested item carries its parent's first line, so the
   * reader knows where it sits.
   */
  text: string;
};

export type MessageListSource = {
  /** The message's shown text, line by line, line endings taken off. */
  lines: readonly string[];
  /**
   * Each section the renderer draws: its exact content, its first line, and
   * whether it holds raw HTML (its list items may sit inside a quote, code or
   * any other element the Markdown does not show, so none is offered).
   */
  blocks: readonly { content: string; start: number; rawHtml: boolean }[];
};

// Any line ending the Markdown parser knows: CRLF, CR or LF.
const LINE_BREAK = /\r\n|\r|\n/;
const MARKER = /^([ \t]*)([-*+]|\d{1,9}[.)])(?:[ \t]|$)/;

// Whether any token, at any depth, is raw HTML (a whole HTML section or an
// inline tag) or a table (whose cells this walk does not read: a list holding
// one is not proved, so none of its items is offered).
function holdsHtml(tokens: readonly Token[] | undefined): boolean {
  for (const token of tokens ?? []) {
    if (token.type === "html" || token.type === "table") return true;
    const nested = token as Token & { tokens?: Token[]; items?: Token[] };
    if (holdsHtml(nested.tokens) || holdsHtml(nested.items)) return true;
  }
  return false;
}

function sectionHoldsHtml(content: string): boolean {
  try {
    return holdsHtml(Lexer.lex(content, { gfm: true }));
  } catch {
    // Unreadable is not proved free of HTML.
    return true;
  }
}

/** The sections and lines of a message's shown text, exactly as the renderer is given it. */
export function messageListSource(shown: string): MessageListSource {
  let line = 1;
  const blocks = parseMarkdownIntoBlocks(linkifyBareLocalFilePaths(shown, { provenance: true })).map((content) => {
    const start = line;
    line += content.split(LINE_BREAK).length - 1;
    return { content, start, rawHtml: sectionHoldsHtml(content) };
  });
  return { lines: shown.split(LINE_BREAK), blocks };
}

/**
 * The first line of the section the renderer drew, or null when it is not
 * the section found here or it holds raw HTML (nothing in it is offered).
 */
export function sectionStart(source: MessageListSource, index: number, content: string): number | null {
  const section = source.blocks[index];
  return section && section.content === content && !section.rawHtml ? section.start : null;
}

/**
 * The marker of a list line that has words of its own after it, or null: a
 * line whose words are another list marker ("- - first", compact nesting) or
 * nothing at all belongs to more than one item, so it names none.
 */
function ownMarker(line: string): RegExpExecArray | null {
  const marker = MARKER.exec(line);
  if (!marker) return null;
  const words = line.slice(marker[0].length).trimStart();
  return words && !MARKER.test(words) ? marker : null;
}

function dedent(lines: readonly string[], by: number): string[] {
  return lines.map((line) => (line.slice(0, by).trim() ? line : line.slice(by)));
}

// A top-level marker sits at most three spaces in (a tab there is code) and
// has words of its own after it.
function topLevelIndent(line: string): { indent: number; marker: string } | null {
  const marker = ownMarker(line);
  if (!marker || marker[1]!.includes("\t") || marker[1]!.length > 3) return null;
  return { indent: marker[1]!.length, marker: marker[2]! };
}

/**
 * The text of an item, built from a message's lines and the item's parsed
 * spans, or null when those lines do not open with a list marker followed by
 * the item's own words where the spans say (and, for a nested item, its
 * parent's). Never a sibling's words. The one builder for drawing a button
 * and for picking an item.
 */
export function listItemText(
  lines: readonly string[],
  item: Pick<ListItemSourceText, "kind" | "start" | "end" | "depth" | "parentStart" | "omitted">,
): { text: string; marker: string } | null {
  if (item.start < 1 || item.end < item.start || item.end > lines.length) return null;
  if (item.kind) {
    if (item.depth !== 1 || item.parentStart !== undefined || item.omitted) return null;
    const text = lines.slice(item.start - 1, item.end).join("\n");
    return text.trim() ? { text, marker: "" } : null;
  }
  const omitted = item.omitted ?? [];
  const own = lines
    .slice(item.start - 1, item.end)
    .filter((_, at) => !omitted.some((range) => item.start + at >= range.start && item.start + at <= range.end));
  const marker = ownMarker(own[0] ?? "");
  if (!marker) return null;
  if (item.depth === 1) {
    const top = item.parentStart === undefined ? topLevelIndent(own[0]!) : null;
    return top ? { marker: top.marker, text: dedent(own, top.indent).join("\n") } : null;
  }
  if (item.parentStart === undefined || item.parentStart >= item.start || omitted.length > 0) return null;
  const parentLine = lines[item.parentStart - 1] ?? "";
  const parent = topLevelIndent(parentLine);
  if (!parent) return null;
  return {
    marker: marker[2]!,
    text: [parentLine.slice(parent.indent), ...dedent(own, parent.indent)].join("\n"),
  };
}

/**
 * The item a rendered `li` stands for, or null when that cannot be proved:
 * the section the renderer drew must be exactly the section found here; a
 * nested item must sit in one of its parsed parent's own nested lists; and
 * the lines must open with a list marker where the parser put the item.
 */
export function listItemSource(
  source: MessageListSource,
  rendered: {
    blockIndex: number;
    blockContent: string;
    /** The item's lines as the renderer parsed them, within its section. */
    start: number;
    end: number;
    /** The item's own nested lists, within its section. */
    nested: readonly LineRange[];
    depth: number;
    parent: ListItemSourceText | null;
    /** The parsed parent's own nested lists, in message lines. */
    parentNested: readonly LineRange[];
  },
): ListItemSourceText | null {
  const base = sectionStart(source, rendered.blockIndex, rendered.blockContent);
  if (base === null) return null;
  if (rendered.depth !== 1 && rendered.depth !== 2) return null;
  const depth = rendered.depth;
  const start = base + rendered.start - 1;
  const nested = rendered.nested.map((range) => ({ start: base + range.start - 1, end: base + range.end - 1 }));
  const inNested = (line: number) => nested.some((range) => line >= range.start && line <= range.end);
  let end = base + rendered.end - 1;
  // The item's own words end at its last line that is not blank and not a
  // line of one of its nested lists.
  while (end > start && (!(source.lines[end - 1] ?? "").trim() || (depth === 1 && inNested(end)))) end -= 1;
  let parentStart: number | undefined;
  if (depth === 2) {
    const parent = rendered.parent;
    if (!parent || parent.depth !== 1) return null;
    if (!rendered.parentNested.some((range) => start >= range.start && start <= range.end)) return null;
    parentStart = parent.start;
  }
  const omitted = depth === 1 ? nested.filter((range) => range.start > start && range.end < end) : [];
  const span = {
    start,
    end,
    depth,
    ...(parentStart !== undefined ? { parentStart } : {}),
    ...(omitted.length > 0 ? { omitted } : {}),
  } as const;
  const built = listItemText(source.lines, span);
  return built ? { ...span, marker: built.marker, text: built.text } : null;
}

/**
 * Whether an item still reads, line for line, from a message's shown text:
 * the same builder over the message's own lines gives the same text.
 * Checked from the row itself when an item is picked.
 */
export function listItemMatches(shown: string, item: ListItemSourceText): boolean {
  const built = listItemText(shown.split(LINE_BREAK), item);
  return built !== null && built.text === item.text && built.marker === item.marker;
}

/** One line naming an item, for its button and its reply box. */
function inlineLabel(tokens: Token[]): string {
  return tokens.map(token => {
    if (token.type === "html") return "";
    if ("tokens" in token && token.tokens?.length) return inlineLabel(token.tokens);
    return "text" in token ? token.text : token.raw;
  }).join("");
}

/** Parse the selected line before clipping so long links and emphasis stay intact. */
export function replyChipLabel(item: Pick<ListItemSourceText, "text" | "depth">): string {
  const line = listItemLabel(item, Infinity).replace(/^(?:[-*+]|#{1,6})\s+/, "");
  const text = inlineLabel(Lexer.lexInline(line)).trim() || line;
  return listItemLabel({ text, depth: 1 });
}

export function listItemLabel(item: Pick<ListItemSourceText, "text" | "depth">, max = 80): string {
  const lines = item.text.split("\n");
  const own = (item.depth === 2 ? lines[1] : lines[0]) ?? "";
  const flat = own.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1).trimEnd()}…`;
}
