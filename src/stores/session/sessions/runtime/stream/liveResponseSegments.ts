import type { ChatMessage } from "@/lib/types";
import {
  CHANNEL_CONTENT,
  CHANNEL_INTERNAL_THOUGHT,
  CHANNEL_REASONING,
  type LiveResponseChannel,
} from "@/lib/protocol";

export type { LiveResponseChannel };

export type LiveResponseSegmentInput = {
  sessionId?: string | null;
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
  source: "assistant_delta";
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
      lens_ephemeral: "live_response_segment",
      source: input.source,
      response_id: input.responseId,
      segment_id: input.segmentId,
      segment_index: input.segmentIndex ?? null,
      sequence: input.sequence ?? null,
      channel: input.channel,
      visibility: input.visibility ?? null,
      display_ref: input.displayRef,
      pending_ref: input.pendingRef ?? input.displayRef,
      session_id: input.sessionId ?? null,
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
  if (value === CHANNEL_REASONING) return CHANNEL_REASONING;
  if (value === CHANNEL_INTERNAL_THOUGHT) return CHANNEL_INTERNAL_THOUGHT;
  return CHANNEL_CONTENT;
}

export function isInternalThoughtChannel(value: unknown) {
  return value === CHANNEL_INTERNAL_THOUGHT;
}

export function isProviderReasoningChannel(value: unknown) {
  return value === CHANNEL_REASONING;
}

export function isOpaqueReasoningVisibility(value: unknown) {
  return String(value || "").toLowerCase() === "opaque";
}

export function isLiveSegmentCoveredByCommittedMessage(
  segment: ChatMessage,
  committed: ChatMessage[],
) {
  return committed.some((message) => {
    if (message.id === segment.id) return true;
    return messagesShareStreamRef(segment, message);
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

// Pact is the ONLY committed history — pre-ship sessions were wiped, so no
// backward compatibility lives here. The session-event log contributes
// solely the uncommitted TAIL: rows newer than pact's last committed row,
// i.e. the in-flight turn when re-entering a running session. Anything at
// or before the pact head is pact's to render; an event row there is by
// definition a duplicate. Component-id coverage additionally drops the
// just-committed turn's copies at the boundary, where the two sources'
// clocks can skew by a few milliseconds.
export function mergeUncommittedTailMessages(
  pactMessages: ChatMessage[],
  eventMessages: ChatMessage[],
): ChatMessage[] {
  if (eventMessages.length === 0) return dedupeChatMessages(pactMessages);
  const pactHeadTs = pactMessages.reduce(
    (max, message) => Math.max(max, message.timestamp ?? 0),
    0,
  );
  const additions = eventMessages.filter(
    (eventMessage) =>
      (eventMessage.timestamp ?? 0) > pactHeadTs &&
      !pactMessages.some((pactMessage) =>
        messagesShareStreamRef(pactMessage, eventMessage),
      ),
  );
  return dedupeChatMessages(insertByTimeline(pactMessages, additions));
}

// Tail additions land at their timeline position. Pact rows keep their
// (authoritative) relative order; each addition slots in after the last
// message that isn't newer than it.
function insertByTimeline(
  base: ChatMessage[],
  additions: ChatMessage[],
): ChatMessage[] {
  if (additions.length === 0) return base;
  const out = [...base];
  const ordered = [...additions].sort(
    (a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0),
  );
  for (const addition of ordered) {
    let index = out.length;
    while (
      index > 0 &&
      (out[index - 1]!.timestamp ?? 0) > (addition.timestamp ?? 0)
    ) {
      index -= 1;
    }
    out.splice(index, 0, addition);
  }
  return out;
}

export function dedupeChatMessages(messages: ChatMessage[]): ChatMessage[] {
  const seen = new Set<string>();
  const out: ChatMessage[] = [];
  for (const message of messages) {
    const displayRef = messageDisplayRef(message);
    if (displayRef && seen.has(`display:${displayRef}`)) continue;
    const key = message.id;
    if (seen.has(key)) continue;
    if (displayRef) seen.add(`display:${displayRef}`);
    seen.add(key);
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
      messagesShareStreamRef(segment, message),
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

// Identity is the component id, full stop (streamchunk-cutover): a live
// row matches a committed message ONLY through the component id it streamed
// into. Turn-scoped refs are forbidden here — they made sibling lanes of
// the same turn "cover" each other (the reasoning row suppressed every
// content batch until commit: reasoning streamed, text lumped).
function liveResponseStreamRefs(input: LiveResponseSegmentInput): string[] {
  return [input.displayRef].filter(
    (value): value is string => typeof value === "string" && value.length > 0,
  );
}

function isLiveResponseSegmentMessage(message: ChatMessage) {
  return message.metadata?.lens_ephemeral === "live_response_segment";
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
  // Component-scoped identity only. response_id/segment_id are turn-scoped
  // and shared by sibling lanes (reasoning + content of one turn) — adding
  // them made the lanes cover each other.
  add(metadata.display_ref);
  add(metadata.pending_ref);
  add(metadata.chunk_msg_id);
  add(metadata.pact_node_id);
  add(metadata.node_id);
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

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}
