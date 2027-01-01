import { programWords } from "./programWords";
import { withoutLookedAt } from "@/lib/lookedAt";
import { COMMENT_MESSAGE_PATTERN, COMMENT_MESSAGE_START, readBegunWith, readCommentMessage } from "@/threads/commentMessage";
import { defineLensCommand, readLensCommandOfType } from "./lensCommands";

/** What every comment message may bring besides its own words. */
export interface DiscussionExtras {
  /** What a person wrote on a place. It stands there: a chat says only that it was made, and leads to it. */
  quiet?: true;
  /** An agent's answer to a comment, not a comment that a person sent. */
  answer?: true;
  /** The text that the comment was put on. */
  quote?: string;
  /** What was said just before, oldest first. */
  earlier?: readonly { who: string; text: string }[];
  /** A text file on this computer with all that was said before. */
  earlierFile?: string;
  /** The names of the files it brings. */
  files?: readonly string[];
}

/** Presentation projection of an ordinary Action Board message. Sender and
 * delivery authority never come from this object. */
export interface TaskDiscussionMessage extends DiscussionExtras {
  taskRef: string;
  threadRef: string;
  content: string;
}

/** The same projection for a decision's comment thread (`D-<n>/TH-<m>`). */
export interface DecisionDiscussionMessage extends DiscussionExtras {
  decisionRef: string;
  threadRef: string;
  content: string;
}

/** The same projection for a file-reader comment thread (`TH-<n>`). */
export interface FileDiscussionMessage extends DiscussionExtras {
  /** `element`: something that a plugin shows. Its name is the title, and its `link` leads there. */
  fileKind: "file" | "file_mark" | "element";
  link?: string;
  threadRef: string;
  content: string;
  /** Raw `at` pointer string when provided (e.g. `/abs/path:5-7`). */
  at?: string;
  /** Parsed file path when extractable from `at` or legacy `path`. */
  filePath?: string;
  /** Compact basename of `filePath` (e.g. `constitution.md`). */
  fileName?: string;
  /** Line or range when present (e.g. `42-48` or `42`). */
  lines?: string;
  /** Compact mark location for `file_mark` (e.g. `p2 · mark 3`). */
  markLabel?: string;
  /** True when the anchor drifted (`(drifted)` suffix or `drifted: true`). */
  drifted?: boolean;
}

export type DiscussionMessage =
  | TaskDiscussionMessage
  | DecisionDiscussionMessage
  | FileDiscussionMessage;

const EARLIER_FILE = /^Earlier messages, if you need more: (.+)$/;

/** Only what a reader can use. A later Lens may write more: that is never shown as raw text. */
function extras(payload: Record<string, unknown>): DiscussionExtras {
  const { quote, earlier, history, attachments } = payload;
  const said = (Array.isArray(earlier) ? earlier : []).flatMap((item: unknown) => {
    const { who, text } = (item ?? {}) as { who?: unknown; text?: unknown };
    return typeof who === "string" && who.trim() && typeof text === "string" && text.trim() ? [{ who, text }] : [];
  });
  const file = typeof history === "string" ? EARLIER_FILE.exec(history.trim())?.[1]?.trim() : undefined;
  const files = (Array.isArray(attachments) ? attachments : []).flatMap((item: unknown) => {
    const { name } = (item ?? {}) as { name?: unknown };
    return typeof name === "string" && name.trim() ? [name] : [];
  });
  return {
    // Only Lens counts the comments it sends. An answer carries no count.
    ...(!("seq" in payload) ? { answer: true as const } : {}),
    ...(typeof quote === "string" && quote.trim() ? { quote } : {}),
    ...(said.length ? { earlier: said } : {}),
    ...(file ? { earlierFile: file } : {}),
    ...(files.length ? { files } : {}),
  };
}

/** Each subject type names its discussion by its own alias only. */
const DISCUSSION_IDS: Record<string, RegExp> = {
  task: /^(T-[1-9]\d*)\/(TH-[1-9]\d*)$/,
  decision: /^(D-[1-9]\d*)\/(TH-[1-9]\d*)$/,
  file: /^(TH-[1-9]\d*)$/,
  file_mark: /^(TH-[1-9]\d*)$/,
  element: /^(TH-[1-9]\d*)$/,
};

const FILE_MARK_AT_RE =
  /^(.+?)\s+·\s+v([1-9]\d*)\s+·\s+p([1-9]\d*)\s+·\s+mark\s+([1-9]\d*)$/;
const FILE_LINE_AT_RE = /^(.+):([1-9]\d*(?:-[1-9]\d*)?)$/;

function fileBasename(filePath: string): string | undefined {
  const parts = filePath.split(/[\\/]/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : undefined;
}

function parseFileLocation(payload: Record<string, unknown>): Omit<
  FileDiscussionMessage,
  "fileKind" | "threadRef" | "content"
> {
  const rawAt = typeof payload.at === "string" && payload.at.trim() ? payload.at.trim() : undefined;
  const legacyPath =
    typeof payload.path === "string" && payload.path.trim() ? payload.path.trim() : undefined;
  const legacyDrifted = payload.drifted === true;
  const legacyStart = typeof payload.start_line === "number" ? payload.start_line : undefined;
  const legacyEnd = typeof payload.end_line === "number" ? payload.end_line : undefined;

  let filePath: string | undefined;
  let lines: string | undefined;
  let markLabel: string | undefined;
  let drifted = legacyDrifted;

  if (rawAt) {
    const markMatch = FILE_MARK_AT_RE.exec(rawAt);
    if (markMatch) {
      filePath = markMatch[1]!.trim();
      markLabel = `p${markMatch[3]!} · mark ${markMatch[4]!}`;
    } else {
      let body = rawAt;
      if (body.endsWith(" (drifted)")) {
        drifted = true;
        body = body.slice(0, -" (drifted)".length).trimEnd();
      }
      const lineMatch = FILE_LINE_AT_RE.exec(body);
      if (lineMatch) {
        filePath = lineMatch[1]!.trim();
        lines = lineMatch[2]!;
      } else if (body) {
        filePath = body;
      }
    }
  }

  if (!filePath && legacyPath) {
    filePath = legacyPath;
  }
  if (!lines && !markLabel && legacyStart !== undefined) {
    lines =
      legacyEnd !== undefined && legacyEnd !== legacyStart
        ? `${legacyStart}-${legacyEnd}`
        : `${legacyStart}`;
  }

  const fileName = filePath ? fileBasename(filePath) : undefined;
  return {
    ...(rawAt ? { at: rawAt } : {}),
    ...(filePath ? { filePath } : {}),
    ...(fileName ? { fileName } : {}),
    ...(lines ? { lines } : {}),
    ...(markLabel ? { markLabel } : {}),
    ...(drifted ? { drifted: true } : {}),
  };
}

/** Compact display strings for a file-reader comment in inbox, tiles, and peeks. */
export function formatFileDiscussionBadge(message: FileDiscussionMessage): {
  label: string;
  title: string;
  openLabel: string;
  detailPlace: string;
} {
  const base = message.fileName ?? message.filePath ?? "";
  const label = !base ? "a file" : message.lines
    ? `${base}:${message.lines}`
    : message.markLabel
      ? `${base} · ${message.markLabel}`
      : base;
  const title = message.quiet ? label : message.at ?? message.filePath ?? label;
  const openLabel = base ? `Open ${base}` : "Open the comment";
  const kind = message.fileKind === "element" ? "Comment" : "File comment";
  const detailPlace = base ? `${kind} · ${label}` : kind;
  return { label, title, openLabel, detailPlace };
}

/**
 * The first registered Lens command: an Action Board discussion message
 * (`message-thread`, source `action-board`) about a task or a decision, or a
 * file-reader comment (`source: "file-reader"`, type `file` or `file_mark`).
 * Its content is in the payload, or follows the object on the next lines (a
 * long reply); never both.
 */
export const MESSAGE_THREAD_COMMAND = defineLensCommand<DiscussionMessage>({
  type: "message-thread",
  description: "A comment on an Action Board task, decision, or file-reader discussion.",
  allowsTrailingText: true,
  read({ source, payload, trailingText }) {
    const isActionBoard = source === "action-board";
    const isFileReader = source === "file-reader";
    const isElement = source === "element";
    if (!isActionBoard && !isFileReader && !isElement) return null;
    const declaredType = typeof payload.type === "string" ? payload.type : "";
    if (isFileReader && declaredType !== "file" && declaredType !== "file_mark") return null;
    if (isElement && (declaredType !== "element" || typeof payload.title !== "string" || typeof payload.link !== "string")) return null;
    // an Action Board thread's kind comes from its id (T- task, D-
    // decision); `type` is only a hint. Real relays carry "type":"task" on
    // decision threads, and those must still read as comments.
    const subjectType = isActionBoard
      ? (/^D-/.test(String(payload.id)) ? "decision" : "task")
      : declaredType;
    const ids = DISCUSSION_IDS[subjectType];
    if (
      !ids ||
      ("seq" in payload &&
        (typeof payload.seq !== "number" ||
          !Number.isSafeInteger(payload.seq) ||
          payload.seq < 0)) ||
      ("reply" in payload && typeof payload.reply !== "string") ||
      ("history" in payload && typeof payload.history !== "string")
    ) {
      return null;
    }
    if (isFileReader) {
      if (
        ("at" in payload && typeof payload.at !== "string") ||
        ("path" in payload && typeof payload.path !== "string") ||
        ("block" in payload && typeof payload.block !== "string") ||
        ("anchor" in payload && typeof payload.anchor !== "string") ||
        ("quote" in payload && typeof payload.quote !== "string") ||
        ("drifted" in payload && typeof payload.drifted !== "boolean") ||
        ("start_line" in payload &&
          (typeof payload.start_line !== "number" ||
            !Number.isSafeInteger(payload.start_line) ||
            payload.start_line < 1)) ||
        ("end_line" in payload &&
          (typeof payload.end_line !== "number" ||
            !Number.isSafeInteger(payload.end_line) ||
            payload.end_line < 1))
      ) {
        return null;
      }
    }
    const match = ids.exec(String(payload.id));
    if (!match || (trailingText !== null && "content" in payload)) return null;
    const written = trailingText ?? payload.content;
    if (typeof written !== "string") return null;
    const more = extras(payload);
    // One of files only still says what it brought.
    const content = written.trim() || !more.files ? written : more.files.join(", ");
    if (isElement) {
      return { fileKind: "element", threadRef: match[1]!, content, fileName: payload.title as string, link: payload.link as string, ...more };
    }
    if (isFileReader) {
      return {
        fileKind: subjectType as "file" | "file_mark",
        threadRef: match[1]!,
        content,
        ...parseFileLocation(payload),
        ...more,
      };
    }
    return subjectType === "decision"
      ? { decisionRef: match[1]!, threadRef: match[2]!, content, ...more }
      : { taskRef: match[1]!, threadRef: match[2]!, content, ...more };
  },
});

const STARTS_AS_COMMENT = /^\s*\{\s*"type"\s*:\s*"message-thread"/;

/** One string of a message that was cut off, as far as it goes. */
function cutString(body: string, key: string): string | null {
  const start = new RegExp(`"${key}"\\s*:\\s*"`).exec(body);
  if (!start) return null;
  const from = start.index + start[0].length;
  const text = /^(?:[^"\\]|\\u[0-9a-fA-F]{4}|\\[^u])*/.exec(body.slice(from))![0];
  try {
    return JSON.parse(`"${text}"`) as string;
  } catch {
    return null;
  }
}

/** The end of the JSON object that starts at `from`, or -1 when it is cut off. */
export function objectEnd(text: string, from = 0): number {
  let depth = 0;
  let inString = false;
  for (let i = from; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (ch === "\\") i += 1;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    else if (ch === "{") depth += 1;
    else if (ch === "}" && --depth === 0) return i + 1;
  }
  return -1;
}

const readFull = (body: string) => readLensCommandOfType(MESSAGE_THREAD_COMMAND, body, { when: 0 });

/**
 * Lists and previews get a message on one line, or only its first few hundred characters. What
 * is in them still counts.
 */
function readShortened(body: string): DiscussionMessage | null {
  const end = objectEnd(body, body.indexOf("{"));
  if (end > 0) {
    const text = body.slice(end).trim();
    // With a line break or its own content it was whole, and says why it cannot be read.
    if (body.slice(end).includes("\n") && text) return null;
    return /"content"\s*:/.test(body.slice(0, end)) ? null : readFull(`${body.slice(0, end)}\n${text || "(no text)"}`);
  }
  // An agent can miswrite the first line. What it wants to say stands below it.
  const line = body.indexOf("\n");
  const inside = body.slice(body.indexOf('"payload"'), line < 0 ? undefined : line);
  const id = cutString(inside, "id");
  if (!id) return null;
  const at = /"at"\s*:\s*"(?:[^"\\]|\\.)*"/.test(inside) ? cutString(inside, "at") : null;
  return readFull(JSON.stringify({ type: "message-thread", source: cutString(body, "source") ?? "", payload: {
    id, type: cutString(inside, "type") ?? undefined, content: (line < 0 ? cutString(inside, "content") : body.slice(line + 1).trim()) ?? "",
    ...(at ? { at } : {}), ...(/"seq"\s*:/.test(inside) ? { seq: 0 } : {}),
  } }));
}

// An answer names its discussion only. Where that is was said by the comment it answers, which
// passed through here before: in the same conversation, or in the one the person has with the agent.
type FilePlace = Omit<FileDiscussionMessage, "threadRef" | "content" | keyof DiscussionExtras>;
const places = new Map<string, FilePlace>();
const MAX_PLACES = 500;

/** Where a file's discussion is, once anything has said so. */
export function rememberDiscussionPlace(threadRef: string, place: FilePlace): void {
  places.delete(threadRef);
  places.set(threadRef, place);
  if (places.size > MAX_PLACES) places.delete(places.keys().next().value!);
}

function placed(message: DiscussionMessage): DiscussionMessage {
  if (!isFileDiscussion(message)) return message;
  const { threadRef, fileKind, filePath, fileName, link } = message;
  if (filePath || link) {
    // The file by name is enough for a chat. Which lines stands with the discussion.
    rememberDiscussionPlace(threadRef, { fileKind, ...(filePath ? { filePath } : {}), ...(link ? { link } : {}), ...(fileName ? { fileName } : {}) });
    return message;
  }
  const known = places.get(threadRef);
  return known ? { ...message, ...known, fileKind: known.fileKind === "element" ? "element" : fileKind } : message;
}

/** A comment or an answer that travels as a message, also when its end is missing. Null for any other text. */
export function parseTaskDiscussion(sent: string): DiscussionMessage | null {
  if (typeof sent !== "string") return null;
  // PowerShell may put a byte-order mark before what it pipes, and one line ending after it.
  const body = sent.replace(/^\ufeff/, "").replace(/\r?\n$/, "");
  const plain = readCommentMessage(body);
  if (plain) {
    const read = readFull(JSON.stringify(plain));
    return read && quietly(placed(read));
  }
  const begun = readBegunWith(body);
  if (begun) {
    const threadRef = begun.address.split(":")[0]!;
    const answer = { threadRef, content: begun.content, answer: true as const };
    return boards.has(threadRef) ? { ...boards.get(threadRef)!, ...answer } : placed({ fileKind: "file", ...answer });
  }
  if (!STARTS_AS_COMMENT.test(body.slice(0, 200))) return null;
  const message = readFull(body) ?? readShortened(body);
  return message && quietly(placed(message));
}

type BoardPlace = { taskRef: string } | { decisionRef: string };
/** Which ticket or decision a discussion is on, once a comment that passed here has said so. */
const boards = new Map<string, BoardPlace>();

/** Nothing of a person's comment but where it was made, by name. The path only leads there and is never shown. */
function quietly(message: DiscussionMessage): DiscussionMessage {
  if (!isFileDiscussion(message)) {
    boards.set(message.threadRef, isDecisionDiscussion(message) ? { decisionRef: message.decisionRef } : { taskRef: message.taskRef });
    if (boards.size > MAX_PLACES) boards.delete(boards.keys().next().value!);
    if (message.answer) return message;
    const { threadRef } = message;
    const content = "Commented on " + discussionPlaceName(message);
    return isDecisionDiscussion(message) ? { decisionRef: message.decisionRef, threadRef, content, quiet: true }
      : { taskRef: message.taskRef, threadRef, content, quiet: true };
  }
  if (message.answer) return message;
  const { fileKind, threadRef, filePath, fileName, link } = message;
  return { fileKind, threadRef, content: "Commented on " + (fileName ?? "a file"), quiet: true, ...(filePath ? { filePath } : {}), ...(link ? { link } : {}), ...(fileName ? { fileName } : {}) };
}

/** What the message brings besides its words, on its own. */
export function discussionExtras({ quiet, answer, quote, earlier, earlierFile, files }: DiscussionExtras): DiscussionExtras {
  return {
    ...(quiet ? { quiet } : {}),
    ...(answer ? { answer } : {}), ...(quote ? { quote } : {}), ...(earlier ? { earlier } : {}),
    ...(earlierFile ? { earlierFile } : {}), ...(files ? { files } : {}),
  };
}

/** A file's place when only its path is known. */
export function discussionOfFile(filePath: string): FilePlace {
  const fileName = fileBasename(filePath);
  return { fileKind: "file", filePath, ...(fileName ? { fileName } : {}) };
}

/** How Lens finds the discussion again. Never shown. */
export function discussionReferenceOf(message: DiscussionMessage): string {
  if (isFileDiscussion(message)) return message.threadRef;
  return `${isDecisionDiscussion(message) ? message.decisionRef : message.taskRef}/${message.threadRef}`;
}

/** Where it belongs, by name: "plan.md:5", "T-12", "a file". */
export function discussionPlaceName(message: DiscussionMessage): string {
  if (isFileDiscussion(message)) return formatFileDiscussionBadge(message).label;
  return isDecisionDiscussion(message) ? message.decisionRef : message.taskRef;
}

/**
 * Any message in one line of a list, a search result or a notice: a comment or an answer by its
 * words and its place, everything else as it is.
 */
export function readableMessage(body: string, personal = false): string {
  if (personal && body.includes("<")) return body;
  const message = parseTaskDiscussion(body);
  // Cut off before it said anything.
  if (!message) return STARTS_AS_COMMENT.test(body) && objectEnd(body, body.indexOf("{")) < 0 ? "A comment" : programWords(withoutLookedAt(body), "preview");
  if (message.quiet) return message.content;
  const place = `on ${discussionPlaceName(message)}`;
  const words = message.content.trim();
  return words ? `${words} (${place})` : `${message.answer ? "Answer" : "Comment"} ${place}`;
}

const IN_TURN = new RegExp(String.raw`(?:<nexus(?![\w-])([^>]*)>\s*)?(?=\{\s*"type"\s*:\s*"message-thread")|<nexus(?![\w-])([^>]*)>\s*(?=${COMMENT_MESSAGE_START})`);

const WHOLE_COMMENT = new RegExp("^" + COMMENT_MESSAGE_PATTERN);

/** What an agent was handed, in a line of its queue or of its last steps: each comment in it by its words. */
export function readableTurn(text: string): string {
  let out = "";
  let rest = text;
  for (let found = IN_TURN.exec(rest); found; found = IN_TURN.exec(rest)) {
    const start = found.index + found[0].length;
    // Without its own end it was cut off, and no closing tag in its words ends it.
    const whole = found[2] === undefined ? null : WHOLE_COMMENT.exec(rest.slice(start));
    const json = whole ? start + whole[0].length : found[2] === undefined ? objectEnd(rest, start) : -1;
    const close = json < 0 || !found[0] ? -1 : rest.indexOf("</nexus>", json);
    const end = close < 0 ? rest.length : close;
    const from = /\bfrom="([^"]*)"/.exec(found[1] ?? found[2] ?? "")?.[1];
    out += rest.slice(0, found.index) + (from ? `${from}: ` : "") + readableMessage(rest.slice(start, end).replace(/<\/?n?e?x?u?s?$/, "").trim());
    rest = close < 0 ? "" : rest.slice(close + "</nexus>".length);
  }
  return programWords(out ? (out + rest).trim() : text, "preview");
}

export function isDecisionDiscussion(message: DiscussionMessage): message is DecisionDiscussionMessage {
  return "decisionRef" in message;
}

export function isFileDiscussion(message: DiscussionMessage): message is FileDiscussionMessage {
  return "fileKind" in message;
}
