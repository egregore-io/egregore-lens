import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  applyProfile,
  clearCurrentSession,
  continueSession as continueSessionIpc,
  getContext,
  getAuxiliaryBranchTranscript,
  getPactStream,
  getActiveProfile,
  initAgent,
  injectMessage,
  listSessionEvents,
  invokeScaffold as invokeScaffoldIpc,
  listRewindSnapshots,
  listProfiles,
  listSessions,
  loadSession,
  newSession,
  onSnapshot,
  onOverseerEvent,
  onSessionEvent,
  onToken,
  onToolEvent,
  onTurnComplete,
  reserveBranchSession,
  resolveRewindTargetForMessage,
  saveCurrentProfileBundle,
  sendMessage,
  stopSend,
  updateAgentSettings,
  rewindSession as rewindSessionIpc,
  type ActiveProfileResult,
  type InitResult,
  type ProfileMeta,
  type RewindSessionOptions,
  type RewindSnapshotMeta,
  type SendMode,
  type SessionMeta,
  setSessionProject,
} from "@/lib/ipc";
import type { SessionEvent, SessionUiState } from "@/lib/sessionEvents";
import {
  chatRowsToState,
  type ChatUiRow,
} from "@/features/chat/rendering/chatRowCache";
import {
  displayShapeBrokerEnabled,
  loadCommittedShape,
} from "./displayShapeBroker";
import type { CommittedDisplayShape } from "./displayShapeTypes";
import { useSubscribe } from "@/lib/useSubscribe";
import {
  hasFileManagerOpenPath,
  normalizeFileManagerPath,
} from "@/lib/fileManagerContextPaths";
import {
  appendTurnCompleteMessage,
  buildChatStream,
  chatMessageFromEventPayload,
  chatMessagesRenderEqual,
  compareToolCalls,
  normalizeChatMessages,
  normalizeToolCallChips,
  pendingMessageToChatMessage,
  pendingUserMessageId,
  pruneResolvedOptimisticMessages,
  reconcileChatMessages,
  upsertChatMessage,
} from "./workspaceChat";
import {
  auxiliaryBubbleFromOverseerEvent,
  overseerStatusFromEvent,
  upsertAuxiliaryBubble,
} from "./workspaceOverseer";
import {
  activeProfileFromInit,
  effortRequiresReasoningModel,
  ensureActiveProfileMeta,
  ensureProvider,
  forgetRememberedActiveSessionId,
  nearestSnapshotForMessageOrdinal,
  normalizeReasoningEffort,
  readonlyBranchViewFromSession,
  rememberActiveSessionId,
  removeLocalSessionCaches,
  runtimeEventMatchesActiveSession,
  runtimeTokenEventKey,
  sessionTerminalIsAssistant,
} from "./workspaceSession";
import {
  addPathToSet,
  isScaffoldOperationFailure,
  persistSnapshotCache,
  removePathFromSet,
  snapshotWithInternalNotesToolProjection,
  snapshotFileManagerPaths,
  snapshotHasFileManagerPath,
  snapshotWithScaffolds,
} from "./workspaceScaffolds";
import {
  enrichRunningShellToolCallsFromSnapshot,
  finalizeRunningToolCalls,
  forgetToolCallAnchor,
  mergeToolEvent,
  normalizeProjectedToolCall,
  pruneShadowToolCalls,
  rememberToolCallAnchor,
  resolveToolEventAnchor,
  hydrateToolCallsFromSessionEvents,
  toolEventFromSessionEvent,
  upsertProjectedToolCall,
} from "./workspaceTools";
import { traceToolEvent, traceWorkspace } from "./workspaceTrace";
import type {
  ChatHydrationStatus,
  ChatMessageItem,
  ChatProjectionMode,
  HiddenToolStart,
  OptimisticUserMessage,
  OverseerRuntimeStatus,
  PendingMessage,
  ReadonlyBranchView,
  ToolCallAnchor,
  WorkspaceContextValue,
} from "./workspaceTypes";
import type { ReasoningEffort } from "./workspaceTypes";
import type {
  AuxiliaryChatBubble,
  ChatMessage,
  ChatStreamRow,
  ContextSnapshot,
  LensProjectionWindow,
  ScaffoldPanelData,
  ToolCallChip,
} from "@/lib/types";

export type { PendingMessage, ReasoningEffort } from "./workspaceTypes";

// IPC isolation boundary. Only this file imports from lib/ipc — every
// downstream surface and scaffold reads workspace state through hooks here.

const STALE_TURN_IDLE_MS = 10_000;
const STALE_TURN_POLL_MS = 5_000;
const STALE_TURN_CONFIRMATIONS = 2;
const CHAT_SURFACE = "chat";


function normalizeSendMode(value: unknown): SendMode {
  return value === "stream" || value === "astream" ? "stream" : "call";
}

function initialWritableSession(sessions: SessionMeta[]): SessionMeta | undefined {
  return (
    sessions.find((session) => session.is_current && session.branch_kind !== "auxiliary") ??
    sessions.find((session) => session.is_current) ??
    sessions.find((session) => session.branch_kind !== "auxiliary") ??
    sessions[0]
  );
}





function isRecordValue(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function numberValue(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

function chatRowsFromPactStream(
  sessionId: string,
  stream: LensProjectionWindow,
): ChatUiRow[] {
  const rows: ChatUiRow[] = [];
  (stream.rows ?? []).forEach((raw, index) => {
    if (!isRecordValue(raw)) return;
    const rowId = typeof raw.row_id === "string" ? raw.row_id : null;
    const kind = raw.kind === "message" || raw.kind === "tool_call" ? raw.kind : null;
    const payload = isRecordValue(raw.payload) ? raw.payload : null;
    if (!rowId || !kind || !payload) return;
    const seq =
      typeof raw.seq === "number" && Number.isFinite(raw.seq)
        ? raw.seq
        : index + 1;
    const createdAt =
      typeof raw.created_at_ms === "number" && Number.isFinite(raw.created_at_ms)
        ? raw.created_at_ms
        : Date.now();
    rows.push({
      key: `${sessionId}:${rowId}`,
      row_id: rowId,
      session_id:
        typeof raw.session_id === "string" && raw.session_id
          ? raw.session_id
          : sessionId,
      surface: CHAT_SURFACE,
      seq,
      kind,
      payload: payload as ChatUiRow["payload"],
      created_at_ms: createdAt,
      updated_at_ms:
        typeof raw.updated_at_ms === "number" && Number.isFinite(raw.updated_at_ms)
          ? raw.updated_at_ms
          : createdAt,
    });
  });
  return rows.sort((a, b) => a.seq - b.seq);
}

async function loadPactStreamChatRows(
  sessionId: string,
  mode: "activity_surface" | "live_surface" | "current_surface",
): Promise<{
  rows: ChatUiRow[];
  streamWindow: LensProjectionWindow;
}> {
  const streamWindow = await getPactStream(sessionId, {
    mode,
    direction: "before",
    limit: 500,
  });
  return {
    rows: chatRowsFromPactStream(sessionId, streamWindow),
    streamWindow,
  };
}

async function loadSessionEventChatMessages(
  sessionId: string,
): Promise<ChatMessage[]> {
  const events: SessionEvent[] = [];
  const pageSize = 500;
  let afterSeq = 0;
  for (let guard = 0; guard < 40; guard += 1) {
    const page = await listSessionEvents(sessionId, {
      after_seq: afterSeq,
      limit: pageSize,
    });
    const pageEvents = page.events ?? [];
    if (pageEvents.length === 0) break;
    events.push(...pageEvents);
    const lastSeq = pageEvents[pageEvents.length - 1]?.seq;
    if (typeof lastSeq !== "number" || lastSeq <= afterSeq) break;
    afterSeq = lastSeq;
    if (pageEvents.length < pageSize) break;
  }
  return events
    .filter((event) => event.kind === "user_message" || event.kind === "assistant_message")
    .map((event) => chatMessageFromEventPayload(event.payload))
    .filter((message): message is ChatMessage => message !== null);
}

// Broker-backed committed rows: join the SQLite display skeleton (order + kind
// + node id) with PACT content hydrated for the window, producing the same
// ChatUiRow[] shape the pact-stream path yields. This is the broker render
// path (plan Phase 3) — content still comes from PACT, never from SQLite.
function chatRowsFromBrokerShape(
  sessionId: string,
  shape: CommittedDisplayShape,
): ChatUiRow[] {
  const rows: ChatUiRow[] = [];
  shape.rows.forEach((shapeRow, index) => {
    const nodeId = shapeRow.pact_node_id;
    if (!nodeId) return;
    const content = shape.contentsByNodeId[nodeId];
    if (!isRecordValue(content)) return;
    const seq = index + 1;
    const timestamp =
      typeof content.timestamp === "number" && Number.isFinite(content.timestamp)
        ? content.timestamp
        : Date.now();
    const base = {
      key: `${sessionId}:${shapeRow.row_id}`,
      row_id: shapeRow.row_id,
      session_id: sessionId,
      surface: CHAT_SURFACE,
      seq,
      created_at_ms: timestamp,
      updated_at_ms: timestamp,
    } as const;

    if (content.type === "tool_call") {
      const toolCallId = stringValue(content.toolCallId) ??
        stringValue(content.tool_call_id) ??
        stringValue(content.id) ??
        nodeId;
      const toolCall: ToolCallChip = {
        id: toolCallId,
        kind: "tool_call",
        name: stringValue(content.name) ?? "tool",
        params: isRecordValue(content.params) ? content.params : {},
        status:
          content.status === "running" ||
          content.status === "done" ||
          content.status === "error"
            ? content.status
            : "done",
        result: content.result,
        error: typeof content.error === "string" ? content.error : undefined,
        durationMs: numberValue(content.durationMs),
        timestamp,
        anchorMessageId: stringValue(content.anchorMessageId),
        anchorMessageCount: numberValue(content.anchorMessageCount),
        sequence: numberValue(content.sequence) ?? seq,
        eventClass: stringValue(content.eventClass),
        signature: stringValue(content.signature),
        toolCallId,
        sessionId,
        taskId: stringValue(content.taskId),
        turnId: stringValue(content.turnId),
        rowSource: stringValue(content.rowSource) ?? "display_shape_broker",
        startedAtMs: numberValue(content.startedAtMs),
        endedAtMs: numberValue(content.endedAtMs),
        startEventId: stringValue(content.startEventId),
        endEventId: stringValue(content.endEventId),
      };
      rows.push({
        ...base,
        kind: "tool_call",
        payload: { tool_call: toolCall },
      });
      return;
    }

    rows.push({
      ...base,
      kind: "message",
      payload: {
        message: {
          id: nodeId,
          role: (typeof content.role === "string"
            ? content.role
            : "assistant") as ChatMessage["role"],
          content: typeof content.content === "string" ? content.content : "",
          timestamp,
          metadata: isRecordValue(content.metadata) ? content.metadata : undefined,
          auxiliarySurface:
            typeof content.auxiliarySurface === "string"
              ? content.auxiliarySurface
              : null,
          chatKind: (content.chatKind ?? null) as ChatMessage["chatKind"],
          renderKind: (content.renderKind ?? null) as ChatMessage["renderKind"],
          xmlKind: (content.xmlKind ?? null) as ChatMessage["xmlKind"],
        },
      },
    });
  });
  return rows;
}

const WorkspaceContext = createContext<WorkspaceContextValue | null>(null);

function escapeXmlText(value: string) {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function internalThoughtXml(value: string) {
  return `<internal_thoughts>\n${escapeXmlText(value.trim())}\n</internal_thoughts>`;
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

type LiveResponseSegmentInput = {
  text: string;
  role?: "assistant" | "user";
  channel: "content" | "reasoning" | "internal_thought";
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

function liveResponseStreamRefs(input: LiveResponseSegmentInput): string[] {
  return [
    input.displayRef,
    input.pendingRef,
    input.segmentId,
    input.responseId && `${input.responseId}:${input.channel}`,
  ].filter((value): value is string => typeof value === "string" && value.length > 0);
}

function buildLiveResponseSegmentMessage(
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

function showAuxiliaryDebugSurfaces() {
  return (
    typeof window !== "undefined" &&
    window.localStorage.getItem("egregore.showAuxiliaryDebugSurfaces") === "true"
  );
}

function withoutLiveResponseSegments(messages: ChatMessage[]) {
  return messages.filter((message) => !isLiveResponseSegmentMessage(message));
}

function normalizeLiveChannel(value: unknown): "content" | "reasoning" | "internal_thought" {
  if (value === "reasoning") return "reasoning";
  if (value === "internal_thought") return "internal_thought";
  return "content";
}

function isInternalThoughtChannel(value: unknown) {
  return value === "internal_thought";
}

function isProviderReasoningChannel(value: unknown) {
  return value === "reasoning";
}

function isOpaqueReasoningVisibility(value: unknown) {
  return String(value || "").toLowerCase() === "opaque";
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

function isLiveSegmentCoveredByCommittedMessage(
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
    return (
      messageText === segmentText ||
      messageText.includes(segmentText)
    );
  });
}

function mergeLiveResponseSegments(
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

function dedupeChatMessages(messages: ChatMessage[]): ChatMessage[] {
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

function mergeHydratedToolCalls(
  projected: ToolCallChip[],
  eventBacked: ToolCallChip[],
): ToolCallChip[] {
  if (eventBacked.length === 0) return projected;
  if (projected.length === 0) return eventBacked.slice().sort(compareToolCalls);
  const next = new Map<string, ToolCallChip>();
  for (const call of eventBacked) {
    next.set(call.toolCallId ?? call.signature ?? call.id, call);
  }
  for (const call of projected) {
    const key = call.toolCallId ?? call.signature ?? call.id;
    const existing = next.get(key);
    next.set(
      key,
      existing
        ? {
            ...existing,
            ...call,
            anchorMessageId: call.anchorMessageId ?? existing.anchorMessageId,
            anchorMessageCount: call.anchorMessageCount ?? existing.anchorMessageCount,
            result: call.result ?? existing.result,
            error: call.error ?? existing.error,
            durationMs: call.durationMs ?? existing.durationMs,
            endedAtMs: call.endedAtMs ?? existing.endedAtMs,
          }
        : call,
    );
  }
  return [...next.values()].sort(compareToolCalls);
}

function pruneCoveredLiveResponseSegments(
  liveSegments: Map<string, ChatMessage>,
  committed: ChatMessage[],
) {
  for (const [id, segment] of liveSegments) {
    if (isLiveSegmentCoveredByCommittedMessage(segment, committed)) {
      liveSegments.delete(id);
    }
  }
}

export function WorkspaceProvider({ children }: { children: ReactNode }) {
  const [snapshot, setSnapshot] = useState<ContextSnapshot | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [inFlight, setInFlight] = useState(false);
  const [bootError, setBootError] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  const [activeProfile, setActiveProfile] =
    useState<ActiveProfileResult | null>(null);
  const [profiles, setProfiles] = useState<ProfileMeta[]>([]);
  const [apiMode, setApiMode] = useState<SendMode>("call");
  const [chatProjectionMode, setChatProjectionMode] =
    useState<ChatProjectionMode>("activity_surface");
  const reasoningEffort = normalizeReasoningEffort(
    activeProfile?.bundle.agent_settings?.reasoning_effort,
  );
  const [streaming, setStreaming] = useState("");
  const [streamingReasoning, setStreamingReasoning] = useState("");
  const [streamingOpaqueReasoning, setStreamingOpaqueReasoning] = useState(false);
  const [streamingThought, setStreamingThought] = useState("");
  const [pending, setPending] = useState<PendingMessage[]>([]);
  const [optimisticUserMessages, setOptimisticUserMessages] = useState<
    OptimisticUserMessage[]
  >([]);
  const [queuedAgentContextPaths, setQueuedAgentContextPaths] = useState(
    () => new Set<string>(),
  );
  const [
    queuedAgentContextRemovalPaths,
    setQueuedAgentContextRemovalPaths,
  ] = useState(() => new Set<string>());
  const [toolCalls, setToolCalls] = useState<ToolCallChip[]>([]);
  const [chatHydrationStatus, setChatHydrationStatus] =
    useState<ChatHydrationStatus>("idle");
  const [chatViewport, setChatViewport] = useState<Record<string, unknown> | null>(
    null,
  );
  const [overseerStatus, setOverseerStatus] =
    useState<OverseerRuntimeStatus | null>(null);
  const [readonlyBranchView, setReadonlyBranchView] =
    useState<ReadonlyBranchView | null>(null);
  const [auxiliaryBubbles, setAuxiliaryBubbles] = useState<
    AuxiliaryChatBubble[]
  >([]);
  const [sessionUiState, setSessionUiState] = useState<SessionUiState | null>(
    null,
  );
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [activeSessionMeta, setActiveSessionMeta] =
    useState<SessionMeta | null>(null);
  const sessionIdRef = useRef<string | null>(null);
  const activeSessionMetaRef = useRef<SessionMeta | null>(null);
  const activeProfileRef = useRef<ActiveProfileResult | null>(null);
  const draftProfileSyncRef = useRef<Promise<ActiveProfileResult | null> | null>(
    null,
  );
  const pendingDraftProjectIdRef = useRef<string | null>(null);
  const readonlyBranchViewRef = useRef<ReadonlyBranchView | null>(null);
  const taskIdRef = useRef<string | null>(null);
  const inFlightRef = useRef(inFlight);
  const apiModeRef = useRef(apiMode);
  const chatProjectionModeRef = useRef<ChatProjectionMode>(chatProjectionMode);
  const activeTurnModeRef = useRef<SendMode>("call");
  const messagesRef = useRef(messages);
  const pendingRef = useRef(pending);
  const snapshotRef = useRef(snapshot);
  const toolCallsRef = useRef(toolCalls);
  const seenTokenEventKeysRef = useRef(new Set<string>());
  const acceptActiveTurnEventsRef = useRef(false);
  const navigationEpochRef = useRef(0);
  const navigationClientIdRef = useRef(
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(16).slice(2)}`,
  );
  const toolCallAnchorsRef = useRef(new Map<string, ToolCallAnchor>());
  const hiddenToolStartsRef = useRef(new Map<string, HiddenToolStart>());
  const coldSessionIdsRef = useRef(new Set<string>());
  const lastTurnActivityAtRef = useRef(Date.now());
  const staleTurnNotRunningCountRef = useRef(0);
  const optimisticUserMessagesRef = useRef(optimisticUserMessages);
  const queuedAgentContextPathsRef = useRef(queuedAgentContextPaths);
  const queuedAgentContextRemovalPathsRef = useRef(
    queuedAgentContextRemovalPaths,
  );
  // The agent is mounted lazily — apply_profile only stamps the active
  // profile id; the actual LensAgent is bound on first init_agent call.
  // This ref tracks whether we've issued that call yet so dispatch can
  // do it on demand. init_agent is idempotent so this is just a fast
  // path to skip the round-trip on subsequent sends.
  const mountedRef = useRef(false);
  const hydrationPromiseRef = useRef<{
    sessionId: string;
    epoch: number | undefined;
    promise: Promise<InitResult>;
  } | null>(null);
  const pendingBranchesRef = useRef(new Map<string, Promise<void>>());
  const backgroundHydrationTimerRef = useRef<number | null>(null);
  const partialChatHydrationSessionRef = useRef<string | null>(null);
  const activeTurnOutputStartedRef = useRef(false);
  const streamingBufferRef = useRef("");
  const streamingTextRef = useRef("");
  const streamingFrameRef = useRef<number | null>(null);
  const streamingReasoningBufferRef = useRef("");
  const streamingReasoningFrameRef = useRef<number | null>(null);
  const streamingReasoningStartedAtRef = useRef<number | null>(null);
  const streamingOpaqueReasoningStartedAtRef = useRef<number | null>(null);
  const streamingThoughtBufferRef = useRef("");
  const streamingThoughtFrameRef = useRef<number | null>(null);
  const streamingThoughtStartedAtRef = useRef<number | null>(null);
  const sessionEventDeltasActiveRef = useRef(false);
  const sessionDeltaEchoesRef = useRef<Array<{ delta: string; channel: string | null }>>([]);
  const liveResponseSegmentsRef = useRef(new Map<string, ChatMessage>());
  const pendingLiveResponseSegmentsRef = useRef<LiveResponseSegmentInput[]>([]);
  const liveResponseSegmentFlushTimerRef = useRef<number | null>(null);
  const liveResponseSegmentEpochRef = useRef(0);
  const liveResponseSegmentHasTextRef = useRef(false);
  const projectionRefreshSeqRef = useRef(0);
  const scaffoldSnapshotRefreshTimerRef = useRef<number | null>(null);

  const currentTranscriptEndsWithAssistant = useCallback(() => {
    const combined = [
      ...messagesRef.current,
      ...optimisticUserMessagesRef.current,
    ].sort((a, b) => a.timestamp - b.timestamp);
    return combined[combined.length - 1]?.role === "assistant";
  }, []);

  const backendSaysSessionEndedWithAssistant = useCallback(
    (session?: SessionMeta | null) => {
      return sessionTerminalIsAssistant(session ?? activeSessionMetaRef.current);
    },
    [],
  );

  const clearBackgroundHydrationTimer = useCallback(() => {
    if (backgroundHydrationTimerRef.current === null) return;
    window.clearTimeout(backgroundHydrationTimerRef.current);
    backgroundHydrationTimerRef.current = null;
  }, []);

  useEffect(() => clearBackgroundHydrationTimer, [clearBackgroundHydrationTimer]);

  useEffect(() => {
    return () => {
      if (scaffoldSnapshotRefreshTimerRef.current !== null) {
        window.clearTimeout(scaffoldSnapshotRefreshTimerRef.current);
        scaffoldSnapshotRefreshTimerRef.current = null;
      }
      if (liveResponseSegmentFlushTimerRef.current !== null) {
        window.clearTimeout(liveResponseSegmentFlushTimerRef.current);
        liveResponseSegmentFlushTimerRef.current = null;
      }
    };
  }, []);

  const flushStreamingBuffer = useCallback(() => {
    streamingFrameRef.current = null;
    const buffered = streamingBufferRef.current;
    if (!buffered) return;
    streamingBufferRef.current = "";
    setStreaming(streamingTextRef.current);
  }, []);

  const appendStreamingDelta = useCallback(
    (delta: string) => {
      if (!delta) return;
      streamingTextRef.current += delta;
      streamingBufferRef.current += delta;
      // BUFFER=0 (test): flush immediately instead of coalescing on rAF.
      flushStreamingBuffer();
    },
    [flushStreamingBuffer],
  );

  const updateToolCalls = useCallback(
    (
      nextOrUpdater:
        | ToolCallChip[]
        | ((previous: ToolCallChip[]) => ToolCallChip[]),
    ) => {
      setToolCalls((previous) => {
        const next =
          typeof nextOrUpdater === "function"
            ? nextOrUpdater(previous)
            : nextOrUpdater;
        toolCallsRef.current = next;
        return next;
      });
    },
    [],
  );

  const flushStreamingReasoningBuffer = useCallback(() => {
    streamingReasoningFrameRef.current = null;
    const buffered = streamingReasoningBufferRef.current;
    if (!buffered) return;
    streamingReasoningBufferRef.current = "";
    setStreamingReasoning((current) => current + buffered);
  }, []);

  const appendStreamingReasoningDelta = useCallback(
    (delta: string) => {
      if (!delta) return;
      if (streamingReasoningStartedAtRef.current === null) {
        streamingReasoningStartedAtRef.current = Date.now();
      }
      streamingReasoningBufferRef.current += delta;
      // BUFFER=0 (test): flush immediately instead of coalescing on rAF.
      flushStreamingReasoningBuffer();
    },
    [flushStreamingReasoningBuffer],
  );

  const markStreamingOpaqueReasoning = useCallback(() => {
    if (streamingOpaqueReasoningStartedAtRef.current === null) {
      streamingOpaqueReasoningStartedAtRef.current = Date.now();
    }
    setStreamingOpaqueReasoning(true);
  }, []);

  const flushStreamingThoughtBuffer = useCallback(() => {
    streamingThoughtFrameRef.current = null;
    const buffered = streamingThoughtBufferRef.current;
    if (!buffered) return;
    streamingThoughtBufferRef.current = "";
    setStreamingThought((current) => current + buffered);
  }, []);

  const appendStreamingThoughtDelta = useCallback(
    (delta: string) => {
      if (!delta) return;
      if (streamingThoughtStartedAtRef.current === null) {
        streamingThoughtStartedAtRef.current = Date.now();
      }
      streamingThoughtBufferRef.current += delta;
      // BUFFER=0 (test): flush immediately instead of coalescing on rAF.
      flushStreamingThoughtBuffer();
    },
    [flushStreamingThoughtBuffer],
  );

  const clearStreaming = useCallback(() => {
    streamingBufferRef.current = "";
    streamingTextRef.current = "";
    streamingReasoningBufferRef.current = "";
    streamingThoughtBufferRef.current = "";
    sessionEventDeltasActiveRef.current = false;
    sessionDeltaEchoesRef.current = [];
    pendingLiveResponseSegmentsRef.current = [];
    if (liveResponseSegmentFlushTimerRef.current !== null) {
      window.clearTimeout(liveResponseSegmentFlushTimerRef.current);
      liveResponseSegmentFlushTimerRef.current = null;
    }
    if (streamingFrameRef.current != null) {
      window.cancelAnimationFrame(streamingFrameRef.current);
      streamingFrameRef.current = null;
    }
    if (streamingReasoningFrameRef.current != null) {
      window.cancelAnimationFrame(streamingReasoningFrameRef.current);
      streamingReasoningFrameRef.current = null;
    }
    if (streamingThoughtFrameRef.current != null) {
      window.cancelAnimationFrame(streamingThoughtFrameRef.current);
      streamingThoughtFrameRef.current = null;
    }
    setStreaming("");
    setStreamingReasoning("");
    setStreamingOpaqueReasoning(false);
    streamingReasoningStartedAtRef.current = null;
    streamingOpaqueReasoningStartedAtRef.current = null;
    setStreamingThought("");
    streamingThoughtStartedAtRef.current = null;
  }, []);

  useEffect(() => {
    return () => {
      if (streamingFrameRef.current != null) {
        window.cancelAnimationFrame(streamingFrameRef.current);
        streamingFrameRef.current = null;
      }
      if (streamingReasoningFrameRef.current != null) {
        window.cancelAnimationFrame(streamingReasoningFrameRef.current);
        streamingReasoningFrameRef.current = null;
      }
      if (streamingThoughtFrameRef.current != null) {
        window.cancelAnimationFrame(streamingThoughtFrameRef.current);
        streamingThoughtFrameRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    sessionIdRef.current = sessionId;
  }, [sessionId]);

  useEffect(() => {
    activeProfileRef.current = activeProfile;
  }, [activeProfile]);

  useEffect(() => {
    activeSessionMetaRef.current = activeSessionMeta;
    const view = readonlyBranchViewFromSession(activeSessionMeta);
    readonlyBranchViewRef.current = view;
    setReadonlyBranchView(view);
  }, [activeSessionMeta]);

  useEffect(() => {
    inFlightRef.current = inFlight;
    if (!inFlight) staleTurnNotRunningCountRef.current = 0;
  }, [inFlight]);

  useEffect(() => {
    apiModeRef.current = apiMode;
  }, [apiMode]);

  useEffect(() => {
    chatProjectionModeRef.current = chatProjectionMode;
  }, [chatProjectionMode]);

  useEffect(() => {
    messagesRef.current = messages;
    setOptimisticUserMessages((prev) =>
      pruneResolvedOptimisticMessages(messages, prev),
    );
  }, [messages]);

  useEffect(() => {
    pendingRef.current = pending;
  }, [pending]);

  useEffect(() => {
    snapshotRef.current = snapshot;
    if (!snapshot) return;

    const openPaths = snapshotFileManagerPaths(snapshot);
    let queuedAdds = queuedAgentContextPathsRef.current;
    for (const path of queuedAdds) {
      if (hasFileManagerOpenPath(openPaths, path)) {
        queuedAdds = removePathFromSet(queuedAdds, path);
      }
    }
    if (queuedAdds !== queuedAgentContextPathsRef.current) {
      queuedAgentContextPathsRef.current = queuedAdds;
      setQueuedAgentContextPaths(queuedAdds);
    }

    let queuedRemovals = queuedAgentContextRemovalPathsRef.current;
    for (const path of queuedRemovals) {
      if (!hasFileManagerOpenPath(openPaths, path)) {
        queuedRemovals = removePathFromSet(queuedRemovals, path);
      }
    }
    if (queuedRemovals !== queuedAgentContextRemovalPathsRef.current) {
      queuedAgentContextRemovalPathsRef.current = queuedRemovals;
      setQueuedAgentContextRemovalPaths(queuedRemovals);
    }
  }, [snapshot]);

  useEffect(() => {
    toolCallsRef.current = toolCalls;
  }, [toolCalls]);

  useEffect(() => {
    optimisticUserMessagesRef.current = optimisticUserMessages;
  }, [optimisticUserMessages]);

  useEffect(() => {
    queuedAgentContextPathsRef.current = queuedAgentContextPaths;
  }, [queuedAgentContextPaths]);

  useEffect(() => {
    queuedAgentContextRemovalPathsRef.current =
      queuedAgentContextRemovalPaths;
  }, [queuedAgentContextRemovalPaths]);

  const setReconciledMessages = useCallback(
    (
      nextMessages: ChatMessage[] | null | undefined,
      options: { preserveExistingOnEmpty?: boolean } = {},
    ) => {
      if (!nextMessages) return;
      const normalizedMessages = normalizeChatMessages(nextMessages);
      if (
        options.preserveExistingOnEmpty &&
        normalizedMessages.length === 0 &&
        messagesRef.current.length > 0
      ) {
        traceWorkspace("messages:preserve-visible-empty-hydrate", {
          sessionId: sessionIdRef.current,
          currentMessages: messagesRef.current.length,
        });
        return;
      }
      setMessages((prev) => {
        const committedMessages = withoutLiveResponseSegments(normalizedMessages);
        pruneCoveredLiveResponseSegments(
          liveResponseSegmentsRef.current,
          committedMessages,
        );
        const withLiveSegments = liveResponseSegmentsRef.current.size > 0
          ? mergeLiveResponseSegments(
              committedMessages,
              liveResponseSegmentsRef.current.values(),
            )
          : committedMessages;
        const reconciled = reconcileChatMessages(
          withLiveSegments,
          prev,
          optimisticUserMessagesRef.current,
        );
        messagesRef.current = reconciled;
        return chatMessagesRenderEqual(prev, reconciled) ? prev : reconciled;
      });
    },
    [],
  );

  const flushLiveResponseSegments = useCallback(() => {
    liveResponseSegmentFlushTimerRef.current = null;
    if (pendingLiveResponseSegmentsRef.current.length === 0) return;
    pendingLiveResponseSegmentsRef.current = [];
    setReconciledMessages(messagesRef.current, {
      preserveExistingOnEmpty: true,
    });
  }, [setReconciledMessages]);

  const upsertLiveResponseSegment = useCallback(
    (input: LiveResponseSegmentInput) => {
      if (!input.text) return;
      liveResponseSegmentHasTextRef.current = true;
      const messageId = `response-segment:${input.displayRef}`;
      const existing = liveResponseSegmentsRef.current.get(messageId);
      const accumulated = buildLiveResponseSegmentMessage(input, existing);
      liveResponseSegmentsRef.current.set(accumulated.id, accumulated);
      pendingLiveResponseSegmentsRef.current.push(input);
      if (liveResponseSegmentFlushTimerRef.current === null) {
        liveResponseSegmentFlushTimerRef.current = window.setTimeout(
          flushLiveResponseSegments,
          0,
        );
      }
    },
    [flushLiveResponseSegments],
  );

  const advanceLiveResponseSegmentAfterTool = useCallback(() => {
    if (!liveResponseSegmentHasTextRef.current) return;
    liveResponseSegmentEpochRef.current += 1;
    liveResponseSegmentHasTextRef.current = false;
  }, []);

  const liveResponseSegmentRef = useCallback((baseDisplayRef: string) => {
    const epoch = liveResponseSegmentEpochRef.current;
    return epoch > 0 ? `${baseDisplayRef}:ui-segment:${epoch}` : baseDisplayRef;
  }, []);

  const applySnapshotToolCalls = useCallback(
    (
      nextSnapshot: ContextSnapshot | null | undefined,
      source: string,
      options: { preserveLiveRows?: boolean } = {},
    ) => {
      const projected = normalizeToolCallChips(nextSnapshot?.tool_calls ?? []);
      if (projected.length === 0) {
        if (!options.preserveLiveRows && toolCallsRef.current.length > 0) {
          updateToolCalls([]);
        }
        return false;
      }
      const current = options.preserveLiveRows ? toolCallsRef.current : [];
      const projectedKeys = new Set(
        projected.map(
          (call) =>
            call.toolCallId ??
            call.signature ??
            call.id,
        ),
      );
      const liveRows = current.filter((call) => {
        if (call.status !== "running") return false;
        const key = call.toolCallId ?? call.signature ?? call.id;
        return !projectedKeys.has(key);
      });
      const enriched = enrichRunningShellToolCallsFromSnapshot(
        [...projected, ...liveRows].sort(compareToolCalls),
        nextSnapshot,
      );
      const next = pruneShadowToolCalls(
        options.preserveLiveRows
          ? enriched
          : finalizeRunningToolCalls(enriched, null, "stopped"),
      ).sort(compareToolCalls);
      updateToolCalls(next);
      traceWorkspace("tool-calls:hydrate-from-pact", {
        sessionId: sessionIdRef.current,
        source,
        projected: projected.length,
        liveRows: liveRows.length,
      });
      return true;
    },
    [updateToolCalls],
  );

  const refreshChatFromPactStream = useCallback(
    async (
      id: string,
      source: string,
      options: { mode?: "activity_surface" | "live_surface" | "current_surface" } = {},
    ) => {
      const refreshSeq = projectionRefreshSeqRef.current + 1;
      projectionRefreshSeqRef.current = refreshSeq;
      try {
        let rows: ChatUiRow[];
        let streamWindow: LensProjectionWindow | null = null;
        if (displayShapeBrokerEnabled()) {
          // Broker render path: SQLite display shape joined with PACT content
          // hydrated for the window. Same downstream merge/overlay logic.
          const committed = await loadCommittedShape(id, {
            direction: "before",
            visibleLimit: 500,
            overscanBefore: 0,
            overscanAfter: 0,
          });
          if (projectionRefreshSeqRef.current !== refreshSeq) return false;
          if (sessionIdRef.current !== id) return false;
          rows = chatRowsFromBrokerShape(id, committed);
          if (committed.totalRows > 0 && rows.length === 0) {
            traceWorkspace("broker-shape:fallback-empty-hydration", {
              sessionId: id,
              source,
              shapeRevision: committed.shapeRevision,
              pactHeadId: committed.pactHeadId,
              totalRows: committed.totalRows,
            });
            const fallback = await loadPactStreamChatRows(
              id,
              options.mode ?? chatProjectionModeRef.current,
            );
            if (projectionRefreshSeqRef.current !== refreshSeq) return false;
            if (sessionIdRef.current !== id) return false;
            rows = fallback.rows;
            streamWindow = fallback.streamWindow;
          }
          traceWorkspace("broker-shape:apply", {
            sessionId: id,
            source,
            shapeRevision: committed.shapeRevision,
            pactHeadId: committed.pactHeadId,
            totalRows: committed.totalRows,
            rows: rows.length,
          });
        } else {
          const fallback = await loadPactStreamChatRows(
            id,
            options.mode ?? chatProjectionModeRef.current,
          );
          if (projectionRefreshSeqRef.current !== refreshSeq) return false;
          if (sessionIdRef.current !== id) return false;
          rows = fallback.rows;
          streamWindow = fallback.streamWindow;
          traceWorkspace("pact-stream:apply", {
            sessionId: id,
            source,
            mode: streamWindow.mode ?? null,
            revision: streamWindow.revision ?? null,
            cycle: streamWindow.cycle ?? null,
            rows: rows.length,
          });
        }

        const hydrated = chatRowsToState(rows);
        let eventMessages: ChatMessage[] = [];
        try {
          eventMessages = await loadSessionEventChatMessages(id);
          if (projectionRefreshSeqRef.current !== refreshSeq) return false;
          if (sessionIdRef.current !== id) return false;
        } catch (error) {
          traceWorkspace("session-events:message-fallback-error", {
            sessionId: id,
            source,
            error: String(error),
          });
        }
        const committedMessages = eventMessages.length > 0
          ? dedupeChatMessages([...hydrated.messages, ...eventMessages])
          : dedupeChatMessages(hydrated.messages);
        if (
          committedMessages.length === 0 &&
          (messagesRef.current.length > 0 || toolCallsRef.current.length > 0)
        ) {
          traceWorkspace("chat-hydrate:preserve-visible-empty", {
            sessionId: id,
            source,
            via: streamWindow ? "pact-stream" : "broker-shape",
          });
          setChatHydrationStatus("idle");
          return false;
        }
        if (eventMessages.length > 0) {
          traceWorkspace("session-events:message-fallback-apply", {
            sessionId: id,
            source,
            pactMessages: hydrated.messages.length,
            eventMessages: eventMessages.length,
            committedMessages: committedMessages.length,
          });
        }

        pruneCoveredLiveResponseSegments(
          liveResponseSegmentsRef.current,
          committedMessages,
        );
        const mergedMessages = liveResponseSegmentsRef.current.size > 0
          ? mergeLiveResponseSegments(
              committedMessages,
              liveResponseSegmentsRef.current.values(),
            )
          : committedMessages;
        const reconciledMessages = reconcileChatMessages(
          mergedMessages,
          messagesRef.current,
          optimisticUserMessagesRef.current,
        );
        messagesRef.current = reconciledMessages;
        let eventToolCalls: ToolCallChip[] = [];
        try {
          eventToolCalls = await hydrateToolCallsFromSessionEvents(id, reconciledMessages);
          if (projectionRefreshSeqRef.current !== refreshSeq) return false;
          if (sessionIdRef.current !== id) return false;
        } catch (error) {
          traceWorkspace("session-events:tool-fallback-error", {
            sessionId: id,
            source,
            error: String(error),
          });
        }
        const mergedHydratedToolCalls = mergeHydratedToolCalls(
          hydrated.toolCalls,
          eventToolCalls,
        );
        const hydratedToolCalls =
          inFlightRef.current || acceptActiveTurnEventsRef.current
            ? mergedHydratedToolCalls
            : finalizeRunningToolCalls(mergedHydratedToolCalls, null, "stopped");
        setMessages((prev) =>
          chatMessagesRenderEqual(prev, reconciledMessages)
            ? prev
            : reconciledMessages,
        );
        updateToolCalls(hydratedToolCalls);
        setAuxiliaryBubbles(hydrated.auxiliaryBubbles);
        setSnapshot((previous) =>
          previous
            ? {
                ...previous,
                messages: reconciledMessages,
                tool_calls: hydratedToolCalls,
              }
            : previous,
        );
        setChatHydrationStatus("idle");
        return true;
      } catch (error) {
        if (projectionRefreshSeqRef.current === refreshSeq && sessionIdRef.current === id) {
          setChatHydrationStatus("idle");
        }
        throw error;
      }
    },
    [updateToolCalls],
  );

  const scheduleScaffoldSnapshotRefresh = useCallback(
    (id: string, source: string) => {
      if (scaffoldSnapshotRefreshTimerRef.current !== null) {
        window.clearTimeout(scaffoldSnapshotRefreshTimerRef.current);
      }
      scaffoldSnapshotRefreshTimerRef.current = window.setTimeout(() => {
        scaffoldSnapshotRefreshTimerRef.current = null;
        void getContext(id)
          .then((next) => {
            if (sessionIdRef.current !== id) {
              persistSnapshotCache(id, next);
              return;
            }
            setSnapshot(next);
            persistSnapshotCache(id, next);
            traceWorkspace("snapshot:refresh-scaffolds", {
              sessionId: id,
              source,
              scaffolds: next.scaffolds?.length ?? 0,
              preserveChatRows: true,
            });
          })
          .catch((error) => {
            traceWorkspace("snapshot:refresh-scaffolds-error", {
              sessionId: id,
              source,
              error: String(error),
            });
          });
      }, 80);
    },
    [],
  );

  const setChatProjectionModeAction = useCallback(
    (mode: ChatProjectionMode) => {
      setChatProjectionMode(mode);
      chatProjectionModeRef.current = mode;
      const activeSessionId = sessionIdRef.current;
      if (!activeSessionId) return;
      setChatHydrationStatus("pact");
      void refreshChatFromPactStream(
        activeSessionId,
        mode === "current_surface" ? "projection-current-head" : "projection-activity",
        { mode },
      ).catch(() => false);
    },
    [refreshChatFromPactStream],
  );

  const rememberSurfaceViewport = useCallback(
    (
      surface: string,
      viewport: Record<string, unknown>,
      state: Record<string, unknown> = {},
    ) => {
      void surface;
      void viewport;
      void state;
    },
    [],
  );

  const loadMountedSession = useCallback(
    (id: string, epoch: number | undefined): Promise<InitResult> => {
      const existing = hydrationPromiseRef.current;
      if (existing?.sessionId === id && existing.epoch === epoch) {
        traceWorkspace("hydrate:reuse", { sessionId: id });
        return existing.promise;
      }

      traceWorkspace("hydrate:start", { sessionId: id, epoch });
      const promise = loadSession(id, epoch, navigationClientIdRef.current)
        .then((init) => {
          traceWorkspace("hydrate:done", {
            sessionId: id,
            returnedSessionId: init.session_id,
            agentId: init.agent_id,
            messageCount: init.snapshot.messages?.length ?? null,
            running: init.running ?? false,
          });
          persistSnapshotCache(init.session_id ?? id, init.snapshot);
          return init;
        })
        .catch((error) => {
          traceWorkspace("hydrate:error", {
            sessionId: id,
            error: String(error),
          });
          throw error;
        })
        .finally(() => {
          if (hydrationPromiseRef.current?.promise === promise) {
            hydrationPromiseRef.current = null;
          }
        });

      hydrationPromiseRef.current = { sessionId: id, epoch, promise };
      return promise;
    },
    [],
  );

  useEffect(() => {
    const debugWindow = window as typeof window & {
      __lensWorkspaceDebug?: unknown;
    };
    debugWindow.__lensWorkspaceDebug = {
      sessionId,
      mounted: mountedRef.current,
      inFlight,
      acceptEvents: acceptActiveTurnEventsRef.current,
      taskId: taskIdRef.current,
      messageCount: messages.length,
      optimisticCount: optimisticUserMessages.length,
      pendingCount: pending.length,
      snapshotHasMessages: Array.isArray(snapshot?.messages),
      snapshotMessageCount: snapshot?.messages?.length ?? null,
      activeProfile: activeProfile?.profile_id ?? null,
    };
  });

  const refreshActiveProfile = useCallback(async () => {
    try {
      const active = await getActiveProfile();
      setActiveProfile(active);
      activeProfileRef.current = active;
      const nextMode = normalizeSendMode(active.bundle.call_mode);
      setApiMode(nextMode);
      apiModeRef.current = nextMode;
      setProfiles((prev) => ensureActiveProfileMeta(prev, active));
    } catch (e) {
      setBootError(String(e));
    }
  }, []);

  const refreshProfiles = useCallback(async () => {
    try {
      const [active, list] = await Promise.all([
        getActiveProfile(),
        listProfiles(),
      ]);
      setActiveProfile(active);
      activeProfileRef.current = active;
      const nextMode = normalizeSendMode(active.bundle.call_mode);
      setApiMode(nextMode);
      apiModeRef.current = nextMode;
      setProfiles(ensureActiveProfileMeta(list.profiles, active));
    } catch (e) {
      setBootError(String(e));
    }
  }, []);

  const adoptSessionProfile = useCallback((init: InitResult) => {
    const sessionProfile = activeProfileFromInit(init);
    if (!sessionProfile) return false;
    setActiveProfile(sessionProfile);
    activeProfileRef.current = sessionProfile;
    const nextMode = normalizeSendMode(sessionProfile.bundle.call_mode);
    setApiMode(nextMode);
    apiModeRef.current = nextMode;
    setProfiles((prev) => ensureActiveProfileMeta(prev, sessionProfile));
    return true;
  }, []);

  // Boot: apply the active profile (stamps profile id + copies into
  // current/). Does NOT mount the agent — apply_profile is lazy. The
  // first send dispatches a real init_agent call. `ready` here means
  // "we know which profile is active and the UI can render"; mounting
  // is tracked separately via `mountedRef`.
  //
  // Bootstrapped default profile ships with `provider=""`; init_agent
  // throws on empty provider. If the active profile has no provider,
  // pick the first available one from list_providers and persist it
  // back so the next boot starts clean.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        let active = await getActiveProfile();
        if (cancelled) return;
        if (!active.bundle.provider) {
          const fixed = await ensureProvider(active);
          if (cancelled) return;
          if (fixed) active = fixed;
        }

        if (active.is_saved_match && active.matched_profile_id) {
          const init = await applyProfile(active.matched_profile_id);
          if (cancelled) return;
          setSnapshot(init.snapshot);
          setReconciledMessages(init.snapshot.messages ?? [], {
            preserveExistingOnEmpty: true,
          });
          applySnapshotToolCalls(init.snapshot, "apply-profile");
          mountedRef.current = init.agent_id !== "";
        } else {
          mountedRef.current = false;
        }

        setActiveProfile(active);
        activeProfileRef.current = active;
        const nextMode = normalizeSendMode(active.bundle.call_mode);
        setApiMode(nextMode);
        apiModeRef.current = nextMode;
        setProfiles((prev) => ensureActiveProfileMeta(prev, active));
        setReady(true);
      } catch (e) {
        if (!cancelled) setBootError(String(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [applySnapshotToolCalls, setReconciledMessages]);

  // Mid-turn snapshot pushes (after each tool call) keep scaffold panels
  // and chat in sync with the agent's live workspace.
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    onSnapshot((snap, meta) => {
      const eventSessionId = meta?.session_id ?? sessionIdRef.current;
      if (eventSessionId && eventSessionId !== sessionIdRef.current) {
        persistSnapshotCache(eventSessionId, snap);
        return;
      }
      if (!runtimeEventMatchesActiveSession(meta, sessionIdRef.current)) return;
      if (!acceptActiveTurnEventsRef.current) {
        setSnapshot(snap);
        if (eventSessionId) persistSnapshotCache(eventSessionId, snap);
        return;
      }
      lastTurnActivityAtRef.current = Date.now();
      setSnapshot(snap);
      if (eventSessionId) persistSnapshotCache(eventSessionId, snap);
      traceWorkspace("snapshot:event-preserve-chat-rows", {
        sessionId: eventSessionId,
        messageCount: snap.messages?.length ?? 0,
        toolCount: snap.tool_calls?.length ?? 0,
      });
    }).then((u) => {
      unlisten = u;
    });
    return () => unlisten?.();
  }, []);

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    onTurnComplete((payload) => {
      const eventSessionId = payload.session_id ?? sessionIdRef.current;
      if (eventSessionId) {
        forgetToolCallAnchor(
          toolCallAnchorsRef.current,
          eventSessionId,
          payload.task_id,
        );
        if (payload.snapshot) {
          persistSnapshotCache(eventSessionId, payload.snapshot);
        }
      }
      if (!runtimeEventMatchesActiveSession(payload, sessionIdRef.current)) return;
      const activeTaskId = taskIdRef.current;
      if (activeTaskId && payload.task_id !== activeTaskId) return;
      if (!activeTaskId && !acceptActiveTurnEventsRef.current) return;
      const assistantCompleted =
        payload.status === "ok" &&
        payload.message != null &&
        payload.message.role === "assistant";
      const explicitlyStopped = payload.status === "stopped";
      if (assistantCompleted) {
        activeTurnOutputStartedRef.current = true;
      }
      if (assistantCompleted || explicitlyStopped) {
        taskIdRef.current = null;
        acceptActiveTurnEventsRef.current = false;
      }
      lastTurnActivityAtRef.current = Date.now();
      if (assistantCompleted || explicitlyStopped) {
        setInFlight(false);
      }
      if (
        eventSessionId &&
        (payload.provider_request_count_total != null ||
          payload.outbound_ai_request_count_total != null)
      ) {
        setActiveSessionMeta((prev) => {
          if (!prev || prev.id !== eventSessionId) return prev;
          const next: SessionMeta = { ...prev };
          if (payload.provider_request_count_total != null) {
            next.provider_request_count = payload.provider_request_count_total;
          }
          if (payload.provider_request_count != null && payload.task_id) {
            next.provider_request_counts_by_turn = {
              ...(next.provider_request_counts_by_turn ?? {}),
              [payload.task_id]: payload.provider_request_count,
            };
          }
          if (payload.outbound_ai_request_count_total != null) {
            next.outbound_ai_request_count = payload.outbound_ai_request_count_total;
          }
          if (payload.outbound_ai_request_count != null && payload.task_id) {
            next.outbound_ai_request_counts_by_turn = {
              ...(next.outbound_ai_request_counts_by_turn ?? {}),
              [payload.task_id]: payload.outbound_ai_request_count,
            };
          }
          return next;
        });
      }
      if (assistantCompleted || explicitlyStopped) {
        clearStreaming();
        seenTokenEventKeysRef.current.clear();
      }
      if (payload.status === "error") {
        setBootError(payload.error ?? "Turn failed.");
      }
      if (explicitlyStopped || payload.status === "error") {
        updateToolCalls((prev) => {
          return finalizeRunningToolCalls(
            prev,
            payload.task_id,
            explicitlyStopped ? "stopped" : payload.status,
            payload.error,
          );
        });
      } else if (assistantCompleted) {
        updateToolCalls((prev) => {
          return finalizeRunningToolCalls(prev, payload.task_id, "ok");
        });
      }
      if (payload.snapshot) {
        setSnapshot(payload.snapshot);
      }
      if (assistantCompleted && payload.message) {
        setReconciledMessages(
          appendTurnCompleteMessage(
            withoutLiveResponseSegments(messagesRef.current),
            optimisticUserMessagesRef.current,
            payload.message,
          ),
          { preserveExistingOnEmpty: true },
        );
      }
    }).then((u) => {
      unlisten = u;
    });
    return () => unlisten?.();
  }, [setReconciledMessages, updateToolCalls]);

  // Live token stream — appended into `streaming` for CodexChatHistory to
  // render as an in-progress assistant turn. Wiped at turn_complete; the
  // final message now comes directly on turn_complete, with snapshots still
  // accepted when the backend has one ready.
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    onToken((delta, meta) => {
      if (!runtimeEventMatchesActiveSession(meta, sessionIdRef.current)) return;
      if (!acceptActiveTurnEventsRef.current) return;
      if (sessionEventDeltasActiveRef.current) return;
      activeTurnOutputStartedRef.current = true;
      const eventKey = runtimeTokenEventKey(meta);
      if (eventKey) {
        if (seenTokenEventKeysRef.current.has(eventKey)) return;
        seenTokenEventKeysRef.current.add(eventKey);
      }
      const channel = normalizeLiveChannel(meta?.channel);
      const echoChannel = channel === "content" ? null : channel;
      const echoedIndex = sessionDeltaEchoesRef.current.findIndex(
        (item) => item.delta === delta && item.channel === echoChannel,
      );
      if (echoedIndex >= 0) {
        sessionDeltaEchoesRef.current.splice(echoedIndex, 1);
        return;
      }
      lastTurnActivityAtRef.current = Date.now();
      if (isProviderReasoningChannel(channel)) {
        if (isOpaqueReasoningVisibility((meta as Record<string, unknown> | undefined)?.visibility)) {
          markStreamingOpaqueReasoning();
        } else {
          appendStreamingReasoningDelta(delta);
        }
      } else if (isInternalThoughtChannel(channel)) {
        appendStreamingThoughtDelta(delta);
      } else {
        appendStreamingDelta(delta);
      }
    }).then((u) => {
      unlisten = u;
    });
    return () => unlisten?.();
  }, [
    appendStreamingDelta,
    appendStreamingReasoningDelta,
    appendStreamingThoughtDelta,
    markStreamingOpaqueReasoning,
  ]);

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    onOverseerEvent((ev) => {
      if (!runtimeEventMatchesActiveSession(ev, sessionIdRef.current)) return;
      setOverseerStatus(overseerStatusFromEvent(ev));
      if (!showAuxiliaryDebugSurfaces()) return;
      setAuxiliaryBubbles((prev) =>
        upsertAuxiliaryBubble(prev, auxiliaryBubbleFromOverseerEvent(ev)),
      );
    }).then((u) => {
      unlisten = u;
    });
    return () => unlisten?.();
  }, []);

  useEffect(() => {
    setOverseerStatus(null);
    setAuxiliaryBubbles([]);
  }, [sessionId]);

  // Raw tool_event payloads still drive live tool-row updates. Once an event
  // carries a backend-projected item, this path stays read-only so React does
  // not create a second visible row for the same lifecycle.
	  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    onToolEvent((ev) => {
      if (ev.item?.kind === "tool_call") {
        const eventSessionId =
          ev.session_id ?? ev.item.sessionId ?? sessionIdRef.current;
	        const projected = normalizeProjectedToolCall(ev.item, eventSessionId);
	        traceToolEvent("received-projected-fact", {
	          phase: ev.phase,
	          event: ev.event ?? ev.event_class ?? null,
	          name: ev.name,
	          itemId: ev.item.id,
	          status: projected.status,
	          sessionId: eventSessionId,
	          activeSessionId: sessionIdRef.current,
	          eventId: ev.event_id ?? null,
	          seq: ev.seq ?? null,
	        });
	        if (eventSessionId && eventSessionId !== sessionIdRef.current) {
	          return;
	        }
	        advanceLiveResponseSegmentAfterTool();
	        activeTurnOutputStartedRef.current = true;
	        lastTurnActivityAtRef.current = Date.now();
	        updateToolCalls((prev) => {
	          return upsertProjectedToolCall(prev, projected);
	        });
	        if (projected.status === "done") {
	          setSnapshot((previous) =>
	            snapshotWithInternalNotesToolProjection(previous, projected),
	          );
	        }
	        return;
	      }

      const eventSessionId = ev.session_id ?? sessionIdRef.current;
      traceToolEvent("received", {
        phase: ev.phase,
        event: ev.event ?? ev.event_class ?? null,
        name: ev.name,
        signature: ev.signature ?? null,
        sessionId: eventSessionId,
        activeSessionId: sessionIdRef.current,
        taskId: ev.task_id ?? null,
        sequence: ev.sequence ?? null,
      });
      const anchor = resolveToolEventAnchor(
        toolCallAnchorsRef.current,
        eventSessionId,
        ev.task_id,
        ev.phase,
        sessionIdRef.current,
        messagesRef.current,
        optimisticUserMessagesRef.current,
      );
      if (eventSessionId && eventSessionId !== sessionIdRef.current) {
        return;
      }
      advanceLiveResponseSegmentAfterTool();
      activeTurnOutputStartedRef.current = true;
      lastTurnActivityAtRef.current = Date.now();
      updateToolCalls((prev) => {
        return mergeToolEvent(
          prev,
          ev,
          anchor,
          hiddenToolStartsRef.current,
        );
      });
      if (ev.phase === "end") {
        const eventParams =
          "params" in ev && ev.params && typeof ev.params === "object"
            ? ev.params
            : {};
        setSnapshot((previous) =>
          snapshotWithInternalNotesToolProjection(previous, {
            kind: "tool_call",
            id: ev.tool_call_id ?? ev.signature ?? crypto.randomUUID(),
            name: ev.name,
            params: eventParams,
            status: ev.ok ? "done" : "error",
            result: ev.result,
            durationMs: ev.duration_ms,
            timestamp:
              typeof ev.timestamp_ms === "number" && Number.isFinite(ev.timestamp_ms)
                ? ev.timestamp_ms
                : Date.now(),
            eventClass: ev.event ?? ev.event_class ?? null,
            signature: ev.signature ?? null,
            toolCallId: ev.tool_call_id ?? null,
            sessionId: ev.session_id ?? eventSessionId ?? null,
            taskId: ev.task_id ?? null,
          }),
        );
      }
    }).then((u) => {
      if (disposed) u();
      else unlisten = u;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [advanceLiveResponseSegmentAfterTool, updateToolCalls]);

  // Canonical session event stream. Token/tool/snapshot listeners still drive
  // the hot UI, while this gives the workspace one place to hang event-log
  // projections.
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    onSessionEvent((event: SessionEvent) => {
      if (event.session_id !== sessionIdRef.current) return;
      lastTurnActivityAtRef.current = Date.now();
      traceWorkspace("session-event", {
        sessionId: event.session_id,
        seq: event.seq ?? null,
        kind: event.kind,
      });
      if (event.kind === "pact_projection_updated") {
        traceWorkspace("pact-stream:skip-hot-ui-refresh", {
          sessionId: event.session_id,
          seq: event.seq ?? null,
          eventId: event.event_id,
          reason: "ui-rows-are-live-truth",
        });
        scheduleScaffoldSnapshotRefresh(
          event.session_id,
          `pact-projection:${event.seq ?? event.event_id}`,
        );
        return;
      }
      if (event.kind === "runtime_state") {
        const payload = event.payload as {
          running?: unknown;
          task_id?: unknown;
          active_task_id?: unknown;
          reason?: unknown;
        };
        const running = payload.running === true;
        const eventTaskId =
          typeof payload.task_id === "string"
            ? payload.task_id
            : typeof payload.active_task_id === "string"
              ? payload.active_task_id
              : null;
        const reason = typeof payload.reason === "string" ? payload.reason : null;
        if (running) {
          taskIdRef.current = eventTaskId ?? taskIdRef.current;
          acceptActiveTurnEventsRef.current = true;
          sessionEventDeltasActiveRef.current = true;
          liveResponseSegmentEpochRef.current = 0;
          liveResponseSegmentHasTextRef.current = false;
          staleTurnNotRunningCountRef.current = 0;
          setInFlight(true);
        } else {
          const activeTaskId = taskIdRef.current;
          const taskMatches =
            !eventTaskId || !activeTaskId || eventTaskId === activeTaskId;
          if (taskMatches) {
            taskIdRef.current = null;
            acceptActiveTurnEventsRef.current = false;
            sessionEventDeltasActiveRef.current = false;
            staleTurnNotRunningCountRef.current = 0;
            setInFlight(false);
            if (reason !== "turn_complete") {
              clearStreaming();
            }
            seenTokenEventKeysRef.current.clear();
            forgetToolCallAnchor(toolCallAnchorsRef.current, event.session_id, eventTaskId);
            forgetToolCallAnchor(toolCallAnchorsRef.current, event.session_id, null);
            updateToolCalls((prev) => {
              return finalizeRunningToolCalls(
                prev,
                eventTaskId,
                reason === "turn_complete" ? "ok" : "stopped",
              );
            });
          }
        }
        return;
      }
      if (event.kind === "assistant_delta") {
        sessionEventDeltasActiveRef.current = true;
        const payload = event.payload as {
          delta?: unknown;
          content?: unknown;
          text?: unknown;
          channel?: unknown;
          visibility?: unknown;
          display_ref?: unknown;
          pending_ref?: unknown;
        };
        const rawDelta = payload.delta ?? payload.content ?? payload.text;
        const delta = typeof rawDelta === "string" ? rawDelta : "";
        if (delta) {
          activeTurnOutputStartedRef.current = true;
          const channel = normalizeLiveChannel(payload.channel);
          const echoChannel = channel === "content" ? null : channel;
          sessionDeltaEchoesRef.current.push({ delta, channel: echoChannel });
          if (sessionDeltaEchoesRef.current.length > 32) {
            sessionDeltaEchoesRef.current.splice(0, sessionDeltaEchoesRef.current.length - 32);
          }
          const turnRef =
            event.turn_id ??
            event.cycle_id ??
            taskIdRef.current ??
            event.session_id;
          const displayRef =
            stringValue(payload.display_ref) ??
            stringValue(payload.pending_ref) ??
            `assistant-delta:${event.session_id}:${turnRef}:${channel}`;
          const rowDisplayRef = liveResponseSegmentRef(displayRef);
          if (isProviderReasoningChannel(channel)) {
            if (isOpaqueReasoningVisibility(payload.visibility)) {
              markStreamingOpaqueReasoning();
            } else {
              upsertLiveResponseSegment({
                text: delta,
                channel,
                visibility: payload.visibility,
                timestamp: event.timestamp_ms || Date.now(),
                responseId: String(turnRef || "response"),
                segmentId: rowDisplayRef,
                sequence: event.seq ?? null,
                displayRef: rowDisplayRef,
                pendingRef: stringValue(payload.pending_ref) ?? displayRef,
                source: "assistant_delta",
              });
            }
          } else if (isInternalThoughtChannel(channel)) {
            upsertLiveResponseSegment({
              text: delta,
              channel,
              visibility: payload.visibility,
              timestamp: event.timestamp_ms || Date.now(),
              responseId: String(turnRef || "response"),
              segmentId: rowDisplayRef,
              sequence: event.seq ?? null,
              displayRef: rowDisplayRef,
              pendingRef: stringValue(payload.pending_ref) ?? displayRef,
              source: "assistant_delta",
            });
          } else {
            upsertLiveResponseSegment({
              text: delta,
              channel,
              visibility: payload.visibility,
              timestamp: event.timestamp_ms || Date.now(),
              responseId: String(turnRef || "response"),
              segmentId: rowDisplayRef,
              sequence: event.seq ?? null,
              displayRef: rowDisplayRef,
              pendingRef: stringValue(payload.pending_ref) ?? displayRef,
              source: "assistant_delta",
            });
          }
        }
        return;
      }
      if (event.kind === "response_segment") {
        const payload = event.payload as {
          text?: unknown;
          delta?: unknown;
          content?: unknown;
          role?: unknown;
          channel?: unknown;
          response_id?: unknown;
          segment_id?: unknown;
          segment_index?: unknown;
          sequence?: unknown;
          visibility?: unknown;
          display_ref?: unknown;
          pending_ref?: unknown;
        };
        const rawText = payload.text ?? payload.delta ?? payload.content;
        const text = typeof rawText === "string" ? rawText : "";
        if (!text) return;
        const channel = normalizeLiveChannel(payload.channel);
          activeTurnOutputStartedRef.current = true;
        const responseId =
          typeof payload.response_id === "string" && payload.response_id
            ? payload.response_id
            : "response";
        const segmentId =
          typeof payload.segment_id === "string" && payload.segment_id
            ? payload.segment_id
            : `${responseId}:${channel}`;
        const displayRef =
          stringValue(payload.display_ref) ??
          stringValue(payload.pending_ref) ??
          `response-segment:${segmentId}`;
        const rowDisplayRef = liveResponseSegmentRef(displayRef);
        const role = payload.role === "user" ? "user" : "assistant";
        upsertLiveResponseSegment({
          text,
          role,
          channel,
          visibility: payload.visibility,
          timestamp: event.timestamp_ms || Date.now(),
          responseId,
          segmentId: rowDisplayRef,
          segmentIndex: payload.segment_index ?? null,
          sequence: payload.sequence ?? event.seq ?? null,
          displayRef: rowDisplayRef,
          pendingRef: stringValue(payload.pending_ref) ?? displayRef,
          source: "response_segment",
        });
        return;
      }
      if (event.kind === "assistant_message" || event.kind === "user_message") {
        const message = chatMessageFromEventPayload(event.payload);
        if (message) {
          setReconciledMessages(upsertChatMessage(messagesRef.current, message), {
            preserveExistingOnEmpty: true,
          });
        }
        return;
      }
      if (toolEventFromSessionEvent(event)) {
        scheduleScaffoldSnapshotRefresh(
          event.session_id,
          `tool-event:${event.kind}:${event.seq ?? event.event_id}`,
        );
        traceToolEvent("session-event-tool-visible-mutation-skipped", {
          sessionId: event.session_id,
          kind: event.kind,
          seq: event.seq ?? null,
          eventId: event.event_id,
        });
      }
    }).then((u) => {
      unlisten = u;
    });
    return () => unlisten?.();
  }, [
    markStreamingOpaqueReasoning,
    refreshChatFromPactStream,
    scheduleScaffoldSnapshotRefresh,
    updateToolCalls,
    liveResponseSegmentRef,
    upsertLiveResponseSegment,
  ]);

  // Profile mutations from any window/path push refresh signals; refetch
  // so the active-profile pill stays correct without polling.
  useSubscribe("profiles_changed", refreshActiveProfile);
  useSubscribe("agent_settings_changed", refreshActiveProfile);

  // On boot, find the currently-bound session id (lens marks one as
  // `is_current`). If the Python process was restarted and no backend
  // current-session global exists, fall back to the frontend's remembered
  // session, then to the newest real session. This keeps reload/HMR from
  // dumping a user who was continuing a session into a blank conversation.
  useEffect(() => {
    let cancelled = false;
    listSessions()
      .then((res) => {
        if (cancelled) return;
        const cur = initialWritableSession(res.sessions);
        if (!cur) return;

        sessionIdRef.current = cur.id;
        setSessionId(cur.id);
        setActiveSessionMeta(cur);
        rememberActiveSessionId(cur.id);
        setInFlight(Boolean(cur.is_running));
        acceptActiveTurnEventsRef.current = Boolean(cur.is_running);
        sessionEventDeltasActiveRef.current = Boolean(cur.is_running);
        taskIdRef.current = cur.active_task_id ?? null;
        updateToolCalls([]);
        setChatHydrationStatus("pact");
        void (async () => {
          await refreshChatFromPactStream(cur.id, "boot").catch(() => false);
          if (cancelled || sessionIdRef.current !== cur.id) return;
        })();

	        void loadMountedSession(cur.id, navigationEpochRef.current)
          .then((init) => {
            if (cancelled || sessionIdRef.current !== cur.id) return;
            if (inFlightRef.current && acceptActiveTurnEventsRef.current) {
              return;
            }
            mountedRef.current = init.agent_id !== "";
            if (init.session_id) {
              sessionIdRef.current = init.session_id;
              setSessionId(init.session_id);
              rememberActiveSessionId(init.session_id);
            }
            setSnapshot(init.snapshot);
            taskIdRef.current = init.active_task_id ?? null;
            acceptActiveTurnEventsRef.current = Boolean(init.running);
            sessionEventDeltasActiveRef.current = Boolean(init.running);
            setInFlight(Boolean(init.running));
            adoptSessionProfile(init);
          })
          .catch((e) => {
            if (!cancelled && sessionIdRef.current === cur.id) {
              console.error("background boot load_session failed", e);
              setChatHydrationStatus("idle");
            }
          });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [
    loadMountedSession,
    refreshChatFromPactStream,
  ]);

  const clearActiveTurnFromSessionState = useCallback(
    (
      activeSessionId: string | null,
      activeTaskId: string | null | undefined,
      finalStatus: "stopped" | null = "stopped",
    ) => {
      const taskId = activeTaskId ?? taskIdRef.current;
      taskIdRef.current = null;
      acceptActiveTurnEventsRef.current = false;
      lastTurnActivityAtRef.current = Date.now();
      staleTurnNotRunningCountRef.current = 0;
      setInFlight(false);
      clearStreaming();
      seenTokenEventKeysRef.current.clear();
      if (activeSessionId) {
        forgetToolCallAnchor(toolCallAnchorsRef.current, activeSessionId, taskId);
        forgetToolCallAnchor(toolCallAnchorsRef.current, activeSessionId, null);
      }
      if (finalStatus) {
        updateToolCalls((prev) => {
          return finalizeRunningToolCalls(prev, taskId, finalStatus);
        });
      }
    },
    [updateToolCalls],
  );

  const syncActiveRunningStateFromSession = useCallback(
    (session: SessionMeta) => {
      if (session.id !== sessionIdRef.current) return;
      if (session.is_running) {
        taskIdRef.current = session.active_task_id ?? taskIdRef.current;
        acceptActiveTurnEventsRef.current = true;
        sessionEventDeltasActiveRef.current = true;
        staleTurnNotRunningCountRef.current = 0;
        setInFlight(true);
        return;
      }
      if (
        (inFlightRef.current || acceptActiveTurnEventsRef.current) &&
        (currentTranscriptEndsWithAssistant() ||
          backendSaysSessionEndedWithAssistant(session))
      ) {
        clearActiveTurnFromSessionState(
          session.id,
          session.active_task_id ?? taskIdRef.current,
          null,
        );
      }
    },
    [
      backendSaysSessionEndedWithAssistant,
      clearActiveTurnFromSessionState,
      currentTranscriptEndsWithAssistant,
    ],
  );

  const clearDeletedCurrentSessionState = useCallback((deletedSessionId: string | null) => {
    clearBackgroundHydrationTimer();
    navigationEpochRef.current += 1;
    hydrationPromiseRef.current = null;
    partialChatHydrationSessionRef.current = null;
    if (deletedSessionId) {
      forgetRememberedActiveSessionId(deletedSessionId);
      removeLocalSessionCaches(deletedSessionId);
      coldSessionIdsRef.current.delete(deletedSessionId);
      forgetToolCallAnchor(
        toolCallAnchorsRef.current,
        deletedSessionId,
        taskIdRef.current,
      );
      forgetToolCallAnchor(toolCallAnchorsRef.current, deletedSessionId, null);
    }
    sessionIdRef.current = null;
    setSessionId(null);
    snapshotRef.current = null;
    setSnapshot(null);
    messagesRef.current = [];
    setMessages([]);
    optimisticUserMessagesRef.current = [];
    setOptimisticUserMessages([]);
    toolCallsRef.current = [];
    setToolCalls([]);
    setChatHydrationStatus("idle");
    setChatViewport(null);
    setSessionUiState(null);
    setOverseerStatus(null);
    clearStreaming();
    pendingRef.current = [];
    setPending([]);
    queuedAgentContextPathsRef.current = new Set<string>();
    setQueuedAgentContextPaths(queuedAgentContextPathsRef.current);
    queuedAgentContextRemovalPathsRef.current = new Set<string>();
    setQueuedAgentContextRemovalPaths(
      queuedAgentContextRemovalPathsRef.current,
    );
    taskIdRef.current = null;
    acceptActiveTurnEventsRef.current = false;
    staleTurnNotRunningCountRef.current = 0;
    setInFlight(false);
    mountedRef.current = false;
    setBootError(null);
  }, [clearBackgroundHydrationTimer]);

  // Sessions table changes (rename, delete, new save, new_session) —
  // refresh which one is `is_current` so sessionId stays right after
  // a save mints a fresh id mid-conversation.
  useSubscribe<{
    id?: string | null;
    running?: boolean;
    task_id?: string | null;
    deleted?: boolean;
    was_current?: boolean;
  }>("sessions_changed", (payload) => {
    const eventSessionId = payload?.id ?? null;
    if (eventSessionId && payload?.deleted) {
      forgetRememberedActiveSessionId(eventSessionId);
      removeLocalSessionCaches(eventSessionId);
      coldSessionIdsRef.current.delete(eventSessionId);
    }
    if (payload?.deleted && payload.was_current) {
      clearDeletedCurrentSessionState(eventSessionId);
    }
    if (
      eventSessionId &&
      eventSessionId === sessionIdRef.current &&
      payload?.running === true
    ) {
      taskIdRef.current = payload.task_id ?? taskIdRef.current;
      acceptActiveTurnEventsRef.current = true;
      staleTurnNotRunningCountRef.current = 0;
      setInFlight(true);
    }
    if (
      eventSessionId &&
      eventSessionId === sessionIdRef.current &&
      payload?.running === false
    ) {
      const activeTaskId = taskIdRef.current;
      const taskMatches =
        !payload.task_id || !activeTaskId || payload.task_id === activeTaskId;
      if (
        taskMatches &&
        (acceptActiveTurnEventsRef.current || inFlightRef.current) &&
        (currentTranscriptEndsWithAssistant() ||
          backendSaysSessionEndedWithAssistant(activeSessionMetaRef.current))
      ) {
        clearActiveTurnFromSessionState(
          eventSessionId,
          payload.task_id ?? activeTaskId,
          null,
        );
      }
    }

    listSessions()
      .then((res) => {
        const cur = res.sessions.find((s) => s.is_current);
        if (!cur) {
          if (payload?.deleted && payload.was_current) {
            clearDeletedCurrentSessionState(eventSessionId);
          }
          return;
        }
        if (sessionIdRef.current && cur.id !== sessionIdRef.current) {
          traceWorkspace("sessions-changed:ignore-backend-current", {
            frontendSessionId: sessionIdRef.current,
            backendCurrentSessionId: cur.id,
            eventSessionId,
          });
          return;
        }
        if (cur.id === sessionIdRef.current) {
          setSessionId(cur.id);
          setActiveSessionMeta(cur);
          rememberActiveSessionId(cur.id);
          syncActiveRunningStateFromSession(cur);
          return;
        }
        sessionIdRef.current = cur.id;
        setSessionId(cur.id);
        setActiveSessionMeta(cur);
        rememberActiveSessionId(cur.id);
        syncActiveRunningStateFromSession(cur);
        setSessionUiState(null);
        updateToolCalls([]);
        void refreshChatFromPactStream(
          cur.id,
          "sessions-changed-current",
        ).catch(() => false);
	      })
      .catch(() => {});
  });

  useEffect(() => {
    if (!inFlight) return;
    let cancelled = false;

    const reconcileActiveTurn = async () => {
      const activeSessionId = sessionIdRef.current;
      if (!activeSessionId) return;
      if (!inFlightRef.current) return;
      const idleMs = Date.now() - lastTurnActivityAtRef.current;
      if (idleMs < STALE_TURN_IDLE_MS) {
        staleTurnNotRunningCountRef.current = 0;
        return;
      }

      try {
        const res = await listSessions({ fallback: false });
        if (cancelled) return;
        if (!inFlightRef.current || sessionIdRef.current !== activeSessionId) {
          return;
        }
        const activeSession = res.sessions.find((s) => s.id === activeSessionId);
        if (!activeSession) {
          staleTurnNotRunningCountRef.current = 0;
          return;
        }
        const activeTaskId = taskIdRef.current ?? activeSession.active_task_id ?? null;

        if (activeSession.is_running) {
          taskIdRef.current = activeTaskId;
          acceptActiveTurnEventsRef.current = true;
          staleTurnNotRunningCountRef.current = 0;
          return;
        }

        staleTurnNotRunningCountRef.current += 1;
        if (staleTurnNotRunningCountRef.current < STALE_TURN_CONFIRMATIONS) {
          return;
        }

        if (
          !currentTranscriptEndsWithAssistant() &&
          !backendSaysSessionEndedWithAssistant(activeSession)
        ) {
          traceWorkspace("stale-turn:not-running-but-no-assistant", {
            sessionId: activeSessionId,
            activeTaskId,
            messageCount: messagesRef.current.length,
            optimisticCount: optimisticUserMessagesRef.current.length,
          });
          return;
        }

        clearActiveTurnFromSessionState(activeSessionId, activeTaskId);
      } catch {
        staleTurnNotRunningCountRef.current = 0;
      }
    };

    void reconcileActiveTurn();
    const intervalId = window.setInterval(
      reconcileActiveTurn,
      STALE_TURN_POLL_MS,
    );
    return () => {
      cancelled = true;
      window.clearInterval(intervalId);
    };
  }, [
    inFlight,
    backendSaysSessionEndedWithAssistant,
    clearActiveTurnFromSessionState,
    currentTranscriptEndsWithAssistant,
  ]);

  const addOptimisticUserMessage = useCallback((
    content: string,
    options: { id?: string; timestamp?: number } = {},
  ) => {
    const message: OptimisticUserMessage = {
      id: options.id ?? `optimistic-user-${crypto.randomUUID()}`,
      role: "user",
      content,
      timestamp: options.timestamp ?? Date.now(),
      baseMessageCount: messagesRef.current.length,
    };
    optimisticUserMessagesRef.current = [
      ...optimisticUserMessagesRef.current,
      message,
    ];
    setOptimisticUserMessages(optimisticUserMessagesRef.current);
    return message.id;
  }, []);

  const rejectReadonlyBranchMutation = useCallback((action: string): boolean => {
    const view = readonlyBranchViewRef.current;
    if (!view) return false;
    const session = sessionIdRef.current;
    traceWorkspace("branchView:send-rejected", {
      action,
      sessionId: session,
      auxiliaryKind: view.auxiliaryKind,
      parentSessionId: view.parentSessionId,
    });
    setBootError(
      `Viewing ${view.auxiliaryKind} branch. Open the worker branch to send.`,
    );
    return true;
  }, []);

  const removeOptimisticUserMessage = useCallback((id: string) => {
    optimisticUserMessagesRef.current = optimisticUserMessagesRef.current.filter(
      (m) => m.id !== id,
    );
    setOptimisticUserMessages(optimisticUserMessagesRef.current);
  }, []);

  const queueFileForAgentContext = useCallback((path: string) => {
    const removalNext = removePathFromSet(
      queuedAgentContextRemovalPathsRef.current,
      path,
    );
    if (removalNext !== queuedAgentContextRemovalPathsRef.current) {
      queuedAgentContextRemovalPathsRef.current = removalNext;
      setQueuedAgentContextRemovalPaths(removalNext);
      return;
    }

    if (
      snapshotRef.current &&
      snapshotHasFileManagerPath(snapshotRef.current, path)
    ) {
      return;
    }

    const next = addPathToSet(queuedAgentContextPathsRef.current, path);
    if (next === queuedAgentContextPathsRef.current) return;
    queuedAgentContextPathsRef.current = next;
    setQueuedAgentContextPaths(next);
  }, []);

  const removeQueuedAgentContextPath = useCallback((path: string) => {
    const next = removePathFromSet(queuedAgentContextPathsRef.current, path);
    if (next === queuedAgentContextPathsRef.current) return;
    queuedAgentContextPathsRef.current = next;
    setQueuedAgentContextPaths(next);
  }, []);

  const removeQueuedAgentContextRemovalPath = useCallback((path: string) => {
    const next = removePathFromSet(
      queuedAgentContextRemovalPathsRef.current,
      path,
    );
    if (next === queuedAgentContextRemovalPathsRef.current) return;
    queuedAgentContextRemovalPathsRef.current = next;
    setQueuedAgentContextRemovalPaths(next);
  }, []);

  const removeFileFromAgentContext = useCallback((path: string) => {
    const addNext = removePathFromSet(queuedAgentContextPathsRef.current, path);
    if (addNext !== queuedAgentContextPathsRef.current) {
      queuedAgentContextPathsRef.current = addNext;
      setQueuedAgentContextPaths(addNext);
      return;
    }

    if (
      !snapshotRef.current ||
      !snapshotHasFileManagerPath(snapshotRef.current, path)
    ) {
      return;
    }

    const next = addPathToSet(
      queuedAgentContextRemovalPathsRef.current,
      path,
    );
    if (next === queuedAgentContextRemovalPathsRef.current) return;
    queuedAgentContextRemovalPathsRef.current = next;
    setQueuedAgentContextRemovalPaths(next);
  }, []);

  const refreshAgentContextFilesFromDisk = useCallback(async () => {
    const paths = snapshotRef.current
      ? Array.from(snapshotFileManagerPaths(snapshotRef.current))
      : [];
    if (paths.length === 0) return;

    for (const path of paths) {
      if (hasFileManagerOpenPath(queuedAgentContextRemovalPathsRef.current, path)) {
        continue;
      }
      try {
        const result = await invokeScaffoldIpc("file_manager", "read", {
          path,
        }, sessionIdRef.current);
        setSnapshot(result.snapshot);
        setReconciledMessages(result.snapshot.messages, {
          preserveExistingOnEmpty: true,
        });
        applySnapshotToolCalls(result.snapshot, "file-refresh", {
          preserveLiveRows: inFlightRef.current,
        });
      } catch (e) {
        console.error("file_manager.read refresh failed", e);
      }
    }
  }, [applySnapshotToolCalls, setReconciledMessages]);

  const drainQueuedAgentContext = useCallback(async () => {
    const removalPaths = Array.from(
      new Map(
        Array.from(queuedAgentContextRemovalPathsRef.current).map((path) => [
          normalizeFileManagerPath(path),
          path,
        ]),
      ).values(),
    );
    const paths = Array.from(
      new Map(
        Array.from(queuedAgentContextPathsRef.current).map((path) => [
          normalizeFileManagerPath(path),
          path,
        ]),
      ).values(),
    );
    if (removalPaths.length === 0 && paths.length === 0) return;

    for (const path of removalPaths) {
      try {
        const result = await invokeScaffoldIpc("file_manager", "close", {
          path,
        }, sessionIdRef.current);
        setSnapshot(result.snapshot);
        setReconciledMessages(result.snapshot.messages, {
          preserveExistingOnEmpty: true,
        });
        applySnapshotToolCalls(result.snapshot, "queued-context-remove", {
          preserveLiveRows: inFlightRef.current,
        });

        const op = result.result;
        if (isScaffoldOperationFailure(op)) {
          console.error("file_manager.close refused", op.message ?? op);
          removeQueuedAgentContextRemovalPath(path);
          continue;
        }

        if (!snapshotHasFileManagerPath(result.snapshot, path)) {
          removeQueuedAgentContextRemovalPath(path);
        } else {
          console.error(
            "file_manager.close returned without confirmed scaffold state for",
            path,
          );
        }
      } catch (e) {
        console.error("file_manager.close failed", e);
        removeQueuedAgentContextRemovalPath(path);
      }
    }

    for (const path of paths) {
      try {
        const result = await invokeScaffoldIpc("file_manager", "read", {
          path,
        }, sessionIdRef.current);
        setSnapshot(result.snapshot);
        setReconciledMessages(result.snapshot.messages, {
          preserveExistingOnEmpty: true,
        });
        applySnapshotToolCalls(result.snapshot, "queued-context-add", {
          preserveLiveRows: inFlightRef.current,
        });

        const op = result.result;
        if (isScaffoldOperationFailure(op)) {
          console.error("file_manager.read refused", op.message ?? op);
          removeQueuedAgentContextPath(path);
          continue;
        }

        if (snapshotHasFileManagerPath(result.snapshot, path)) {
          removeQueuedAgentContextPath(path);
        } else {
          console.error(
            "file_manager.read returned without confirmed scaffold state for",
            path,
          );
        }
      } catch (e) {
        console.error("file_manager.read failed", e);
        removeQueuedAgentContextPath(path);
      }
    }
  }, [
    applySnapshotToolCalls,
    removeQueuedAgentContextPath,
    removeQueuedAgentContextRemovalPath,
    setReconciledMessages,
  ]);

  // Kick off a fresh turn. Throws are caught here so the composer can't
  // strand inFlight on backend-side failures. Lazy-mounts the agent on
  // the first send.
  //
  // Two mount paths:
  //   1. sessionId set + not mounted  → `load_session(id)` restores the
  //      saved session (history walk + scaffold hydrate). This is
  //      where the heavy backend work lives — clicking a session in
  //      the rail is instant; we only pay the cost when the user
  //      actually wants to chat.
  //   2. no sessionId + not mounted   → `init_agent(provider, scaffolds)`
  //      mints a fresh agent (new conversation).
  const dispatch = useCallback(
    async (
      text: string,
      mode?: SendMode,
      optimisticOptions: { id?: string; timestamp?: number } = {},
    ) => {
      if (rejectReadonlyBranchMutation("dispatch")) return;
      let targetSessionId = sessionIdRef.current;
      let turnBaseMessageCount = messagesRef.current.length;
      const turnMode = mode ?? apiMode;
      activeTurnModeRef.current = turnMode;
      traceWorkspace("send:dispatch-start", {
        targetSessionId,
        mounted: mountedRef.current,
        messageCount: turnBaseMessageCount,
        mode: turnMode,
        activeProfile: activeProfile?.profile_id ?? null,
      });
      clearBackgroundHydrationTimer();
      setInFlight(true);
      clearStreaming();
      partialChatHydrationSessionRef.current = null;
      seenTokenEventKeysRef.current.clear();
      lastTurnActivityAtRef.current = Date.now();
      acceptActiveTurnEventsRef.current = true;
      sessionEventDeltasActiveRef.current = true;
      const optimisticMessageId = addOptimisticUserMessage(
        text,
        optimisticOptions,
      );
      let turnAnchor: ToolCallAnchor = {
        messageId: optimisticMessageId,
        messageCount: turnBaseMessageCount + 1,
      };
      let dispatchProfile = activeProfileRef.current;
      if (targetSessionId) {
        rememberToolCallAnchor(
          toolCallAnchorsRef.current,
          targetSessionId,
          null,
          turnAnchor,
        );
      } else if (draftProfileSyncRef.current) {
        const syncedProfile = await draftProfileSyncRef.current;
        if (syncedProfile) dispatchProfile = syncedProfile;
      }
      try {
        const pendingBranch = targetSessionId
          ? pendingBranchesRef.current.get(targetSessionId)
          : undefined;
        if (pendingBranch) {
          traceWorkspace("send:await-pending-branch:start", { targetSessionId });
          try {
            await pendingBranch;
            traceWorkspace("send:await-pending-branch:done", { targetSessionId });
          } catch (e) {
            traceWorkspace("send:await-pending-branch:error", {
              targetSessionId,
              error: String(e),
            });
            throw e;
          }
          targetSessionId = sessionIdRef.current;
          turnBaseMessageCount = messagesRef.current.length;
        }
        if (!mountedRef.current) {
          if (targetSessionId) {
            if (coldSessionIdsRef.current.has(targetSessionId)) {
              traceWorkspace("send:mount-cold-session", { targetSessionId });
              let init = await loadMountedSession(
                targetSessionId,
                navigationEpochRef.current,
              );
              if (
                init.agent_id === "" &&
                (init.snapshot.messages?.length ?? 0) === 0 &&
                dispatchProfile?.bundle.provider
              ) {
                init = await initAgent(
                  dispatchProfile.bundle.provider,
                  dispatchProfile.bundle.scaffolds,
                  targetSessionId,
                  navigationEpochRef.current,
                  navigationClientIdRef.current,
                );
              }
              coldSessionIdsRef.current.delete(targetSessionId);
              mountedRef.current = init.agent_id !== "";
              if (init.session_id) {
                sessionIdRef.current = init.session_id;
                setSessionId(init.session_id);
                rememberActiveSessionId(init.session_id);
              }
              setSnapshot(init.snapshot);
              setReconciledMessages(init.snapshot.messages, {
                preserveExistingOnEmpty: true,
              });
              applySnapshotToolCalls(init.snapshot, "send-mount-cold-session", {
                preserveLiveRows: true,
              });
              turnBaseMessageCount =
                init.snapshot.messages?.length ?? turnBaseMessageCount;
              adoptSessionProfile(init);
            } else {
              traceWorkspace("send:mount-existing-session", { targetSessionId });
              // User picked a session via the rail; hydrate the agent
              // from saved history before sending. Reconcile the
              // canonical snapshot so any stale cache delta gets fixed.
              let init = await loadMountedSession(
                targetSessionId,
                navigationEpochRef.current,
              );
              if (
                init.agent_id === "" &&
                (init.snapshot.messages?.length ?? 0) === 0 &&
                dispatchProfile?.bundle.provider
              ) {
                init = await initAgent(
                  dispatchProfile.bundle.provider,
                  dispatchProfile.bundle.scaffolds,
                  targetSessionId,
                  navigationEpochRef.current,
                  navigationClientIdRef.current,
                );
              }
              mountedRef.current = init.agent_id !== "";
              if (init.session_id) {
                sessionIdRef.current = init.session_id;
                setSessionId(init.session_id);
                rememberActiveSessionId(init.session_id);
              }
              setSnapshot(init.snapshot);
              setReconciledMessages(init.snapshot.messages, {
                preserveExistingOnEmpty: true,
              });
              applySnapshotToolCalls(init.snapshot, "send-mount-existing-session", {
                preserveLiveRows: true,
              });
              turnBaseMessageCount =
                init.snapshot.messages?.length ?? turnBaseMessageCount;
              adoptSessionProfile(init);
            }
          } else if (dispatchProfile) {
            traceWorkspace("send:create-session-before-mount", {
              profileId: dispatchProfile.profile_id,
            });
            if (!dispatchProfile.bundle.provider) {
              throw new Error(
                "No provider configured for the active profile. Open Settings and pick a model.",
              );
            }
            const epoch = navigationEpochRef.current;
            const created = await newSession(
              dispatchProfile.bundle.provider,
              dispatchProfile.bundle.scaffolds,
              epoch,
              navigationClientIdRef.current,
              pendingDraftProjectIdRef.current,
            );
            adoptSessionProfile(created);
            if (created.session_id) {
              targetSessionId = created.session_id;
              sessionIdRef.current = created.session_id;
              setSessionId(created.session_id);
              rememberActiveSessionId(created.session_id);
              if (pendingDraftProjectIdRef.current) {
                try {
                  const meta = await setSessionProject(created.session_id, {
                    project_id: pendingDraftProjectIdRef.current,
                  });
                  setActiveSessionMeta(meta);
                } catch (error) {
                  console.error("set project for new chat failed", error);
                }
              }
            }
            const init = await initAgent(
              dispatchProfile.bundle.provider,
              dispatchProfile.bundle.scaffolds,
              targetSessionId,
              epoch,
              navigationClientIdRef.current,
            );
            mountedRef.current = true;
            if (init.session_id) {
              sessionIdRef.current = init.session_id;
              setSessionId(init.session_id);
              rememberActiveSessionId(init.session_id);
            }
            setSnapshot(init.snapshot);
            setReconciledMessages(init.snapshot.messages);
            applySnapshotToolCalls(init.snapshot, "send-init-agent", {
              preserveLiveRows: true,
            });
            turnBaseMessageCount =
              init.snapshot.messages?.length ?? turnBaseMessageCount;
            adoptSessionProfile(init);
          } else {
            throw new Error("No active profile or session to mount.");
          }
        }
        turnAnchor = {
          messageId: optimisticMessageId,
          messageCount: turnBaseMessageCount + 1,
        };
        if (sessionIdRef.current) {
          rememberToolCallAnchor(
            toolCallAnchorsRef.current,
            sessionIdRef.current,
            null,
            turnAnchor,
          );
        }
        traceWorkspace("send:before-drain-context", {
          sessionId: sessionIdRef.current,
          queuedAdds: queuedAgentContextPathsRef.current.size,
          queuedRemovals: queuedAgentContextRemovalPathsRef.current.size,
        });
        await drainQueuedAgentContext();
        await refreshAgentContextFilesFromDisk();
        // Re-arm after lazy mount/context refresh work. New-session creation
        // can emit session updates in this window; the actual turn events
        // should still be accepted for the conversation we just mounted.
        acceptActiveTurnEventsRef.current = true;
        sessionEventDeltasActiveRef.current = true;
        activeTurnOutputStartedRef.current = false;
        setInFlight(true);
        lastTurnActivityAtRef.current = Date.now();
        traceWorkspace("send:before-backend", {
          sessionId: sessionIdRef.current,
          mode: turnMode,
        });
        const result = await sendMessage(
          text,
          turnMode,
          sessionIdRef.current,
          navigationEpochRef.current,
          navigationClientIdRef.current,
        );
        traceWorkspace("send:backend-ack", {
          sessionId: sessionIdRef.current,
          taskId: result.task_id,
        });
        if (!acceptActiveTurnEventsRef.current) return;
        taskIdRef.current = result.task_id;
        if (sessionIdRef.current) {
          rememberToolCallAnchor(
            toolCallAnchorsRef.current,
            sessionIdRef.current,
            result.task_id,
            turnAnchor,
          );
        }
      } catch (e) {
        traceWorkspace("send:dispatch-error", {
          sessionId: sessionIdRef.current,
          error: String(e),
        });
        console.error("send_message failed", e);
        acceptActiveTurnEventsRef.current = false;
        if (sessionIdRef.current) {
          forgetToolCallAnchor(toolCallAnchorsRef.current, sessionIdRef.current, null);
          forgetToolCallAnchor(
            toolCallAnchorsRef.current,
            sessionIdRef.current,
            taskIdRef.current,
          );
        }
        removeOptimisticUserMessage(optimisticMessageId);
        setInFlight(false);
        lastTurnActivityAtRef.current = Date.now();
        clearStreaming();
        setBootError(String(e));
      }
    },
    [
      addOptimisticUserMessage,
      apiMode,
      adoptSessionProfile,
      clearBackgroundHydrationTimer,
      drainQueuedAgentContext,
      refreshAgentContextFilesFromDisk,
      loadMountedSession,
      removeOptimisticUserMessage,
      rejectReadonlyBranchMutation,
      applySnapshotToolCalls,
      setReconciledMessages,
    ],
  );

  const send = useCallback(
    async (text: string, mode?: SendMode) => {
      if (rejectReadonlyBranchMutation("send")) return;
      if (inFlight) {
        traceWorkspace("send:queued-while-in-flight", {
          sessionId: sessionIdRef.current,
          pendingCount: pendingRef.current.length,
        });
        // Frontend queue — drains one-at-a-time when turn_complete clears
        // inFlight. We do NOT call inject_message here; injection only
        // makes sense mid tool-loop and is exposed as `actions.sendNow`.
        const queued: PendingMessage = {
          id: crypto.randomUUID(),
          content: text,
          timestamp: Date.now(),
        };
        setPending((prev) => {
          const next = [...prev, queued];
          pendingRef.current = next;
          return next;
        });
        return;
      }
      traceWorkspace("send:accepted", {
        sessionId: sessionIdRef.current,
        mounted: mountedRef.current,
      });
      await dispatch(text, mode);
    },
    [inFlight, dispatch, rejectReadonlyBranchMutation],
  );

  const continueSession = useCallback(async () => {
    if (rejectReadonlyBranchMutation("continue")) return;
    const targetSessionId = sessionIdRef.current;
    if (!targetSessionId || inFlightRef.current) return;

    traceWorkspace("continue:accepted", {
      sessionId: targetSessionId,
      mounted: mountedRef.current,
      messages: messagesRef.current.length,
    });
    clearBackgroundHydrationTimer();
    setInFlight(true);
    clearStreaming();
    activeTurnOutputStartedRef.current = false;
    partialChatHydrationSessionRef.current = null;
    seenTokenEventKeysRef.current.clear();
    lastTurnActivityAtRef.current = Date.now();
    acceptActiveTurnEventsRef.current = true;
    sessionEventDeltasActiveRef.current = true;

    let turnAnchor: ToolCallAnchor = {
      messageId: null,
      messageCount: messagesRef.current.length,
    };
    rememberToolCallAnchor(
      toolCallAnchorsRef.current,
      targetSessionId,
      null,
      turnAnchor,
    );

    try {
      if (!mountedRef.current) {
        traceWorkspace("continue:mount-session", { sessionId: targetSessionId });
        const init = await loadMountedSession(
          targetSessionId,
          navigationEpochRef.current,
        );
        mountedRef.current = init.agent_id !== "";
        if (init.session_id) {
          sessionIdRef.current = init.session_id;
          setSessionId(init.session_id);
          rememberActiveSessionId(init.session_id);
        }
        setSnapshot(init.snapshot);
        setReconciledMessages(init.snapshot.messages ?? [], {
          preserveExistingOnEmpty: true,
        });
        applySnapshotToolCalls(init.snapshot, "continue-mount-session", {
          preserveLiveRows: true,
        });
        adoptSessionProfile(init);
        turnAnchor = {
          messageId: null,
          messageCount: init.snapshot.messages?.length ?? messagesRef.current.length,
        };
        rememberToolCallAnchor(
          toolCallAnchorsRef.current,
          targetSessionId,
          null,
          turnAnchor,
        );
      }

      await drainQueuedAgentContext();
      await refreshAgentContextFilesFromDisk();
      acceptActiveTurnEventsRef.current = true;
      sessionEventDeltasActiveRef.current = true;
      setInFlight(true);
      lastTurnActivityAtRef.current = Date.now();
      const result = await continueSessionIpc(
        targetSessionId,
        navigationEpochRef.current,
        navigationClientIdRef.current,
      );
      traceWorkspace("continue:backend-ack", {
        sessionId: targetSessionId,
        taskId: result.task_id,
      });
      if (!acceptActiveTurnEventsRef.current) return;
      taskIdRef.current = result.task_id;
      rememberToolCallAnchor(
        toolCallAnchorsRef.current,
        targetSessionId,
        result.task_id,
        turnAnchor,
      );
    } catch (e) {
      traceWorkspace("continue:error", {
        sessionId: targetSessionId,
        error: String(e),
      });
      console.error("continue_session failed", e);
      acceptActiveTurnEventsRef.current = false;
      forgetToolCallAnchor(toolCallAnchorsRef.current, targetSessionId, null);
      forgetToolCallAnchor(
        toolCallAnchorsRef.current,
        targetSessionId,
        taskIdRef.current,
      );
      taskIdRef.current = null;
      setInFlight(false);
      lastTurnActivityAtRef.current = Date.now();
      clearStreaming();
      setBootError(String(e));
    }
  }, [
    clearBackgroundHydrationTimer,
    drainQueuedAgentContext,
    loadMountedSession,
    rejectReadonlyBranchMutation,
    refreshAgentContextFilesFromDisk,
    applySnapshotToolCalls,
    setReconciledMessages,
  ]);

  const sendNow = useCallback(async (text: string) => {
    if (rejectReadonlyBranchMutation("send-now")) return;
    if (!taskIdRef.current) return;
    try {
      await injectMessage(text, "now", sessionIdRef.current);
    } catch (e) {
      console.error("inject_message(now) failed", e);
    }
  }, [rejectReadonlyBranchMutation]);

  const sendQueuedNow = useCallback(async (ids?: string[]) => {
    if (rejectReadonlyBranchMutation("send-queued-now")) return;
    const idSet = ids ? new Set(ids) : null;
    const selected = pendingRef.current.filter(
      (message) => idSet == null || idSet.has(message.id),
    );
    if (selected.length === 0) return;
    if (!taskIdRef.current) return;

    const selectedIds = new Set(selected.map((message) => message.id));
    setPending((prev) => {
      const next = prev.filter((message) => !selectedIds.has(message.id));
      pendingRef.current = next;
      return next;
    });

    for (const message of selected) {
      try {
        await injectMessage(message.content, "now", sessionIdRef.current);
      } catch (e) {
        console.error("inject_message(now) failed", e);
        const failedIndex = selected.findIndex((item) => item.id === message.id);
        const remaining = selected.slice(failedIndex);
        setPending((prev) => {
          const next = [...remaining, ...prev];
          pendingRef.current = next;
          return next;
        });
        return;
      }
    }
  }, [rejectReadonlyBranchMutation]);

  const removeQueued = useCallback((id: string) => {
    setPending((prev) => {
      const next = prev.filter((m) => m.id !== id);
      pendingRef.current = next;
      return next;
    });
  }, []);

  const clearQueued = useCallback(() => {
    pendingRef.current = [];
    setPending([]);
  }, []);

  // Drain the pending queue when a turn finishes. Each item starts as a
  // fresh turn — same dispatch path as a manual send.
  useEffect(() => {
    if (inFlight) return;
    if (pending.length === 0) return;
    const head = pendingRef.current[0];
    if (!head) return;
    setPending((prev) => {
      const next =
        prev[0]?.id === head.id
          ? prev.slice(1)
          : prev.filter((message) => message.id !== head.id);
      pendingRef.current = next;
      return next;
    });
    void dispatch(head.content, undefined, {
      id: pendingUserMessageId(head.id),
      timestamp: head.timestamp,
    });
  }, [inFlight, pending.length, dispatch]);

  const inject = useCallback(
    async (text: string, priority: "now" | "later" = "later") => {
      if (rejectReadonlyBranchMutation("inject")) return;
      await injectMessage(text, priority, sessionIdRef.current);
    },
    [rejectReadonlyBranchMutation],
  );

  const stop = useCallback(async () => {
    const stoppedSessionId = sessionIdRef.current;
    const stoppedTaskId = taskIdRef.current;
    try {
      await stopSend(sessionIdRef.current);
    } catch (e) {
      console.error("stop_send failed", e);
    }
    // Defensive: don't trust turn_complete alone — if the backend drops
    // the event we'd be stuck inFlight forever. Clear locally too. The
    // task_id check on incoming turn_complete events guards against any
    // late "ok" arriving for a stopped task.
    if (stoppedSessionId) {
      forgetToolCallAnchor(
        toolCallAnchorsRef.current,
        stoppedSessionId,
        stoppedTaskId,
      );
      forgetToolCallAnchor(toolCallAnchorsRef.current, stoppedSessionId, null);
    }
    taskIdRef.current = null;
    acceptActiveTurnEventsRef.current = false;
    activeTurnOutputStartedRef.current = false;
    setInFlight(false);
    clearStreaming();
    seenTokenEventKeysRef.current.clear();
  }, []);

  const invokeScaffoldAction = useCallback(
    async (
      scaffoldType: string,
      operation: string,
      params: Record<string, unknown> = {},
    ) => {
      const targetSessionId = sessionIdRef.current;
      if (!mountedRef.current) {
        if (targetSessionId) {
          const init = await loadMountedSession(
            targetSessionId,
            navigationEpochRef.current,
          );
          mountedRef.current = init.agent_id !== "";
          if (init.session_id) {
            sessionIdRef.current = init.session_id;
            setSessionId(init.session_id);
            rememberActiveSessionId(init.session_id);
          }
          setSnapshot(init.snapshot);
          setReconciledMessages(init.snapshot.messages, {
            preserveExistingOnEmpty: true,
          });
          applySnapshotToolCalls(init.snapshot, "scaffold-mount-session", {
            preserveLiveRows: true,
          });
          adoptSessionProfile(init);
        } else if (activeProfile) {
          if (!activeProfile.bundle.provider) {
            throw new Error(
              "No provider configured for the active profile. Open Settings and pick a model.",
            );
          }
          const init = await initAgent(
            activeProfile.bundle.provider,
            activeProfile.bundle.scaffolds,
            targetSessionId,
            navigationEpochRef.current,
            navigationClientIdRef.current,
          );
          mountedRef.current = true;
          if (init.session_id) {
            sessionIdRef.current = init.session_id;
            setSessionId(init.session_id);
            rememberActiveSessionId(init.session_id);
          }
          setSnapshot(init.snapshot);
          setReconciledMessages(init.snapshot.messages);
          applySnapshotToolCalls(init.snapshot, "scaffold-init-agent", {
            preserveLiveRows: true,
          });
        } else {
          throw new Error("No active profile or session to mount.");
        }
      }

      const result = await invokeScaffoldIpc(
        scaffoldType,
        operation,
        params,
        sessionIdRef.current,
      );
      setSnapshot(result.snapshot);
      setReconciledMessages(result.snapshot.messages, {
        preserveExistingOnEmpty: true,
      });
      applySnapshotToolCalls(result.snapshot, "scaffold-invoke", {
        preserveLiveRows: inFlightRef.current,
      });
      return result.result;
    },
    [activeProfile, applySnapshotToolCalls, loadMountedSession, setReconciledMessages],
  );

  const listRewindSnapshotsAction = useCallback(async () => {
    const activeSessionId = sessionIdRef.current;
    if (activeSessionId && !mountedRef.current) {
      const init = await loadMountedSession(
        activeSessionId,
        navigationEpochRef.current,
      );
      if (sessionIdRef.current === activeSessionId) {
        mountedRef.current = init.agent_id !== "";
        taskIdRef.current = init.active_task_id ?? null;
        acceptActiveTurnEventsRef.current = Boolean(init.running);
        setInFlight(Boolean(init.running));
        setSnapshot(init.snapshot);
        setReconciledMessages(init.snapshot.messages ?? [], {
          preserveExistingOnEmpty: true,
        });
        applySnapshotToolCalls(init.snapshot, "list-rewind-mount", {
          preserveLiveRows: Boolean(init.running),
        });
      }
    }
    const result = await listRewindSnapshots(sessionIdRef.current);
    return result.snapshots;
  }, [applySnapshotToolCalls, loadMountedSession, setReconciledMessages]);

  const branchFromMessageAction = useCallback(
    async (
      messageOrdinal: number,
      options: {
        messageId?: string;
        mode?: "before" | "at";
        branchKind?: "manual_fork" | "edit_rerun" | "undo" | string;
      } = {},
    ) => {
      const parentSessionId = sessionIdRef.current;
      const branchKind = options.branchKind ?? "manual_fork";
      const branchReason =
        branchKind === "edit_rerun"
          ? `Lens edit rerun branch from message ${messageOrdinal}`
          : branchKind === "undo"
            ? `Lens undo branch from message ${messageOrdinal}`
            : `Lens conversation branch from message ${messageOrdinal}`;
      const forkRef = {
        kind: branchKind,
        reason: branchReason,
        message_ordinal: messageOrdinal,
        message_id: options.messageId ?? null,
        mode: options.mode ?? "at",
      };
      traceWorkspace("branch:request", {
        parentSessionId,
        messageOrdinal,
        messageId: options.messageId ?? null,
        mode: options.mode ?? null,
        branchKind,
        mounted: mountedRef.current,
        inFlight: inFlightRef.current,
        messageCount: messagesRef.current.length,
      });
      if (!parentSessionId) {
        traceWorkspace("branch:request-rejected", {
          reason: "missing-active-session",
          messageOrdinal,
        });
        throw new Error("No active session to branch.");
      }
      if (inFlightRef.current) {
        traceWorkspace("branch:request-rejected", {
          reason: "turn-in-flight",
          parentSessionId,
          messageOrdinal,
        });
        throw new Error("Stop the running turn before branching this session.");
      }

      const branchSessionId = crypto.randomUUID().replace(/-/g, "");
      const now = Date.now();
      const branchMessages = messagesRef.current
        .slice(0, Math.max(0, messageOrdinal))
        .map((message) => ({ ...message }));
      const branchToolCalls = toolCallsRef.current
        .filter((call) => {
          const count = call.anchorMessageCount;
          return typeof count === "number" && count <= messageOrdinal;
        })
        .map((call) => ({
          ...call,
          sessionId: branchSessionId,
        }));
      const branchSnapshot = snapshotWithScaffolds(
        snapshotRef.current?.scaffolds ?? [],
        branchMessages,
        snapshotRef.current,
      );

      traceWorkspace("branch:optimistic-create", {
        parentSessionId,
        branchSessionId,
        messageOrdinal,
        messages: branchMessages.length,
        toolCalls: branchToolCalls.length,
        scaffoldCount: branchSnapshot.scaffolds?.length ?? 0,
      });

      clearBackgroundHydrationTimer();
      navigationEpochRef.current += 1;
      hydrationPromiseRef.current = null;
      sessionIdRef.current = branchSessionId;
      setSessionId(branchSessionId);
      rememberActiveSessionId(branchSessionId);
      mountedRef.current = false;
      taskIdRef.current = null;
      acceptActiveTurnEventsRef.current = false;
      setInFlight(false);
      clearStreaming();
      seenTokenEventKeysRef.current.clear();
      setPending([]);
      setOptimisticUserMessages([]);
      setMessages(branchMessages);
      updateToolCalls(branchToolCalls);
      toolCallAnchorsRef.current.clear();
      queuedAgentContextPathsRef.current = new Set<string>();
      setQueuedAgentContextPaths(queuedAgentContextPathsRef.current);
      queuedAgentContextRemovalPathsRef.current = new Set<string>();
      setQueuedAgentContextRemovalPaths(
        queuedAgentContextRemovalPathsRef.current,
      );
      setSnapshot(branchSnapshot);

      window.dispatchEvent(
        new CustomEvent("lens:optimistic-session-upsert", {
          detail: {
            id: branchSessionId,
            title: "Branch",
            provider: activeProfile?.bundle.provider ?? "",
            scaffolds: activeProfile?.bundle.scaffolds ?? [],
            created_at: now,
            updated_at: now,
            parent_id: parentSessionId,
            branch_kind: "worker",
            fork_ref: forkRef,
            is_current: true,
            is_running: true,
            hydration_state: "branching",
          },
        }),
      );
      traceWorkspace("branch:optimistic-ui-committed", {
        parentSessionId,
        branchSessionId,
      });
      window.dispatchEvent(new CustomEvent("lens:sessions-refresh"));
      window.dispatchEvent(new CustomEvent("lens:composer-focus"));

      const branchReservation = reserveBranchSession({
        branch_session_id: branchSessionId,
        parent_session_id: parentSessionId,
        title: "Branch",
        provider: activeProfile?.bundle.provider ?? "",
        scaffolds: activeProfile?.bundle.scaffolds ?? [],
        branch_kind: "worker",
        fork_ref: forkRef,
      });

      const branchPromise = (async () => {
        let snapshots: RewindSnapshotMeta[] = [];
        try {
          traceWorkspace("branch:reserve:start", {
            parentSessionId,
            branchSessionId,
          });
          await branchReservation;
          traceWorkspace("branch:reserve:done", {
            parentSessionId,
            branchSessionId,
          });
          if (messageOrdinal <= 0) {
            traceWorkspace("branch:materialize-empty-start", {
              parentSessionId,
              branchSessionId,
            });
            if (sessionIdRef.current === branchSessionId) {
              mountedRef.current = false;
              setSnapshot(branchSnapshot);
              setReconciledMessages(branchMessages, {
                preserveExistingOnEmpty: true,
              });
              setInFlight(false);
              clearStreaming();
              setBootError(null);
            }
            return;
          }
          traceWorkspace("branch:materialize-parent-load:start", {
            parentSessionId,
            branchSessionId,
          });
          await loadMountedSession(parentSessionId, navigationEpochRef.current);
          traceWorkspace("branch:materialize-parent-load:done", {
            parentSessionId,
            branchSessionId,
          });
          let resolvedTarget: number | string | null = null;
          let resolvedBoundaryFound = false;
          if (options.messageId) {
            const resolved = await resolveRewindTargetForMessage(
              options.messageId,
              options.mode ?? "at",
              parentSessionId,
            );
            resolvedTarget = resolved.target;
            resolvedBoundaryFound =
              resolved.target != null || resolved.first_snapshot_id != null;
            traceWorkspace("branch:materialize-message-target", {
              parentSessionId,
              branchSessionId,
              messageId: options.messageId,
              mode: options.mode ?? "at",
              target: resolved.target,
              reason: resolved.reason ?? null,
              firstSnapshotId: resolved.first_snapshot_id ?? null,
              firstSnapshotIndex: resolved.first_snapshot_index ?? null,
              messageIsLatestInFirstSnapshot:
                resolved.message_is_latest_in_first_snapshot,
              snapshotCount: resolved.snapshot_count,
            });
          }
          const result = await listRewindSnapshots(parentSessionId);
          snapshots = result.snapshots;
          traceWorkspace("branch:materialize-snapshots", {
            parentSessionId,
            branchSessionId,
            snapshotCount: snapshots.length,
            messageOrdinal,
          });
          const target =
            resolvedBoundaryFound
              ? resolvedTarget
              : nearestSnapshotForMessageOrdinal(snapshots, messageOrdinal);
          if (target == null) {
            traceWorkspace("branch:materialize-no-target", {
              parentSessionId,
              branchSessionId,
              snapshotCount: snapshots.length,
              messageOrdinal,
              messageId: options.messageId ?? null,
            });
            if (sessionIdRef.current === branchSessionId) {
              mountedRef.current = false;
              setSnapshot(branchSnapshot);
              setReconciledMessages(branchMessages, {
                preserveExistingOnEmpty: true,
              });
              setInFlight(false);
              clearStreaming();
              setBootError(null);
            }
            return;
          }
          traceWorkspace("branch:materialize-rewind:start", {
            parentSessionId,
            branchSessionId,
            target,
          });
          const rewind = await rewindSessionIpc(target, {
            session_id: parentSessionId,
            fork_session_id: branchSessionId,
            context_only: true,
            reason: branchReason,
          });
          traceWorkspace("branch:materialize-rewind:done", {
            parentSessionId,
            branchSessionId,
            backendSessionId: rewind.session_id,
            messages: rewind.snapshot.messages?.length ?? 0,
          });

          persistSnapshotCache(branchSessionId, rewind.snapshot);
          if (sessionIdRef.current === branchSessionId) {
            mountedRef.current = true;
            setSnapshot(rewind.snapshot);
            setReconciledMessages(rewind.snapshot.messages ?? branchMessages, {
              preserveExistingOnEmpty: true,
            });
            applySnapshotToolCalls(rewind.snapshot, "branch-materialize-rewind");
            setInFlight(false);
            clearStreaming();
            setBootError(null);
          }
        } catch (e) {
          traceWorkspace("branch:materialize:error", {
            parentSessionId,
            branchSessionId,
            error: String(e),
            snapshotCount: snapshots.length,
          });
          console.error("optimistic branch materialization failed", e);
          if (sessionIdRef.current === branchSessionId) {
            mountedRef.current = false;
            setInFlight(false);
            clearStreaming();
            setBootError(`Branch is still local: ${String(e)}`);
          }
          throw e;
        } finally {
          traceWorkspace("branch:materialize:finish", {
            parentSessionId,
            branchSessionId,
            stillPending: pendingBranchesRef.current.has(branchSessionId),
          });
          pendingBranchesRef.current.delete(branchSessionId);
          window.dispatchEvent(new CustomEvent("lens:sessions-refresh"));
        }
      })();

      pendingBranchesRef.current.set(branchSessionId, branchPromise);
      branchPromise.catch(() => {});
    },
    [activeProfile, applySnapshotToolCalls, clearBackgroundHydrationTimer, loadMountedSession, setReconciledMessages],
  );

  const editMessageAction = useCallback(
    async (messageOrdinal: number, messageId: string, content: string) => {
      const visibleMessages = [
        ...messagesRef.current,
        ...optimisticUserMessagesRef.current,
      ].sort((a, b) => a.timestamp - b.timestamp);
      const explicitIndex = visibleMessages.findIndex((message) => message.id === messageId);
      const ordinalIndex =
        explicitIndex >= 0 ? explicitIndex : Math.max(0, messageOrdinal - 1);
      const target = visibleMessages[ordinalIndex];
      const isLatestUserMessage =
        target?.role === "user" &&
        target.id === messageId &&
        ordinalIndex === visibleMessages.length - 1;
      const canReviseActiveSend =
        inFlightRef.current &&
        isLatestUserMessage &&
        !activeTurnOutputStartedRef.current &&
        !streamingBufferRef.current &&
        !toolCallsRef.current.some((call) => call.taskId === taskIdRef.current);

      traceWorkspace("edit:request", {
        sessionId: sessionIdRef.current,
        messageOrdinal,
        messageId,
        inFlight: inFlightRef.current,
        outputStarted: activeTurnOutputStartedRef.current,
        canReviseActiveSend,
      });

      if (canReviseActiveSend) {
        const stoppedSessionId = sessionIdRef.current;
        const stoppedTaskId = taskIdRef.current;
        try {
          await stopSend(stoppedSessionId, { discard_started_turn: true });
        } catch (e) {
          console.error("stop_send for edit failed", e);
        }
        if (stoppedSessionId) {
          forgetToolCallAnchor(toolCallAnchorsRef.current, stoppedSessionId, stoppedTaskId);
          forgetToolCallAnchor(toolCallAnchorsRef.current, stoppedSessionId, null);
        }
        taskIdRef.current = null;
        acceptActiveTurnEventsRef.current = false;
        activeTurnOutputStartedRef.current = false;
        setInFlight(false);
        clearStreaming();
        seenTokenEventKeysRef.current.clear();
        updateToolCalls((prev) =>
          prev.filter((call) => call.taskId !== stoppedTaskId && call.anchorMessageId !== messageId),
        );
        setMessages((prev) => {
          let dropIndex = prev.findIndex((message) => message.id === messageId);
          if (dropIndex < 0) {
            for (let index = prev.length - 1; index >= 0; index -= 1) {
              const message = prev[index]!;
              if (message.role === "user" && message.content === content) {
                dropIndex = index;
                break;
              }
            }
          }
          const next =
            dropIndex >= 0
              ? prev.filter((_, index) => index !== dropIndex)
              : prev;
          messagesRef.current = next;
          return next;
        });
        let droppedOptimistic = false;
        optimisticUserMessagesRef.current = optimisticUserMessagesRef.current.filter(
          (message) => {
            if (message.id === messageId) return false;
            if (
              !droppedOptimistic &&
              message.role === "user" &&
              message.content === content &&
              message.baseMessageCount >= Math.max(0, messageOrdinal - 1)
            ) {
              droppedOptimistic = true;
              return false;
            }
            return true;
          },
        );
        setOptimisticUserMessages(optimisticUserMessagesRef.current);
      } else {
        await branchFromMessageAction(Math.max(0, messageOrdinal - 1), {
          messageId,
          mode: "before",
          branchKind: "edit_rerun",
        });
      }

      window.dispatchEvent(
        new CustomEvent("lens:composer-set-draft", {
          detail: { text: content },
        }),
      );
    },
    [branchFromMessageAction, clearStreaming],
  );

  const rewindToAction = useCallback(
    async (
      target: number | string,
      options: Omit<RewindSessionOptions, "session_id"> = {},
    ) => {
      if (inFlightRef.current) {
        throw new Error("Stop the running turn before rewinding this session.");
      }
      const result = await rewindSessionIpc(target, {
        ...options,
        session_id: sessionIdRef.current,
      });
      const branchSessionId = result.session_id;

      clearBackgroundHydrationTimer();
      navigationEpochRef.current += 1;
      hydrationPromiseRef.current = null;
      sessionIdRef.current = branchSessionId;
      setSessionId(branchSessionId);
      rememberActiveSessionId(branchSessionId);
      mountedRef.current = true;
      taskIdRef.current = null;
      acceptActiveTurnEventsRef.current = false;
      setInFlight(false);
      clearStreaming();
      seenTokenEventKeysRef.current.clear();
      setPending([]);
      setOptimisticUserMessages([]);
      updateToolCalls([]);
      toolCallAnchorsRef.current.clear();
      queuedAgentContextPathsRef.current = new Set<string>();
      setQueuedAgentContextPaths(queuedAgentContextPathsRef.current);
      queuedAgentContextRemovalPathsRef.current = new Set<string>();
      setQueuedAgentContextRemovalPaths(
        queuedAgentContextRemovalPathsRef.current,
      );
      setSnapshot(result.snapshot);
      setReconciledMessages(result.snapshot.messages ?? [], {
        preserveExistingOnEmpty: true,
      });
      applySnapshotToolCalls(result.snapshot, "rewind-session");
      persistSnapshotCache(branchSessionId, result.snapshot);
      getActiveProfile()
        .then(setActiveProfile)
        .catch(() => {});
      window.dispatchEvent(new CustomEvent("lens:sessions-refresh"));
    },
    [applySnapshotToolCalls, clearBackgroundHydrationTimer, setReconciledMessages],
  );

  const newChat = useCallback(async (options?: { projectId?: string | null }) => {
    clearBackgroundHydrationTimer();
    const epoch = navigationEpochRef.current + 1;
    navigationEpochRef.current = epoch;
    hydrationPromiseRef.current = null;
    partialChatHydrationSessionRef.current = null;
    pendingDraftProjectIdRef.current = options?.projectId ?? null;
    const draftProfileSync = clearCurrentSession(
      epoch,
      navigationClientIdRef.current,
    )
      .then(async (init) => {
        const fromInit = activeProfileFromInit(init);
        if (fromInit) return fromInit;
        return await getActiveProfile();
      })
      .then((profile) => {
        if (navigationEpochRef.current !== epoch || sessionIdRef.current !== null) {
          return profile;
        }
        setActiveProfile(profile);
        activeProfileRef.current = profile;
        setProfiles((prev) => ensureActiveProfileMeta(prev, profile));
        return profile;
      })
      .catch((error) => {
        console.error("clear_current_session failed", error);
        return null;
      })
      .finally(() => {
        if (draftProfileSyncRef.current === draftProfileSync) {
          draftProfileSyncRef.current = null;
        }
      });
    draftProfileSyncRef.current = draftProfileSync;
    acceptActiveTurnEventsRef.current = false;
    // Clear sessionId first so the cache-persist effect doesn't write
    // the empty reset over the outgoing session's cache. No backend session
    // is minted until the first send from this blank draft.
    forgetRememberedActiveSessionId(sessionIdRef.current);
    sessionIdRef.current = null;
    setSessionId(null);
    setActiveSessionMeta(null);
    setMessages([]);
    setOptimisticUserMessages([]);
    updateToolCalls([]);
    setChatHydrationStatus("idle");
    setChatViewport(null);
    setSessionUiState(null);
    clearStreaming();
    setPending([]);
    queuedAgentContextPathsRef.current = new Set<string>();
    setQueuedAgentContextPaths(queuedAgentContextPathsRef.current);
    queuedAgentContextRemovalPathsRef.current = new Set<string>();
    setQueuedAgentContextRemovalPaths(
      queuedAgentContextRemovalPathsRef.current,
    );
    setSnapshot(null);
    taskIdRef.current = null;
    setInFlight(false);
    mountedRef.current = false;
    setBootError(null);
  }, [clearBackgroundHydrationTimer]);

  const loadSessionAction = useCallback(async (id: string) => {
    if (
      sessionIdRef.current === id &&
      (mountedRef.current ||
        inFlightRef.current ||
        messagesRef.current.length > 0 ||
        toolCallsRef.current.length > 0)
    ) {
      traceWorkspace("load-session:reuse-active", {
        sessionId: id,
        mounted: mountedRef.current,
        inFlight: inFlightRef.current,
        messages: messagesRef.current.length,
        toolCalls: toolCallsRef.current.length,
      });
      return;
    }
    clearBackgroundHydrationTimer();
    const epoch = navigationEpochRef.current + 1;
    navigationEpochRef.current = epoch;
    partialChatHydrationSessionRef.current = null;
    const scheduleBackgroundHydration = () => {
      clearBackgroundHydrationTimer();
      backgroundHydrationTimerRef.current = window.setTimeout(() => {
        backgroundHydrationTimerRef.current = null;
        if (navigationEpochRef.current !== epoch) return;
        if (sessionIdRef.current !== id) return;
        loadMountedSession(id, epoch)
          .then((init) => {
            if (navigationEpochRef.current !== epoch) return;
            if (sessionIdRef.current !== id) return;
            setReconciledMessages(init.snapshot.messages ?? [], {
              preserveExistingOnEmpty: true,
            });
            setSnapshot(init.snapshot);
            applySnapshotToolCalls(init.snapshot, "load-session-background", {
              preserveLiveRows: Boolean(init.running),
            });
            setChatHydrationStatus("idle");
            mountedRef.current = init.agent_id !== "";
            taskIdRef.current = init.active_task_id ?? null;
            acceptActiveTurnEventsRef.current = Boolean(init.running);
            setInFlight(Boolean(init.running));
            adoptSessionProfile(init);
          })
          .catch((e) => {
            console.error("background load_session failed", e);
            if (navigationEpochRef.current === epoch && sessionIdRef.current === id) {
              setChatHydrationStatus("idle");
            }
          });
      }, 0);
    };
    clearStreaming();
    setPending([]);
    setOptimisticUserMessages([]);
    updateToolCalls([]);
    setChatViewport(null);
    setSessionUiState(null);
    queuedAgentContextPathsRef.current = new Set<string>();
    setQueuedAgentContextPaths(queuedAgentContextPathsRef.current);
    queuedAgentContextRemovalPathsRef.current = new Set<string>();
    setQueuedAgentContextRemovalPaths(
      queuedAgentContextRemovalPathsRef.current,
    );
    taskIdRef.current = null;
    acceptActiveTurnEventsRef.current = false;
    setInFlight(false);
    mountedRef.current = false;
    coldSessionIdsRef.current.delete(id);
    setBootError(null);
    sessionIdRef.current = id;
    setSessionId(id);
    setActiveSessionMeta((prev) => (prev?.id === id ? prev : null));
    rememberActiveSessionId(id);
    let selectedSession: SessionMeta | null = null;
    try {
      const res = await listSessions({ fallback: false });
      if (navigationEpochRef.current !== epoch || sessionIdRef.current !== id) {
        return;
      }
      selectedSession = res.sessions.find((session) => session.id === id) ?? null;
      setActiveSessionMeta(selectedSession);
      const view = readonlyBranchViewFromSession(selectedSession);
      readonlyBranchViewRef.current = view;
      setReadonlyBranchView(view);
      traceWorkspace(view ? "branchView:enter" : "branchView:exit", {
        sessionId: id,
        branchKind: selectedSession?.branch_kind ?? null,
        auxiliaryKind: selectedSession?.auxiliary_kind ?? null,
        parentSessionId: selectedSession?.parent_id ?? null,
      });
      if (view) {
        setMessages([]);
        toolCallsRef.current = [];
        updateToolCalls([]);
        setAuxiliaryBubbles([]);
        setChatHydrationStatus("pact");
        try {
          const auxSnapshot = await getAuxiliaryBranchTranscript(id);
          if (navigationEpochRef.current !== epoch || sessionIdRef.current !== id) {
            return;
          }
          const auxiliaryToolCalls = normalizeToolCallChips(auxSnapshot.tool_calls ?? []);
          setSnapshot(auxSnapshot);
          toolCallsRef.current = auxiliaryToolCalls;
          updateToolCalls(auxiliaryToolCalls);
          setReconciledMessages(auxSnapshot.messages ?? [], {
            preserveExistingOnEmpty: false,
          });
        } catch (error) {
          traceWorkspace("branchView:transcript-failed", {
            sessionId: id,
            error: String(error),
          });
        }
        if (navigationEpochRef.current !== epoch || sessionIdRef.current !== id) {
          return;
        }
        setChatHydrationStatus("idle");
        return;
      }
    } catch (error) {
      traceWorkspace("load-session:meta-refresh-failed", {
        sessionId: id,
        error: String(error),
      });
    }
    setMessages([]);
    setChatHydrationStatus("pact");
    void (async () => {
      await refreshChatFromPactStream(id, "load-session").catch(() => false);
      if (navigationEpochRef.current !== epoch) return;
      if (sessionIdRef.current !== id) return;
      scheduleBackgroundHydration();
    })();
  }, [
    clearBackgroundHydrationTimer,
    loadMountedSession,
    refreshChatFromPactStream,
  ]);

  const refreshContextAction = useCallback(async () => {
    const activeSessionId = sessionIdRef.current;
    try {
      const next = await getContext(activeSessionId);
      setSnapshot(next);
      if (activeSessionId) {
        persistSnapshotCache(activeSessionId, next);
      }
      return next;
    } catch (e) {
      setBootError(String(e));
      return null;
    }
  }, []);

  const switchProfile = useCallback(async (profileId: string) => {
    clearBackgroundHydrationTimer();
    navigationEpochRef.current += 1;
    const targetSessionId = sessionIdRef.current;
    const init = await applyProfile(profileId, targetSessionId);
    setSnapshot(init.snapshot);
    setReconciledMessages(init.snapshot.messages ?? [], {
      preserveExistingOnEmpty: true,
    });
    applySnapshotToolCalls(init.snapshot, "switch-profile");
    const active = await getActiveProfile();
    setActiveProfile(active);
    activeProfileRef.current = active;
    const nextMode = normalizeSendMode(active.bundle.call_mode);
    setApiMode(nextMode);
    apiModeRef.current = nextMode;
    taskIdRef.current = null;
    acceptActiveTurnEventsRef.current = false;
    setInFlight(false);
    clearStreaming();
    updateToolCalls([]);
    setChatViewport(null);
    setSessionUiState(null);
    setOptimisticUserMessages([]);
    queuedAgentContextPathsRef.current = new Set<string>();
    setQueuedAgentContextPaths(queuedAgentContextPathsRef.current);
    queuedAgentContextRemovalPathsRef.current = new Set<string>();
    setQueuedAgentContextRemovalPaths(
      queuedAgentContextRemovalPathsRef.current,
    );
    // apply_profile rebuilds the agent only if one was already mounted;
    // otherwise it leaves _agent=None. Force a fresh lazy mount on the
    // next send so the new profile actually takes effect.
    mountedRef.current = init.agent_id !== "";
  }, [applySnapshotToolCalls, clearBackgroundHydrationTimer, setReconciledMessages]);

  const setReasoningEffort = useCallback(
    async (effort: ReasoningEffort) => {
      const updates: Record<string, unknown> = { reasoning_effort: effort };
      if (effortRequiresReasoningModel(effort)) {
        updates.reasoning = true;
      }
      const settings = await updateAgentSettings(updates);
      setActiveProfile((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          bundle: {
            ...prev.bundle,
            agent_settings: {
              ...prev.bundle.agent_settings,
              ...settings.settings,
              reasoning_effort: effort,
            },
          },
        };
      });
      getActiveProfile()
        .then(setActiveProfile)
        .catch(() => {});
    },
    [],
  );

  const setModelProvider = useCallback(
    async (provider: string) => {
      let profile = activeProfileRef.current;
      if (!sessionIdRef.current && draftProfileSyncRef.current) {
        const syncedProfile = await draftProfileSyncRef.current;
        if (syncedProfile) profile = syncedProfile;
      }
      if (!profile) return;
      const bundle = profile.bundle;
      const updated = await saveCurrentProfileBundle({
        name: bundle.name,
        provider,
        scaffold_profile_id: bundle.scaffold_profile_id,
        instructions: bundle.instructions,
        scaffolds: bundle.scaffolds,
        scaffold_configs: bundle.scaffold_configs,
        call_mode: bundle.call_mode,
        agent_settings: {
          ...bundle.agent_settings,
          reasoning: false,
          reasoning_effort: "auto",
        },
        profile_id: null,
        session_id: sessionIdRef.current,
      });
      setActiveProfile(updated);
      activeProfileRef.current = updated;
      const nextMode = normalizeSendMode(updated.bundle.call_mode);
      setApiMode(nextMode);
      apiModeRef.current = nextMode;
      setProfiles((prev) => ensureActiveProfileMeta(prev, updated));
      mountedRef.current = false;
    },
    [],
  );

  const setApiModeAction = useCallback(async (mode: SendMode) => {
    const nextMode = normalizeSendMode(mode);
    setApiMode(nextMode);
    apiModeRef.current = nextMode;
    const profile = activeProfileRef.current;
    if (!profile) return;
    const bundle = profile.bundle;
    try {
      const updated = await saveCurrentProfileBundle({
        name: bundle.name,
        provider: bundle.provider,
        scaffold_profile_id: bundle.scaffold_profile_id,
        instructions: bundle.instructions,
        scaffolds: bundle.scaffolds,
        scaffold_configs: bundle.scaffold_configs,
        call_mode: nextMode,
        agent_settings: bundle.agent_settings,
        profile_id: null,
        session_id: sessionIdRef.current,
      });
      setActiveProfile(updated);
      activeProfileRef.current = updated;
      setProfiles((prev) => ensureActiveProfileMeta(prev, updated));
    } catch (e) {
      setBootError(String(e));
      void refreshActiveProfile();
    }
  }, [refreshActiveProfile]);

  const stream = useMemo<ChatStreamRow[]>(() => {
    const visibleOptimisticMessages = pruneResolvedOptimisticMessages(
      messages,
      optimisticUserMessages,
    );
    const committedOrOptimisticIds = new Set(
      [...messages, ...visibleOptimisticMessages].map((message) =>
        message.id,
      ),
    );
    const pendingMessages = pending
      .map(pendingMessageToChatMessage)
      .filter((message) => !committedOrOptimisticIds.has(message.id));
    const liveReasoningMessages: ChatMessage[] = streamingReasoning.trim()
      ? [
          {
            id: "live-provider-reasoning",
            role: "assistant",
            content: streamingReasoning,
            timestamp: streamingReasoningStartedAtRef.current ?? Date.now(),
            renderKind: "provider_reasoning",
            xmlKind: "none",
            metadata: {
              ephemeral: "live_provider_reasoning",
              channel: "reasoning",
              visibility: "displayable",
            },
          },
        ]
      : [];
    const liveOpaqueReasoningMessages: ChatMessage[] =
      streamingOpaqueReasoning && !streamingReasoning.trim()
        ? [
            {
              id: "live-provider-reasoning-opaque",
              role: "assistant",
              content: "opaque",
              timestamp: streamingOpaqueReasoningStartedAtRef.current ?? Date.now(),
              renderKind: "provider_reasoning_opaque",
              xmlKind: "none",
              metadata: {
                ephemeral: "live_provider_reasoning_opaque",
                channel: "reasoning",
                visibility: "opaque",
              },
            },
          ]
        : [];
    const liveThoughtMessages: ChatMessage[] = streamingThought.trim()
      ? [
          {
            id: "live-internal-thought",
            role: "assistant",
            content: internalThoughtXml(streamingThought),
            timestamp: streamingThoughtStartedAtRef.current ?? Date.now(),
            renderKind: "internal_thought",
            xmlKind: "internal_thoughts",
            metadata: {
              ephemeral: "live_internal_thought",
            },
          },
        ]
      : [];
    const messageItems: ChatMessageItem[] = [
      ...messages,
      ...visibleOptimisticMessages,
      ...pendingMessages,
      ...liveReasoningMessages,
      ...liveOpaqueReasoningMessages,
      ...liveThoughtMessages,
    ].map((m) => ({
      ...m,
      kind: "message",
    }));
    return buildChatStream(messageItems, toolCalls, auxiliaryBubbles);
  }, [
    messages,
    optimisticUserMessages,
    pending,
    streamingReasoning,
    streamingOpaqueReasoning,
    streamingThought,
    toolCalls,
    auxiliaryBubbles,
  ]);

  const value = useMemo<WorkspaceContextValue>(
    () => ({
      ready,
      bootError,
      sessionId,
      activeSessionMeta,
      snapshot,
      messages,
      toolCalls,
      stream,
      chatHydrationStatus,
      chatProjectionMode,
      chatViewport,
      sessionUiState,
      overseerStatus,
      readonlyBranchView,
      streaming,
      inFlight,
      pending,
      queuedAgentContextPaths,
      queuedAgentContextRemovalPaths,
      activeProfile,
      profiles,
      apiMode,
      reasoningEffort,
      actions: {
        send,
        sendNow,
        removeQueued,
        clearQueued,
        sendQueuedNow,
        inject,
        queueFileForAgentContext,
        removeFileFromAgentContext,
        stop,
        continueSession,
        newChat,
        loadSession: loadSessionAction,
        selectSession: loadSessionAction,
        switchProfile,
        refreshProfiles,
        setModelProvider,
        setApiMode: setApiModeAction,
        setChatProjectionMode: setChatProjectionModeAction,
        setReasoningEffort,
        invokeScaffold: invokeScaffoldAction,
        refreshContext: refreshContextAction,
        listRewindSnapshots: listRewindSnapshotsAction,
        branchFromMessage: branchFromMessageAction,
        editMessage: editMessageAction,
        rewindTo: rewindToAction,
        rememberSurfaceViewport,
      },
    }),
    [
      ready,
      bootError,
      sessionId,
      activeSessionMeta,
      snapshot,
      messages,
      toolCalls,
      stream,
      chatHydrationStatus,
      chatProjectionMode,
      chatViewport,
      sessionUiState,
      overseerStatus,
      readonlyBranchView,
      streaming,
      inFlight,
      pending,
      queuedAgentContextPaths,
      queuedAgentContextRemovalPaths,
      activeProfile,
      profiles,
      apiMode,
      reasoningEffort,
      send,
      sendNow,
      removeQueued,
      clearQueued,
      sendQueuedNow,
      inject,
      queueFileForAgentContext,
      removeFileFromAgentContext,
      stop,
      continueSession,
      newChat,
      loadSessionAction,
      switchProfile,
      refreshProfiles,
      setModelProvider,
      setApiModeAction,
      setChatProjectionModeAction,
      setReasoningEffort,
      invokeScaffoldAction,
      refreshContextAction,
      listRewindSnapshotsAction,
      branchFromMessageAction,
      editMessageAction,
      rewindToAction,
      rememberSurfaceViewport,
    ],
  );

  return (
    <WorkspaceContext.Provider value={value}>
      {children}
    </WorkspaceContext.Provider>
  );
}

export function useWorkspace(): WorkspaceContextValue {
  const ctx = useContext(WorkspaceContext);
  if (!ctx) throw new Error("useWorkspace must be used inside WorkspaceProvider");
  return ctx;
}

export function useScaffold(name: string): ScaffoldPanelData | null {
  const { snapshot } = useWorkspace();
  if (!snapshot || !snapshot.scaffolds) return null;
  return snapshot.scaffolds.find((s) => s.type === name) ?? null;
}

export function useScaffolds(): ScaffoldPanelData[] {
  const { snapshot } = useWorkspace();
  if (!snapshot || !snapshot.scaffolds) return [];
  return snapshot.scaffolds;
}
