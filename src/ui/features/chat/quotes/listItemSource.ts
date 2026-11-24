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
import { parseMarkdownIntoBlocks } from "streamdown";
import { linkifyBareLocalFilePaths } from "@/ui/features/chat/rendering/MarkdownPathLink";

/** One answerable list item of a message. */
export type ListItemSourceText = {
  /** The item's own lines in the message's shown text (1-based, inclusive). */
  start: number;
  end: number;
  /** 1 for a top-level item, 2 for one nested a level under it. */
  depth: 1 | 2;
  /** Its marker as written: "3.", "3)", "-", "*" or "+". */
  marker: string;
  /**
   * The item as written, marker included. A top-level item stops before its
   * nested list (those items are answered on their own); a nested item
   * carries its parent's first line, so the reader knows where it sits.
   */
  text: string;
};

export type MessageListSource = {
  /** The message's shown text, exactly as the renderer is given it. */
  lines: readonly string[];
  /** Each section the renderer draws: its exact content and its first line. */
  blocks: readonly { content: string; start: number }[];
};

const MARKER = /^( *)([-*+]|\d{1,9}[.)])(?:[ \t]|$)/;

/** The sections and lines of a message's shown text. */
export function messageListSource(shown: string): MessageListSource {
  let line = 1;
  const blocks = parseMarkdownIntoBlocks(linkifyBareLocalFilePaths(shown)).map((content) => {
    const start = line;
    line += content.split("\n").length - 1;
    return { content, start };
  });
  return { lines: shown.split("\n"), blocks };
}

function dedent(lines: readonly string[], by: number): string[] {
  return lines.map((line) => (line.slice(0, by).trim() ? line : line.slice(by)));
}

/**
 * The item a rendered `li` stands for, or null when that cannot be proved:
 * the section the renderer drew must be exactly the section found here, and
 * the item's first line must open with a list marker at the left of the text
 * (so items of a list inside a quote or raw HTML are never offered).
 */
export function listItemSource(
  source: MessageListSource,
  rendered: {
    blockIndex: number;
    blockContent: string;
    /** The item's lines as the renderer parsed them, within its section. */
    start: number;
    end: number;
    /** Where the item's first nested list starts, within its section. */
    nestedStart: number | null;
    depth: number;
    parent: ListItemSourceText | null;
  },
): ListItemSourceText | null {
  const section = source.blocks[rendered.blockIndex];
  if (!section || section.content !== rendered.blockContent) return null;
  if (rendered.depth !== 1 && rendered.depth !== 2) return null;
  if (rendered.depth === 2 && !rendered.parent) return null;
  const start = section.start + rendered.start - 1;
  const last = rendered.depth === 1 && rendered.nestedStart !== null
    ? section.start + rendered.nestedStart - 2
    : section.start + rendered.end - 1;
  if (start < 1 || last < start || last > source.lines.length) return null;
  const own = source.lines.slice(start - 1, last);
  while (own.length > 1 && !own[own.length - 1]!.trim()) own.pop();
  const marker = MARKER.exec(own[0]!);
  if (!marker) return null;
  const end = start + own.length - 1;
  if (rendered.depth === 1) {
    // A top-level item may sit up to three spaces in; its text starts at its marker.
    if (marker[1]!.length > 3) return null;
    return { start, end, depth: 1, marker: marker[2]!, text: dedent(own, marker[1]!.length).join("\n") };
  }
  const parent = rendered.parent!;
  if (parent.depth !== 1 || start <= parent.start) return null;
  const parentIndent = MARKER.exec(source.lines[parent.start - 1] ?? "")?.[1]?.length ?? 0;
  return {
    start,
    end,
    depth: 2,
    marker: marker[2]!,
    text: [parent.text.split("\n")[0]!, ...dedent(own, parentIndent)].join("\n"),
  };
}

/**
 * Whether an item still reads, line for line, from a message's shown text:
 * its own lines at its lines, and a nested item's parent line on the item
 * above it that is less indented. Checked again from the row itself when an
 * item is picked, so nothing is quoted that the message does not say.
 */
export function listItemMatches(shown: string, item: ListItemSourceText): boolean {
  const lines = shown.replace(/\r\n?/g, "\n").split("\n");
  const text = item.text.split("\n");
  const own = item.depth === 1 ? text : text.slice(1);
  if (item.start < 1 || own.length !== item.end - item.start + 1) return false;
  const raw = lines.slice(item.start - 1, item.end);
  const marker = MARKER.exec(raw[0] ?? "");
  if (!marker || marker[2] !== item.marker) return false;
  const indent = marker[1]!.length;
  if (item.depth === 1) {
    return indent <= 3 && dedent(raw, indent).every((line, index) => line === own[index]);
  }
  for (let above = item.start - 2; above >= 0; above -= 1) {
    const parent = MARKER.exec(lines[above]!);
    if (!parent || parent[1]!.length >= indent) continue;
    const parentIndent = parent[1]!.length;
    return (
      lines[above]!.slice(parentIndent) === text[0] &&
      dedent(raw, parentIndent).every((line, index) => line === own[index])
    );
  }
  return false;
}

/** One line naming an item, for its button and its reply box. */
export function listItemLabel(item: Pick<ListItemSourceText, "text" | "depth">, max = 80): string {
  const lines = item.text.split("\n");
  const own = (item.depth === 2 ? lines[1] : lines[0]) ?? "";
  const flat = own.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1).trimEnd()}…`;
}
