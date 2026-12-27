import { parseEntryAddress } from "./entryAddress";

type Reply = { discussion: string; subjectType: string; content: string; replyToMessageId?: string; address?: string; threadId?: string; entryId?: string };

const fields = new Set(["id", "type", "seq", "content", "replyToMessageId", "address", "threadId", "entryId"]);
const location = new Set(["at", "path", "start_line", "end_line", "block", "anchor", "quote", "drifted"]);
// Python str.strip includes the four ASCII separators and excludes the byte order mark.
const whitespace = /[\p{White_Space}\u001c-\u001f]/u;

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function text(value: unknown): value is string {
  return typeof value === "string" && !/\p{Cs}/u.test(value);
}

/** Parse only the envelope. The owner checks the discussion, sender and accepted send. */
export function parseReply(body: string): Reply | null {
  // PowerShell may prefix UTF-8 stdin with one BOM and append one pipeline newline.
  let start = body.startsWith("\ufeff") ? 1 : 0;
  while (start < body.length && whitespace.test(body[start])) start++;
  if (body[start] !== "{") return null;
  let end = body.length;
  while (whitespace.test(body[end - 1])) end--;
  let envelope: unknown;
  let trailing: string | undefined;
  try {
    envelope = JSON.parse(body.slice(start, end));
  } catch {
    const newline = body.indexOf("\n", start);
    if (newline < 0) return null;
    try {
      envelope = JSON.parse(body.slice(start, newline));
    } catch {
      return null;
    }
    trailing = body.slice(newline + 1).replace(/\r?\n$/, "");
  }
  if (!object(envelope) || Object.keys(envelope).length !== 3 || envelope.type !== "message-thread") return null;
  const { source, payload } = envelope;
  const file = source === "file-reader";
  if ((!file && source !== "action-board") || !object(payload)) return null;
  if (Object.keys(payload).some(key => !fields.has(key) && !(file && location.has(key)))) return null;
  const { id: discussion, type: subjectType } = payload;
  if (file !== (subjectType === "file" || subjectType === "file_mark")) return null;
  if (("content" in payload) !== (trailing === undefined)) return null;
  const content = trailing ?? payload.content;
  if (!text(discussion) || !text(subjectType) || !text(content)) return null;
  const reply: Reply = { discussion, subjectType, content };
  if ("address" in payload) {
    if (!text(payload.address)) return null;
    try {
      const root = parseEntryAddress(discussion);
      const entry = parseEntryAddress(payload.address);
      if (root.parent || !entry.parent || entry.subjectRef || entry.threadRef !== root.threadRef) return null;
      reply.address = entry.address;
    } catch {
      return null;
    }
  }
  if ("threadId" in payload || "entryId" in payload) {
    const { threadId, entryId } = payload;
    if (!reply.address || !text(threadId) || !text(entryId) || !threadId || !entryId
        || threadId.length > 128 || entryId.length > 128 || /\p{Cc}/u.test(threadId + entryId)) return null;
    reply.threadId = threadId;
    reply.entryId = entryId;
  }
  if ("replyToMessageId" in payload) {
    const parent = payload.replyToMessageId;
    if (!text(parent) || !parent || parent.trim() !== parent || parent.length > 256 || /\p{Cc}/u.test(parent)) return null;
    reply.replyToMessageId = parent;
  }
  return reply;
}

/** The parent entry address and the received DM ID identify different records. */
export function encodeReply(discussion: string, subjectType: string, content: string,
  replyToMessageId?: string, address?: string) {
  const source = subjectType === "file" || subjectType === "file_mark" ? "file-reader" : "action-board";
  const payload = { id: discussion, type: subjectType, content, replyToMessageId, address };
  const body = JSON.stringify({ type: "message-thread", source, payload });
  const parsed = parseReply(body);
  if ((!parsed?.replyToMessageId && !parsed?.address) || !content.trim()) throw new Error("Invalid addressed reply");
  return body;
}
