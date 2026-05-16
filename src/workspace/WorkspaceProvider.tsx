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
  getCachedScaffolds,
  getSessionDetails,
  getSessionUiHydration,
  getActiveProfile,
  initAgent,
  injectMessage,
  invokeScaffold as invokeScaffoldIpc,
  listRewindSnapshots,
  listProfiles,
  listProviders,
  listSessions,
  listSessionToolTimelineEvents,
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
  setCachedScaffolds,
  stopSend,
  updateAgentSettings,
  upsertSessionUiState,
  replaceSessionUiRows,
  rewindSession as rewindSessionIpc,
  type ActiveProfileResult,
  type InitResult,
  type OverseerEvent,
  type ProfileMeta,
  type RewindSessionOptions,
  type RewindSnapshotMeta,
  type RuntimeEventMeta,
  type SendMode,
  type SessionDetailsResult,
  type SessionMeta,
  type ToolEvent,
} from "@/lib/ipc";
import type { SessionEvent, SessionUiState } from "@/lib/sessionEvents";
import {
  CHAT_CACHE_SCHEMA_VERSION,
  chatRowsToState,
  chatRowSignature,
  materializeChatRows,
  readChatCacheIdentity,
  readChatRows,
  replaceChatRows,
  sessionUiRowsToChatRows,
  toSessionUiRow,
  type ChatCacheIdentity,
  type ChatUiRow,
} from "@/lib/chatRowCache";
import { useSubscribe } from "@/lib/useSubscribe";
import {
  addFileManagerPath,
  collectFileManagerOpenPaths,
  hasFileManagerOpenPath,
  normalizeFileManagerPath,
} from "@/lib/fileManagerContextPaths";
import type {
  AuxiliaryChatBubble,
  ChatMessage,
  ChatStreamItem,
  ContextSnapshot,
  FileManagerState,
  ScaffoldPanelData,
  ToolCallChip,
} from "@/lib/types";

// IPC isolation boundary. Only this file imports from lib/ipc — every
// downstream surface and scaffold reads workspace state through hooks here.

const STALE_TURN_IDLE_MS = 10_000;
const STALE_TURN_POLL_MS = 5_000;
const STALE_TURN_CONFIRMATIONS = 2;
const CHAT_SURFACE = "chat";
const CHAT_HYDRATION_WINDOW = {
  surface: CHAT_SURFACE,
  stick_to_end: true,
  before: 500,
  after: 0,
};

function traceWorkspace(message: string, details?: Record<string, unknown>): void {
  const debugWindow = window as typeof window & {
    __lensDevTrace?: (level: string, message: string, details?: unknown) => void;
  };
  debugWindow.__lensDevTrace?.("workspace", message, details);
  if (!debugWindow.__lensDevTrace) {
    console.warn(`[lens-workspace] ${message}`, details ?? {});
  }
}

function traceToolEvent(message: string, details?: Record<string, unknown>): void {
  traceWorkspace(`tool-event ${message}`, details);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function stringFromUnknown(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function numberFromUnknown(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function overseerStatusFromEvent(ev: OverseerEvent): OverseerRuntimeStatus {
  const phase = ev.phase || "event";
  const result = isRecord(ev.result) ? ev.result : null;
  const durationMs = numberFromUnknown(ev.duration_ms);
  const kind = stringFromUnknown(ev.kind) ?? "wake";
  const reason = stringFromUnknown(ev.reason);
  const interventions = numberFromUnknown(result?.applied_interventions) ?? 0;
  const clearedTools = numberFromUnknown(result?.cleared_tool_calls) ?? 0;
  const clearedNotifications =
    numberFromUnknown(result?.cleared_notifications) ?? 0;
  const blocked = Boolean(result?.blocked);
  let label = "Overseer";
  let detail: string | null = reason;
  let active = false;
  let error: string | null = null;

  if (phase === "start") {
    label = "Overseer awake";
    active = true;
  } else if (phase === "end") {
    label =
      interventions > 0 || clearedTools > 0 || clearedNotifications > 0 || blocked
        ? "Overseer intervened"
        : "Overseer checked";
    detail = durationMs != null ? `${kind} · ${durationMs}ms` : kind;
  } else if (phase === "skip") {
    label = "Overseer skipped";
    detail = reason ?? "not mounted";
  } else if (phase === "error") {
    label = "Overseer error";
    error = stringFromUnknown(ev.error) ?? "overseer wake failed";
    detail = error;
  } else {
    label = `Overseer ${phase}`;
  }

  return {
    phase,
    label,
    detail,
    active,
    error,
    timestamp: numberFromUnknown(ev.timestamp_ms) ?? Date.now(),
    durationMs,
    taskId: stringFromUnknown(ev.task_id),
    result,
  };
}

function auxiliaryBubbleFromOverseerEvent(
  ev: OverseerEvent,
): AuxiliaryChatBubble {
  const status = overseerAuxiliaryStatus(ev.phase);
  const result = isRecord(ev.result) ? ev.result : null;
  const timestamp = numberFromUnknown(ev.timestamp_ms) ?? Date.now();
  const runId = stringFromUnknown(ev.run_id);
  const triggerId = stringFromUnknown(ev.trigger_id);
  return {
    id: `aux-overseer-${runId ?? triggerId ?? timestamp}`,
    kind: "auxiliary",
    auxKind: "overseer",
    name: "Overseer",
    phase: ev.phase || "event",
    status,
    summary: overseerAuxiliarySummary(ev, result),
    reason: stringFromUnknown(ev.reason),
    detail: overseerAuxiliaryDetail(ev, result),
    result,
    error: stringFromUnknown(ev.error),
    timestamp,
    runId,
    triggerId,
    branchSessionId: auxiliaryBranchSessionIdFromEvent(ev, result),
    targetBranchId:
      stringFromUnknown(ev.target_branch_id) ??
      stringFromUnknown(ev.branch_id) ??
      stringFromUnknown(result?.target_branch_id) ??
      stringFromUnknown(result?.targetBranchId),
    eventCount: ev.event_ids?.length,
  };
}

function auxiliaryBranchSessionIdFromEvent(
  ev: OverseerEvent,
  result: Record<string, unknown> | null,
): string | null {
  return (
    stringFromUnknown(ev.auxiliary_session_id) ??
    stringFromUnknown(ev.auxiliary_branch_id) ??
    stringFromUnknown(ev.branch_session_id) ??
    stringFromUnknown(result?.auxiliary_session_id) ??
    stringFromUnknown(result?.auxiliary_branch_id) ??
    stringFromUnknown(result?.branch_session_id) ??
    stringFromUnknown(result?.session_id) ??
    stringFromUnknown(ev.branch_id) ??
    null
  );
}

function overseerAuxiliaryStatus(
  phase: OverseerEvent["phase"],
): AuxiliaryChatBubble["status"] {
  if (phase === "start") return "running";
  if (phase === "skip") return "skipped";
  if (phase === "error") return "error";
  return "done";
}

function overseerAuxiliarySummary(
  ev: OverseerEvent,
  result: Record<string, unknown> | null,
): string {
  if (ev.phase === "start") {
    return "Loaded the worker context and started watching this turn.";
  }
  if (ev.phase === "skip") {
    return stringFromUnknown(ev.reason) ?? "Checked the worker context and stayed quiet.";
  }
  if (ev.phase === "error") {
    return stringFromUnknown(ev.error) ?? "Overseer failed while inspecting the turn.";
  }
  const interventions = numberFromUnknown(result?.applied_interventions) ?? 0;
  const blocked = Boolean(result?.blocked);
  if (blocked) return "Blocked the worker after inspecting its context.";
  if (interventions > 0) {
    return `Applied ${interventions} intervention${interventions === 1 ? "" : "s"} to the worker context.`;
  }
  return "Reviewed the worker context and let the turn continue.";
}

function overseerAuxiliaryDetail(
  ev: OverseerEvent,
  result: Record<string, unknown> | null,
): string | null {
  const kind = stringFromUnknown(ev.kind) ?? "wake";
  const durationMs = numberFromUnknown(ev.duration_ms);
  const pieces = [kind];
  const hop = numberFromUnknown(ev.hop);
  const toolCount = numberFromUnknown(ev.tool_count);
  if (hop != null) pieces.push(`hop ${hop}`);
  if (toolCount != null) pieces.push(`${toolCount} tools`);
  const clearedTools = numberFromUnknown(result?.cleared_tool_calls) ?? 0;
  const clearedNotifications =
    numberFromUnknown(result?.cleared_notifications) ?? 0;
  if (clearedTools > 0) pieces.push(`${clearedTools} tools cleared`);
  if (clearedNotifications > 0) {
    pieces.push(`${clearedNotifications} notes cleared`);
  }
  if (durationMs != null) pieces.push(`${durationMs}ms`);
  return pieces.join(" · ");
}

function upsertAuxiliaryBubble(
  prev: AuxiliaryChatBubble[],
  bubble: AuxiliaryChatBubble,
): AuxiliaryChatBubble[] {
  const index = prev.findIndex((item) => item.id === bubble.id);
  if (index < 0) return [...prev, bubble];
  const next = prev.slice();
  next[index] = {
    ...next[index],
    ...bubble,
    timestamp: Math.min(next[index]!.timestamp, bubble.timestamp),
  };
  return next;
}

function nestedRecord(
  value: Record<string, unknown> | null | undefined,
  key: string,
): Record<string, unknown> | null {
  const nested = value?.[key];
  return isRecord(nested) ? nested : null;
}

function sessionMeta(details?: SessionDetailsResult | null): Record<string, unknown> {
  return isRecord(details?.meta) ? details.meta : {};
}

function sessionProfileId(details?: SessionDetailsResult | null): string | null {
  const meta = sessionMeta(details);
  const profileSnapshot = nestedRecord(meta, "profile_snapshot");
  return (
    stringFromUnknown(meta.profile_id) ??
    stringFromUnknown(meta.source_profile_id) ??
    stringFromUnknown(profileSnapshot?.profile_id) ??
    stringFromUnknown(profileSnapshot?.source_profile_id) ??
    null
  );
}

function sessionHistoryId(sessionId: string, details?: SessionDetailsResult | null): string {
  const meta = sessionMeta(details);
  return (
    stringFromUnknown(meta.history_id) ??
    stringFromUnknown(meta.agent_id) ??
    stringFromUnknown(meta.id) ??
    sessionId
  );
}

function sessionCycleNumber(details?: SessionDetailsResult | null): number | null {
  const meta = sessionMeta(details);
  const currentCycle = nestedRecord(meta, "current_cycle");
  return (
    numberFromUnknown(meta.current_cycle_number) ??
    numberFromUnknown(meta.current_cycle) ??
    numberFromUnknown(currentCycle?.number) ??
    numberFromUnknown(currentCycle?.cycle) ??
    null
  );
}

function headMessageId(rows: readonly ChatUiRow[]): string | null {
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const messageId = rows[index]?.payload.message?.id;
    if (messageId) return messageId;
  }
  return null;
}

function messageRowCount(rows: readonly ChatUiRow[]): number {
  return rows.reduce(
    (total, row) => total + (row.kind === "message" ? 1 : 0),
    0,
  );
}

function sessionChatHead(details?: SessionDetailsResult | null): {
  message_count: number | null;
  head_message_id: string | null;
} | null {
  const chatHead = nestedRecord(sessionMeta(details), "chat_head");
  if (!chatHead) return null;
  return {
    message_count: numberFromUnknown(chatHead.message_count),
    head_message_id: stringFromUnknown(chatHead.head_message_id),
  };
}

function stringArrayFromUnknown(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

function profileBundleFromRecord(
  profileId: string | null,
  raw: Record<string, unknown> | null | undefined,
  fallbackProvider?: string | null,
): ActiveProfileResult | null {
  if (!raw) return null;
  const id =
    profileId ??
    stringFromUnknown(raw.source_profile_id) ??
    stringFromUnknown(raw.id);
  if (!id) return null;
  const callModeRaw = stringFromUnknown(raw.call_mode);
  const callMode =
    callModeRaw === "call" ||
    callModeRaw === "acall" ||
    callModeRaw === "stream" ||
    callModeRaw === "astream" ||
    callModeRaw === "events"
      ? callModeRaw
      : "call";
  const scaffoldConfigs = isRecord(raw.scaffold_configs)
    ? raw.scaffold_configs
    : {};
  const agentSettings = isRecord(raw.agent_settings) ? raw.agent_settings : {};
  return {
    profile_id: id,
    bundle: {
      id,
      name: stringFromUnknown(raw.name) ?? id,
      provider:
        stringFromUnknown(raw.provider) ?? fallbackProvider ?? "",
      scaffold_profile_id:
        stringFromUnknown(raw.scaffold_profile_id) ?? null,
      instructions:
        typeof raw.instructions === "string" ? raw.instructions : "",
      scaffolds: stringArrayFromUnknown(raw.scaffolds),
      scaffold_configs: scaffoldConfigs as Record<string, Record<string, unknown>>,
      call_mode: callMode as ActiveProfileResult["bundle"]["call_mode"],
      agent_settings: agentSettings,
      builtin: Boolean(raw.builtin),
      created_at: numberFromUnknown(raw.created_at) ?? 0,
      updated_at: numberFromUnknown(raw.updated_at) ?? 0,
    },
  };
}

function activeProfileFromInit(init: InitResult): ActiveProfileResult | null {
  return profileBundleFromRecord(
    init.profile_id ?? null,
    isRecord(init.profile_bundle) ? init.profile_bundle : null,
    init.provider,
  );
}

function sessionTerminalIsAssistant(session: SessionMeta | null | undefined) {
  const role =
    session?.terminal_chat_role ??
    session?.chat_head?.head_message_role ??
    null;
  return String(role ?? "").toLowerCase() === "assistant";
}

export interface ReadonlyBranchView {
  branchKind: "auxiliary";
  auxiliaryKind: string;
  parentSessionId: string;
  targetBranchId?: string | null;
  forkRef?: Record<string, unknown> | null;
}

function readonlyBranchViewFromSession(
  session: SessionMeta | null | undefined,
): ReadonlyBranchView | null {
  if (!session || session.branch_kind !== "auxiliary") return null;
  return {
    branchKind: "auxiliary",
    auxiliaryKind: session.auxiliary_kind ?? "auxiliary",
    parentSessionId: session.parent_id ?? session.id,
    targetBranchId: session.target_branch_id ?? null,
    forkRef: session.fork_ref ?? null,
  };
}

function chatCacheIdentityForRows(
  sessionId: string,
  rows: readonly ChatUiRow[],
  details?: SessionDetailsResult | null,
  options: { preferSessionHead?: boolean } = {},
): ChatCacheIdentity {
  const orderedRows = rows.slice().sort((a, b) => a.seq - b.seq);
  const head = orderedRows[orderedRows.length - 1] ?? null;
  const authoritativeHead = options.preferSessionHead
    ? sessionChatHead(details)
    : null;
  return {
    schema_version: CHAT_CACHE_SCHEMA_VERSION,
    session_id: sessionId,
    history_id: sessionHistoryId(sessionId, details),
    profile_id: sessionProfileId(details),
    current_cycle_number: sessionCycleNumber(details),
    row_count: orderedRows.length,
    message_count:
      authoritativeHead?.message_count ?? messageRowCount(orderedRows),
    head_row_id: head?.row_id ?? null,
    head_message_id:
      authoritativeHead?.head_message_id ?? headMessageId(orderedRows),
  };
}

function sameChatCacheIdentity(
  expected: ChatCacheIdentity,
  actual?: ChatCacheIdentity | null,
): boolean {
  if (!actual) return false;
  return (
    actual.schema_version === CHAT_CACHE_SCHEMA_VERSION &&
    actual.session_id === expected.session_id &&
    (actual.history_id ?? null) === (expected.history_id ?? null) &&
    (actual.profile_id ?? null) === (expected.profile_id ?? null) &&
    (actual.current_cycle_number ?? null) ===
      (expected.current_cycle_number ?? null) &&
    actual.row_count === expected.row_count &&
    (actual.message_count ?? null) === (expected.message_count ?? null) &&
    (actual.head_row_id ?? null) === (expected.head_row_id ?? null) &&
    (actual.head_message_id ?? null) === (expected.head_message_id ?? null)
  );
}

function chatCacheIdentityFromUiState(
  state?: SessionUiState | null,
): ChatCacheIdentity | null {
  const identity = state?.payload?.chat_cache_identity;
  if (!isRecord(identity)) return null;
  if (typeof identity.session_id !== "string") return null;
  if (numberFromUnknown(identity.schema_version) !== CHAT_CACHE_SCHEMA_VERSION) {
    return null;
  }
  return {
    schema_version: CHAT_CACHE_SCHEMA_VERSION,
    session_id: identity.session_id,
    history_id: stringFromUnknown(identity.history_id),
    profile_id: stringFromUnknown(identity.profile_id),
    current_cycle_number: numberFromUnknown(identity.current_cycle_number),
    row_count: numberFromUnknown(identity.row_count) ?? 0,
    message_count: numberFromUnknown(identity.message_count),
    head_row_id: stringFromUnknown(identity.head_row_id),
    head_message_id: stringFromUnknown(identity.head_message_id),
  };
}

function rememberActiveSessionId(sessionId: string): void {
  void sessionId;
}

function forgetRememberedActiveSessionId(sessionId?: string | null): void {
  void sessionId;
}

function removeLocalSessionCaches(sessionId: string): void {
  void sessionId;
}

function normalizeProjectedToolCall(
  item: ToolCallChip,
  sessionId?: string | null,
): ToolCallChip {
  const timestamp =
    typeof item.timestamp === "number"
      ? item.timestamp
      : typeof item.startedAtMs === "number"
        ? item.startedAtMs
        : Date.now();
  return {
    ...item,
    kind: "tool_call",
    params: item.params && typeof item.params === "object" ? item.params : {},
    status: item.status ?? "running",
    timestamp,
    sessionId: item.sessionId ?? sessionId ?? null,
    rowSource: item.rowSource ?? "projector",
  };
}

function upsertProjectedToolCall(
  prev: ToolCallChip[],
  item: ToolCallChip,
): ToolCallChip[] {
  const existingIndex = prev.findIndex((call) => {
    if (call.id === item.id) return true;
    if (item.toolCallId && call.toolCallId === item.toolCallId) return true;
    if (item.signature && call.signature === item.signature) return true;
    return false;
  });
  if (existingIndex >= 0) {
    const next = [...prev];
    next[existingIndex] = {
      ...next[existingIndex],
      ...item,
      id: item.id,
      rowSource: item.rowSource ?? "projector",
    };
    return next.slice().sort(compareToolCalls);
  }
  return [...prev, item].sort(compareToolCalls);
}

export interface PendingMessage {
  id: string;
  content: string;
}

interface OptimisticUserMessage extends ChatMessage {
  baseMessageCount: number;
}

type ChatMessageItem = ChatMessage & { kind: "message" };
type ChatHydrationStatus = "idle" | "checking-cache" | "pact";
export type OverseerRuntimeStatus =
  | {
      phase: "start" | "end" | "skip" | "error" | string;
      label: string;
      detail: string | null;
      active: boolean;
      error: string | null;
      timestamp: number;
      durationMs: number | null;
      taskId: string | null;
      result: Record<string, unknown> | null;
    };

interface ToolCallAnchor {
  messageId: string | null;
  messageCount: number;
}

interface HiddenToolStart {
  params: Record<string, unknown>;
  anchor: ToolCallAnchor | null;
  timestamp: number;
}

interface WorkspaceState {
  ready: boolean;
  bootError: string | null;
  // Active session id — drives the message cache key. Null until the
  // backend's `is_current` session is discovered at boot or until
  // loadSession is called.
  sessionId: string | null;
  activeSessionMeta: SessionMeta | null;
  snapshot: ContextSnapshot | null;
  messages: ChatMessage[];
  // Tool-call chips accumulated from the backend's `tool_event` stream
  // (start / end / error). Snapshot.messages doesn't include tool calls,
  // so chat history interleaves these with messages by turn anchor via
  // `stream`. Persists across turns; reset on profile switch.
  toolCalls: ToolCallChip[];
  // Interleaved chat stream (messages + tool calls) in transcript order.
  // The single source of truth for ChatHistory rendering.
  stream: ChatStreamItem[];
  chatHydrationStatus: ChatHydrationStatus;
  chatViewport: Record<string, unknown> | null;
  sessionUiState: SessionUiState | null;
  overseerStatus: OverseerRuntimeStatus | null;
  readonlyBranchView: ReadonlyBranchView | null;
  // Live token-by-token assistant text, accumulated mid-turn from the
  // backend's `token` event. Cleared at turn_complete (the final message
  // lands in `messages` via the snapshot). Empty string = no streaming
  // text yet (use this + inFlight to drive the thinking indicator).
  streaming: string;
  inFlight: boolean;
  // Frontend queue. Messages submitted while a turn is in flight pile up
  // here and drain one-at-a-time as each turn completes — each as a fresh
  // send_message turn. inject_message (mid-tool-loop) is a separate
  // explicit affordance via `actions.sendNow`.
  pending: PendingMessage[];
  // User-staged file paths that should be read into file_manager before
  // the next assistant turn. This is UI-visible scaffold intent; once the
  // live scaffold state contains the path, surfaces render it as loaded.
  queuedAgentContextPaths: Set<string>;
  // User-staged file paths that should be closed out of file_manager before
  // the next assistant turn. Pending adds are cancelled immediately instead.
  queuedAgentContextRemovalPaths: Set<string>;
  activeProfile: ActiveProfileResult | null;
  profiles: ProfileMeta[];
  // Selected dispatch mode for the Composer's send button. Hoisted here
  // so the docked + floating composers stay in sync without prop-drilling.
  apiMode: SendMode;
  reasoningEffort: ReasoningEffort;
}

interface WorkspaceActions {
  // Default mode = workspace-level apiMode; explicit `mode` arg overrides.
  // While a turn is in flight, this enqueues onto the frontend `pending`
  // list — drained when the turn completes.
  send: (text: string, mode?: SendMode) => Promise<void>;
  // Explicit power-user "send now": inject_message("now") routes through
  // the agent's between-hops yield queue so an in-flight tool loop sees
  // the message at its next yield. No-op when no turn is running.
  sendNow: (text: string) => Promise<void>;
  // Drop / clear queued items.
  removeQueued: (id: string) => void;
  clearQueued: () => void;
  sendQueuedNow: (ids?: string[]) => Promise<void>;
  inject: (text: string, priority?: "now" | "later") => Promise<void>;
  queueFileForAgentContext: (path: string) => void;
  removeFileFromAgentContext: (path: string) => void;
  stop: () => Promise<void>;
  continueSession: () => Promise<void>;
  // Start a blank local draft. This intentionally does not call
  // `new_session`; the session is only minted when the user sends a
  // message from the draft.
  newChat: () => Promise<void>;
  // Switch to an existing session — backend rebuilds the agent from
  // that session's profile + replays history. Wipes local stream
  // state; messages get repopulated from the loaded snapshot.
  loadSession: (sessionId: string) => Promise<void>;
  switchProfile: (profileId: string) => Promise<void>;
  refreshProfiles: () => Promise<void>;
  setModelProvider: (provider: string) => Promise<void>;
  setApiMode: (mode: SendMode) => void;
  setReasoningEffort: (effort: ReasoningEffort) => Promise<void>;
  selectSession: (sessionId: string) => Promise<void>;
  // User → scaffold direction. This is intentionally routed through the
  // workspace provider so the returned snapshot refreshes every scaffold UI.
  invokeScaffold: (
    scaffoldType: string,
    operation: string,
    params?: Record<string, unknown>,
  ) => Promise<unknown>;
  refreshContext: () => Promise<ContextSnapshot | null>;
  listRewindSnapshots: () => Promise<RewindSnapshotMeta[]>;
  branchFromMessage: (
    messageOrdinal: number,
    options?: { messageId?: string; mode?: "before" | "at" },
  ) => Promise<void>;
  rewindTo: (
    target: number | string,
    options?: Omit<RewindSessionOptions, "session_id">,
  ) => Promise<void>;
  rememberSurfaceViewport: (
    surface: string,
    viewport: Record<string, unknown>,
    state?: Record<string, unknown>,
  ) => void;
}

type WorkspaceContextValue = WorkspaceState & { actions: WorkspaceActions };
export type ReasoningEffort =
  | "none"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "auto";

function effortRequiresReasoningModel(value: ReasoningEffort) {
  return value !== "auto" && value !== "none";
}

const WorkspaceContext = createContext<WorkspaceContextValue | null>(null);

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
  const reasoningEffort = normalizeReasoningEffort(
    activeProfile?.bundle.agent_settings?.reasoning_effort,
  );
  const [streaming, setStreaming] = useState("");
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
  const readonlyBranchViewRef = useRef<ReadonlyBranchView | null>(null);
  const taskIdRef = useRef<string | null>(null);
  const inFlightRef = useRef(inFlight);
  const apiModeRef = useRef(apiMode);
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
  const streamingBufferRef = useRef("");
  const streamingFrameRef = useRef<number | null>(null);
  const persistedChatRowSignaturesRef = useRef(
    new Map<string, Map<string, string>>(),
  );
  const chatCachePersistSeqRef = useRef(new Map<string, number>());
  const sessionDetailsCacheRef = useRef(
    new Map<string, SessionDetailsResult | null>(),
  );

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

  const flushStreamingBuffer = useCallback(() => {
    streamingFrameRef.current = null;
    const buffered = streamingBufferRef.current;
    if (!buffered) return;
    streamingBufferRef.current = "";
    setStreaming((current) => current + buffered);
  }, []);

  const appendStreamingDelta = useCallback(
    (delta: string) => {
      if (!delta) return;
      streamingBufferRef.current += delta;
      if (streamingFrameRef.current != null) return;
      streamingFrameRef.current = window.requestAnimationFrame(flushStreamingBuffer);
    },
    [flushStreamingBuffer],
  );

  const clearStreaming = useCallback(() => {
    streamingBufferRef.current = "";
    if (streamingFrameRef.current != null) {
      window.cancelAnimationFrame(streamingFrameRef.current);
      streamingFrameRef.current = null;
    }
    setStreaming("");
  }, []);

  useEffect(() => {
    return () => {
      if (streamingFrameRef.current != null) {
        window.cancelAnimationFrame(streamingFrameRef.current);
        streamingFrameRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    sessionIdRef.current = sessionId;
  }, [sessionId]);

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
        const reconciled = reconcileChatMessages(
          normalizedMessages,
          prev,
          optimisticUserMessagesRef.current,
        );
        return chatMessagesRenderEqual(prev, reconciled) ? prev : reconciled;
      });
    },
    [],
  );

  const getSessionDetailsForChatCache = useCallback(
    async (id: string, options: { refresh?: boolean } = {}) => {
      if (!options.refresh && sessionDetailsCacheRef.current.has(id)) {
        return sessionDetailsCacheRef.current.get(id) ?? null;
      }
      try {
        const details = await getSessionDetails(id);
        sessionDetailsCacheRef.current.set(id, details);
        return details;
      } catch (error) {
        traceWorkspace("chat-cache:details-failed", {
          sessionId: id,
          error: String(error),
        });
        sessionDetailsCacheRef.current.set(id, null);
        return null;
      }
    },
    [],
  );

  const validateCachedChatRows = useCallback(
    async (
      id: string,
      rows: ChatUiRow[],
      storedIdentity: ChatCacheIdentity | null,
      source: "indexeddb" | "sqlite",
    ) => {
      if (rows.length === 0) return false;
      const details = await getSessionDetailsForChatCache(id);
      const expected = chatCacheIdentityForRows(id, rows, details, {
        preferSessionHead: true,
      });
      const valid = sameChatCacheIdentity(expected, storedIdentity);
      traceWorkspace(valid ? "chat-cache:valid" : "chat-cache:invalid", {
        sessionId: id,
        source,
        expected,
        actual: storedIdentity,
      });
      return valid;
    },
    [getSessionDetailsForChatCache],
  );

  const applyCachedChatRows = useCallback(
    (
      id: string,
      rows: ChatUiRow[],
      epoch: number | undefined,
      source: "indexeddb" | "sqlite",
    ) => {
      if (epoch !== undefined && navigationEpochRef.current !== epoch) {
        return false;
      }
      if (sessionIdRef.current !== id || rows.length === 0) return false;
      const hydrated = chatRowsToState(rows);
      traceWorkspace("chat-cache:hydrate", {
        sessionId: id,
        source,
        rows: rows.length,
        messages: hydrated.messages.length,
        toolCalls: hydrated.toolCalls.length,
      });
      messagesRef.current = hydrated.messages;
      toolCallsRef.current = hydrated.toolCalls;
      setMessages(hydrated.messages);
      setToolCalls(hydrated.toolCalls);
      setChatHydrationStatus("idle");
      return true;
    },
    [],
  );

  const hydrateScaffoldsFromCache = useCallback(
    async (id: string, epoch: number | undefined) => {
      const cached = await getCachedScaffolds(id);
      if (epoch !== undefined && navigationEpochRef.current !== epoch) {
        return false;
      }
      if (sessionIdRef.current !== id) return false;
      const scaffolds = cached.scaffolds ?? [];
      if (scaffolds.length === 0) return false;
      traceWorkspace("scaffold-cache:hydrate", {
        sessionId: id,
        scaffolds: scaffolds.map((item) => item.type ?? item.id),
      });
      setSnapshot((previous) =>
        snapshotWithScaffolds(scaffolds, messagesRef.current, previous),
      );
      return true;
    },
    [],
  );

  const hydrateChatRowsFromHotCache = useCallback(
    async (id: string, epoch: number | undefined) => {
      const rows = await readChatRows(id);
      const identity = await readChatCacheIdentity(id);
      if (!(await validateCachedChatRows(id, rows, identity, "indexeddb"))) {
        return false;
      }
      return applyCachedChatRows(id, rows, epoch, "indexeddb");
    },
    [applyCachedChatRows, validateCachedChatRows],
  );

  const hydrateChatRowsFromDurableCache = useCallback(
    async (id: string, epoch: number | undefined) => {
      const hydration = await getSessionUiHydration(id, [CHAT_HYDRATION_WINDOW]);
      if (epoch !== undefined && navigationEpochRef.current !== epoch) {
        return false;
      }
      if (sessionIdRef.current !== id) return false;
      setSessionUiState(hydration.state ?? null);
      const rows = sessionUiRowsToChatRows(hydration.rows[CHAT_SURFACE] ?? []);
      const identity = chatCacheIdentityFromUiState(hydration.state);
      if (!(await validateCachedChatRows(id, rows, identity, "sqlite"))) {
        return false;
      }
      const hydrated = chatRowsToState(rows);
      if (hydrated.messages.length > 0 && hydrated.toolCalls.length === 0) {
        const repairedToolCalls = await hydrateToolCallsFromSessionEvents(
          id,
          hydrated.messages,
        );
        if (repairedToolCalls.length > 0) {
          const repairedStream = buildChatStream(
            hydrated.messages.map((message) => ({ ...message, kind: "message" })),
            repairedToolCalls,
          );
          const repairedRows = materializeChatRows(id, repairedStream);
          const repairedIdentity = chatCacheIdentityForRows(
            id,
            repairedRows,
            await getSessionDetailsForChatCache(id, { refresh: true }),
          );
          traceWorkspace("chat-cache:repair-tools-from-events", {
            sessionId: id,
            rows: repairedRows.length,
            messages: hydrated.messages.length,
            toolCalls: repairedToolCalls.length,
          });
          if (rows.length > 0) {
            void replaceChatRows(id, repairedRows, repairedIdentity).catch(
              (error) => {
                console.error("chat row repaired hot-cache replace failed", error);
              },
            );
            void replaceSessionUiRows(
              id,
              CHAT_SURFACE,
              repairedRows.map(toSessionUiRow),
            ).catch((error) => {
              console.error(
                "chat row repaired durable-cache replace failed",
                error,
              );
            });
            void upsertSessionUiState(id, {
              payload: { chat_cache_identity: repairedIdentity },
            }).catch((error) => {
              console.error(
                "chat row repaired identity persist failed",
                error,
              );
            });
          }
          return applyCachedChatRows(id, repairedRows, epoch, "sqlite");
        }
      }
      if (rows.length > 0) {
        void replaceChatRows(id, rows, identity).catch((error) => {
          console.error("chat row hot-cache replace failed", error);
        });
      }
      return applyCachedChatRows(id, rows, epoch, "sqlite");
    },
    [applyCachedChatRows, getSessionDetailsForChatCache, validateCachedChatRows],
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
      setProfiles(ensureActiveProfileMeta(list.profiles, active));
    } catch (e) {
      setBootError(String(e));
    }
  }, []);

  const adoptSessionProfile = useCallback((init: InitResult) => {
    const sessionProfile = activeProfileFromInit(init);
    if (!sessionProfile) return false;
    setActiveProfile(sessionProfile);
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

        const init = await applyProfile(active.profile_id);
        if (cancelled) return;
        setSnapshot(init.snapshot);
        setReconciledMessages(init.snapshot.messages ?? [], {
          preserveExistingOnEmpty: true,
        });

        setActiveProfile(active);
        setProfiles((prev) => ensureActiveProfileMeta(prev, active));
        mountedRef.current = init.agent_id !== "";
        setReady(true);
      } catch (e) {
        if (!cancelled) setBootError(String(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [setReconciledMessages]);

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
        if (eventSessionId) persistSnapshotCache(eventSessionId, snap);
        return;
      }
      lastTurnActivityAtRef.current = Date.now();
      setSnapshot(snap);
      if (eventSessionId) persistSnapshotCache(eventSessionId, snap);
      if (snap.messages) {
        setReconciledMessages(snap.messages, {
          preserveExistingOnEmpty: true,
        });
      }
    }).then((u) => {
      unlisten = u;
    });
    return () => unlisten?.();
  }, [setReconciledMessages]);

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
      if (assistantCompleted || explicitlyStopped) {
        setToolCalls((prev) => {
          return finalizeRunningToolCalls(
            prev,
            payload.task_id,
            payload.status,
            payload.error,
          );
        });
      }
      if (payload.snapshot) {
        setSnapshot(payload.snapshot);
        setReconciledMessages(payload.snapshot.messages, {
          preserveExistingOnEmpty: true,
        });
      }
      if (assistantCompleted && payload.message) {
        setReconciledMessages(
          appendTurnCompleteMessage(
            messagesRef.current,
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
  }, [setReconciledMessages]);

  // Live token stream — appended into `streaming` for ChatHistory to
  // render as an in-progress assistant turn. Wiped at turn_complete; the
  // final message now comes directly on turn_complete, with snapshots still
  // accepted when the backend has one ready.
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    onToken((delta, meta) => {
      if (!runtimeEventMatchesActiveSession(meta, sessionIdRef.current)) return;
      if (!acceptActiveTurnEventsRef.current) return;
      const eventKey = runtimeTokenEventKey(meta);
      if (eventKey) {
        if (seenTokenEventKeysRef.current.has(eventKey)) return;
        seenTokenEventKeysRef.current.add(eventKey);
      }
      lastTurnActivityAtRef.current = Date.now();
      appendStreamingDelta(delta);
    }).then((u) => {
      unlisten = u;
    });
    return () => unlisten?.();
  }, []);

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    onOverseerEvent((ev) => {
      if (!runtimeEventMatchesActiveSession(ev, sessionIdRef.current)) return;
      setOverseerStatus(overseerStatusFromEvent(ev));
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

  // Legacy fallback for older backends that emit only raw tool_event payloads.
  // Once an event carries a backend-projected item, this path stays read-only
  // so React does not create a second visible row for the same lifecycle.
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
	        lastTurnActivityAtRef.current = Date.now();
	        setToolCalls((prev) => {
	          return upsertProjectedToolCall(prev, projected);
	        });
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
      lastTurnActivityAtRef.current = Date.now();
      setToolCalls((prev) => {
        return mergeToolEvent(
          prev,
          ev,
          anchor,
          hiddenToolStartsRef.current,
        );
      });
    }).then((u) => {
      if (disposed) u();
      else unlisten = u;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  // New canonical event stream. Legacy token/tool/snapshot listeners still
  // drive visible rendering during migration, but this confirms events arrive
  // as append-only facts and gives the workspace one place to hang future
  // event-log projections.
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
  }, []);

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
        const cur = res.sessions.find((s) => s.is_current) ?? res.sessions[0];
        if (!cur) return;

        sessionIdRef.current = cur.id;
        setSessionId(cur.id);
        setActiveSessionMeta(cur);
        rememberActiveSessionId(cur.id);
        setInFlight(Boolean(cur.is_running));
        acceptActiveTurnEventsRef.current = Boolean(cur.is_running);
        taskIdRef.current = cur.active_task_id ?? null;
        setToolCalls([]);
        setChatHydrationStatus("checking-cache");
        void (async () => {
          const epoch = navigationEpochRef.current;
          void hydrateScaffoldsFromCache(cur.id, epoch).catch(() => false);
          const hot = await hydrateChatRowsFromHotCache(cur.id, epoch).catch(
            () => false,
          );
          if (hot) return;
          const durable = await hydrateChatRowsFromDurableCache(
            cur.id,
            epoch,
          ).catch(() => false);
          if (durable) return;
          if (cancelled || sessionIdRef.current !== cur.id) return;
          setChatHydrationStatus("pact");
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
            setChatHydrationStatus("idle");
            setReconciledMessages(init.snapshot.messages, {
              preserveExistingOnEmpty: true,
            });
            taskIdRef.current = init.active_task_id ?? null;
            acceptActiveTurnEventsRef.current = Boolean(init.running);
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
    hydrateChatRowsFromDurableCache,
    hydrateChatRowsFromHotCache,
    hydrateScaffoldsFromCache,
    loadMountedSession,
    setReconciledMessages,
  ]);

  const clearActiveTurnFromSessionState = useCallback(
    (activeSessionId: string | null, activeTaskId: string | null | undefined) => {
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
      setToolCalls((prev) => {
        return finalizeRunningToolCalls(prev, taskId, "stopped");
      });
    },
    [],
  );

  const syncActiveRunningStateFromSession = useCallback(
    (session: SessionMeta) => {
      if (session.id !== sessionIdRef.current) return;
      if (session.is_running) {
        taskIdRef.current = session.active_task_id ?? taskIdRef.current;
        acceptActiveTurnEventsRef.current = true;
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
        setToolCalls([]);
        void hydrateChatRowsFromHotCache(cur.id, navigationEpochRef.current)
          .catch(() => {});
        void hydrateChatRowsFromDurableCache(cur.id, navigationEpochRef.current)
          .catch(() => {});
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

  const addOptimisticUserMessage = useCallback((content: string) => {
    const message: OptimisticUserMessage = {
      id: `optimistic-user-${crypto.randomUUID()}`,
      role: "user",
      content,
      timestamp: Date.now(),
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
      } catch (e) {
        console.error("file_manager.read refresh failed", e);
      }
    }
  }, [setReconciledMessages]);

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
    async (text: string, mode?: SendMode) => {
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
      const optimisticMessageId = addOptimisticUserMessage(text);
      let turnAnchor: ToolCallAnchor = {
        messageId: optimisticMessageId,
        messageCount: turnBaseMessageCount + 1,
      };
      if (targetSessionId) {
        rememberToolCallAnchor(
          toolCallAnchorsRef.current,
          targetSessionId,
          null,
          turnAnchor,
        );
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
                activeProfile?.bundle.provider
              ) {
                init = await initAgent(
                  activeProfile.bundle.provider,
                  activeProfile.bundle.scaffolds,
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
              turnBaseMessageCount =
                init.snapshot.messages?.length ?? turnBaseMessageCount;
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
                activeProfile?.bundle.provider
              ) {
                init = await initAgent(
                  activeProfile.bundle.provider,
                  activeProfile.bundle.scaffolds,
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
              turnBaseMessageCount =
                init.snapshot.messages?.length ?? turnBaseMessageCount;
              adoptSessionProfile(init);
            }
          } else if (activeProfile) {
            traceWorkspace("send:create-session-before-mount", {
              profileId: activeProfile.profile_id,
            });
            if (!activeProfile.bundle.provider) {
              throw new Error(
                "No provider configured for the active profile. Open Settings and pick a model.",
              );
            }
            const epoch = navigationEpochRef.current;
            const created = await newSession(
              activeProfile.bundle.provider,
              activeProfile.bundle.scaffolds,
              epoch,
              navigationClientIdRef.current,
            );
            if (created.session_id) {
              targetSessionId = created.session_id;
              sessionIdRef.current = created.session_id;
              setSessionId(created.session_id);
              rememberActiveSessionId(created.session_id);
            }
            const init = await initAgent(
              activeProfile.bundle.provider,
              activeProfile.bundle.scaffolds,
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
            turnBaseMessageCount =
              init.snapshot.messages?.length ?? turnBaseMessageCount;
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
      activeProfile,
      clearBackgroundHydrationTimer,
      drainQueuedAgentContext,
      refreshAgentContextFilesFromDisk,
      loadMountedSession,
      removeOptimisticUserMessage,
      rejectReadonlyBranchMutation,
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
        const queued = { id: crypto.randomUUID(), content: text };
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
    partialChatHydrationSessionRef.current = null;
    seenTokenEventKeysRef.current.clear();
    lastTurnActivityAtRef.current = Date.now();
    acceptActiveTurnEventsRef.current = true;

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
    void dispatch(head.content);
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
      return result.result;
    },
    [activeProfile, loadMountedSession, setReconciledMessages],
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
      }
    }
    const result = await listRewindSnapshots(sessionIdRef.current);
    return result.snapshots;
  }, [loadMountedSession, setReconciledMessages]);

  const branchFromMessageAction = useCallback(
    async (
      messageOrdinal: number,
      options: { messageId?: string; mode?: "before" | "at" } = {},
    ) => {
      const parentSessionId = sessionIdRef.current;
      traceWorkspace("branch:request", {
        parentSessionId,
        messageOrdinal,
        messageId: options.messageId ?? null,
        mode: options.mode ?? null,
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
      setToolCalls(branchToolCalls);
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
            reason: `Lens conversation branch from message ${messageOrdinal}`,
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
    [activeProfile, clearBackgroundHydrationTimer, loadMountedSession, setReconciledMessages],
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
      setToolCalls([]);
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
      persistSnapshotCache(branchSessionId, result.snapshot);
      getActiveProfile()
        .then(setActiveProfile)
        .catch(() => {});
      window.dispatchEvent(new CustomEvent("lens:sessions-refresh"));
    },
    [clearBackgroundHydrationTimer, setReconciledMessages],
  );

  const newChat = useCallback(async () => {
    clearBackgroundHydrationTimer();
    const epoch = navigationEpochRef.current + 1;
    navigationEpochRef.current = epoch;
    hydrationPromiseRef.current = null;
    partialChatHydrationSessionRef.current = null;
    void clearCurrentSession(epoch, navigationClientIdRef.current).catch((error) => {
      console.error("clear_current_session failed", error);
    });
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
    setToolCalls([]);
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
    setToolCalls([]);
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
        setToolCalls([]);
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
          setToolCalls(auxiliaryToolCalls);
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
    setChatHydrationStatus("checking-cache");
    void (async () => {
      void hydrateScaffoldsFromCache(id, epoch).catch(() => false);
      const hot = await hydrateChatRowsFromHotCache(id, epoch).catch(() => false);
      if (hot) return;
      const durable = await hydrateChatRowsFromDurableCache(id, epoch).catch(
        () => false,
      );
      if (durable) return;
      if (navigationEpochRef.current !== epoch) return;
      if (sessionIdRef.current !== id) return;
      setChatHydrationStatus("pact");
      scheduleBackgroundHydration();
    })();
  }, [
    clearBackgroundHydrationTimer,
    hydrateChatRowsFromDurableCache,
    hydrateChatRowsFromHotCache,
    hydrateScaffoldsFromCache,
    loadMountedSession,
    setReconciledMessages,
  ]);

  const refreshContextAction = useCallback(async () => {
    const activeSessionId = sessionIdRef.current;
    try {
      const next = await getContext(activeSessionId);
      setSnapshot(next);
      setReconciledMessages(next.messages, {
        preserveExistingOnEmpty: true,
      });
      if (activeSessionId) {
        persistSnapshotCache(activeSessionId, next);
      }
      return next;
    } catch (e) {
      setBootError(String(e));
      return null;
    }
  }, [setReconciledMessages]);

  const switchProfile = useCallback(async (profileId: string) => {
    clearBackgroundHydrationTimer();
    navigationEpochRef.current += 1;
    const targetSessionId = sessionIdRef.current;
    const init = await applyProfile(profileId, targetSessionId);
    setSnapshot(init.snapshot);
    setReconciledMessages(init.snapshot.messages ?? [], {
      preserveExistingOnEmpty: true,
    });
    const active = await getActiveProfile();
    setActiveProfile(active);
    taskIdRef.current = null;
    acceptActiveTurnEventsRef.current = false;
    setInFlight(false);
    clearStreaming();
    setToolCalls([]);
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
  }, [clearBackgroundHydrationTimer, setReconciledMessages]);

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
      if (!activeProfile) return;
      const bundle = activeProfile.bundle;
      const updated = await saveCurrentProfileBundle({
        name: bundle.name,
        provider,
        scaffold_profile_id: bundle.scaffold_profile_id,
        instructions: bundle.instructions,
        scaffolds: bundle.scaffolds,
        scaffold_configs: bundle.scaffold_configs,
        call_mode: bundle.call_mode,
        agent_settings: bundle.agent_settings,
        profile_id: activeProfile.profile_id,
        session_id: sessionIdRef.current,
      });
      setActiveProfile(updated);
      setProfiles((prev) => ensureActiveProfileMeta(prev, updated));
      mountedRef.current = false;
    },
    [activeProfile],
  );

  const stream = useMemo<ChatStreamItem[]>(() => {
    const visibleOptimisticMessages = pruneResolvedOptimisticMessages(
      messages,
      optimisticUserMessages,
    );
    const messageItems: ChatMessageItem[] = [
      ...messages,
      ...visibleOptimisticMessages,
    ].map((m) => ({
      ...m,
      kind: "message",
    }));
    return buildChatStream(messageItems, toolCalls, auxiliaryBubbles);
  }, [messages, optimisticUserMessages, toolCalls, auxiliaryBubbles]);

  useEffect(() => {
    if (!sessionId || stream.length === 0) return;
    const rows = materializeChatRows(sessionId, stream);
    const persisted =
      persistedChatRowSignaturesRef.current.get(sessionId) ??
      new Map<string, string>();
    const changedRows = rows.filter((row) => {
      const signature = chatRowSignature(row);
      if (persisted.get(row.row_id) === signature) return false;
      persisted.set(row.row_id, signature);
      return true;
    });
    persistedChatRowSignaturesRef.current.set(sessionId, persisted);
    const persistSeq = (chatCachePersistSeqRef.current.get(sessionId) ?? 0) + 1;
    chatCachePersistSeqRef.current.set(sessionId, persistSeq);
    void (async () => {
      const details = await getSessionDetailsForChatCache(sessionId, {
        refresh: true,
      });
      const identity = chatCacheIdentityForRows(sessionId, rows, details);
      await replaceChatRows(sessionId, rows, identity).catch((error) => {
        console.error("chat row hot-cache persist failed", error);
      });
      // Durable rows must exist before the identity claims the cache is
      // complete. This is a materialized view of the visible chat stream, so
      // replace the whole chat surface instead of only upserting changed rows;
      // otherwise resolved optimistic rows and old tool chips can ghost.
      await replaceSessionUiRows(
        sessionId,
        CHAT_SURFACE,
        rows.map(toSessionUiRow),
      ).catch((error) => {
        console.error("chat row durable-cache replace failed", error);
        throw error;
      });
      if (chatCachePersistSeqRef.current.get(sessionId) !== persistSeq) {
        traceWorkspace("chat-cache:skip-stale-identity", {
          sessionId,
          persistSeq,
          latestSeq: chatCachePersistSeqRef.current.get(sessionId),
          rows: rows.length,
        });
        return;
      }
      await upsertSessionUiState(sessionId, {
        payload: { chat_cache_identity: identity },
      }).catch((error) => {
        console.error("chat row identity durable-cache persist failed", error);
      });
      void changedRows;
    })();
  }, [getSessionDetailsForChatCache, sessionId, stream]);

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
        setApiMode,
        setReasoningEffort,
        invokeScaffold: invokeScaffoldAction,
        refreshContext: refreshContextAction,
        listRewindSnapshots: listRewindSnapshotsAction,
        branchFromMessage: branchFromMessageAction,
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
      setReasoningEffort,
      invokeScaffoldAction,
      refreshContextAction,
      listRewindSnapshotsAction,
      branchFromMessageAction,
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

function isScaffoldOperationFailure(
  result: unknown,
): result is { success: false; message?: string } {
  return (
    typeof result === "object" &&
    result != null &&
    "success" in result &&
    (result as { success?: unknown }).success === false
  );
}

function snapshotHasFileManagerPath(snapshot: ContextSnapshot, path: string) {
  return hasFileManagerOpenPath(snapshotFileManagerPaths(snapshot), path);
}

function snapshotFileManagerPaths(snapshot: ContextSnapshot) {
  const fileManager = snapshot.scaffolds?.find(
    (scaffold) => scaffold.type === "file_manager",
  );
  const state = fileManager?.state as FileManagerState | undefined;
  return collectFileManagerOpenPaths(state?.files);
}

function addPathToSet(paths: Set<string>, path: string) {
  if (hasFileManagerOpenPath(paths, path)) return paths;
  const next = new Set(paths);
  addFileManagerPath(next, path);
  return next;
}

function removePathFromSet(paths: Set<string>, path: string) {
  if (!hasFileManagerOpenPath(paths, path)) return paths;
  const target = normalizeFileManagerPath(path);
  return new Set(
    Array.from(paths).filter(
      (queuedPath) => normalizeFileManagerPath(queuedPath) !== target,
    ),
  );
}

function pruneResolvedOptimisticMessages(
  messages: ChatMessage[],
  optimistic: OptimisticUserMessage[],
) {
  return optimistic.filter((message) => {
    const newerCanonicalMessages = messages.slice(message.baseMessageCount);
    return !newerCanonicalMessages.some(
      (canonical) =>
        canonical.role === "user" && canonical.content === message.content,
    );
  });
}

function appendTurnCompleteMessage(
  currentMessages: ChatMessage[],
  optimisticMessages: OptimisticUserMessage[],
  assistantMessage: ChatMessage,
): ChatMessage[] {
  const next = [...currentMessages];
  for (const optimistic of optimisticMessages) {
    const alreadyPresent = next.some(
      (message) =>
        message.role === optimistic.role &&
        message.content === optimistic.content,
    );
    if (!alreadyPresent) {
      next.push(optimistic);
    }
  }
  if (!next.some((message) => message.id === assistantMessage.id)) {
    next.push(assistantMessage);
  }
  return next;
}

function upsertChatMessage(
  currentMessages: ChatMessage[],
  message: ChatMessage,
): ChatMessage[] {
  const existingIndex = currentMessages.findIndex(
    (existing) =>
      existing.id === message.id ||
      (existing.role === message.role && existing.content === message.content),
  );
  if (existingIndex === -1) return [...currentMessages, message];

  const next = [...currentMessages];
  const existing = next[existingIndex]!;
  next[existingIndex] = {
    ...message,
    timestamp: existing.timestamp || message.timestamp,
  };
  return next;
}

function reconcileChatMessages(
  nextMessages: ChatMessage[],
  currentMessages: ChatMessage[],
  optimisticMessages: OptimisticUserMessage[],
): ChatMessage[] {
  const existingById = new Map(
    currentMessages.map((message) => [message.id, message]),
  );
  const reusableByContent = new Map<string, ChatMessage[]>();

  for (const message of [...currentMessages, ...optimisticMessages]) {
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
          (message.role === optimistic.role &&
            message.content === optimistic.content),
      )
    ) {
      continue;
    }
    reconciled.push(optimistic);
  }
  return reconciled;
}

function chatMessagesRenderEqual(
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
      left.content !== right.content
    ) {
      return false;
    }
  }
  return true;
}

function messageContentKey(message: Pick<ChatMessage, "role" | "content">) {
  return `${message.role}\u0000${message.content}`;
}

function chatMessageFromEventPayload(payload: unknown): ChatMessage | null {
  if (!isRecord(payload) || !isRecord(payload.message)) return null;
  return normalizeChatMessage(payload.message, 0);
}

function normalizeChatMessages(messages: readonly unknown[]): ChatMessage[] {
  return messages
    .map((message, index) => normalizeChatMessage(message, index))
    .filter((message): message is ChatMessage => message !== null);
}

function normalizeToolCallChips(items: readonly unknown[]): ToolCallChip[] {
  return items
    .map((item, index) => normalizeToolCallChip(item, index))
    .filter((item): item is ToolCallChip => item !== null);
}

function normalizeToolCallChip(value: unknown, index: number): ToolCallChip | null {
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

function normalizeChatMessage(value: unknown, index: number): ChatMessage | null {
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
  };
}

function isChatMessageRole(role: unknown): role is ChatMessage["role"] {
  return (
    role === "user" ||
    role === "assistant" ||
    role === "system" ||
    role === "tool"
  );
}

function toolEventFromSessionEvent(event: SessionEvent): ToolEvent | null {
  if (
    event.kind !== "tool_start" &&
    event.kind !== "tool_end" &&
    event.kind !== "tool_error"
  ) {
    return null;
  }
  if (!isRecord(event.payload)) return null;
  const name = event.payload.name;
  if (typeof name !== "string" || !name) return null;
  const params = isRecord(event.payload.params) ? event.payload.params : {};
  const base = {
    session_id: event.session_id,
    task_id: event.turn_id ?? null,
    sequence:
      typeof event.payload.sequence === "number" ? event.payload.sequence : null,
    event_id: event.event_id,
    seq: event.seq ?? null,
    timestamp_ms: event.timestamp_ms,
    event: typeof event.payload.event === "string" ? event.payload.event : undefined,
    event_class:
      typeof event.payload.event_class === "string"
        ? event.payload.event_class
        : undefined,
    signature:
      typeof event.payload.signature === "string"
        ? event.payload.signature
        : undefined,
    tool_call_id:
      typeof event.payload.tool_call_id === "string"
        ? event.payload.tool_call_id
        : undefined,
  };

  if (event.kind === "tool_start") {
    return {
      ...base,
      phase: "start",
      name,
      params,
    };
  }
  if (event.kind === "tool_end") {
    return {
      ...base,
      phase: "end",
      name,
      params,
      result: event.payload.result,
      duration_ms:
        typeof event.payload.duration_ms === "number"
          ? event.payload.duration_ms
          : null,
      ok: event.payload.ok !== false,
    };
  }
  return {
    ...base,
    phase: "error",
    name,
    error:
      typeof event.payload.error === "string"
        ? event.payload.error
        : "Tool failed.",
  };
}

async function hydrateToolCallsFromSessionEvents(
  sessionId: string,
  messages: ChatMessage[],
): Promise<ToolCallChip[]> {
  const events: SessionEvent[] = [];
  const pageSize = 500;
  let afterSeq = 0;
  for (let guard = 0; guard < 20; guard += 1) {
    const page = await listSessionToolTimelineEvents(sessionId, {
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

  if (!events.some((event) => toolEventFromSessionEvent(event))) return [];

  let messageCount = 0;
  let calls: ToolCallChip[] = [];
  const hiddenStarts = new Map<string, HiddenToolStart>();
  const ordered = events.slice().sort((a, b) => {
    const aSeq = typeof a.seq === "number" ? a.seq : 0;
    const bSeq = typeof b.seq === "number" ? b.seq : 0;
    return aSeq - bSeq;
  });
  for (const event of ordered) {
    if (event.kind === "user_message" || event.kind === "assistant_message") {
      messageCount += 1;
      continue;
    }
    const toolEvent = toolEventFromSessionEvent(event);
    if (!toolEvent) continue;
    calls = mergeToolEvent(
      calls,
      toolEvent,
      {
        messageId: messages[Math.max(0, messageCount - 1)]?.id ?? null,
        messageCount,
      },
      hiddenStarts,
    );
  }
  return calls.sort(compareToolCalls);
}

function normalizeMessageTimestamp(timestamp: number, index: number) {
  return Number.isFinite(timestamp) && timestamp > 0
    ? timestamp
    : Date.now() + index;
}

function runtimeEventMatchesActiveSession(
  meta: { session_id?: string | null } | null | undefined,
  activeSessionId: string | null,
) {
  if (!meta?.session_id) return true;
  return meta.session_id === activeSessionId;
}

function runtimeTokenEventKey(
  meta: RuntimeEventMeta | null | undefined,
): string | null {
  if (meta?.sequence == null) return null;
  return `${meta.session_id ?? ""}\u0000${meta.task_id ?? ""}\u0000${meta.sequence}`;
}

function snapshotWithScaffolds(
  scaffolds: ScaffoldPanelData[],
  messages: ChatMessage[],
  previous: ContextSnapshot | null,
): ContextSnapshot {
  return {
    episode: previous?.episode ?? 0,
    scaffolds,
    history: previous?.history ?? [],
    active: previous?.active ?? null,
    usage: previous?.usage,
    provider: previous?.provider,
    messages,
  };
}

function persistSnapshotCache(sessionId: string, snap: ContextSnapshot): void {
  if (!sessionId || !Array.isArray(snap.scaffolds)) return;
  void setCachedScaffolds(sessionId, snap.scaffolds).catch((error) => {
    console.error("scaffold snapshot cache persist failed", error);
  });
}

function nearestSnapshotForMessageOrdinal(
  snapshots: RewindSnapshotMeta[],
  messageOrdinal: number,
): string | number | null {
  if (snapshots.length === 0) return null;
  const sorted = snapshots
    .slice()
    .sort((a, b) => a.message_cycle - b.message_cycle || a.index - b.index);
  let candidate = sorted[0];
  for (const snapshot of sorted) {
    if (snapshot.message_cycle > messageOrdinal) break;
    candidate = snapshot;
  }
  return candidate.id || candidate.index;
}

function toolCallAnchorKey(sessionId: string, taskId: string | null | undefined) {
  return `${sessionId}\u0000${taskId ?? "pending"}`;
}

function rememberToolCallAnchor(
  anchors: Map<string, ToolCallAnchor>,
  sessionId: string,
  taskId: string | null | undefined,
  anchor: ToolCallAnchor,
): void {
  anchors.set(toolCallAnchorKey(sessionId, taskId), anchor);
}

function lookupToolCallAnchor(
  anchors: Map<string, ToolCallAnchor>,
  sessionId: string | null | undefined,
  taskId: string | null | undefined,
): ToolCallAnchor | null {
  if (!sessionId) return null;
  if (taskId) {
    const taskAnchor = anchors.get(toolCallAnchorKey(sessionId, taskId));
    if (taskAnchor) return taskAnchor;
  }
  return anchors.get(toolCallAnchorKey(sessionId, null)) ?? null;
}

function forgetToolCallAnchor(
  anchors: Map<string, ToolCallAnchor>,
  sessionId: string,
  taskId: string | null | undefined,
): void {
  anchors.delete(toolCallAnchorKey(sessionId, taskId));
}

function resolveToolEventAnchor(
  anchors: Map<string, ToolCallAnchor>,
  sessionId: string | null | undefined,
  taskId: string | null | undefined,
  phase: ToolEvent["phase"],
  activeSessionId: string | null,
  activeMessages: ChatMessage[],
  optimisticMessages: OptimisticUserMessage[],
): ToolCallAnchor | null {
  if (!sessionId) return null;

  const existing = lookupToolCallAnchor(anchors, sessionId, taskId);
  if (phase !== "start") return existing;

  const improved = improveToolCallAnchor(
    sessionId,
    activeSessionId,
    activeMessages,
    optimisticMessages,
    existing,
  );
  if (taskId) rememberToolCallAnchor(anchors, sessionId, taskId, improved);
  return improved;
}

function improveToolCallAnchor(
  sessionId: string,
  activeSessionId: string | null,
  activeMessages: ChatMessage[],
  optimisticMessages: OptimisticUserMessage[],
  fallback: ToolCallAnchor | null,
): ToolCallAnchor {
  const visualMessages =
    sessionId === activeSessionId
      ? [
          ...activeMessages,
          ...pruneResolvedOptimisticMessages(activeMessages, optimisticMessages),
        ]
      : [];

  const visualCount = visualMessages.length;
  const fallbackCount = fallback?.messageCount ?? 0;
  const messageCount = Math.max(visualCount, fallbackCount);
  const visualTail = visualMessages[visualCount - 1];
  return {
    messageId:
      visualTail && visualCount >= fallbackCount
        ? visualTail.id
        : fallback?.messageId ?? null,
    messageCount,
  };
}

function buildChatStream(
  messages: ChatMessageItem[],
  toolCalls: ToolCallChip[],
  auxiliaryBubbles: AuxiliaryChatBubble[] = [],
): ChatStreamItem[] {
  const collapsedMessages = collapseAdjacentInternalThoughtMessages(messages);
  const mergeAuxiliaries = (items: ChatStreamItem[]) => {
    if (auxiliaryBubbles.length === 0) return items;
    return collapseAdjacentAuxiliaryBubbles(
      [...items, ...auxiliaryBubbles].sort(compareChatStreamItems),
    );
  };

  if (toolCalls.length === 0) return mergeAuxiliaries(collapsedMessages);

  const buckets = new Map<number, ToolCallChip[]>();
  for (const call of toolCalls) {
    const anchorIndex = resolveToolCallAnchorIndex(call, collapsedMessages);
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
  collapsedMessages.forEach((message, index) => {
    out.push(message);
    pushBucket(index + 1);
  });
  return mergeAuxiliaries(out);
}

function collapseAdjacentInternalThoughtMessages(
  messages: ChatMessageItem[],
): ChatMessageItem[] {
  const out: ChatMessageItem[] = [];
  let pending: ChatMessageItem[] = [];

  const flush = () => {
    if (pending.length === 0) return;
    if (pending.length === 1) {
      out.push(pending[0]!);
      pending = [];
      return;
    }
    out.push(collapsedInternalThoughtMessage(pending));
    pending = [];
  };

  for (const message of messages) {
    if (isInternalThoughtMessage(message)) {
      pending.push(message);
      continue;
    }
    flush();
    out.push(message);
  }
  flush();
  return out;
}

function isInternalThoughtMessage(message: ChatMessageItem): boolean {
  return (
    message.role === "assistant" &&
    /<internal_thoughts?(?:\s[^>]*)?>[\s\S]*?<\/internal_thoughts?>/i.test(
      message.content,
    )
  );
}

function collapsedInternalThoughtMessage(
  messages: ChatMessageItem[],
): ChatMessageItem {
  const sorted = messages.slice().sort((a, b) => a.timestamp - b.timestamp);
  const first = sorted[0]!;
  const last = sorted[sorted.length - 1]!;
  const thoughtBlocks = sorted
    .map((message) => {
      const thought =
        matchXmlBlock(message.content, "internal_thoughts") ??
        matchXmlBlock(message.content, "internal_thought") ??
        "";
      return decodeXmlEntities(thought.trim());
    })
    .filter(Boolean)
    .map((thought, index) => {
      const escaped = escapeXml(thought);
      return `<internal_thought index="${index + 1}">${escaped}</internal_thought>`;
    })
    .join("\n");
  const notice =
    matchXmlBlock(last.content, "notification") ??
    "Internal thoughts recorded by the Overseer.";
  return {
    ...last,
    id: `internal-thought-group-${first.id}-${last.id}-${sorted.length}`,
    timestamp: first.timestamp,
    content: `<internal_thoughts collapsed_count="${sorted.length}">\n${thoughtBlocks}\n</internal_thoughts>\n<notification>${escapeXml(
      decodeXmlEntities(notice.trim()),
    )}</notification>`,
  };
}

function matchXmlBlock(content: string, tag: string): string | null {
  const pattern = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, "i");
  return pattern.exec(content)?.[1] ?? null;
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, "\"")
    .replace(/&#39;/g, "'");
}

function escapeXml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function collapseAdjacentAuxiliaryBubbles(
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

function isCollapsibleAuxiliaryBubble(
  item: ChatStreamItem,
): item is AuxiliaryChatBubble {
  return (
    item.kind === "auxiliary" &&
    (item.status === "done" || item.status === "skipped")
  );
}

function auxiliaryCollapseKey(item: AuxiliaryChatBubble): string {
  return `${item.auxKind || "auxiliary"}\u0000${item.name || "Auxiliary"}`;
}

function collapsedAuxiliaryBubble(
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

function compareChatStreamItems(a: ChatStreamItem, b: ChatStreamItem): number {
  const byTime = chatStreamTimestamp(a) - chatStreamTimestamp(b);
  if (byTime !== 0) return byTime;
  return chatStreamKindOrder(a) - chatStreamKindOrder(b);
}

function chatStreamTimestamp(item: ChatStreamItem): number {
  return Number.isFinite(item.timestamp) ? item.timestamp : 0;
}

function chatStreamKindOrder(item: ChatStreamItem): number {
  if (item.kind === "message") return item.role === "user" ? 0 : 2;
  if (item.kind === "auxiliary") return 3;
  return 1;
}

function resolveToolCallAnchorIndex(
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

function compareToolCalls(a: ToolCallChip, b: ToolCallChip) {
  const aSequence = typeof a.sequence === "number" ? a.sequence : null;
  const bSequence = typeof b.sequence === "number" ? b.sequence : null;
  if (aSequence != null && bSequence != null && aSequence !== bSequence) {
    return aSequence - bSequence;
  }
  return a.timestamp - b.timestamp;
}

function rememberHiddenToolStart(
  hiddenStarts: Map<string, HiddenToolStart> | undefined,
  ev: ToolEvent,
  anchor: ToolCallAnchor | null,
) {
  if (!hiddenStarts) return;
  hiddenStarts.set(toolEventHiddenStartKey(ev), {
    params: ev.phase === "start" ? ev.params : {},
    anchor,
    timestamp: Date.now(),
  });
  if (hiddenStarts.size > 200) {
    const staleBefore = Date.now() - 10 * 60 * 1000;
    for (const [key, value] of hiddenStarts) {
      if (value.timestamp < staleBefore) hiddenStarts.delete(key);
    }
  }
}

function takeHiddenToolStart(
  hiddenStarts: Map<string, HiddenToolStart> | undefined,
  ev: ToolEvent,
): HiddenToolStart | null {
  if (!hiddenStarts) return null;
  const key = toolEventHiddenStartKey(ev);
  const direct = hiddenStarts.get(key);
  if (direct) {
    hiddenStarts.delete(key);
    return direct;
  }

  const fallbackPrefix = `${ev.session_id ?? ""}\u0000${ev.task_id ?? ""}\u0000${ev.name}\u0000`;
  let fallbackKey: string | null = null;
  let fallback: HiddenToolStart | null = null;
  for (const [candidateKey, candidate] of hiddenStarts) {
    if (!candidateKey.startsWith(fallbackPrefix)) continue;
    if (!fallback || candidate.timestamp > fallback.timestamp) {
      fallbackKey = candidateKey;
      fallback = candidate;
    }
  }
  if (fallbackKey) hiddenStarts.delete(fallbackKey);
  return fallback;
}

function toolEventHiddenStartKey(ev: ToolEvent): string {
  return [
    ev.session_id ?? "",
    ev.task_id ?? "",
    ev.name,
    ev.tool_call_id ?? ev.signature ?? String(ev.sequence ?? ev.seq ?? ""),
  ].join("\u0000");
}

function hasRecordEntries(value: Record<string, unknown> | undefined): boolean {
  return value != null && Object.keys(value).length > 0;
}

function toolEventParams(ev: ToolEvent): Record<string, unknown> {
  return "params" in ev ? ev.params : {};
}

function clamp(value: number, min: number, max: number) {
  return Math.max(min, Math.min(max, value));
}

// Bootstrap fallback for the default profile: list providers, pick the
// first available model id, persist it back via save_current_profile_bundle
// so the next boot starts with a usable provider. Returns the new
// ActiveProfileResult, or null when nothing actionable was available.
async function ensureProvider(
  active: ActiveProfileResult,
): Promise<ActiveProfileResult | null> {
  let providerId: string | null = null;
  try {
    const list = await listProviders();
    for (const g of list.groups) {
      if (!g.available) continue;
      if (g.models.length > 0) {
        providerId = g.models[0].id;
        break;
      }
    }
    if (!providerId) {
      // No credentialed provider — fall back to ANY model id so the
      // user at least sees something useful in the model chip and can
      // swap from there.
      for (const g of list.groups) {
        if (g.models.length > 0) {
          providerId = g.models[0].id;
          break;
        }
      }
    }
  } catch (e) {
    console.warn("[boot] list_providers failed", e);
    return null;
  }
  if (!providerId) return null;
  try {
    await saveCurrentProfileBundle({
      ...active.bundle,
      provider: providerId,
      profile_id: active.profile_id,
      session_id: null,
    });
    return await getActiveProfile();
  } catch (e) {
    console.warn("[boot] save_current_profile_bundle failed", e);
    return null;
  }
}

// Fold a tool_event into the existing chip list. Tool start is an internal
// runtime fact, not a chat artifact: the chat display only materializes a row
// once a terminal response exists. That keeps tool UI synchronous with the
// finished payload instead of reflowing on pre/start/post phases.
function mergeToolEvent(
  prev: ToolCallChip[],
  ev: ToolEvent,
  anchor?: ToolCallAnchor | null,
  hiddenStarts?: Map<string, HiddenToolStart>,
): ToolCallChip[] {
  if (ev.phase === "start") {
    rememberHiddenToolStart(hiddenStarts, ev, anchor ?? null);
    traceToolEvent("start-hidden-until-terminal", {
      name: ev.name,
      event: ev.event ?? ev.event_class ?? null,
      signature: ev.signature ?? null,
      toolCallId: ev.tool_call_id ?? null,
      anchorMessageId: anchor?.messageId ?? null,
      anchorMessageCount: anchor?.messageCount ?? null,
      taskId: ev.task_id ?? null,
      sequence: ev.sequence ?? null,
    });
    return prev;
  }

  const hiddenStart = takeHiddenToolStart(hiddenStarts, ev);
  const eventParams = toolEventParams(ev);
  const terminalParams =
    hasRecordEntries(eventParams) ? eventParams : hiddenStart?.params ?? {};
  const terminalAnchor = anchor ?? hiddenStart?.anchor ?? null;
  const eventTimestamp =
    typeof ev.timestamp_ms === "number" && Number.isFinite(ev.timestamp_ms)
      ? ev.timestamp_ms
      : Date.now();
  const next = [...prev];
  for (let i = next.length - 1; i >= 0; i--) {
    const it = next[i];
    if (toolCallMatchesEvent(it, ev, { requireRunning: true })) {
      traceToolEvent("match-running", {
        phase: ev.phase,
        name: ev.name,
        event: ev.event ?? ev.event_class ?? null,
        signature: ev.signature ?? null,
        toolCallId: ev.tool_call_id ?? null,
        matchedId: it.id,
        matchedSignature: it.signature ?? null,
        matchedToolCallId: it.toolCallId ?? null,
        matchedSequence: it.sequence ?? null,
        index: i,
      });
      if (ev.phase === "end") {
        next[i] = {
          ...it,
          status: ev.ok ? "done" : "error",
          params: hasRecordEntries(it.params) ? it.params : terminalParams,
          result: ev.result,
          durationMs: ev.duration_ms,
        };
      } else {
        next[i] = {
          ...it,
          status: "error",
          params: hasRecordEntries(it.params) ? it.params : terminalParams,
          error: ev.error,
        };
      }
      return next;
    }
  }

  const existingIndex = findToolCallIndex(next, ev);
  if (existingIndex >= 0) {
    const it = next[existingIndex];
    traceToolEvent("match-existing", {
      phase: ev.phase,
      name: ev.name,
      event: ev.event ?? ev.event_class ?? null,
      signature: ev.signature ?? null,
      toolCallId: ev.tool_call_id ?? null,
      matchedId: it?.id,
      matchedStatus: it?.status,
      matchedSignature: it?.signature ?? null,
      matchedToolCallId: it?.toolCallId ?? null,
      index: existingIndex,
    });
    if (ev.phase === "end") {
      next[existingIndex] = {
        ...it,
        status: ev.ok ? "done" : "error",
        params: hasRecordEntries(it.params) ? it.params : terminalParams,
        result: ev.result,
        durationMs: ev.duration_ms,
      };
    } else {
      next[existingIndex] = {
        ...it,
        status: "error",
        params: hasRecordEntries(it.params) ? it.params : terminalParams,
        error: ev.error,
      };
    }
    return next;
  }

  // No matching running chip — append a terminal chip so we don't drop
  // the event entirely.
  if (ev.phase === "end") {
    traceToolEvent("append-terminal", {
      phase: ev.phase,
      name: ev.name,
      event: ev.event ?? ev.event_class ?? null,
      signature: ev.signature ?? null,
      toolCallId: ev.tool_call_id ?? null,
      previousCount: prev.length,
      taskId: ev.task_id ?? null,
      sequence: ev.sequence ?? null,
    });
    return [
      ...prev,
      {
        kind: "tool_call",
        id: crypto.randomUUID(),
        name: ev.name,
        params: terminalParams,
        status: ev.ok ? "done" : "error",
        result: ev.result,
        durationMs: ev.duration_ms,
        timestamp: eventTimestamp,
        anchorMessageId: terminalAnchor?.messageId ?? null,
        anchorMessageCount: terminalAnchor?.messageCount ?? null,
        sequence: ev.sequence ?? null,
        eventClass: ev.event ?? ev.event_class ?? null,
        signature: ev.signature ?? null,
        toolCallId: ev.tool_call_id ?? null,
        sessionId: ev.session_id ?? null,
        taskId: ev.task_id ?? null,
      },
    ];
  }
  traceToolEvent("append-error-terminal", {
    phase: ev.phase,
    name: ev.name,
    event: ev.event ?? ev.event_class ?? null,
    signature: ev.signature ?? null,
    toolCallId: ev.tool_call_id ?? null,
    previousCount: prev.length,
    taskId: ev.task_id ?? null,
    sequence: ev.sequence ?? null,
  });
  return [
    ...prev,
    {
      kind: "tool_call",
      id: crypto.randomUUID(),
      name: ev.name,
      params: terminalParams,
      status: "error",
      error: ev.error,
      timestamp: eventTimestamp,
      anchorMessageId: terminalAnchor?.messageId ?? null,
      anchorMessageCount: terminalAnchor?.messageCount ?? null,
      sequence: ev.sequence ?? null,
      eventClass: ev.event ?? ev.event_class ?? null,
      signature: ev.signature ?? null,
      toolCallId: ev.tool_call_id ?? null,
      sessionId: ev.session_id ?? null,
      taskId: ev.task_id ?? null,
    },
  ];
}

function finalizeRunningToolCalls(
  prev: ToolCallChip[],
  taskId: string | null | undefined,
  status: "ok" | "stopped" | "error",
  error?: string,
): ToolCallChip[] {
  let changed = false;
  const next = prev.map((call) => {
    if (call.status !== "running") return call;
    if (taskId && call.taskId && call.taskId !== taskId) return call;
    changed = true;
    if (status === "error") {
      return {
        ...call,
        status: "error" as const,
        error: error ?? "Turn failed before the tool reported completion.",
      };
    }
    return {
      ...call,
      status: status === "stopped" ? ("error" as const) : ("done" as const),
      error: status === "stopped" ? "Turn stopped before the tool reported completion." : call.error,
    };
  });
  return changed ? next : prev;
}

function findToolCallIndex(calls: ToolCallChip[], ev: ToolEvent): number {
  for (let i = calls.length - 1; i >= 0; i--) {
    if (toolCallMatchesEvent(calls[i], ev)) return i;
  }
  return -1;
}

function toolCallMatchesEvent(
  call: ToolCallChip,
  ev: ToolEvent,
  options?: { requireRunning?: boolean },
) {
  if (options?.requireRunning && call.status !== "running") return false;
  if (call.name !== ev.name) return false;
  if (ev.tool_call_id && call.toolCallId) {
    return call.toolCallId === ev.tool_call_id;
  }
  if (ev.signature && call.signature) {
    return call.signature === ev.signature;
  }
  if (ev.session_id && call.sessionId && call.sessionId !== ev.session_id) {
    return false;
  }
  if (ev.task_id && call.taskId && call.taskId !== ev.task_id) {
    return false;
  }
  return true;
}

function normalizeReasoningEffort(value: unknown): ReasoningEffort {
  switch (value) {
    case "none":
    case "minimal":
    case "low":
    case "medium":
    case "high":
    case "xhigh":
    case "auto":
      return value;
    default:
      return "auto";
  }
}

function ensureActiveProfileMeta(
  profiles: ProfileMeta[],
  active: ActiveProfileResult,
): ProfileMeta[] {
  const meta: ProfileMeta = {
    id: active.profile_id,
    name: active.bundle.name || active.profile_id,
    provider: active.bundle.provider,
    scaffold_profile_id: active.bundle.scaffold_profile_id ?? null,
    scaffolds: active.bundle.scaffolds,
    created_at: active.bundle.created_at,
    updated_at: active.bundle.updated_at,
  };
  const index = profiles.findIndex((profile) => profile.id === meta.id);
  if (index < 0) return [meta, ...profiles];
  const next = profiles.slice();
  next[index] = { ...next[index], ...meta };
  return next;
}
