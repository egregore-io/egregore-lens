// Whole-message Reply (A-095..A-099, B-121..B-124, Ruling 5):
//
// Distinct from Quote (excerpting highlighted words) and ListItemReply (answering
// numbered items). At most one message reply target waits in the composer as a
// compact "Replying to {author}: {first line}" chip with × and Esc to clear.
//
// Wire form uses plain Markdown with a dedicated "Replying to ..." header so
// every recipient (human, model, DM, channel, native session) reads it cleanly
// and it survives Queue, Steer, Send now, and history reload:
//
// > Replying to manager, message m_4079e6ae:
//   > first line of the original message
//
//   sounds good, shipping now
import { createContext } from "react";
import type { ChatResendContext } from "@/ports/chat/ChatPort";
import type { ChatStreamRow } from "@/lib/types";
import { stripNexusAttachmentBlock } from "@/ui/features/chat/attachments/NexusAttachmentBlock";
import { messageOwnText, quoteExcerpt } from "./chatQuotes";

export type { ChatResendContext };

/** A whole-message reply target waiting in the composer. */
export type ChatMessageReplyTarget = {
  rowId: string;
  messageId: string | null;
  author: string;
  authorKind: "human" | "agent";
  excerpt: string;
  timestamp: number | null;
};

/** A parsed reply header read back out of a sent message. */
export type ParsedChatReply = {
  author: string;
  excerpt: string;
  messageId: string | null;
};

/** Context allowing message rows (ChatTurn, ChannelMessageTurn) to start a Reply or Quote. */
export type ChatRowActionsContextValue = {
  messageAction: "quote" | "reply";
  replyToRow(rowId: string, fallback?: Partial<ChatMessageReplyTarget>): void;
  quoteRow(rowId: string): void;
  resendMessage?: (text: string, context?: ChatResendContext) => Promise<void> | void;
  retryOutgoing?: (rowId: string) => Promise<void> | void;
  dismissOutgoing?: (rowId: string) => Promise<void> | void;
  pendingItemCount?: number;
  activeReply: ChatMessageReplyTarget | null;
  clearReply(): void;
};

export const INERT_CHAT_ROW_ACTIONS: ChatRowActionsContextValue = {
  messageAction: "quote",
  replyToRow() {},
  quoteRow() {},
  activeReply: null,
  clearReply() {},
};

export const ChatRowActionsContext = createContext<ChatRowActionsContextValue>(
  INERT_CHAT_ROW_ACTIONS,
);

const REPLY_PREFIX = "Replying to ";
const REPLY_HEADER = /^> ?Replying to (.+):\s*$/;
const REPLY_MESSAGE_SUFFIX = /, message (\S+)$/;

function firstExcerptLine(text: string, max = 140): string {
  const first = text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!first) return "";
  return quoteExcerpt(first, max);
}

/** Serialize one pending reply target ahead of the outgoing message body. */
export function formatReplyBlock(reply: ChatMessageReplyTarget): string {
  const header = reply.messageId
    ? `> ${REPLY_PREFIX}${reply.author}, message ${reply.messageId}:`
    : `> ${REPLY_PREFIX}${reply.author}:`;
  const excerpt = firstExcerptLine(reply.excerpt) || "(message)";
  return `${header}\n> ${excerpt}`;
}

/** Prepend the reply block ahead of outgoing text (including any quote blocks). */
export function composeReplyMessage(
  reply: ChatMessageReplyTarget | null,
  body: string,
): string {
  if (!reply) return body;
  const trimmed = body.trim();
  if (!trimmed) return formatReplyBlock(reply);
  return `${formatReplyBlock(reply)}\n\n${trimmed}`;
}

/**
 * Parse a leading "Replying to ...:" block out of a sent message.
 * Only matches at the very top of the message, leaving normal blockquotes
 * and "Quoting ...:" blocks untouched.
 */
export function parseReplyMessage(content: string): {
  reply: ParsedChatReply | null;
  body: string;
} {
  if (!content.includes(REPLY_PREFIX)) return { reply: null, body: content };
  const lines = content.replace(/\r\n?/g, "\n").split("\n");
  let start = 0;
  while (start < lines.length && !lines[start]!.trim()) start += 1;
  const header = start < lines.length ? REPLY_HEADER.exec(lines[start]!) : null;
  if (!header) return { reply: null, body: content };

  const excerptLines: string[] = [];
  let end = start + 1;
  while (end < lines.length && lines[end]!.startsWith(">")) {
    excerptLines.push(lines[end]!.replace(/^> ?/, ""));
    end += 1;
  }
  if (excerptLines.length === 0) return { reply: null, body: content };

  let rawAttr = header[1]!.trim();
  let messageId: string | null = null;
  const msgMatch = REPLY_MESSAGE_SUFFIX.exec(rawAttr);
  if (msgMatch) {
    messageId = msgMatch[1]!;
    rawAttr = rawAttr.slice(0, msgMatch.index).trim();
  }
  if (!rawAttr) return { reply: null, body: content };

  return {
    reply: {
      author: rawAttr,
      messageId,
      excerpt: firstExcerptLine(excerptLines.join(" ")),
    },
    body: lines.slice(end).join("\n").replace(/^\s*\n/, "").trim(),
  };
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** Build a reply target from a transcript row (human or agent, DM, session, or channel). */
export function replyTargetFromRow(
  row: ChatStreamRow | undefined,
  options: { agentLabel?: string | null } = {},
): ChatMessageReplyTarget | null {
  if (!row || row.kind !== "message") return null;
  if (row.role !== "user" && row.role !== "assistant") return null;

  const stripped = stripNexusAttachmentBlock(row.content);
  const withoutReply = parseReplyMessage(stripped).body;
  const plainBody = messageOwnText(withoutReply).trim();
  const excerpt = firstExcerptLine(plainBody || stripped);
  if (!excerpt) return null;

  const metadata = record(row.metadata) ?? {};
  const authorMeta = record(metadata.author);
  const nexus = record(metadata.nexus);
  const discussion =
    record(metadata.taskDiscussion) ??
    record(metadata.decisionDiscussion) ??
    record(metadata.fileDiscussion);
  const human = row.role === "user";
  const author =
    text(authorMeta?.name) ??
    text(discussion?.sender) ??
    (human ? "You" : text(metadata.laneOwner) ?? text(options.agentLabel) ?? "Assistant");
  const kind = text(authorMeta?.kind);

  return {
    rowId: row.id,
    messageId:
      text(nexus?.messageId) ??
      (metadata.source === "nexus" ? row.id : row.id),
    author,
    authorKind: kind === "human" || (!kind && human) ? "human" : "agent",
    excerpt,
    timestamp:
      typeof row.timestamp === "number" && row.timestamp > 0 ? row.timestamp : null,
  };
}
