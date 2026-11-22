/** Presentation projection of an ordinary Action Board message. Sender and
 * delivery authority never come from this object. */
export interface TaskDiscussionMessage {
  taskRef: string;
  threadRef: string;
  content: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseTaskDiscussion(body: string): TaskDiscussionMessage | null {
  const text = body.trimStart();
  if (!text.startsWith("{")) return null;
  let envelope: unknown;
  let followingText: string | undefined;
  try {
    envelope = JSON.parse(text.trimEnd());
  } catch {
    const newline = text.indexOf("\n");
    if (newline < 0) return null;
    try {
      envelope = JSON.parse(text.slice(0, newline));
    } catch {
      return null;
    }
    followingText = text.slice(newline + 1);
  }
  if (!isRecord(envelope) || Object.keys(envelope).length !== 3 ||
      envelope.type !== "message-thread" || envelope.source !== "action-board") return null;
  const payload = envelope.payload;
  if (!isRecord(payload) || payload.type !== "task" || typeof payload.id !== "string" ||
      Object.keys(payload).some((key) => !["type", "id", "seq", "content", "reply", "history"].includes(key)) ||
      ("seq" in payload && (typeof payload.seq !== "number" || !Number.isSafeInteger(payload.seq) || payload.seq < 0)) ||
      ("reply" in payload && typeof payload.reply !== "string") ||
      ("history" in payload && typeof payload.history !== "string")) return null;
  const match = /^(T-[1-9]\d*)\/(TH-[1-9]\d*)$/.exec(payload.id);
  if (!match || (followingText !== undefined && "content" in payload)) return null;
  const content = followingText ?? payload.content;
  return typeof content === "string" ? { taskRef: match[1]!, threadRef: match[2]!, content } : null;
}
