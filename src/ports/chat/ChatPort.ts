import type {
  ChatMessage,
  ChatStreamRow,
  ContextSnapshot,
  ToolCallChip,
} from "@/lib/types";
import type { ScaffoldInvocation } from "@/ports/scaffolds/ScaffoldPort";

export type SendMode = "call" | "stream";
export type ChatHydrationStatus = "idle" | "pact";
export type ChatProjectionMode = "activity_surface" | "current_surface";
type StoredCallMode = SendMode | "acall" | "astream" | "events";
export type ReasoningEffort =
  "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "auto";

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
  deliveryEvidence?:
    | "ack_pending_uncertain"
    | "terminal_uncertain"
    | "reconciling"
    | "dispatching"
    | "sent"
    | "native_queued"
    | "nexus_overflow";
  id: string;
  content: string;
  attachments?: ChatMediaAttachment[];
  timestamp: number;
  /** Durable queue identity. Legacy native-session drafts may omit these. */
  commandId?: string;
  clientMessageId?: string;
  sessionId?: string;
  state?:
    | "saving"
    | "queued"
    | "claimed"
    | "started"
    | "completed"
    | "failed"
    | "cancelled";
  /** Daemon delivery lane. A queued redirect is already atomically promoted
   * and must not expose queue mutation controls again. */
  mode?: "queue" | "redirect";
  revision?: number;
  sequence?: number;
  error?: string;
  /** Short plain reason a failed row was not delivered (e.g. Nexus dead-letter
   * reason). Shown as the row's state text in place of "Failed". */
  failureReason?: string;
  /** Visible error from the last Retry/Discard attempt on this row. */
  actionError?: string;
  /** The row can be discarded at its source (e.g. a Nexus dead-letter entry)
   * through `discardQueuedMessage`, shown as an X instead of a local dismiss. */
  discardable?: boolean;
  /** Live TUI tray / Nexus overflow provenance. */
  queueOrigin?: "operator" | "bus" | "terminal";
  queueLocation?: "agent_tray" | "nexus_overflow";
  queueFrom?: string;
  queueMessageCount?: number;
  /** True for non-editable rows (e.g. bus/terminal items in the agent TUI tray or Nexus overflow). */
  readOnly?: boolean;
  /** False when the row is purely observational and not backed by a dismissible queue command. */
  dismissible?: boolean;
  /** the client attempt that holds this row for an RPC right now. A
   * path settles a row only while its own claim is still on it. */
  claimToken?: string;
};

export type ChatSessionStatus = "booting" | "ready" | "running" | "error";

export type ChatResendContext = {
  originalMessageId?: string | null;
  originalIds?: readonly string[];
  recipient?: string | null;
  recipientAgentId?: string | null;
};

export type ChatInput = {
  /** Only the exact unedited dictation revision carries this context. */
  voiceContext?: { before: string; selection: string; after: string; cue: "sorry" };
  /** Original failed message identity when resending a failed direct message. */
  resendContext?: ChatResendContext;
  /** Authored words only when text also contains projected quotes. Never scan quoted authors or excerpts. */
  mentionText?: string;
  attachments?: ChatMediaAttachment[];
  clientMessageId?: string;
  mode?: SendMode;
  text: string;
  /** Set when the text carries answers bound to a source visit (the chat's
   * `sourceKey` when they were written): it may go only to that source. */
  sourceKey?: string;
  /** the exact send attempt (host/draft/attempt) this input came from.
   * A first send carries it into the session-mint events, so only the draft
   * that made this attempt is handed to the session it mints. */
  attemptId?: string;
};

export type ChatMediaAttachment = {
  path: string;
  media_kind: "image" | "file";
  mime_type?: string | null;
  label?: string | null;
  bytes?: number | null;
  original_path?: string | null;
  copied_path?: string | null;
  thumb_path?: string | null;
};

export type ModelSelection = {
  /** Opaque source-owned offer from the displayed live catalog entry. */
  catalogOffer?: string;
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
  readonly apiMode: SendMode;
  readonly bootError: string | null;
  readonly chatHydrationStatus: ChatHydrationStatus;
  readonly chatProjectionMode: ChatProjectionMode;
  readonly chatViewport: Record<string, unknown> | null;
  readonly pagination: {
    hasBefore: boolean;
    hasAfter?: boolean;
    canAutoFillBefore?: boolean;
    /** Goes to the newest messages, however often the way is cut off. The result gives that up. */
    returnToLatest?(byHand?: boolean): (() => void) | void;
    /** This view's reader is further up, until the result is called. All views of a chat share its rows. */
    readFurtherUp?(): () => void;
    /** Another view's reader is further up: the newest messages come only when this one's reader asks. */
    heldByReader?: boolean;
    /** So many new messages wait for the way back to the end, and are not among the rows. */
    waitingMessages?: number;
    loadingBefore: boolean;
    loadBefore(): Promise<void> | void;
  } | null;
  readonly inFlight: boolean;
  readonly messages: ChatMessage[];
  readonly overseerStatus: OverseerRuntimeStatus | null;
  readonly pendingMessages: PendingMessage[];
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
      composerInstanceId?: string;
    },
  ): Promise<void>;
  continueSession(): Promise<void>;
  editMessage(
    messageOrdinal: number,
    messageId: string,
    content: string,
    options?: {
      composerInstanceId?: string;
    },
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
  /** Explicit recovery of a held (failed) queued message: back to queued. */
  retryQueuedMessage?(id: string): void;
  rewindTo(
    target: number | string,
    options?: Omit<RewindSessionOptions, "session_id">,
  ): Promise<void>;
  sendQueuedMessages(ids?: string[]): Promise<void>;
  sendMessage(input: ChatInput): Promise<void>;
  /** Inject a follow-up into the running turn at the next safe yield. */
  steerMessage?(input: ChatInput): Promise<void>;
  selectSession(sessionId: string): Promise<void>;
  refreshContext(): Promise<ContextSnapshot | null>;
  refreshProfiles(): Promise<void>;
  setApiMode(mode: SendMode): Promise<void>;
  setChatProjectionMode(mode: ChatProjectionMode): void;
  setModel(model: ModelSelection): Promise<void>;
  stop(): Promise<void>;
  switchProfile(profileId: string): Promise<void>;
};
