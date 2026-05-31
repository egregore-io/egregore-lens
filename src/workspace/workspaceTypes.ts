import type { ActiveProfileResult, ProfileMeta, RewindSessionOptions, RewindSnapshotMeta, SendMode, SessionMeta } from "@/lib/ipc";
import type { SessionUiState } from "@/lib/sessionEvents";
import type { ChatMessage, ChatStreamRow, ContextSnapshot, ToolCallChip } from "@/lib/types";

export interface ReadonlyBranchView {
  branchKind: "auxiliary";
  auxiliaryKind: string;
  parentSessionId: string;
  targetBranchId?: string | null;
  forkRef?: Record<string, unknown> | null;
}

export interface PendingMessage {
  id: string;
  content: string;
  timestamp: number;
}

export interface OptimisticUserMessage extends ChatMessage {
  baseMessageCount: number;
}

export type ChatMessageItem = ChatMessage & { kind: "message" };
export type ChatHydrationStatus = "idle" | "pact";
export type ChatProjectionMode = "activity_surface" | "current_surface";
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

export interface ToolCallAnchor {
  messageId: string | null;
  messageCount: number;
}

export interface HiddenToolStart {
  params: Record<string, unknown>;
  anchor: ToolCallAnchor | null;
  timestamp: number;
}

export interface WorkspaceState {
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
  // The single source of truth for CodexChatHistory rendering.
  stream: ChatStreamRow[];
  chatHydrationStatus: ChatHydrationStatus;
  chatProjectionMode: ChatProjectionMode;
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

export interface WorkspaceActions {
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
  newChat: (options?: { projectId?: string | null }) => Promise<void>;
  // Switch to an existing session — backend rebuilds the agent from
  // that session's profile + replays history. Wipes local stream
  // state; messages get repopulated from the loaded snapshot.
  loadSession: (sessionId: string) => Promise<void>;
  switchProfile: (profileId: string) => Promise<void>;
  refreshProfiles: () => Promise<void>;
  setModelProvider: (provider: string) => Promise<void>;
  setApiMode: (mode: SendMode) => Promise<void>;
  setChatProjectionMode: (mode: ChatProjectionMode) => void;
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
    options?: {
      messageId?: string;
      mode?: "before" | "at";
      branchKind?: "manual_fork" | "edit_rerun" | "undo" | string;
    },
  ) => Promise<void>;
  editMessage: (
    messageOrdinal: number,
    messageId: string,
    content: string,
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

export type WorkspaceContextValue = WorkspaceState & { actions: WorkspaceActions };
export type ReasoningEffort =
  | "none"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "auto";

export function effortRequiresReasoningModel(value: ReasoningEffort) {
  return value !== "auto" && value !== "none";
}
