// Wire types — frontend ↔ Python (pytauri commands).

export type Role = "user" | "assistant" | "system" | "tool";
export type ChatKind = "worker_chat" | "peer_chat" | "auxiliary_chat";
export type BuiltInChatRenderKind =
  | "user_message"
  | "assistant_message"
  | "tool_request"
  | "tool_response"
  | "tool_summary"
  | "worker_context_copy"
  | "peer_ingress"
  | "peer_thought"
  | "internal_thought"
  | "provider_reasoning"
  | "provider_reasoning_opaque"
  | "notification"
  | "unknown_xml";
export type ChatRenderKind = BuiltInChatRenderKind | (string & {});
export type ChatXmlKind =
  | "introspective_thoughts"
  | "internal_thoughts"
  | "notification"
  | "worker_system_prompt"
  | "worker_scaffolds"
  | "ctx"
  | "none";

export interface ChatMessage {
  id: string;
  role: Role;
  content: string;
  timestamp: number;
  metadata?: Record<string, unknown>;
  auxiliarySurface?: string | null;
  chatKind?: ChatKind | null;
  renderKind?: ChatRenderKind | null;
  xmlKind?: ChatXmlKind | null;
}

// Inline event for tool calls — rendered in the chat stream alongside
// real messages. Status flips from "running" to "done"/"error" as the
// post_call/on_error hooks fire.
export interface ToolCallChip {
  id: string;
  kind: "tool_call";
  name: string;
  params: Record<string, unknown>;
  // Observation ending without an authoritative result is not success.
  status: "running" | "done" | "error" | "unknown" | "stopped";
  result?: unknown;
  /** True when rendered from paint-only local cache; full args/result load on demand. */
  detailsOmitted?: boolean;
  /** What the step did, for one that says more in words than by its command, which is then not shown. */
  words?: { title: string; text: string };
  error?: string;
  /** The request as it came, where it could not be read as parameters. */
  rawArgs?: string;
  durationMs?: number | null;
  timestamp: number;
  // Placement hint for rendering the tool row inline with the turn that
  // spawned it. Restored messages may get fresh timestamps, so wall-clock
  // ordering alone is not stable enough.
  anchorMessageId?: string | null;
  anchorMessageCount?: number | null;
  sequence?: number | null;
  eventClass?: string | null;
  signature?: string | null;
  toolCallId?: string | null;
  sessionId?: string | null;
  taskId?: string | null;
  turnId?: string | null;
  rowSource?: string | null;
  startedAtMs?: number | null;
  endedAtMs?: number | null;
  startEventId?: string | null;
  endEventId?: string | null;
}

export interface LensUiProjectionEnvelope {
  schema: "lens.ui_projection.v1";
  session_id?: string | null;
  branch_id: string;
  cycle?: number | null;
  revision?: number | null;
  base?: Record<string, unknown> | null;
  head: {
    pact_path?: string | null;
    created_at_ms?: number | null;
  };
  chat_rows: ChatMessage[];
  tool_rows: ToolCallChip[];
  surfaces: unknown[];
  context: {
    message_turn_first_seen: Record<string, unknown>;
    indexes: Record<string, unknown>;
    warnings: string[];
  };
  related_branches: unknown[];
}

export interface LensProjectionWindow {
  schema: "lens.projection_window.v1" | "pact.stream.v1";
  session_id?: string | null;
  branch_id?: string | null;
  cycle?: number | null;
  revision?: number | null;
  mode?: string | null;
  head?: Record<string, unknown> | null;
  surface: "chat" | string;
  direction: string;
  anchor: {
    row_id?: string | null;
    seq?: number | null;
  };
  rows: unknown[];
  cursors: {
    before?: unknown;
    after?: unknown;
  };
  position?: {
    start_index?: number;
    end_index?: number;
    total_rows?: number;
    estimated?: boolean;
  };
  has_before: boolean;
  has_after: boolean;
}

export interface AuxiliaryChatBubble {
  id: string;
  kind: "auxiliary";
  auxKind: "overseer" | "peer" | string;
  name: string;
  phase: string;
  status: "running" | "done" | "skipped" | "error";
  summary: string;
  reason?: string | null;
  detail?: string | null;
  result?: Record<string, unknown> | null;
  error?: string | null;
  timestamp: number;
  runId?: string | null;
  triggerId?: string | null;
  branchSessionId?: string | null;
  targetBranchId?: string | null;
  eventCount?: number;
  collapsedCount?: number;
}

export type ChatStreamItem =
  | (ChatMessage & { kind: "message" })
  | AuxiliaryChatBubble
  | ToolCallChip;

export interface ToolCallGroup {
  id: string;
  kind: "tool_call_group";
  calls: ToolCallChip[];
  /** The program said that a turn ended with one of these calls. */
  turnEnded?: boolean;
  /** Something from outside that is not drawn came just before. */
  startsTurn?: boolean;
}

export type ChatStreamRow =
  | (ChatMessage & { kind: "message" })
  | AuxiliaryChatBubble
  | ToolCallGroup;

// One scaffold instance, ready for panel rendering.
// `state` shape depends on `type` — frontend dispatches per-type.
export type ScaffoldStatus = "idle" | "loading" | "ready" | "stale" | "error";

export interface ScaffoldPanelData {
  id: string;
  type: string;        // "shell" | "internal_notes" | "file_manager" | …
  coord: string;
  summary: string;     // header chip
  state: Record<string, unknown>;
  notifications?: string[];  // live @notification messages for this scaffold (toasts)
  status: ScaffoldStatus;
}

export interface HistoryTurn {
  depth: number;
  role: string;
  preview: string;
}

export interface ActiveTurn {
  role: string;
  preview: string;
}

export interface UsageSummary {
  input: number;        // cumulative input tokens this session
  output: number;       // cumulative output
  total: number;
  last_input: number;   // last turn only
  last_output: number;
  loaded: number;       // rough chars/4 estimate of what's in context RIGHT NOW
                        // (post-retention, post tool-call nuking)
  loaded_estimated?: boolean; // true when loaded is derived from projection text, not provider accounting
  source?: string;      // e.g. provider usage, projection estimate, or unavailable
  provider_requests?: number; // provider requests started for this session
  outbound_ai_requests?: number; // actual HTTP requests sent to AI provider endpoints
}

export interface ContextDebugSnapshot {
  pact?: unknown;
  pact_xml?: string;
  normalized_pact?: unknown;
  provider_request?: unknown;
  provider_request_log?: unknown[];
  provider_request_source?: unknown;
  transaction_traces?: unknown[];
  transaction_trace_source?: unknown;
  component_projection?: unknown;
  component_transactions?: unknown[];
  bus_messages?: unknown[];
  argument_values?: unknown;
  argument_sources?: unknown;
  overseer?: unknown;
  source?: string;
  warnings?: string[];
  elapsed_ms?: number;
}

export interface ContextSnapshot {
  episode: number;
  scaffolds: ScaffoldPanelData[];
  history: HistoryTurn[];
  active: ActiveTurn | null;
  rewind_policy?: RewindPolicy | null;
  usage?: UsageSummary;
  provider?: string;
  context_debug?: ContextDebugSnapshot;
  // Full chat-shaped message thread, derived from the agent's context
  // tree. Frontend reconciles its chat history (`items`) against this
  // each push so mid-turn assistant messages (between tool calls)
  // appear live without per-message hooks/events.
  messages?: ChatMessage[];
  // Auxiliary/inspection snapshots can return tool rows directly because the
  // peer branch transcript treats tool calls as first-class chat rows.
  tool_calls?: ToolCallChip[];
}

export interface RewindPolicy {
  version: number;
  context_only: boolean;
  freeze_components: string[];
  materialize_components: string[];
}

export interface ProviderModel {
  /** Source-owned exact catalog offer, carried unchanged by the picker. */
  catalogOffer?: string;
  id: string;        // "openai:gpt-4o"
  label: string;     // "GPT 4O"
  model: string;     // "gpt-4o"
  /** Optional version / resolved model id shown beside the display label. */
  version?: string;
  attachment?: boolean;  // accepts non-text input (image / file) — gates the attach affordance
  reasoning?: boolean;
  tool_call?: boolean;
}

export interface ProviderGroup {
  provider: string;          // "openai"
  available: boolean;        // API key present?
  models: ProviderModel[];
}

export interface ScaffoldInfo {
  id: string;          // "shell" | "internal_notes" | "file_manager"
  label: string;
  description: string;
}

// Domain-specific state shapes (subset; we tolerate extra fields).

export interface ShellCommandEntry {
  input?: string;
  output?: string;
  error?: string;
  exit_code?: number;
  working_directory?: string;
  timestamp?: string;
  // "external" when a non-agent caller invoked .execute (e.g. the user
  // typing in the shell pane). Falsy for agent-issued commands.
  source?: string | null;
}

export interface ShellState {
  current_directory?: string;
  command_history?: ShellCommandEntry[];
  history_count?: number;
  session_id?: string;
  // chars/4 estimate of the scaffold's rendered XML — populated by the
  // backend serializer so we don't recompute differently per panel.
  tokens?: number;
}

export interface NoteBlock {
  // Stable PACT id from XMLComponent base — used as the editor-tab key
  // when a note is "opened like a file". Persists across reloads.
  id?: string;
  content?: string;
  operation_type?: string;
  timestamp?: string;
  turn?: number | null;
  priority?: string | null;
}

export interface InternalNotesState {
  notes?: NoteBlock[];
  utilization?: number;
}

export interface FileBlock {
  path?: string;
  content?: string;
  previous_content?: string | null;
  lines?: number;
  tokens?: number;
  modified?: boolean;
  lint_results?: {
    errors?: unknown[];
    warnings?: unknown[];
    info?: unknown[];
  } | null;
  // Egregore serializes FileBlock as a ScaffoldComponent: the path is an
  // XML attr (attrs.path) and the raw text is aux data (aux.source); the
  // top-level `content` is the RENDERED line-numbered body. The flat fields
  // above are kept for older states.
  attrs?: Record<string, unknown>;
  aux?: Record<string, unknown>;
}

export interface FileTreeNode {
  name: string;
  path: string;             // absolute path (empty for synthetic rows)
  is_dir: boolean;
  node_type?: "file" | "directory" | "overflow";
  size?: number;            // bytes (files only)
  children?: FileTreeNode[];
  truncated?: boolean;      // hit max_depth — has children we didn't walk
  overflow?: boolean;       // synthetic "… +N more" placeholder row
  overflow_count?: number;  // omitted visible siblings represented by overflow row
  synthetic?: boolean;      // true for backend-generated placeholder rows
  hidden_child_count?: number;   // entries omitted by backend hide list
  hidden_child_names?: string[];
  skipped_child_count?: number;  // currently mirrors hidden_child_count
  skipped_child_names?: string[];
  skipped_child_reason?: "hidden_name" | string;
  error?: string;           // e.g. "permission denied"
  vcs_status?: string;      // git porcelain code when available, e.g. "M", "A", "??"
}

export interface WorkspaceFileReadResult {
  /** SHA-256 of the raw bytes when the selected file was read in full. */
  content_hash?: string | null;
  /** Opaque disk metadata for refreshing a preview, never an edit grant. */
  file_stamp?: string | null;
  path: string;
  contents: string;
  lines: number;
  tokens: number;
  size_bytes: number;
  truncated: boolean;
  binary: boolean;
}

export type TaskStatus = "pending" | "in_progress" | "completed";

export interface TaskBlock {
  id: string;
  content: string;        // subject
  status: TaskStatus;
  description?: string | null;
  activeForm?: string | null;
}

export interface TaskListState {
  tasks?: TaskBlock[];
  next_id?: number;
}

export interface FileManagerState {
  files?: Record<string, FileBlock> | FileBlock[];
  active_directory?: string | null;
  working_dir?: string | null;
  max_files_open?: number;
  max_file_tokens?: number;
  tree?: FileTreeNode;        // structured working-dir tree
}
