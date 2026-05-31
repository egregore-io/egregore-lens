import type {
  ActiveProfileResult,
  ProfileMeta,
  RewindSessionOptions,
  RewindSnapshotMeta,
  SendMode,
  SessionMeta,
} from "@/transport/bridge/chatBridge";
import type { ChatMessage, ChatStreamRow, ContextSnapshot, ToolCallChip } from "@/lib/types";
import type { ScaffoldInvocation } from "@/ports/ScaffoldPort";

export type { RewindSnapshotMeta, SendMode };

export type ChatHydrationStatus = "idle" | "pact";
export type ChatProjectionMode = "activity_surface" | "current_surface";
export type ReasoningEffort =
  | "none"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "auto";

export type OverseerRuntimeStatus = {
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

export type PendingMessage = {
  id: string;
  content: string;
  timestamp: number;
};

export type ReadonlyBranchView = {
  branchKind: "auxiliary";
  auxiliaryKind: string;
  parentSessionId: string;
  targetBranchId?: string | null;
  forkRef?: Record<string, unknown> | null;
};

export type ChatSessionStatus =
  | "booting"
  | "ready"
  | "running"
  | "readonly"
  | "error";

export type ChatInput = {
  mode?: SendMode;
  text: string;
};

export type ModelSelection = {
  provider: string;
  reasoningEffort: ReasoningEffort;
};

export type ChatPort = {
  readonly activeModel: ModelSelection | null;
  readonly activeProfile: ActiveProfileResult | null;
  readonly activeSessionMeta: SessionMeta | null;
  readonly apiMode: SendMode;
  readonly bootError: string | null;
  readonly chatHydrationStatus: ChatHydrationStatus;
  readonly chatProjectionMode: ChatProjectionMode;
  readonly chatViewport: Record<string, unknown> | null;
  readonly inFlight: boolean;
  readonly messages: ChatMessage[];
  readonly overseerStatus: OverseerRuntimeStatus | null;
  readonly pendingMessages: PendingMessage[];
  readonly profiles: ProfileMeta[];
  readonly queuedAgentContextAddCount: number;
  readonly queuedAgentContextRemovalCount: number;
  readonly readonlyBranchView: ReadonlyBranchView | null;
  readonly ready: boolean;
  readonly rows: ChatStreamRow[];
  readonly scaffolds: ContextSnapshot["scaffolds"];
  readonly sessionId: string | null;
  readonly snapshot: ContextSnapshot | null;
  readonly status: ChatSessionStatus;
  readonly streamingText: string;
  readonly toolCalls: ToolCallChip[];

  branchFromMessage(
    messageOrdinal: number,
    options?: {
      messageId?: string;
      mode?: "before" | "at";
      branchKind?: "manual_fork" | "edit_rerun" | "undo" | string;
    },
  ): Promise<void>;
  continueSession(): Promise<void>;
  editMessage(
    messageOrdinal: number,
    messageId: string,
    content: string,
  ): Promise<void>;
  invokeScaffold(input: ScaffoldInvocation): Promise<unknown>;
  listRewindSnapshots(): Promise<RewindSnapshotMeta[]>;
  newChat(options?: { projectId?: string | null }): Promise<void>;
  rememberViewport(
    surface: string,
    viewport: Record<string, unknown>,
    state?: Record<string, unknown>,
  ): void;
  removeQueuedMessage(id: string): void;
  rewindTo(
    target: number | string,
    options?: Omit<RewindSessionOptions, "session_id">,
  ): Promise<void>;
  sendQueuedMessages(ids?: string[]): Promise<void>;
  sendMessage(input: ChatInput): Promise<void>;
  selectSession(sessionId: string): Promise<void>;
  refreshContext(): Promise<ContextSnapshot | null>;
  refreshProfiles(): Promise<void>;
  setApiMode(mode: SendMode): Promise<void>;
  setChatProjectionMode(mode: ChatProjectionMode): void;
  setModel(model: ModelSelection): Promise<void>;
  stop(): Promise<void>;
  switchProfile(profileId: string): Promise<void>;
};
