import { defineLensCommand, readLensCommandOfType } from "./lensCommands";

/** Presentation projection of an ordinary Action Board message. Sender and
 * delivery authority never come from this object. */
export interface TaskDiscussionMessage {
  taskRef: string;
  threadRef: string;
  content: string;
}

/** The same projection for a decision's comment thread (`D-<n>/TH-<m>`). */
export interface DecisionDiscussionMessage {
  decisionRef: string;
  threadRef: string;
  content: string;
}

/** The same projection for a file-reader comment thread (`TH-<n>`). */
export interface FileDiscussionMessage {
  fileKind: "file" | "file_mark";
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

const PAYLOAD_KEYS = ["type", "id", "seq", "content", "reply", "history"];
const FILE_PAYLOAD_KEYS = [
  ...PAYLOAD_KEYS,
  "at",
  "path",
  "start_line",
  "end_line",
  "block",
  "anchor",
  "quote",
  "drifted",
];

/** Each subject type names its discussion by its own alias only. */
const DISCUSSION_IDS: Record<string, RegExp> = {
  task: /^(T-[1-9]\d*)\/(TH-[1-9]\d*)$/,
  decision: /^(D-[1-9]\d*)\/(TH-[1-9]\d*)$/,
  file: /^(TH-[1-9]\d*)$/,
  file_mark: /^(TH-[1-9]\d*)$/,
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
  const base = message.fileName ?? message.filePath ?? message.threadRef;
  const label = message.lines
    ? `${base}:${message.lines}`
    : message.markLabel
      ? `${base} · ${message.markLabel}`
      : base;
  const fullLocation = message.at ?? message.filePath ?? message.threadRef;
  const title =
    fullLocation === message.threadRef
      ? message.threadRef
      : `${fullLocation} · ${message.threadRef}`;
  const openTarget = message.fileName ?? message.threadRef;
  const openLabel = `Open ${openTarget}`;
  const detailPlace =
    label === message.threadRef
      ? `File comment · ${message.threadRef}`
      : `File comment · ${label} · ${message.threadRef}`;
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
    if (!isActionBoard && !isFileReader) return null;
    const declaredType = typeof payload.type === "string" ? payload.type : "";
    if (isFileReader && declaredType !== "file" && declaredType !== "file_mark") return null;
    // T-1732: an Action Board thread's kind comes from its id (T- task, D-
    // decision); `type` is only a hint. Real relays carry "type":"task" on
    // decision threads, and those must still read as comments.
    const subjectType = isActionBoard
      ? (/^D-/.test(String(payload.id)) ? "decision" : "task")
      : declaredType;
    const allowedKeys = isFileReader ? FILE_PAYLOAD_KEYS : PAYLOAD_KEYS;
    const ids = DISCUSSION_IDS[subjectType];
    if (
      !ids ||
      Object.keys(payload).some((key) => !allowedKeys.includes(key)) ||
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
    const content = trailingText ?? payload.content;
    if (typeof content !== "string") return null;
    if (isFileReader) {
      return {
        fileKind: subjectType as "file" | "file_mark",
        threadRef: match[1]!,
        content,
        ...parseFileLocation(payload),
      };
    }
    return subjectType === "decision"
      ? { decisionRef: match[1]!, threadRef: match[2]!, content }
      : { taskRef: match[1]!, threadRef: match[2]!, content };
  },
});

export function parseTaskDiscussion(body: string): DiscussionMessage | null {
  return readLensCommandOfType(MESSAGE_THREAD_COMMAND, body, { when: 0 });
}

export function isDecisionDiscussion(message: DiscussionMessage): message is DecisionDiscussionMessage {
  return "decisionRef" in message;
}

export function isFileDiscussion(message: DiscussionMessage): message is FileDiscussionMessage {
  return "fileKind" in message;
}
