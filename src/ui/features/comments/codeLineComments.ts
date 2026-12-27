// Comments on a code file's lines (the Files code view): the same `file`
// threads as the rendered Markdown margin, placed on a chosen line range
// instead of a rendered block. Where a comment is now (`thread.location`,
// relocated by the backend's file observation: placed, edited or drifted)
// is what the gutter draws; nothing here reads a file.
//
// A new comment's anchor is the exact text of its lines in the SAVED file,
// never an unsaved draft, never shortened and never invented: lines that
// cannot be stored as they are (blank, too long, control characters) get no
// anchor and a reason instead, and the placement is checked against the
// saved file again before a thread is saved. The anchor is a hint for
// finding the lines again, not proof of a revision.
import type { CommentFileBlockKind, CommentFilePlacement } from "@/ports/comments/CommentsPort";
import {
  ANCHOR_MAX_CHARS,
  QUOTE_MAX_CHARS,
  detachedListItem,
  lineLabel,
  sourceLines,
  type FileCommentFocus,
  type SourceBlock,
} from "./fileComments";
import type { FileCommentMark } from "./useFileComments";

/** A thread as the code view's gutter draws it (1-based inclusive lines). */
export type CodeLineThread = {
  start: number;
  end: number;
  alias: string;
  state: "open" | "resolved";
  drift?: "edited" | "drifted";
  label: string;
};

/** Why a new comment cannot be placed on these lines (hover and spoken text). */
export const CODE_LINE_REFUSALS = {
  unsaved: "Save the file to comment on its lines",
  unreadable: "Lens could not read the file to check these lines. Try again.",
  changedOnDisk: "The file changed on disk while you edit it. Discard your edits to comment on it.",
  truncated: "The end of this file is not loaded, so its last line is incomplete. Choose earlier lines.",
  blank: "Blank lines cannot hold a comment. Choose lines with text.",
  lineTooLong: `This line is longer than ${ANCHOR_MAX_CHARS} characters and cannot hold a comment.`,
  tooManyLines: `These lines are longer than ${ANCHOR_MAX_CHARS} characters together. Choose fewer lines.`,
  unstorable: "These lines hold control characters a comment cannot store. Choose other lines.",
  changed: "The text here changed or is gone. Choose the place again in the file: what you wrote comes along.",
} as const;

/** How the saved file was read: a truncated preview's last line is cut short. */
export type SavedSource = { truncated?: boolean };

function cutShort(lines: readonly string[], end: number, source: SavedSource): boolean {
  return source.truncated === true && end >= lines.length;
}

// Newline and tab are the only control characters an anchor may hold.
// eslint-disable-next-line no-control-regex
const UNSTORABLE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;

function linesText(lines: readonly string[], start: number, end: number): string | null {
  if (start < 1 || end < start || end > lines.length) return null;
  return lines.slice(start - 1, end).join("\n");
}

function storableRefusal(text: string, single: boolean): string | null {
  if (!text.trim()) return CODE_LINE_REFUSALS.blank;
  if (text.length > ANCHOR_MAX_CHARS) return single ? CODE_LINE_REFUSALS.lineTooLong : CODE_LINE_REFUSALS.tooManyLines;
  if (UNSTORABLE.test(text)) return CODE_LINE_REFUSALS.unstorable;
  return null;
}

/** The chosen lines as a placement: their exact text, or no anchor when it cannot be stored. */
export function exactLinesPlacement(
  lines: readonly string[],
  block: SourceBlock,
  source: SavedSource = {},
): CommentFilePlacement {
  const text = linesText(lines, block.start, block.end) ?? "";
  const storable = !cutShort(lines, block.end, source) && storableRefusal(text, block.start === block.end) === null;
  return { startLine: block.start, endLine: block.end, block: block.kind, anchor: storable ? text : "" };
}

/**
 * Why a new thread cannot be saved on this exact placement now, against the
 * saved file's `contents` (null: it can). Checked when the panel shows and
 * again when the comment is saved.
 */
export function codeLineRefusal(
  contents: string,
  placement: CommentFilePlacement,
  source: SavedSource = {},
): string | null {
  const lines = sourceLines(contents);
  const text = linesText(lines, placement.startLine, placement.endLine);
  if (text === null) return CODE_LINE_REFUSALS.changed;
  if (cutShort(lines, placement.endLine, source)) return CODE_LINE_REFUSALS.truncated;
  return storableRefusal(text, placement.startLine === placement.endLine)
    ?? (text === placement.anchor ? null : CODE_LINE_REFUSALS.changed);
}

/**
 * Lines picked for a new comment, where their text stands now: the file can change while somebody writes. Text that is
 * gone, or that is there more than once, leaves the place as it was picked, and `codeLineRefusal` says why.
 */
export function movedPlacement(contents: string, placement: CommentFilePlacement, source: SavedSource = {}): CommentFilePlacement {
  if (codeLineRefusal(contents, placement, source) !== CODE_LINE_REFUSALS.changed || !placement.anchor.trim()) return placement;
  const lines = sourceLines(contents);
  const height = placement.endLine - placement.startLine;
  const found = lines.flatMap((_, at) => (linesText(lines, at + 1, at + 1 + height) === placement.anchor ? [at + 1] : []));
  return found.length === 1 ? { ...placement, startLine: found[0]!, endLine: found[0]! + height } : placement;
}

export function codeLineThreads(marks: readonly FileCommentMark[], _contentHash?: string | null): CodeLineThread[] {
  const threads: CodeLineThread[] = [];
  for (const { thread, latest } of marks) {
    const location = thread.location;
    if (!location || location.block === "file" || location.revision) continue;
    const drift = location.state === "placed" ? undefined : location.state;
    const label = [`${thread.alias} on ${lineLabel(location.startLine, location.endLine)}`];
    if (thread.state !== "open") label.push("resolved");
    if (drift === "drifted") label.push("its text changed or is gone, outdated");
    if (drift === "edited") label.push("its text was edited");
    if (latest) label.push(latest.author.kind === "user" ? "last from you" : `last from ${latest.author.label || "an agent"}`);
    threads.push({
      start: location.startLine,
      end: Math.max(location.startLine, location.endLine),
      alias: thread.alias,
      state: thread.state === "open" ? "open" : "resolved",
      ...(drift ? { drift } : {}),
      label: label.join(", "),
    });
  }
  return threads;
}

function locationOf(marks: readonly FileCommentMark[], alias: string, contentHash?: string | null) {
  const location = marks.find((mark) => mark.thread.alias === alias)?.thread.location;
  return detachedListItem(location, contentHash) ? null : location ?? null;
}

/**
 * The panel for chosen lines, or for one thread (`threadAlias`). A thread is
 * opened by its identity, at the lines where its comment is now in the saved
 * file; the coordinates it was clicked at (an unsaved draft may have moved
 * its mark) are not used. A chosen range is the "block" a new comment is
 * placed on, and each other thread's range is a block of its own, so the
 * panel shows the threads whose comment starts inside the chosen lines.
 */
export function codeLineFocus({
  path,
  contents,
  contentHash,
  range,
  marks,
  kind = "code",
  threadAlias,
  threadAliases,
  truncated = false,
  quote,
}: {
  path: string;
  /** The saved file. */
  contents: string;
  contentHash?: string | null;
  range: { start: number; end: number };
  marks: readonly FileCommentMark[];
  kind?: CommentFileBlockKind;
  threadAlias?: string;
  /** Open these threads (a range's Open comments): the panel shows exactly this set. */
  threadAliases?: readonly string[];
  /** The saved file was read cut short: its last line is not exact source. */
  truncated?: boolean;
  /** The selected text the lines were chosen from: a new comment's words (crit's quote). */
  quote?: string;
}): Extract<FileCommentFocus, { kind: "place" }> {
  const opened = threadAliases?.length ? threadAliases : threadAlias ? [threadAlias] : [];
  const located = opened.flatMap((alias) => locationOf(marks, alias, contentHash) ?? []);
  const wanted = located.length
    ? { start: Math.min(...located.map((at) => at.startLine)), end: Math.max(...located.map((at) => at.endLine)) }
    : range;
  const lines = sourceLines(contents);
  const end = Math.min(Math.max(wanted.end, wanted.start), Math.max(lines.length, 1));
  const start = Math.min(Math.max(wanted.start, 1), end);
  const block: SourceBlock = { start, end, kind };
  const others: SourceBlock[] = [];
  for (const thread of codeLineThreads(marks, contentHash)) {
    if (thread.start >= start && thread.start <= end) continue;
    if (!others.some((other) => other.start === thread.start && other.end === thread.end)) {
      others.push({ start: thread.start, end: thread.end, kind });
    }
  }
  // Words only for a new comment on exactly the lines they were selected on.
  const words = !opened.length && quote && start === range.start && end === range.end
    ? quote.trim().slice(0, QUOTE_MAX_CHARS)
    : "";
  return {
    kind: "place",
    path,
    block,
    blocks: [block, ...others],
    placement: { ...exactLinesPlacement(lines, block, { truncated }), ...(words ? { quote: words } : {}) },
    exact: true,
    intent: opened.length ? "open" : "create",
    ...(opened.length ? { threadAlias: opened[0] } : { begun: {} }),
    ...(opened.length > 1 ? { threadAliases: opened } : {}),
  };
}

/**
 * The code view keeps its panel on the right thread (null: leave it). A
 * request for a thread (from the change log) opens at that thread's lines;
 * a panel opened on a thread follows it when the backend relocates it. A new
 * placement (no thread yet) is never moved: it is refused if it went stale.
 */
export function syncedCodeLineFocus({
  focus,
  path,
  contents,
  contentHash,
  marks,
  kind,
  truncated = false,
}: {
  focus: FileCommentFocus | null;
  path: string;
  contents: string;
  contentHash?: string | null;
  marks: readonly FileCommentMark[];
  kind: CommentFileBlockKind;
  truncated?: boolean;
}): FileCommentFocus | null {
  if (!focus || focus.path !== path) return null;
  if (focus.kind === "thread") {
    if (!locationOf(marks, focus.threadAlias, contentHash)) return null;
    return codeLineFocus({ path, contents, contentHash, range: { start: 1, end: 1 }, marks, kind, threadAlias: focus.threadAlias, truncated });
  }
  // A set of threads is shown by identity: its panel is never narrowed to one of them.
  if (focus.kind !== "place" || !focus.exact || !focus.threadAlias || (focus.threadAliases?.length ?? 0) > 1) return null;
  const location = locationOf(marks, focus.threadAlias, contentHash);
  if (!location) return null;
  const next = codeLineFocus({ path, contents, contentHash, range: focus.block, marks, kind, threadAlias: focus.threadAlias, truncated });
  const same = next.block.start === focus.block.start && next.block.end === focus.block.end
    && next.placement.anchor === focus.placement.anchor
    && next.blocks.length === focus.blocks.length
    && next.blocks.every((block, index) => block.start === focus.blocks[index]!.start && block.end === focus.blocks[index]!.end);
  // The reader's picks of this visit go along (the rendered view takes them back).
  return same ? null : focus.choices ? { ...next, choices: focus.choices } : next;
}
