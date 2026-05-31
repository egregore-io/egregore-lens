import type { ChatMessage } from "@/lib/types";

export type LiveResponseChannel = "content" | "reasoning" | "internal_thought";

export type LiveResponseSegmentInput = {
  text: string;
  role?: "assistant" | "user";
  channel: LiveResponseChannel;
  visibility?: unknown;
  timestamp: number;
  responseId: string;
  segmentId: string;
  segmentIndex?: unknown;
  sequence?: unknown;
  displayRef: string;
  pendingRef?: string | null;
  source: "assistant_delta" | "response_segment";
};

export function internalThoughtXml(value: string) {
  return `<internal_thoughts>\n${escapeXmlText(value.trim())}\n</internal_thoughts>`;
}

export function buildLiveResponseSegmentMessage(
  input: LiveResponseSegmentInput,
  existing?: ChatMessage,
): ChatMessage {
  const opaqueReasoning =
    isProviderReasoningChannel(input.channel) &&
    isOpaqueReasoningVisibility(input.visibility);
  const streamRefs = liveResponseStreamRefs(input);
  const message: ChatMessage = {
    id: `response-segment:${input.displayRef}`,
    role: input.role ?? "assistant",
    content: isInternalThoughtChannel(input.channel)
      ? internalThoughtXml(input.text)
      : input.text,
    timestamp: input.timestamp,
    renderKind: opaqueReasoning
      ? "provider_reasoning_opaque"
      : isProviderReasoningChannel(input.channel)
        ? "provider_reasoning"
        : isInternalThoughtChannel(input.channel)
          ? "internal_thought"
          : undefined,
    xmlKind: isInternalThoughtChannel(input.channel) ? "internal_thoughts" : undefined,
    metadata: {
      lens_ephemeral: "response_segment",
      source: input.source,
      response_id: input.responseId,
      segment_id: input.segmentId,
      segment_index: input.segmentIndex ?? null,
      sequence: input.sequence ?? null,
      channel: input.channel,
      visibility: input.visibility ?? null,
      display_ref: input.displayRef,
      pending_ref: input.pendingRef ?? input.displayRef,
      chunk_msg_id: input.displayRef,
      stream_refs: streamRefs,
      pact_validation: "pending",
    },
  };
  if (!existing) return message;
  return {
    ...message,
    content: opaqueReasoning
      ? existing.content
      : isInternalThoughtChannel(input.channel)
        ? appendInternalThoughtXml(existing.content, input.text)
        : appendDedupedText(existing.content, input.text),
    timestamp: existing.timestamp || message.timestamp,
  };
}

export function withoutLiveResponseSegments(messages: ChatMessage[]) {
  return messages.filter((message) => !isLiveResponseSegmentMessage(message));
}

export function normalizeLiveChannel(value: unknown): LiveResponseChannel {
  if (value === "reasoning") return "reasoning";
  if (value === "internal_thought") return "internal_thought";
  return "content";
}

export function isInternalThoughtChannel(value: unknown) {
  return value === "internal_thought";
}

export function isProviderReasoningChannel(value: unknown) {
  return value === "reasoning";
}

export function isOpaqueReasoningVisibility(value: unknown) {
  return String(value || "").toLowerCase() === "opaque";
}

export function isLiveSegmentCoveredByCommittedMessage(
  segment: ChatMessage,
  committed: ChatMessage[],
) {
  const segmentText = normalizeLiveSegmentText(segment.content);
  if (!segmentText) return true;
  return committed.some((message) => {
    if (message.id === segment.id) return true;
    if (messagesShareStreamRef(segment, message)) {
      return true;
    }
    if (message.role !== segment.role) return false;
    const messageText = normalizeLiveSegmentText(message.content);
    return messageText === segmentText || messageText.includes(segmentText);
  });
}

export function mergeLiveResponseSegments(
  committed: ChatMessage[],
  liveSegments: Iterable<ChatMessage>,
) {
  const next = [...committed];
  for (const segment of liveSegments) {
    if (isLiveSegmentCoveredByCommittedMessage(segment, next)) continue;
    next.push(segment);
  }
  return next;
}

export function dedupeChatMessages(messages: ChatMessage[]): ChatMessage[] {
  const seen = new Set<string>();
  const out: ChatMessage[] = [];
  for (const message of messages) {
    const displayRef = messageDisplayRef(message);
    if (displayRef && seen.has(`display:${displayRef}`)) continue;
    const contentKey = normalizeLiveSegmentText(message.content);
    const key = message.id || `${message.role}\u0000${contentKey}`;
    const fallbackKey = `${message.role}\u0000${contentKey}`;
    if (seen.has(key) || (contentKey && seen.has(fallbackKey))) continue;
    if (displayRef) seen.add(`display:${displayRef}`);
    seen.add(key);
    if (contentKey) seen.add(fallbackKey);
    out.push(message);
  }
  return out;
}

export function pruneCoveredLiveResponseSegments(
  liveSegments: Map<string, ChatMessage>,
  committed: ChatMessage[],
) {
  for (const [id, segment] of liveSegments) {
    if (isLiveSegmentCoveredByCommittedMessage(segment, committed)) {
      liveSegments.delete(id);
    }
  }
}

export function attachCommittedPactIdsToLiveSegments(
  liveSegments: Map<string, ChatMessage>,
  committed: ChatMessage[],
) {
  let attached = 0;
  for (const [id, segment] of liveSegments) {
    const matched = committed.find((message) =>
      message.id === segment.id ||
      messagesShareStreamRef(segment, message) ||
      sameNormalizedLiveText(segment, message),
    );
    if (!matched) continue;
    const metadata = segment.metadata ?? {};
    if (
      metadata.pact_validation === "committed" &&
      metadata.pact_node_id === matched.id
    ) {
      continue;
    }
    liveSegments.set(id, {
      ...segment,
      metadata: {
        ...metadata,
        pact_validation: "committed",
        pact_node_id: matched.id,
        committed_message_id: matched.id,
      },
    });
    attached += 1;
  }
  return attached;
}

function escapeXmlText(value: string) {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function appendInternalThoughtXml(existing: string, delta: string) {
  const suffix = "\n</internal_thoughts>";
  const existingText = existing.endsWith(suffix)
    ? existing.slice(0, -suffix.length).replace(/^<internal_thoughts>\n?/, "")
    : existing;
  const nextText = appendDedupedText(existingText, delta);
  if (existing.endsWith(suffix)) {
    return internalThoughtXml(nextText);
  }
  return internalThoughtXml(nextText);
}

function appendDedupedText(existing: string, delta: string) {
  if (!existing) return delta;
  if (!delta) return existing;
  if (existing.endsWith(delta)) return existing;
  if (delta.startsWith(existing)) return delta;
  const maxOverlap = Math.min(existing.length, delta.length);
  for (let size = maxOverlap; size > 0; size -= 1) {
    if (existing.endsWith(delta.slice(0, size))) {
      return existing + delta.slice(size);
    }
  }
  return existing + delta;
}

function liveResponseStreamRefs(input: LiveResponseSegmentInput): string[] {
  return [
    input.displayRef,
    input.pendingRef,
    input.segmentId,
    input.responseId && `${input.responseId}:${input.channel}`,
  ].filter((value): value is string => typeof value === "string" && value.length > 0);
}

function isLiveResponseSegmentMessage(message: ChatMessage) {
  return message.metadata?.lens_ephemeral === "response_segment";
}

function messageDisplayRef(message: ChatMessage): string | null {
  const metadata = message.metadata;
  if (!metadata) return null;
  return stringValue(metadata.display_ref) ?? stringValue(metadata.pending_ref);
}

function messageStreamRefs(message: ChatMessage): Set<string> {
  const refs = new Set<string>();
  const metadata = message.metadata;
  const add = (value: unknown) => {
    if (typeof value === "string" && value) refs.add(value);
  };
  add(message.id);
  if (!metadata) return refs;
  add(metadata.display_ref);
  add(metadata.pending_ref);
  add(metadata.chunk_msg_id);
  add(metadata.pact_node_id);
  add(metadata.node_id);
  add(metadata.provider_response_id);
  if (metadata.response_id !== "response") {
    add(metadata.response_id);
  }
  add(metadata.segment_id);
  const streamRefs = metadata.stream_refs;
  if (Array.isArray(streamRefs)) {
    streamRefs.forEach(add);
  }
  return refs;
}

function messagesShareStreamRef(a: ChatMessage, b: ChatMessage) {
  const aRefs = messageStreamRefs(a);
  if (aRefs.size === 0) return false;
  for (const ref of messageStreamRefs(b)) {
    if (aRefs.has(ref)) return true;
  }
  return false;
}

function sameNormalizedLiveText(a: ChatMessage, b: ChatMessage) {
  if (a.role !== b.role) return false;
  const aText = normalizeLiveSegmentText(a.content);
  if (!aText) return false;
  return aText === normalizeLiveSegmentText(b.content);
}

function normalizeLiveSegmentText(value: string) {
  return value
    .replace(/<\/?internal_thoughts?>/gi, "")
    .replace(/<\/?notification>/gi, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}
