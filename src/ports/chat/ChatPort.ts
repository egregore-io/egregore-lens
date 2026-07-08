import type { ChatMessage, ChatStreamRow, ContextSnapshot, ToolCallChip } from "@/lib/types";
import type { ScaffoldInvocation } from "@/ports/scaffolds/ScaffoldPort";

export type SendMode = "call" | "stream";
export type ChatHydrationStatus = "idle" | "pact";
export type ChatProjectionMode = "activity_surface" | "current_surface";
type StoredCallMode = SendMode | "acall" | "astream" | "events";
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
  attachments?: ChatMediaAttachment[];
  timestamp: number;
};

export type AuxLaneTurn = {
  id: string;
  sessionId: string;
  laneId: string;
  agentId?: string | null;
  phase: string;
  kind: string;
  turnId?: string | null;
  timestamp: number;
  content?: string | null;
  metadata?: Record<string, unknown>;
};

export type AuxLaneState = {
  laneId: string;
  agentId?: string | null;
  status: "idle" | "queued" | "running" | "done" | "error" | string;
  turns: AuxLaneTurn[];
  messages: ChatMessage[];
  updatedAt: number;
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
  attachments?: ChatMediaAttachment[];
  mode?: SendMode;
  text: string;
};

export type ChatMediaAttachment = {
  path: string;
  media_kind: "image";
  mime_type?: string | null;
  label?: string | null;
  original_path?: string | null;
  copied_path?: string | null;
  thumb_path?: string | null;
};

export type ModelSelection = {
  provider: string;
  reasoningEffort: ReasoningEffort;
};

export type ChatProfileBundle = {
  id: string;
  source_profile_id?: string | null;
  name: string;
  provider: string;
  scaffold_profile_id: string | null;
  instructions: string;
  scaffolds: string[];
  scaffold_configs: Record<string, Record<string, unknown>>;
  call_mode: StoredCallMode;
  agent_settings: Record<string, unknown>;
  builtin: boolean;
  created_at: number;
  updated_at: number;
};

export type ChatActiveProfile = {
  profile_id: string;
  bundle: ChatProfileBundle;
  source_profile_id?: string | null;
  matched_profile_id?: string | null;
  is_saved_match?: boolean;
};

export type ChatSessionMeta = {
  id: string;
  title: string;
  provider: string;
  scaffolds: string[];
  created_at: number;
  updated_at: number;
  current_cycle?: number | null;
  total_input_tokens?: number | null;
  total_output_tokens?: number | null;
  total_tokens?: number | null;
  last_input_tokens?: number | null;
  last_output_tokens?: number | null;
  last_total_tokens?: number | null;
  parent_id?: string | null;
  branch_id?: string | null;
  parent_branch_id?: string | null;
  branch_kind?: "worker" | "auxiliary" | string | null;
  auxiliary_kind?: "overseer" | string | null;
  target_branch_id?: string | null;
  fork_ref?: Record<string, unknown> | null;
  auxiliary_events?: Record<string, unknown>[];
  project_id?: string | null;
  is_current: boolean;
  is_running?: boolean;
  active_task_id?: string | null;
  hydration_state?: string | null;
  archived_at?: number | null;
  provider_request_count?: number;
  provider_request_counts_by_turn?: Record<string, number>;
  outbound_ai_request_count?: number;
  outbound_ai_request_counts_by_turn?: Record<string, number>;
  outbound_ai_request_log?: Record<string, unknown>[];
  awaiting_assistant?: boolean;
  terminal_chat_kind?: string | null;
  terminal_chat_role?: string | null;
  terminal_tool_status?: string | null;
  profile_id?: string | null;
  profile_name?: string | null;
  agent_id?: string | null;
  agent_name?: string | null;
  runtime_source?: string | null;
  chat_head?: {
    message_count?: number | null;
    head_message_id?: string | null;
    head_message_role?: string | null;
  } | null;
};

export type ChatRewindSnapshotMeta = {
  index: number;
  id: string;
  message_cycle: number;
  trigger: string;
  turn_id: string;
  timestamp?: string | null;
  provider_name?: string | null;
};

export type RewindSessionOptions = {
  session_id?: string | null;
  fork_session_id?: string | null;
  context_only?: boolean | string;
  freeze_components?: string | string[] | null;
  materialize_components?: string | string[] | null;
  reason?: string | null;
};

export type ChatPort = {
  readonly activeModel: ModelSelection | null;
  readonly activeProfile: ChatActiveProfile | null;
  readonly activeSessionMeta: ChatSessionMeta | null;
  readonly auxLaneState: Record<string, AuxLaneState>;
  readonly apiMode: SendMode;
  readonly bootError: string | null;
  readonly chatHydrationStatus: ChatHydrationStatus;
  readonly chatProjectionMode: ChatProjectionMode;
  readonly chatViewport: Record<string, unknown> | null;
  readonly inFlight: boolean;
  readonly messages: ChatMessage[];
  readonly overseerStatus: OverseerRuntimeStatus | null;
  readonly pendingMessages: PendingMessage[];
  readonly readonlyBranchView: ReadonlyBranchView | null;
  readonly ready: boolean;
  readonly rows: ChatStreamRow[];
  readonly sessionId: string | null;
  readonly snapshot: ContextSnapshot | null;
  readonly status: ChatSessionStatus;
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
  listRewindSnapshots(): Promise<ChatRewindSnapshotMeta[]>;
  newChat(options?: { projectId?: string | null }): void;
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
