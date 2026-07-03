import type {
  AuxiliaryChatBubble,
  ChatMessage,
  ChatStreamItem,
  ChatStreamRow,
  ToolCallChip,
  ToolCallGroup,
} from "@/lib/types";
import type {
  ChatMessageItem,
  OptimisticUserMessage,
  PendingMessage,
} from "./types";
import { isRecord, numberFromUnknown } from "./trace";

export const EPHEMERAL_CHAT_MESSAGE_METADATA_KEY = "lens_ephemeral";

function isLocalUserPlaceholder(message: Pick<ChatMessage, "id" | "role">) {
  return (
    message.role === "user" &&
    (message.id.startsWith("optimistic-user-") ||
      message.id.startsWith("pending-user-"))
  );
}

function comparableMessageContent(message: Pick<ChatMessage, "role" | "content">) {
  if (message.role !== "user") return message.content;
  return message.content.replace(/\s+/g, " ").trim();
}

function messagesHaveSameContent(
  left: Pick<ChatMessage, "role" | "content">,
  right: Pick<ChatMessage, "role" | "content">,
) {
  return (
    left.role === right.role &&
    comparableMessageContent(left) === comparableMessageContent(right)
  );
}

export function pruneResolvedOptimisticMessages(
  messages: ChatMessage[],
  optimistic: OptimisticUserMessage[],
) {
  return optimistic.filter((message) => {
    const newerCanonicalMessages = messages.slice(message.baseMessageCount);
    const resolvedInExpectedWindow = newerCanonicalMessages.some(
      (canonical) => canonical.role === "user" && messagesHaveSameContent(canonical, message),
    );
    if (resolvedInExpectedWindow) return false;

    return !messages.some(
      (canonical) =>
        canonical.id === message.id ||
        (
          !isLocalUserPlaceholder(canonical) &&
          canonical.role === "user" &&
          canonical.timestamp >= message.timestamp - 5_000 &&
          messagesHaveSameContent(canonical, message)
        ),
    );
  });
}

export function appendTurnCompleteMessage(
  currentMessages: ChatMessage[],
  optimisticMessages: OptimisticUserMessage[],
  assistantMessage: ChatMessage,
): ChatMessage[] {
  const next = [...currentMessages];
  for (const optimistic of optimisticMessages) {
    const alreadyPresent = next.some(
      (message) => messagesHaveSameContent(message, optimistic),
    );
    if (!alreadyPresent) {
      next.push(optimistic);
    }
  }
  if (
    !next.some(
      (message) =>
        message.id === assistantMessage.id ||
        (message.role === assistantMessage.role &&
          message.content === assistantMessage.content),
    )
  ) {
    next.push(assistantMessage);
  }
  return next;
}

export function upsertChatMessage(
  currentMessages: ChatMessage[],
  message: ChatMessage,
): ChatMessage[] {
  const existingIndex = currentMessages.findIndex(
    (existing) =>
      existing.id === message.id ||
      (isLocalUserPlaceholder(existing) &&
        messagesHaveSameContent(existing, message)),
  );
  if (existingIndex === -1) return [...currentMessages, message];

  const next = [...currentMessages];
  const existing = next[existingIndex]!;
  // A live row's stamp is its first-delta time; the committed message's
  // stamp is the bridge's ordering truth (reasoning is clamped to sort
  // below its reply). Only non-ephemeral rows keep their original time.
  const existingIsLiveRow =
    existing.metadata?.lens_ephemeral === "live_response_segment";
  next[existingIndex] = {
    ...message,
    timestamp: existingIsLiveRow
      ? message.timestamp
      : existing.timestamp || message.timestamp,
  };
  return next;
}

export function reconcileChatMessages(
  nextMessages: ChatMessage[],
  currentMessages: ChatMessage[],
  optimisticMessages: OptimisticUserMessage[],
): ChatMessage[] {
  const existingById = new Map(
    currentMessages.map((message) => [message.id, message]),
  );
  const reusableByContent = new Map<string, ChatMessage[]>();

  for (const message of [...currentMessages, ...optimisticMessages]) {
    if (!isLocalUserPlaceholder(message)) continue;
    const key = messageContentKey(message);
    const list = reusableByContent.get(key);
    if (list) list.push(message);
    else reusableByContent.set(key, [message]);
  }

  const usedOptimisticIds = new Set<string>();
  const reconciled = nextMessages.map((message, index) => {
    const existing = existingById.get(message.id);
    if (existing) {
      return { ...message, timestamp: existing.timestamp };
    }

    const reusable = reusableByContent.get(messageContentKey(message));
    const matched = reusable?.shift();
    if (matched) {
      if ("baseMessageCount" in matched) {
        usedOptimisticIds.add(matched.id);
      }
      return {
        ...message,
        id: matched.id,
        timestamp: matched.timestamp,
      };
    }

    return {
      ...message,
      timestamp: normalizeMessageTimestamp(message.timestamp, index),
    };
  });
  for (const optimistic of optimisticMessages) {
    if (usedOptimisticIds.has(optimistic.id)) continue;
    if (
      reconciled.some(
        (message) =>
          message.id === optimistic.id ||
          messagesHaveSameContent(message, optimistic),
      )
    ) {
      continue;
    }
    reconciled.push(optimistic);
  }
  return reconciled;
}

export function chatMessagesRenderEqual(
  a: ChatMessage[],
  b: ChatMessage[],
): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const left = a[i]!;
    const right = b[i]!;
    if (
      left.id !== right.id ||
      left.role !== right.role ||
      left.content !== right.content ||
      left.auxiliarySurface !== right.auxiliarySurface ||
      left.chatKind !== right.chatKind ||
      left.renderKind !== right.renderKind ||
      left.xmlKind !== right.xmlKind ||
      stableMetadataKey(left.metadata) !== stableMetadataKey(right.metadata)
    ) {
      return false;
    }
  }
  return true;
}

function stableMetadataKey(value: unknown): string {
  return JSON.stringify(sortMetadataValue(value ?? null));
}

function sortMetadataValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortMetadataValue);
  if (!isRecord(value)) return value;
  return Object.keys(value)
    .sort()
    .reduce<Record<string, unknown>>((acc, key) => {
      acc[key] = sortMetadataValue(value[key]);
      return acc;
    }, {});
}

export function shouldPreserveVisibleLiveRows(params: {
  activeTurn: boolean;
  visibleMessages: number;
  visibleToolCalls: number;
  optimisticMessages: number;
  pendingMessages: number;
  liveResponseSegments: number;
  streamingChars: number;
}): boolean {
  if (!params.activeTurn) return false;
  return (
    params.visibleMessages > 0 ||
    params.visibleToolCalls > 0 ||
    params.optimisticMessages > 0 ||
    params.pendingMessages > 0 ||
    params.liveResponseSegments > 0 ||
    params.streamingChars > 0
  );
}

export function messageContentKey(message: Pick<ChatMessage, "role" | "content">) {
  return `${message.role}\u0000${comparableMessageContent(message)}`;
}

export function pendingUserMessageId(id: string) {
  return `pending-user-${id}`;
}

export function pendingMessageToChatMessage(message: PendingMessage): ChatMessage {
  return {
    id: pendingUserMessageId(message.id),
    role: "user",
    content: message.content,
    timestamp: message.timestamp,
    metadata: {
      [EPHEMERAL_CHAT_MESSAGE_METADATA_KEY]: "pending_queue",
      attachments: message.attachments ?? [],
    },
  };
}

export function buildRunErrorChatMessage({
  sessionId,
  runId,
  message,
  timestamp = Date.now(),
}: {
  sessionId: string;
  runId?: string | null;
  message?: string | null;
  timestamp?: number;
}): ChatMessage {
  const resolvedMessage =
    typeof message === "string" && message.trim()
      ? message.trim()
      : "Turn failed before the assistant response committed.";
  const safeRunId =
    typeof runId === "string" && runId.trim()
      ? runId.trim()
      : `at-${Math.trunc(timestamp)}`;
  return {
    id: `runtime-error:${sessionId}:${safeRunId}`,
    role: "assistant",
    content: resolvedMessage,
    timestamp: normalizeMessageTimestamp(timestamp, 0),
    metadata: {
      [EPHEMERAL_CHAT_MESSAGE_METADATA_KEY]: "runtime_error",
      live_terminal_status: "error",
      live_terminal_error: resolvedMessage,
      pact_validation: "pending",
    },
  };
}

export function isEphemeralChatMessage(message: ChatMessage): boolean {
  return Boolean(message.metadata?.[EPHEMERAL_CHAT_MESSAGE_METADATA_KEY]);
}

export function chatMessageFromEventPayload(payload: unknown): ChatMessage | null {
  if (!isRecord(payload) || !isRecord(payload.message)) return null;
  return normalizeChatMessage(payload.message, 0);
}

export function normalizeChatMessages(messages: readonly unknown[]): ChatMessage[] {
  return messages
    .map((message, index) => normalizeChatMessage(message, index))
    .filter((message): message is ChatMessage => message !== null);
}

export function normalizeToolCallChips(items: readonly unknown[]): ToolCallChip[] {
  return items
    .map((item, index) => normalizeToolCallChip(item, index))
    .filter((item): item is ToolCallChip => item !== null);
}

export function normalizeToolCallChip(value: unknown, index: number): ToolCallChip | null {
  if (!isRecord(value)) return null;
  const name = typeof value.name === "string" && value.name ? value.name : null;
  if (!name) return null;
  const status =
    value.status === "running" || value.status === "done" || value.status === "error"
      ? value.status
      : "done";
  const timestamp =
    numberFromUnknown(value.timestamp) ??
    numberFromUnknown(value.timestamp_ms) ??
    numberFromUnknown(value.created_at_ms) ??
    Date.now() + index;
  const params = isRecord(value.params) ? value.params : {};
  const id =
    typeof value.id === "string" && value.id
      ? value.id
      : typeof value.toolCallId === "string" && value.toolCallId
        ? value.toolCallId
        : crypto.randomUUID();
  return {
    id,
    kind: "tool_call",
    name,
    params,
    status,
    result: value.result,
    error: typeof value.error === "string" ? value.error : undefined,
    durationMs: numberFromUnknown(value.durationMs),
    timestamp,
    anchorMessageId:
      typeof value.anchorMessageId === "string" ? value.anchorMessageId : null,
    anchorMessageCount: numberFromUnknown(value.anchorMessageCount),
    sequence: numberFromUnknown(value.sequence) ?? index,
    eventClass: typeof value.eventClass === "string" ? value.eventClass : null,
    signature: typeof value.signature === "string" ? value.signature : null,
    toolCallId: typeof value.toolCallId === "string" ? value.toolCallId : null,
    sessionId: typeof value.sessionId === "string" ? value.sessionId : null,
    taskId: typeof value.taskId === "string" ? value.taskId : null,
    turnId: typeof value.turnId === "string" ? value.turnId : null,
    rowSource: typeof value.rowSource === "string" ? value.rowSource : null,
    startedAtMs: numberFromUnknown(value.startedAtMs),
    endedAtMs: numberFromUnknown(value.endedAtMs),
    startEventId: typeof value.startEventId === "string" ? value.startEventId : null,
    endEventId: typeof value.endEventId === "string" ? value.endEventId : null,
  };
}

export function normalizeMessageTimestamp(timestamp: number, index: number) {
  return Number.isFinite(timestamp) && timestamp > 0
    ? timestamp
    : Date.now() + index;
}

export function normalizeChatMessage(value: unknown, index: number): ChatMessage | null {
  if (!isRecord(value)) return null;
  const raw = value;
  const role = raw.role;
  const content =
    typeof raw.content === "string"
      ? raw.content
      : typeof raw.text === "string"
        ? raw.text
        : null;
  if (!isChatMessageRole(role)) return null;
  if (content === null) return null;
  const rawId = raw.id;
  const timestamp =
    numberFromUnknown(raw.timestamp) ??
    numberFromUnknown(raw.timestamp_ms) ??
    numberFromUnknown(raw.created_at_ms) ??
    NaN;
  return {
    id: typeof rawId === "string" && rawId ? rawId : crypto.randomUUID(),
    role,
    content,
    timestamp: normalizeMessageTimestamp(timestamp, index),
    metadata: isRecord(raw.metadata) ? raw.metadata : undefined,
    auxiliarySurface:
      typeof raw.auxiliarySurface === "string"
        ? raw.auxiliarySurface
        : typeof raw.auxiliary_surface === "string"
          ? raw.auxiliary_surface
          : null,
    chatKind:
      isChatKind(raw.chatKind)
        ? raw.chatKind
        : isChatKind(raw.chat_kind)
          ? raw.chat_kind
          : null,
    renderKind:
      isChatRenderKind(raw.renderKind)
        ? raw.renderKind
        : isChatRenderKind(raw.render_kind)
          ? raw.render_kind
          : null,
    xmlKind:
      isChatXmlKind(raw.xmlKind)
        ? raw.xmlKind
        : isChatXmlKind(raw.xml_kind)
          ? raw.xml_kind
          : null,
  };
}

export function isChatMessageRole(role: unknown): role is ChatMessage["role"] {
  return (
    role === "user" ||
    role === "assistant" ||
    role === "system" ||
    role === "tool"
  );
}

function isChatKind(value: unknown): value is NonNullable<ChatMessage["chatKind"]> {
  return (
    value === "worker_chat" ||
    value === "peer_chat" ||
    value === "auxiliary_chat"
  );
}

function isChatRenderKind(
  value: unknown,
): value is NonNullable<ChatMessage["renderKind"]> {
  return (
    value === "user_message" ||
    value === "assistant_message" ||
    value === "tool_request" ||
    value === "tool_response" ||
    value === "tool_summary" ||
    value === "worker_context_copy" ||
    value === "peer_ingress" ||
    value === "peer_thought" ||
    value === "internal_thought" ||
    value === "provider_reasoning" ||
    value === "provider_reasoning_opaque" ||
    value === "notification" ||
    value === "unknown_xml"
  );
}

function isChatXmlKind(value: unknown): value is NonNullable<ChatMessage["xmlKind"]> {
  return (
    value === "introspective_thoughts" ||
    value === "internal_thoughts" ||
    value === "notification" ||
    value === "worker_system_prompt" ||
    value === "worker_scaffolds" ||
    value === "ctx" ||
    value === "none"
  );
}

export function buildChatStream(
  messages: ChatMessageItem[],
  toolCalls: ToolCallChip[],
  auxiliaryBubbles: AuxiliaryChatBubble[] = [],
): ChatStreamRow[] {
  const visibleMessages = messages
    .filter((message) => !isAuxiliaryDebugMessage(message))
    .map((message, index) => ({ message, index }))
    .sort((a, b) => {
      const byTime = compareChatStreamItems(a.message, b.message);
      return byTime !== 0 ? byTime : a.index - b.index;
    })
    .map(({ message }) => message);
  // Lane wake marks ("an auxiliary woke here") are product chrome and always
  // render; the other auxiliary bubbles stay behind the debug flag.
  const visibleAuxiliaryBubbles = showAuxiliaryDebugSurfaces()
    ? auxiliaryBubbles
    : auxiliaryBubbles.filter(isAuxLaneWakeMark);
  const mergeAuxiliaries = (items: ChatStreamItem[]) => {
    if (visibleAuxiliaryBubbles.length === 0) return items;
    return collapseAdjacentAuxiliaryBubbles(
      [...items, ...visibleAuxiliaryBubbles].sort(compareChatStreamItems),
    );
  };

  if (toolCalls.length === 0) return groupToolCalls(mergeAuxiliaries(visibleMessages));

  const buckets = new Map<number, ToolCallChip[]>();
  for (const call of toolCalls) {
    const anchorIndex = resolveToolCallAnchorIndex(call, visibleMessages);
    const list = buckets.get(anchorIndex);
    if (list) list.push(call);
    else buckets.set(anchorIndex, [call]);
  }

  const out: ChatStreamItem[] = [];
  const pushBucket = (index: number) => {
    const list = buckets.get(index);
    if (!list) return;
    out.push(...list.slice().sort(compareToolCalls));
  };

  pushBucket(0);
  visibleMessages.forEach((message, index) => {
    out.push(message);
    pushBucket(index + 1);
  });
  return groupToolCalls(mergeAuxiliaries(out));
}

function showAuxiliaryDebugSurfaces() {
  return (
    typeof window !== "undefined" &&
    window.localStorage.getItem("egregore.showAuxiliaryDebugSurfaces") === "true"
  );
}

function isAuxLaneWakeMark(bubble: AuxiliaryChatBubble): boolean {
  return bubble.id.startsWith("aux-lane-");
}

function isAuxiliaryDebugMessage(message: ChatMessageItem) {
  if (showAuxiliaryDebugSurfaces()) return false;
  return (
    message.chatKind === "auxiliary_chat" ||
    message.renderKind === "peer_ingress" ||
    message.renderKind === "peer_thought" ||
    message.xmlKind === "introspective_thoughts"
  );
}

export function collapseAdjacentAuxiliaryBubbles(
  items: ChatStreamItem[],
): ChatStreamItem[] {
  const out: ChatStreamItem[] = [];
  let pending: AuxiliaryChatBubble[] = [];

  const flush = () => {
    if (pending.length === 0) return;
    if (pending.length === 1) {
      out.push(pending[0]!);
      pending = [];
      return;
    }
    out.push(collapsedAuxiliaryBubble(pending));
    pending = [];
  };

  for (const item of items) {
    if (isCollapsibleAuxiliaryBubble(item)) {
      const previous = pending[pending.length - 1];
      if (!previous || auxiliaryCollapseKey(previous) === auxiliaryCollapseKey(item)) {
        pending.push(item);
        continue;
      }
    }
    flush();
    if (isCollapsibleAuxiliaryBubble(item)) pending.push(item);
    else out.push(item);
  }
  flush();
  return out;
}

export function groupToolCalls(stream: ChatStreamItem[]): ChatStreamRow[] {
  const out: ChatStreamRow[] = [];
  let group: ToolCallChip[] = [];

  const flush = () => {
    if (group.length === 0) return;
    out.push({
      id: toolCallGroupId(group),
      kind: "tool_call_group",
      calls: group,
    });
    group = [];
  };

  for (const item of stream) {
    if (item.kind === "tool_call") {
      group = appendDedupedToolCall(group, item);
    } else {
      flush();
      out.push(item);
    }
  }
  flush();
  return out;
}

function appendDedupedToolCall(
  group: ToolCallChip[],
  item: ToolCallChip,
): ToolCallChip[] {
  const key = toolCallRenderKey(item);
  const existingIndex = group.findIndex((call) => toolCallRenderKey(call) === key);
  if (existingIndex < 0) return [...group, item];
  const next = group.slice();
  next[existingIndex] = preferRenderableToolCall(next[existingIndex]!, item);
  return next;
}

function preferRenderableToolCall(
  current: ToolCallChip,
  candidate: ToolCallChip,
): ToolCallChip {
  const currentRank = toolCallStatusRank(current);
  const candidateRank = toolCallStatusRank(candidate);
  if (candidateRank > currentRank) {
    return {
      ...candidate,
      params: hasRecordEntries(candidate.params) ? candidate.params : current.params,
    };
  }
  if (candidateRank < currentRank) return current;
  if (candidate.result != null || candidate.error) return candidate;
  return current;
}

function toolCallStatusRank(call: ToolCallChip): number {
  if (call.status === "error") return 3;
  if (call.status === "done") return 2;
  return 1;
}

function toolCallGroupId(group: ToolCallChip[]): string {
  const first = group[0];
  if (!first) return "tool-group:empty";
  const anchor = first.anchorMessageId
    ? `message:${first.anchorMessageId}`
    : first.anchorMessageCount != null
      ? `count:${first.anchorMessageCount}`
      : "unanchored";
  const turn = first.turnId ?? first.taskId ?? first.sessionId ?? "session";
  return `tool-group:${turn}:${anchor}:${toolCallRenderKey(first)}`;
}

export function toolCallRenderKey(call: ToolCallChip): string {
  if (call.toolCallId) return `tool-call-id:${call.toolCallId}`;
  if (call.signature) return `signature:${call.signature}`;
  if (call.sequence != null && call.taskId) {
    return `task-sequence:${call.taskId}:${call.sequence}`;
  }
  if (call.startEventId) return `start-event:${call.startEventId}`;
  return `shape:${call.name}:${stableParamsKey(call.params)}`;
}

function stableParamsKey(params: Record<string, unknown>): string {
  try {
    return JSON.stringify(params, Object.keys(params).sort());
  } catch {
    return String(params);
  }
}

function hasRecordEntries(value: Record<string, unknown> | undefined): boolean {
  return value != null && Object.keys(value).length > 0;
}

export function isCollapsibleAuxiliaryBubble(
  item: ChatStreamItem | ChatStreamRow,
): item is AuxiliaryChatBubble {
  return (
    item.kind === "auxiliary" &&
    (item.status === "done" || item.status === "skipped")
  );
}

export function auxiliaryCollapseKey(item: AuxiliaryChatBubble): string {
  return `${item.auxKind || "auxiliary"}\u0000${item.name || "Auxiliary"}`;
}

export function collapsedAuxiliaryBubble(
  bubbles: AuxiliaryChatBubble[],
): AuxiliaryChatBubble {
  const sorted = bubbles.slice().sort((a, b) => a.timestamp - b.timestamp);
  const first = sorted[0]!;
  const last = sorted[sorted.length - 1]!;
  const statuses = new Set(sorted.map((item) => item.status));
  const count = sorted.reduce(
    (total, item) => total + (item.collapsedCount ?? 1),
    0,
  );
  return {
    ...last,
    id: `aux-group-${first.auxKind}-${first.timestamp}-${last.timestamp}-${count}`,
    status: statuses.has("skipped") && !statuses.has("done") ? "skipped" : "done",
    summary:
      count === 1
        ? last.summary
        : `${last.name} watched this turn ${count.toLocaleString()} times.`,
    detail: last.detail ?? first.detail,
    timestamp: first.timestamp,
    eventCount: sorted.reduce(
      (total, item) => total + (item.eventCount ?? 0),
      0,
    ),
    collapsedCount: count,
  };
}

export function compareChatStreamItems(a: ChatStreamItem, b: ChatStreamItem): number {
  const byTime = chatStreamTimestamp(a) - chatStreamTimestamp(b);
  if (byTime !== 0) return byTime;
  return chatStreamKindOrder(a) - chatStreamKindOrder(b);
}

export function chatStreamTimestamp(item: ChatStreamItem): number {
  return Number.isFinite(item.timestamp) ? item.timestamp : 0;
}

export function chatStreamKindOrder(item: ChatStreamItem): number {
  if (item.kind === "message") return item.role === "user" ? 0 : 2;
  if (item.kind === "auxiliary") return 3;
  return 1;
}

export function isToolCallGroup(item: ChatStreamRow): item is ToolCallGroup {
  return item.kind === "tool_call_group";
}

export function resolveToolCallAnchorIndex(
  call: ToolCallChip,
  messages: ChatMessageItem[],
) {
  if (messages.length === 0) return 0;

  if (call.anchorMessageId) {
    const messageIndex = messages.findIndex(
      (message) => message.id === call.anchorMessageId,
    );
    if (messageIndex >= 0) return messageIndex + 1;
  }

  if (
    typeof call.anchorMessageCount === "number" &&
    Number.isFinite(call.anchorMessageCount)
  ) {
    return clamp(Math.trunc(call.anchorMessageCount), 0, messages.length);
  }

  if (Number.isFinite(call.timestamp)) {
    const timestampIndex = messages.findIndex(
      (message) => message.timestamp > call.timestamp,
    );
    if (timestampIndex < 0) return messages.length;
    // Old cached tool rows predate turn anchors. If restored messages
    // all receive fresh timestamps, every old tool row appears "before"
    // the transcript. Keep them under the first user turn instead of
    // floating at the top.
    if (timestampIndex === 0 && messages[0]?.role === "user") return 1;
    return timestampIndex;
  }

  return messages[0]?.role === "user" ? 1 : 0;
}

export function compareToolCalls(a: ToolCallChip, b: ToolCallChip) {
  const byTime = a.timestamp - b.timestamp;
  if (byTime !== 0) return byTime;
  const aSequence = typeof a.sequence === "number" ? a.sequence : null;
  const bSequence = typeof b.sequence === "number" ? b.sequence : null;
  if (aSequence != null && bSequence != null && aSequence !== bSequence) {
    return aSequence - bSequence;
  }
  return a.id.localeCompare(b.id);
}

export function clamp(value: number, min: number, max: number) {
  return Math.max(min, Math.min(max, value));
}
