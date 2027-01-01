// Chat quotes: words taken from a transcript message into the chat bar, sent
// ahead of the user's own message with who said them, when and where.
//
// The wire form is plain Markdown so every recipient (a model, a person
// reading raw history, a harness that knows nothing of Lens) reads it the
// same way: one blockquote per quote whose first line is a compact
// attribution, then a blank line, then the user's message.
//
// > Quoting tester in #nexus-dev, 06:02 UTC, message m_4079e6ae:
//   > the stall is a queue deadlock on same-second sends
//
//   can you check that?
//
// Lens renders every such block back as a quote card, in place, with the
// user's words between them (parseMessageSegments).
import type { ChatStreamRow } from "@/lib/types";
import { stripNexusAttachmentBlock } from "@/ui/features/chat/attachments/NexusAttachmentBlock";

/** Where the quoted words were said, when that is not the chat itself. */
export type ChatQuotePlace =
  | { kind: "channel"; name: string }
  | { kind: "dm"; peer: string }
  | { kind: "comment-thread"; id: string };

/** A quote waiting in the chat bar. */
export type ChatQuote = {
  /** Local identity of this chip. */
  id: string;
  /** The transcript row the words came from. */
  rowId: string;
  /** The full quoted text (the chip shows an excerpt). */
  text: string;
  author: string;
  authorKind: "human" | "agent";
  timestamp: number | null;
  /** The message id a recipient can look up (the bus id when there is one). */
  messageId: string | null;
  where: ChatQuotePlace | null;
};

/** A quote read back out of a sent message. */
export type ParsedChatQuote = {
  author: string;
  text: string;
  timestamp: number | null;
  messageId: string | null;
  where: ChatQuotePlace | null;
};

const QUOTE_PREFIX = "Quoting ";
const HEADER = /^> ?Quoting (.+):\s*$/;
const MESSAGE_SUFFIX = /, message (\S+)$/;
const TIME_SUFFIX = /, (\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}) UTC$/;
const PLACE_SUFFIX = / in (?:#(\S+)|DM with (\S+)|comment thread (\S+))$/;

function placeWords(where: ChatQuotePlace): string {
  switch (where.kind) {
    case "channel":
      return `#${where.name.replace(/^#/, "")}`;
    case "dm":
      return `DM with ${where.peer}`;
    case "comment-thread":
      return `comment thread ${where.id}`;
  }
}

function utcMinute(timestamp: number | null): string | null {
  if (typeof timestamp !== "number" || !Number.isFinite(timestamp) || timestamp <= 0) return null;
  const iso = new Date(timestamp).toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}

/** The attribution line of one quote, without the blockquote marker. */
export function quoteAttribution(quote: Omit<ChatQuote, "id" | "rowId" | "text" | "authorKind">): string {
  let line = `${QUOTE_PREFIX}${quote.author}`;
  if (quote.where) line += ` in ${placeWords(quote.where)}`;
  const when = utcMinute(quote.timestamp);
  if (when) line += `, ${when}`;
  if (quote.messageId) line += `, message ${quote.messageId}`;
  return `${line}:`;
}

function quoteBlock(quote: ChatQuote): string {
  const lines = quote.text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/\s+$/, ""));
  while (lines.length > 0 && !lines[0]) lines.shift();
  while (lines.length > 0 && !lines[lines.length - 1]) lines.pop();
  return [`> ${quoteAttribution(quote)}`, ...lines.map((line) => (line ? `> ${line}` : ">"))].join("\n");
}

/**
 * An answer to one list item of a message, waiting in the chat bar. The item
 * rides as an ordinary quote (its text, marker included) with the answer
 * under it, so every reader already understands it.
 */
export type ChatItemReply = {
  /** The row and the item's source lines: identical words in two items, or two messages, are two replies. */
  id: string;
  /**
   * This reply itself, new each time the item is added: an item removed and
   * added again is another reply, which no earlier send can clear.
   */
  instance: string;
  /** One line naming the item, for its row in the tray. */
  label: string;
  rowId: string;
  /** The bus message id the item was read from. */
  messageId: string;
  start: number;
  end: number;
  quote: ChatQuote;
  /** What was typed under the item, sent byte for byte. Blank is not sent. */
  answer: string;
  /** Bumped by every edit, so a send clears only the version it carried. */
  revision: number;
};

/** Whether an item reply has an answer to send. */
export function hasItemAnswer(item: Pick<ChatItemReply, "answer">): boolean {
  return item.answer.trim().length > 0;
}

/**
 * The text that is actually sent: every quote block, then each answered list
 * item quoted the same way with the answer under it (in the order given), then
 * the user's words. Unanswered items are left out.
 */
export function composeQuotedMessage(
  quotes: readonly ChatQuote[],
  text: string,
  items: readonly ChatItemReply[] = [],
): string {
  const answered = items
    .filter(hasItemAnswer)
    .flatMap((item) => [quoteBlock(item.quote), item.answer]);
  return [...quotes.map(quoteBlock), ...answered, text.trim()].filter(Boolean).join("\n\n");
}

/** The text a message row shows under its quote cards: its own words, as written. */
export function shownMessageText(content: string): string {
  return parseQuotedMessage(stripNexusAttachmentBlock(content)).body;
}

// Harness names that do not prove an agent: a person, or no known member.
const UNPROVED_HARNESS = new Set(["human", "other"]);

/**
 * Whether a row may offer answers to its list items, and the message id they
 * would quote. Only what is proved, never one still streaming and never the
 * operator's own words:
 *
 * - a whole Nexus post in a channel or a DM, written by a member who is an
 *   agent (a known harness, not a person and not an unknown name), carrying
 *   the producer's own message id (a row without one keeps the key Lens made
 *   up for it, which no one else can look up, so it offers nothing), and
 *   marked `boundAgent` by its conversation: its exact sender is an agent by
 *   a roster read bound to the same Gateway, in the same source epoch, as the
 *   history it came from;
 * - a message of an agent's own session lane (`nexusSession`): the lane's
 *   agent speaking, its exact version settled, with its own message id, and
 *   marked `boundAgent` by its lane: the lane is bound to that agent's exact
 *   session in the current source visit.
 */
export function listItemAnswerProof(row: {
  role: string;
  metadata?: Record<string, unknown>;
  streaming?: boolean;
}): { messageId: string } | null {
  const proof = listItemRowProof(row);
  const metadata = record(row.metadata);
  const bound = record(metadata?.nexusSession) ?? record(metadata?.nexus);
  return proof && bound?.boundAgent === true ? proof : null;
}

/**
 * Everything `listItemAnswerProof` asks except the sender proof, which may
 * arrive after the row is first drawn: a row that passes this is drawn the
 * way it will be drawn once answerable, so the proof arriving switches its
 * buttons on without redrawing its text.
 */
export function listItemRowProof(row: {
  role: string;
  metadata?: Record<string, unknown>;
  streaming?: boolean;
}): { messageId: string } | null {
  if (row.role !== "assistant" || row.streaming === true) return null;
  const metadata = record(row.metadata);
  if (!metadata || metadata.source !== "nexus") return null;
  if ("taskDiscussion" in metadata || "decisionDiscussion" in metadata || "fileDiscussion" in metadata || "recordingEvidence" in metadata) return null;
  const session = record(metadata.nexusSession);
  if (session) return sessionRowProof(metadata, session);
  if ("projection" in metadata) return null;
  const author = record(metadata.author);
  const nexus = record(metadata.nexus);
  if (!author || !nexus || author.kind !== "agent") return null;
  const harness = text(author.harness);
  if (!harness || UNPROVED_HARNESS.has(harness)) return null;
  if (nexus.mode !== "thread" && nexus.mode !== "dm") return null;
  const producerId = text(nexus.producerMessageId);
  return producerId && text(nexus.messageId) === producerId ? { messageId: producerId } : null;
}

/**
 * A row of an agent's own session lane: no byline and no bus metadata (a
 * session row carries neither), the lane's live projection or its recording, its exact
 * version affirmatively settled (its words no longer change), and its own
 * message id.
 */
function sessionRowProof(
  metadata: Record<string, unknown>,
  session: Record<string, unknown>,
): { messageId: string } | null {
  if ("author" in metadata || "nexus" in metadata) return null;
  const projected = metadata.projection === "live-aggregate" || (session.recorded === true && !("projection" in metadata));
  if (!text(metadata.laneOwner) || !projected || metadata.markdownSettled !== true) {
    return null;
  }
  const messageId = text(session.messageId);
  return messageId ? { messageId } : null;
}

function parseAttribution(raw: string): Omit<ParsedChatQuote, "text"> {
  let rest = raw;
  let messageId: string | null = null;
  let timestamp: number | null = null;
  let where: ChatQuotePlace | null = null;
  const message = MESSAGE_SUFFIX.exec(rest);
  if (message) {
    messageId = message[1]!;
    rest = rest.slice(0, message.index);
  }
  const time = TIME_SUFFIX.exec(rest);
  if (time) {
    const parsed = Date.parse(`${time[1]}T${time[2]}:00Z`);
    timestamp = Number.isNaN(parsed) ? null : parsed;
    rest = rest.slice(0, time.index);
  }
  const place = PLACE_SUFFIX.exec(rest);
  if (place) {
    where = place[1]
      ? { kind: "channel", name: place[1] }
      : place[2]
        ? { kind: "dm", peer: place[2] }
        : { kind: "comment-thread", id: place[3]! };
    rest = rest.slice(0, place.index);
  }
  return { author: rest.trim(), timestamp, messageId, where };
}

/** One piece of a sent message, in the order it was written. */
export type ChatMessageSegment =
  | { kind: "text"; text: string }
  | { kind: "quote"; quote: ParsedChatQuote };

type ScannedSegment = ChatMessageSegment & { start: number; end: number };

/**
 * The one reader of a message's quote blocks. A quote block is a blockquote
 * that begins a Markdown block (the first line, or after a blank line) with a
 * "Quoting …:" line, then one or more "> " lines (">" alone is a blank line
 * of the quote, "> > " a nested line). Any other blockquote is the author's
 * own Markdown and stays in the text around it. Lines are counted after line
 * endings are normalised; `end` is exclusive.
 */
function scanMessage(content: string): { lines: string[]; segments: ScannedSegment[] } {
  const lines = content.replace(/\r\n?/g, "\n").split("\n");
  const segments: ScannedSegment[] = [];
  if (!content.includes(QUOTE_PREFIX)) {
    pushText(segments, lines, 0, lines.length);
    return { lines, segments };
  }
  let textStart = 0;
  let index = 0;
  while (index < lines.length) {
    const blockStart = index === 0 || !lines[index - 1]!.trim();
    const header = blockStart ? HEADER.exec(lines[index]!) : null;
    if (header) {
      const text: string[] = [];
      let end = index + 1;
      while (end < lines.length && lines[end]!.startsWith(">")) {
        text.push(lines[end]!.replace(/^> ?/, ""));
        end += 1;
      }
      const attribution = parseAttribution(header[1]!);
      if (text.length > 0 && attribution.author) {
        pushText(segments, lines, textStart, index);
        segments.push({ kind: "quote", quote: { ...attribution, text: text.join("\n") }, start: index, end });
        index = end;
        textStart = end;
        continue;
      }
    }
    index += 1;
  }
  pushText(segments, lines, textStart, lines.length);
  return { lines, segments };
}

function pushText(segments: ScannedSegment[], lines: string[], start: number, end: number) {
  const text = lines.slice(start, end).join("\n").trim();
  if (text) segments.push({ kind: "text", text, start, end });
}

/**
 * A message as Lens draws it: every quote block becomes its own quote card,
 * and the author's own words between, before and after them stay in order.
 */
export function parseMessageSegments(content: string): ChatMessageSegment[] {
  return scanMessage(content).segments.map((segment) =>
    segment.kind === "quote" ? { kind: "quote", quote: segment.quote } : { kind: "text", text: segment.text },
  );
}

/** The author's own words of a message: its text between quotes, quotes left out. */
export function messageOwnText(content: string): string {
  return scanMessage(content)
    .segments.flatMap((segment) => (segment.kind === "text" ? [segment.text] : []))
    .join("\n\n");
}

/** How a surface draws a message body: its segments in order, and its own words. */
export type QuotedMessageLayout = {
  segments: ChatMessageSegment[];
  /** The author's own words (what list items, copy and accessories read). */
  body: string;
  /**
   * True when the message is some quote cards then at most one body of text,
   * the only shape whose text can offer list-item replies (they are read
   * from one continuous body). Its text segment is then exactly `body` as
   * `parseQuotedMessage` gives it, so nothing about such a message changes.
   */
  leadingQuotesOnly: boolean;
};

export function layoutQuotedMessage(content: string): QuotedMessageLayout {
  const segments = parseMessageSegments(content);
  const firstText = segments.findIndex((segment) => segment.kind === "text");
  if (firstText < 0 || firstText === segments.length - 1) {
    const { quotes, body } = parseQuotedMessage(content);
    return {
      segments: [
        ...quotes.map((quote): ChatMessageSegment => ({ kind: "quote", quote })),
        ...(body ? [{ kind: "text", text: body } as ChatMessageSegment] : []),
      ],
      body,
      leadingQuotesOnly: true,
    };
  }
  return { segments, body: messageOwnText(content), leadingQuotesOnly: false };
}

/**
 * The quote blocks a message opens with, and the rest of it as written
 * (later quote blocks included). Read from the same scan as
 * `parseMessageSegments`; list-item replies read their items from `body`.
 */
export function parseQuotedMessage(content: string): { quotes: ParsedChatQuote[]; body: string } {
  const { lines, segments } = scanMessage(content);
  const quotes: ParsedChatQuote[] = [];
  let next = 0;
  for (const segment of segments) {
    if (segment.kind !== "quote") break;
    quotes.push(segment.quote);
    next = segment.end;
  }
  if (quotes.length === 0) return { quotes: [], body: content };
  return { quotes, body: lines.slice(next).join("\n").replace(/^\s*\n/, "").trim() };
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** The words of a whole message as its author wrote them. */
export function quotableMessageText(content: string): string {
  return messageOwnText(stripNexusAttachmentBlock(content)).trim();
}

/**
 * A quote of one transcript message: `text` is the selected words, or null
 * for the whole message. Null when the row is not a message with words.
 */
export function quoteFromRow(
  row: ChatStreamRow | undefined,
  options: { text: string | null; agentLabel?: string | null; id?: string },
): ChatQuote | null {
  if (!row || row.kind !== "message") return null;
  if (row.role !== "user" && row.role !== "assistant") return null;
  const words = (options.text ?? quotableMessageText(row.content)).trim();
  if (!words) return null;
  const metadata = record(row.metadata) ?? {};
  const author = record(metadata.author);
  const nexus = record(metadata.nexus);
  const discussion =
    record(metadata.taskDiscussion) ??
    record(metadata.decisionDiscussion) ??
    record(metadata.fileDiscussion);
  const human = row.role === "user";
  const name =
    text(author?.name) ??
    text(discussion?.sender) ??
    (human ? null : text(metadata.laneOwner) ?? text(options.agentLabel)) ??
    (human ? "user" : "assistant");
  const kind = text(author?.kind);
  const mode = text(nexus?.mode);
  const target = text(nexus?.target);
  // A task's T-<n>, a decision's D-<n>, or a file comment's TH-<n> names its comment thread.
  const subjectRef = text(discussion?.taskRef) ?? text(discussion?.decisionRef);
  const threadRef = text(discussion?.threadRef);
  const where: ChatQuotePlace | null =
    subjectRef && threadRef
      ? { kind: "comment-thread", id: `${subjectRef}/${threadRef}` }
      : discussion && threadRef
        ? { kind: "comment-thread", id: threadRef }
        : mode === "thread" && target
          ? { kind: "channel", name: target }
          : mode === "dm" && target
            ? { kind: "dm", peer: target }
            : null;
  return {
    id: options.id ?? `${row.id}:${Date.now().toString(36)}:${Math.random().toString(36).slice(2, 8)}`,
    rowId: row.id,
    text: words,
    author: name,
    authorKind: kind === "human" || (!kind && human) ? "human" : "agent",
    timestamp: typeof row.timestamp === "number" && row.timestamp > 0 ? row.timestamp : null,
    // A Nexus row's own key is a Lens render key, not an id anyone else
    // knows; only its bus message id is worth sending.
    messageId: text(nexus?.messageId) ?? (metadata.source === "nexus" ? null : row.id),
    where,
  };
}

/** One line of the quote for a chip: whitespace collapsed, cut with an ellipsis. */
export function quoteExcerpt(value: string, max = 160): string {
  const flat = value.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1).trimEnd()}…`;
}

/** Short words for where a quote was said, for the cards Lens draws. */
export function quotePlaceLabel(where: ChatQuotePlace | null): string | null {
  return where ? placeWords(where) : null;
}

/**
 * A slash command is an instruction to the harness, not prose: quotes stay
 * in the chat bar for the next real message instead of riding the command.
 */
export function isSlashCommand(value: string): boolean {
  return /^\/[A-Za-z]/.test(value.trimStart());
}
