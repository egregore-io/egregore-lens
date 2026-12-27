// Tauri/Python command wrappers owned by the Lens runtime implementation.

import type { UnlistenFn } from "@tauri-apps/api/event";
import type {
  ChatMessage,
  ContextSnapshot,
  FileTreeNode,
  LensProjectionWindow,
  LensUiProjectionEnvelope,
  ProviderGroup,
  RewindPolicy,
  ScaffoldInfo,
  ToolCallChip,
} from "@/lib/types";
import type {
  SessionEvent,
  SessionUiHydration,
  SessionUiRow,
  UiRowWindowRequest,
} from "@/lib/sessionEvents";
import type {
  DisplayShapeRevisionResult,
  DisplayShapeUpdatedNotice,
  DisplayWindowAnchor,
  DisplayWindowDirection,
  DisplayWindowResult,
  HydratePactViewportResult,
  RecordLayoutMeasurementInput,
  RecordLayoutResult,
} from "@/stores/session/sessions/displayShape/types";
import { decodeBase64BytesOrThrow } from "@/lib/base64";
import { editBaselineIsWhole } from "@/lib/transportTruncation";
import { devJsonFallback } from "../transports/devFallback";
import {
  invokeBackend,
  invokeBackendWithDevFallback,
} from "../transports/nativeBackend";
import { nativeListen as tauriListen } from "../transports/nativeEvents";
import { CHANNEL_WINDOW_EVENTS, listenWindowEvent } from "../lanes/coreLanes";
import type {
  AppliedFileRestoreResult,
  FileVersionReadResult,
  FileVersionRef,
  FileVersionsResult,
  PreparedFileRestoreResult,
} from "../types/fileVersions";
export type {
  AppliedFileRestoreResult,
  FileVersionItem,
  FileVersionReadResult,
  FileVersionRef,
  FileVersionsResult,
  PreparedFileRestoreResult,
} from "../types/fileVersions";

export interface InitResult {
  agent_id: string;
  provider: string;
  scaffolds: string[];
  snapshot: ContextSnapshot;
  session_id?: string | null;
  active_task_id?: string | null;
  running?: boolean;
  profile_id?: string | null;
  profile_bundle?: Record<string, unknown> | null;
}

export interface SendResult {
  message: ChatMessage;
  snapshot: ContextSnapshot;
}

// send_message is now fire-and-forget — backend spawns the work as an
// asyncio.Task and returns this acknowledgement immediately so the
// dispatcher isn't blocked for the LLM call. The actual reply lands
// later via a `turn_complete` event keyed by task_id.
export interface SendStartResult {
  task_id: string;
}

export interface StopSendResult {
  stopped: boolean;
  task_id: string | null;
}

export type TurnCompleteStatus = "ok" | "stopped" | "error";

export interface TurnCompletePayload {
  task_id: string;
  status: TurnCompleteStatus;
  message?: ChatMessage;
  snapshot?: ContextSnapshot;
  error?: string;
  session_id?: string | null;
  sequence?: number | null;
  provider_request_count?: number | null;
  provider_request_count_total?: number | null;
  outbound_ai_request_count?: number | null;
  outbound_ai_request_count_total?: number | null;
  runtime_id?: string | null;
  actor_role?: "core" | "peer" | "worker" | null;
}

export interface RuntimeEventMeta {
  session_id?: string | null;
  task_id?: string | null;
  sequence?: number | null;
  kind?: string;
  channel?: "content" | "reasoning" | "internal_thought" | string | null;
  visibility?: "displayable" | "opaque" | string | null;
  runtime_id?: string | null;
  actor_role?: "core" | "peer" | "worker" | null;
}

export interface ProviderListResult {
  groups: ProviderGroup[];
}

export interface ScaffoldListResult {
  scaffolds: ScaffoldInfo[];
}

export async function listProviders(): Promise<ProviderListResult> {
  return invokeBackend<ProviderListResult>("scaffolds.providers", {});
}

export async function listScaffolds(): Promise<ScaffoldListResult> {
  return invokeBackend<ScaffoldListResult>("scaffolds.list", {});
}

export async function initAgent(
  provider: string,
  scaffolds: string[] = [],
  session_id?: string | null,
  navigation_epoch?: number,
  navigation_client_id?: string,
): Promise<InitResult> {
  return invokeBackend<InitResult>("sessions.init_agent", {
    provider,
    scaffolds,
    session_id: session_id ?? null,
    navigation_epoch: navigation_epoch ?? null,
    navigation_client_id: navigation_client_id ?? null,
  });
}

export type SendMode = "call" | "stream";
export type StoredCallMode = SendMode | "acall" | "astream" | "events";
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

export async function sendMessage(
  content: string,
  mode: SendMode = "call",
  session_id?: string | null,
  navigation_epoch?: number,
  navigation_client_id?: string,
  attachments: ChatMediaAttachment[] = [],
): Promise<SendStartResult> {
  return invokeBackend<SendStartResult>("sessions.send_message", {
    content,
    mode,
    session_id: session_id ?? null,
    navigation_epoch: navigation_epoch ?? null,
    navigation_client_id: navigation_client_id ?? null,
    ...(attachments.length > 0 ? { attachments } : {}),
  });
}

export async function continueSession(
  session_id: string,
  navigation_epoch?: number,
  navigation_client_id?: string,
): Promise<SendStartResult> {
  return invokeBackend<SendStartResult>("sessions.continue_session", {
    session_id,
    navigation_epoch: navigation_epoch ?? null,
    navigation_client_id: navigation_client_id ?? null,
  });
}

export async function stopSend(
  session_id?: string | null,
  options: { discard_started_turn?: boolean } = {},
): Promise<StopSendResult> {
  return invokeBackend<StopSendResult>("sessions.stop_send", {
    session_id: session_id ?? null,
    discard_started_turn: options.discard_started_turn ?? false,
  });
}

export interface RespondControlResult {
  ok: boolean;
  success: boolean;
  message?: string | null;
  error?: string | null;
  metadata?: Record<string, unknown> | null;
}

export async function respondControl(
  request_id: string,
  action: string,
  options: {
    session_id?: string | null;
    args?: Record<string, unknown> | null;
    reason?: string | null;
  } = {},
): Promise<RespondControlResult> {
  return invokeBackend<RespondControlResult>("sessions.respond_control", {
    request_id,
    action,
    session_id: options.session_id ?? null,
    args: options.args ?? null,
    reason: options.reason ?? null,
  });
}

export type InjectPriority = "now" | "later";

export interface InjectMessageResult {
  queued: boolean;
  in_flight: boolean;
  priority: InjectPriority;
}

// Runtime queue/steer command.
//   priority="now"   — RuntimeSession.impose: preempt at the next safe yield,
//                      or start immediately if idle.
//   priority="later" — RuntimeSession.dispatch: wait for the active tool chain,
//                      or start immediately if idle.
//
// Use this for the Claude-Code-style "type while the agent is working"
// flow. Use stopSend() only for genuine abandon (Stop button).
export async function injectMessage(
  text: string,
  priority: InjectPriority = "later",
  session_id?: string | null,
): Promise<InjectMessageResult> {
  return invokeBackend<InjectMessageResult>("sessions.inject_message", {
    text,
    priority,
    session_id: session_id ?? null,
  });
}

export async function getContext(session_id?: string | null): Promise<ContextSnapshot> {
  return invokeBackend<ContextSnapshot>("context.live", { session_id: session_id ?? null });
}

export async function getContextExplorerSnapshot(
  selector: number | string = "current",
  session_id?: string | null,
): Promise<ContextSnapshot> {
  return invokeBackend<ContextSnapshot>("context.snapshot", {
    session_id: session_id ?? null,
    selector,
  });
}

export interface RewindSnapshotMeta {
  index: number;
  id: string;
  message_cycle: number;
  trigger: string;
  turn_id: string;
  timestamp?: string | null;
  provider_name?: string | null;
}

export interface RewindSnapshotsResult {
  snapshots: RewindSnapshotMeta[];
}

export interface ResolveRewindTargetResult {
  target: number | string | null;
  target_index?: number | null;
  mode: "before" | "at";
  message_id: string;
  first_snapshot_id?: string | null;
  first_snapshot_index?: number | null;
  first_snapshot_message_cycle?: number | null;
  message_is_latest_in_first_snapshot: boolean;
  message_turn_ids: string[];
  snapshot_count: number;
  reason?: string | null;
}

export interface RewindSessionOptions {
  session_id?: string | null;
  fork_session_id?: string | null;
  context_only?: boolean | string;
  freeze_components?: string | string[] | null;
  materialize_components?: string | string[] | null;
  reason?: string | null;
}

export interface RewindSessionResult {
  record: {
    event: "rewind_fork";
    fork_session_id: string;
    parent_session_id?: string | null;
    target_snapshot_id: string;
    from_snapshot_id?: string | null;
    fork_snapshot_id?: string | null;
    rewind_policy: RewindPolicy;
    materialized?: Record<string, unknown>;
    [key: string]: unknown;
  };
  snapshot: ContextSnapshot;
  session_id: string;
  parent_session_id?: string | null;
  fork_session_id: string;
}

export async function listFileVersions(
  session_id: string,
  path: string,
  options: {
    cursor?: Record<string, unknown> | null;
    limit?: number;
  } = {},
): Promise<FileVersionsResult> {
  return invokeBackend<FileVersionsResult>("sessions.list_file_versions", {
    session_id,
    path,
    cursor: options.cursor ?? null,
    limit: options.limit ?? 40,
  });
}

export async function readFileVersion(
  session_id: string,
  path: string,
  ref: FileVersionRef,
  max_bytes?: number | null,
): Promise<FileVersionReadResult> {
  return invokeBackend<FileVersionReadResult>("sessions.read_file_version", {
    session_id,
    path,
    ref,
    max_bytes: max_bytes ?? null,
  });
}

export async function prepareFileRestore(
  session_id: string,
  path: string,
  ref: FileVersionRef,
): Promise<PreparedFileRestoreResult> {
  return invokeBackend<PreparedFileRestoreResult>(
    "sessions.prepare_file_restore",
    { session_id, path, ref },
  );
}

export async function applyFileRestore(
  session_id: string,
  candidate_id: string,
  confirmed: boolean,
): Promise<AppliedFileRestoreResult> {
  return invokeBackend<AppliedFileRestoreResult>("sessions.apply_file_restore", {
    session_id,
    candidate_id,
    confirmed,
  });
}

export async function listRewindSnapshots(
  session_id?: string | null,
): Promise<RewindSnapshotsResult> {
  return invokeBackend<RewindSnapshotsResult>("context.rewinds", {
    session_id: session_id ?? null,
  });
}

export async function resolveRewindTargetForMessage(
  message_id: string,
  mode: "before" | "at" = "before",
  session_id?: string | null,
): Promise<ResolveRewindTargetResult> {
  return invokeBackend<ResolveRewindTargetResult>(
    "context.resolve_rewind",
    {
      session_id: session_id ?? null,
      message_id,
      mode,
    },
  );
}

export async function rewindSession(
  target: number | string,
  options: RewindSessionOptions = {},
): Promise<RewindSessionResult> {
  return invokeBackend<RewindSessionResult>("sessions.rewind_session", {
    target,
    session_id: options.session_id ?? null,
    fork_session_id: options.fork_session_id ?? null,
    context_only: options.context_only ?? true,
    freeze_components: options.freeze_components ?? null,
    materialize_components: options.materialize_components ?? null,
    reason: options.reason ?? null,
  });
}

export interface RestoredMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  timestamp: number;
}

// Used after loadSession() to repopulate the chat stream from the
// restored ProviderThread. Local React `items` aren't persisted; the
// agent's thread is canonical, we just reshape it on demand.
export async function getMessages(session_id?: string | null): Promise<RestoredMessage[]> {
  return invokeBackend<RestoredMessage[]>("sessions.get_messages", { session_id: session_id ?? null });
}

export interface ScaffoldStateMetadata {
  source: "appspace_state_manager" | string;
  runtime_attached: boolean;
  revision?: number | null;
}

export interface ScaffoldStateResult<T = Record<string, unknown>> {
  schema: "lens.scaffold_state.v1";
  session_id: string;
  appspace: string;
  scaffold_key: string;
  state: T;
  metadata: ScaffoldStateMetadata;
}

export interface ScaffoldStateRecord<T = Record<string, unknown>> {
  scaffold_key: string;
  scaffold_type?: string | null;
  state: T;
  metadata: ScaffoldStateMetadata;
}

export interface ScaffoldStatesResult {
  schema: "lens.scaffold_states.v1";
  session_id: string;
  appspace: string;
  scaffolds: ScaffoldStateRecord[];
}

export async function getScaffoldState<T = Record<string, unknown>>(
  session_id: string,
  scaffold_key: string,
): Promise<ScaffoldStateResult<T>> {
  return invokeBackend<ScaffoldStateResult<T>>("scaffolds.get_scaffold_state", {
    session_id,
    scaffold_key,
  });
}

export async function listScaffoldStates(
  session_id: string,
): Promise<ScaffoldStatesResult> {
  return invokeBackend<ScaffoldStatesResult>("scaffolds.list_scaffold_states", {
    session_id,
  });
}

export interface SessionToolInfo {
  name: string;
  description: string;
  source: string;
}

export interface SystemControlBlock {
  ops: string[];
  granted: string[];
}

export interface SessionToolsResult {
  session_id: string;
  tools: SessionToolInfo[];
  system_control?: SystemControlBlock | null;
}

export async function listSessionTools(
  session_id: string,
): Promise<SessionToolsResult> {
  return invokeBackend<SessionToolsResult>("sessions.list_session_tools", {
    session_id,
  });
}

export interface SessionArtifactInfo {
  id: string;
  name: string;
  kind: string;
  path: string;
  sub?: string | null;
  turn?: number | null;
  created_at_ms?: number | null;
}

export interface SessionArtifactGroup {
  id: string;
  label: string;
  turn?: number | null;
  artifacts: SessionArtifactInfo[];
}

export interface SessionArtifactsResult {
  session_id: string;
  total: number;
  groups: SessionArtifactGroup[];
}

export async function listSessionArtifacts(
  session_id: string,
  options: { query?: string; limit?: number } = {},
): Promise<SessionArtifactsResult> {
  return invokeBackend<SessionArtifactsResult>(
    "sessions.list_session_artifacts",
    { session_id, query: options.query ?? null, limit: options.limit ?? 200 },
  );
}

export async function appendSessionEvent(
  event: Omit<SessionEvent, "id" | "seq">,
): Promise<SessionEvent> {
  return invokeBackend<SessionEvent>("sessions.append_session_event", event);
}

export async function listSessionEvents(
  session_id: string,
  options: { after_seq?: number; limit?: number } = {},
): Promise<{ events: SessionEvent[] }> {
  return invokeBackend<{ events: SessionEvent[] }>("sessions.list_session_events", {
    session_id,
    after_seq: options.after_seq ?? 0,
    limit: options.limit ?? 500,
  });
}

export async function listSessionToolTimelineEvents(
  session_id: string,
  options: { after_seq?: number; limit?: number } = {},
): Promise<{ events: SessionEvent[] }> {
  const args = {
    session_id,
    after_seq: options.after_seq ?? 0,
    limit: options.limit ?? 500,
  };
  return invokeBackendWithDevFallback<{ events: SessionEvent[] }>({
    command: "sessions.list_session_tool_timeline_events",
    args,
    timeoutMs: 800,
    label: "list_session_tool_timeline_events",
    fallback: () => {
      const params = new URLSearchParams({
        after_seq: String(args.after_seq),
        limit: String(args.limit),
      });
      return devJsonFallback<{ events: SessionEvent[] }>(
        `/__lens/events/tool-timeline/${encodeURIComponent(session_id)}?${params}`,
      );
    },
    fallbackPolicy: "onlyWithoutBackend",
  });
}

export async function upsertSessionUiState(
  session_id: string,
  state: {
    active_surface?: string | null;
    maximized_surface?: string | null;
    layout?: Record<string, unknown>;
    counters?: Record<string, unknown>;
    selection?: Record<string, unknown>;
    payload?: Record<string, unknown>;
  },
): Promise<Record<string, unknown>> {
  return invokeBackend<Record<string, unknown>>("sessions.upsert_session_ui_state", {
    session_id,
    active_surface: state.active_surface ?? null,
    maximized_surface: state.maximized_surface ?? null,
    layout: state.layout ?? {},
    counters: state.counters ?? {},
    selection: state.selection ?? {},
    payload: state.payload ?? {},
  });
}

export async function upsertSessionSurfaceState(
  session_id: string,
  surface: string,
  state: {
    state?: Record<string, unknown>;
    viewport?: Record<string, unknown>;
  },
): Promise<Record<string, unknown>> {
  return invokeBackend<Record<string, unknown>>("sessions.upsert_session_surface_state", {
    session_id,
    surface,
    state: state.state ?? {},
    viewport: state.viewport ?? {},
  });
}

export async function upsertSessionUiRow(
  row: Omit<SessionUiRow, "created_at_ms" | "updated_at_ms">,
): Promise<SessionUiRow> {
  return invokeBackend<SessionUiRow>("sessions.upsert_session_ui_row", {
    session_id: row.session_id,
    surface: row.surface,
    row_id: row.row_id,
    seq: row.seq,
    kind: row.kind,
    payload: row.payload ?? {},
    event_start_id: row.event_start_id ?? null,
    event_end_id: row.event_end_id ?? null,
  });
}

export async function replaceSessionUiRows(
  session_id: string,
  surface: string,
  rows: Omit<SessionUiRow, "created_at_ms" | "updated_at_ms">[],
): Promise<{ rows: SessionUiRow[] }> {
  return invokeBackend<{ rows: SessionUiRow[] }>("sessions.replace_session_ui_rows", {
    session_id,
    surface,
    rows: rows.map((row) => ({
      session_id: row.session_id,
      surface: row.surface,
      row_id: row.row_id,
      seq: row.seq,
      kind: row.kind,
      payload: row.payload ?? {},
      event_start_id: row.event_start_id ?? null,
      event_end_id: row.event_end_id ?? null,
    })),
  });
}

export async function getSessionUiHydration(
  session_id: string,
  windows: UiRowWindowRequest[] = [],
): Promise<SessionUiHydration> {
  return invokeBackend<SessionUiHydration>("sessions.get_session_ui_hydration", {
    session_id,
    windows,
  });
}

export interface ExportConversationResult {
  path: string;
}

export async function exportConversation(
  content: string,
  filename?: string,
): Promise<ExportConversationResult> {
  return invokeBackend<ExportConversationResult>("workspace.export_conversation", {
    content,
    filename: filename ?? null,
  });
}

export interface InvokeScaffoldResult {
  ok: boolean;
  schema?: "lens.scaffold_control_result.v1";
  session_id?: string | null;
  scaffold_key?: string | null;
  operation?: string | null;
  agent_id?: string | null;
  state_invalidated?: boolean;
  result: unknown;
  snapshot?: ContextSnapshot | null;
}

export interface WorkspaceFileReadResult {
  /** SHA-256 of the raw bytes when the selected file was read in full. */
  content_hash?: string | null;
  automatic_preview?: boolean;
  path: string;
  contents: string;
  lines: number;
  tokens: number;
  size_bytes: number;
  truncated: boolean;
  binary: boolean;
}

export interface WorkspaceTreeResult {
  path: string;
  root: FileTreeNode;
  updated_at: number;
}

export async function readWorkspaceFile(
  path: string,
  cwd?: string | null,
  max_bytes?: number | null,
  // Files pane only: the host records that this visit read this selected path.
  visit_id?: string | null,
  expected_path?: string | null,
  preview_project_id?: string | null,
): Promise<WorkspaceFileReadResult> {
  return invokeBackendWithDevFallback<WorkspaceFileReadResult>({
    command: "workspace.read_workspace_file",
    args: {
      path,
      cwd: cwd ?? null,
      max_bytes: max_bytes ?? null,
      ...(visit_id ? { visit_id } : {}),
      ...(expected_path ? { expected_path } : {}),
      ...(preview_project_id != null ? { preview_project_id } : {}),
    },
    fallback: async () => {
      const params = new URLSearchParams({ path });
      if (cwd) params.set("cwd", cwd);
      if (max_bytes != null) params.set("max_bytes", String(max_bytes));
      if (expected_path) params.set("expected_path", expected_path);
      if (preview_project_id != null) params.set("preview_project_id", preview_project_id);
      const response = await fetch(`/__lens/workspace-file?${params.toString()}`);
      if (!response.ok) {
        const body = await response.json().catch(() => null);
        throw new Error(body?.error ?? `File preview returned ${response.status}`);
      }
      return response.json() as Promise<WorkspaceFileReadResult>;
    },
    fallbackPolicy: "onlyWithoutBackend",
  });
}

export async function readWorkspaceImageThumbnail(path: string, expectedPath: string, projectId?: string): Promise<string> {
  const result = await invokeBackend<{ data_url: string }>("workspace.read_image_thumbnail", {
    path, expected_path: expectedPath, ...(projectId !== undefined ? { preview_project_id: projectId } : {}),
  });
  return result.data_url;
}

/**
 * The exact opened version of one existing regular file, or why it cannot be
 * edited. `text` is the strict UTF-8 decode of the full bytes (BOM removed):
 * the edit's baseline, unlike the lossy `readWorkspaceFile` preview.
 */
export interface WorkspaceFileEditBeginResult {
  path: string;
  editable: boolean;
  reason: string | null;
  grant_id: string | null;
  text: string | null;
  size_bytes: number | null;
  sha256: string | null;
  line_ending: "lf" | "crlf" | "cr" | "none" | null;
  bom: boolean;
}

/** Every refusal code the Python door can return (checked against its schema by a test). */
export const WORKSPACE_FILE_EDIT_REFUSALS = [
  "retired",
  "not_admitted",
  "policy_unavailable",
  "read_only",
  "other_host",
  "target_changed",
  "target_missing",
  "replaced",
  "linked",
  "stale",
  "text_policy",
  "too_large",
  "metadata",
  "unencodable",
  "action_reused",
  "incomplete",
  "stage_invalid",
] as const;

export type WorkspaceFileEditRefusal = (typeof WORKSPACE_FILE_EDIT_REFUSALS)[number];

/**
 * `refused` and `failed` happen before publication: the file on disk is
 * unchanged. `uncertain` happens after it: the bytes were published but the
 * folder sync failed. Never retried blindly.
 */
export interface WorkspaceFileEditSaveResult {
  path: string;
  status: "saved" | "refused" | "failed" | "uncertain";
  refusal: WorkspaceFileEditRefusal | null;
  message: string | null;
  written: boolean;
  replayed: boolean;
  size_bytes: number | null;
  sha256?: string | null;
}

export interface WorkspaceBinaryFileEditDiscardResult {
  discarded: boolean;
  grant_id: string;
  reason: string | null;
}

export const EDIT_BASELINE_INCOMPLETE =
  "Lens could not confirm it received the whole file, so it cannot be edited here. Use an external editor for this file.";

/**
 * `path` is the path the user selected in Files, not the resolved preview.
 * The baseline becomes the editor's buffer and, saved, the whole file: it is
 * accepted only when its bytes match the size and SHA-256 the door measured,
 * so a transport-shortened text can never be edited and saved. A
 * digest that cannot be computed refuses Edit too.
 */
export async function beginWorkspaceFileEdit(
  path: string,
  visitId: string | null,
): Promise<WorkspaceFileEditBeginResult> {
  const opened = await invokeBackend<WorkspaceFileEditBeginResult>("workspace.begin_file_edit", {
    path,
    cwd: null,
    visit_id: visitId,
  });
  if (!opened.editable || (await editBaselineIsWhole(opened))) return opened;
  return { ...opened, editable: false, grant_id: null, text: null, reason: EDIT_BASELINE_INCOMPLETE };
}

/** The session-independent workspace writer: one confirmed save of one grant. */
export async function saveWorkspaceFileEdit(input: {
  grantId: string;
  path: string;
  content: string;
  actionId: string;
  visitId: string | null;
}): Promise<WorkspaceFileEditSaveResult> {
  return invokeBackend<WorkspaceFileEditSaveResult>("workspace.save_file_edit", {
    grant_id: input.grantId,
    path: input.path,
    content: input.content,
    action_id: input.actionId,
    confirmed: true,
    visit_id: input.visitId,
  });
}

/** Unless `created` or `renamed`, nothing on disk changed and `message` says why. */
export interface WorkspaceFileNameResult {
  status: "created" | "renamed" | "exists" | "refused" | "failed";
  path: string;
  message: string | null;
  /** Renamed, but its comments could not follow: they are still kept with the old name. */
  comments_stayed?: true;
}

/** One empty file in an existing folder; an existing name is refused, never overwritten. */
export async function createWorkspaceFile(folder: string, name: string): Promise<WorkspaceFileNameResult> {
  return invokeBackend<WorkspaceFileNameResult>("workspace.create_workspace_file", { folder, name });
}

/** What Lens keeps under the file's path: a rename leaves it with the old name. `null`: not known. */
export async function readFileRecords(path: string): Promise<{ comments: number; earlier_versions: boolean | null }> {
  return invokeBackend("workspace.read_file_records", { path });
}

/** A new name in the same folder. */
export async function renameWorkspaceFile(path: string, name: string): Promise<WorkspaceFileNameResult> {
  return invokeBackend<WorkspaceFileNameResult>("workspace.rename_workspace_file", { path, name });
}

export const MAX_BINARY_WORKSPACE_EDIT_BYTES = 50 * 1024 * 1024;
const BINARY_IPC_CHUNK_BYTES = 1024 * 1024;
const SINGLE_SHOT_BINARY_MAX_BYTES = 2 * 1024 * 1024;

export interface WorkspaceBinaryFileEditBeginResult {
  path: string;
  editable: boolean;
  reason: string | null;
  grant_id: string | null;
  size_bytes: number | null;
  sha256: string | null;
  max_bytes: number | null;
}

export interface WorkspaceStagedBinaryFileEditBeginResult {
  path: string;
  editable: boolean;
  reason: string | null;
  grant_id: string | null;
  size_bytes: number | null;
  sha256: string | null;
  staged_path: string | null;
}

export interface WorkspaceBinaryChunkResult {
  path: string;
  offset: number;
  size_bytes: number;
  total_bytes: number;
  eof: boolean;
  data_base64: string;
}

export interface WorkspaceBinaryStageResult {
  upload_id: string;
  received_bytes: number;
}

export interface WorkspaceBinaryFileCopyResult {
  path: string;
  status: "saved" | "refused" | "failed" | "uncertain";
  refusal: WorkspaceFileEditRefusal | null;
  message: string | null;
  replayed?: boolean;
  size_bytes: number | null;
}

function bytesToBase64(bytes: Uint8Array): string {
  const parts: string[] = [];
  const sliceSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += sliceSize) {
    const slice = bytes.subarray(offset, offset + sliceSize);
    parts.push(String.fromCharCode(...slice));
  }
  return btoa(parts.join(""));
}

function base64ToBytes(encoded: string): Uint8Array {
  return decodeBase64BytesOrThrow(encoded, "tauri.artifact_base64");
}

async function sha256HexOfBytes(bytes: Uint8Array): Promise<string | null> {
  try {
    if (!globalThis.crypto?.subtle) return null;
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const digest = await globalThis.crypto.subtle.digest("SHA-256", copy.buffer);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  } catch {
    return null;
  }
}

export async function beginWorkspaceBinaryFileEdit(
  path: string,
  visitId: string | null,
): Promise<WorkspaceBinaryFileEditBeginResult> {
  return invokeBackend<WorkspaceBinaryFileEditBeginResult>("workspace.begin_binary_file_edit", {
    path,
    cwd: null,
    visit_id: visitId,
  });
}

export async function readWorkspaceBinaryFile(path: string): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let offset = 0;
  let totalLength = 0;
  for (let guard = 0; guard < 128; guard += 1) {
    const chunk = await invokeBackend<WorkspaceBinaryChunkResult>("workspace.read_binary_file_chunk", {
      path,
      offset,
      length: BINARY_IPC_CHUNK_BYTES,
      cwd: null,
    });
    const decoded = chunk.data_base64 ? base64ToBytes(chunk.data_base64) : new Uint8Array(0);
    chunks.push(decoded);
    totalLength += decoded.byteLength;
    offset += decoded.byteLength;
    if (chunk.eof || decoded.byteLength === 0) break;
  }
  const merged = new Uint8Array(totalLength);
  let pos = 0;
  for (const part of chunks) {
    merged.set(part, pos);
    pos += part.byteLength;
  }
  return merged;
}

export async function saveWorkspaceBinaryFileEdit(input: {
  grantId: string;
  path: string;
  bytes: Uint8Array;
  actionId: string;
  visitId: string | null;
}): Promise<WorkspaceFileEditSaveResult> {
  const expectedSha256 = await sha256HexOfBytes(input.bytes);
  if (input.bytes.byteLength <= SINGLE_SHOT_BINARY_MAX_BYTES) {
    return invokeBackend<WorkspaceFileEditSaveResult>("workspace.save_binary_file_edit", {
      grant_id: input.grantId,
      path: input.path,
      action_id: input.actionId,
      confirmed: true,
      visit_id: input.visitId,
      content_base64: bytesToBase64(input.bytes),
      upload_id: null,
      expected_sha256: expectedSha256,
    });
  }
  let uploadId: string | null = null;
  for (let offset = 0; offset < input.bytes.byteLength; offset += BINARY_IPC_CHUNK_BYTES) {
    const slice = input.bytes.subarray(offset, offset + BINARY_IPC_CHUNK_BYTES);
    const staged: WorkspaceBinaryStageResult = await invokeBackend<WorkspaceBinaryStageResult>(
      "workspace.stage_binary_edit_chunk",
      {
        grant_id: input.grantId,
        upload_id: uploadId,
        offset,
        data_base64: bytesToBase64(slice),
        total_bytes: input.bytes.byteLength,
        visit_id: input.visitId,
      },
    );
    uploadId = staged.upload_id;
  }
  return invokeBackend<WorkspaceFileEditSaveResult>("workspace.save_binary_file_edit", {
    grant_id: input.grantId,
    path: input.path,
    action_id: input.actionId,
    confirmed: true,
    visit_id: input.visitId,
    content_base64: null,
    upload_id: uploadId,
    expected_sha256: expectedSha256,
  });
}

export async function saveWorkspaceBinaryFileCopy(input: {
  sourcePath: string;
  copyPath?: string | null;
  bytes: Uint8Array;
  actionId: string;
  visitId: string | null;
  grantId?: string | null;
}): Promise<WorkspaceBinaryFileCopyResult> {
  const expectedSha256 = await sha256HexOfBytes(input.bytes);
  if (input.bytes.byteLength <= SINGLE_SHOT_BINARY_MAX_BYTES || !input.grantId) {
    return invokeBackend<WorkspaceBinaryFileCopyResult>("workspace.save_binary_file_copy", {
      source_path: input.sourcePath,
      copy_path: input.copyPath ?? null,
      action_id: input.actionId,
      confirmed: true,
      visit_id: input.visitId,
      cwd: null,
      content_base64: bytesToBase64(input.bytes),
      upload_id: null,
      expected_sha256: expectedSha256,
    });
  }
  let uploadId: string | null = null;
  for (let offset = 0; offset < input.bytes.byteLength; offset += BINARY_IPC_CHUNK_BYTES) {
    const slice = input.bytes.subarray(offset, offset + BINARY_IPC_CHUNK_BYTES);
    const staged: WorkspaceBinaryStageResult = await invokeBackend<WorkspaceBinaryStageResult>(
      "workspace.stage_binary_edit_chunk",
      {
        grant_id: input.grantId,
        upload_id: uploadId,
        offset,
        data_base64: bytesToBase64(slice),
        total_bytes: input.bytes.byteLength,
        visit_id: input.visitId,
      },
    );
    uploadId = staged.upload_id;
  }
  return invokeBackend<WorkspaceBinaryFileCopyResult>("workspace.save_binary_file_copy", {
    source_path: input.sourcePath,
    copy_path: input.copyPath ?? null,
    action_id: input.actionId,
    confirmed: true,
    visit_id: input.visitId,
    cwd: null,
    content_base64: null,
    upload_id: uploadId,
    expected_sha256: expectedSha256,
  });
}

/**
 * Session-independent binary edit door (<= 50 MiB): stages a private host-owned
 * copy of the selected file after checking all C30 invariants.
 */
export async function beginBinaryWorkspaceFileEdit(
  path: string,
  visitId: string | null,
): Promise<WorkspaceStagedBinaryFileEditBeginResult> {
  return invokeBackend<WorkspaceStagedBinaryFileEditBeginResult>(
    "workspace.begin_staged_binary_file_edit",
    {
      path,
      cwd: null,
      visit_id: visitId,
    },
  );
}

/** Confirmed atomic save of a verified private binary staging copy. */
export async function saveBinaryWorkspaceFileEdit(input: {
  grantId: string;
  path: string;
  stagedPath: string;
  actionId: string;
  visitId: string | null;
}): Promise<WorkspaceFileEditSaveResult> {
  return invokeBackend<WorkspaceFileEditSaveResult>("workspace.save_staged_binary_file_edit", {
    grant_id: input.grantId,
    path: input.path,
    staged_path: input.stagedPath,
    action_id: input.actionId,
    confirmed: true,
    visit_id: input.visitId,
  });
}

/** Discard a binary edit grant and delete its private host-owned staging copy. */
export async function discardBinaryWorkspaceFileEdit(
  grantId: string,
  visitId: string | null = null,
): Promise<WorkspaceBinaryFileEditDiscardResult> {
  return invokeBackend<WorkspaceBinaryFileEditDiscardResult>(
    "workspace.discard_binary_file_edit",
    {
      grant_id: grantId,
      visit_id: visitId,
    },
  );
}

export async function readWorkspaceTree(
  path: string,
  options: {
    cwd?: string | null;
    maxDepth?: number | null;
    maxItems?: number | null;
  } = {},
): Promise<WorkspaceTreeResult> {
  const args = {
    path,
    cwd: options.cwd ?? null,
    max_depth: options.maxDepth ?? null,
    max_items: options.maxItems ?? null,
  };
  return invokeBackendWithDevFallback<WorkspaceTreeResult>({
    command: "workspace.read_workspace_tree",
    args,
    fallback: () => {
      const params = new URLSearchParams({ path });
      if (options.cwd) params.set("cwd", options.cwd);
      if (options.maxDepth != null) params.set("max_depth", String(options.maxDepth));
      if (options.maxItems != null) params.set("max_items", String(options.maxItems));
      return devJsonFallback<WorkspaceTreeResult>(
        `/__lens/workspace-tree?${params.toString()}`,
      );
    },
    fallbackPolicy: "onlyWithoutBackend",
  });
}

export async function getUserHomePath(): Promise<string | null> {
  return window.lensElectron?.getUserHomePath?.() ?? null;
}

export interface OpenExternalEditorResult {
  ok: boolean;
  target: string;
  command: string[];
}

export async function openExternalEditor(
  path: string,
  cwd?: string | null,
  command?: string | null,
): Promise<OpenExternalEditorResult> {
  return invokeBackend<OpenExternalEditorResult>("workspace.open_external_editor", {
    path,
    cwd: cwd ?? null,
    command: command ?? null,
  });
}

function parseHttpWebUrl(value: string): string | null {
  const trimmed = value.trim();
  if (!/^https?:\/\//i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.href;
    }
  } catch {
    // Not a valid HTTP(S) URL.
  }
  return null;
}

function joinRelativeTarget(targetPath: string, cwd?: string | null): string {
  const trimmed = targetPath.trim();
  if (
    !cwd ||
    !cwd.trim() ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\") ||
    trimmed.startsWith("~") ||
    /^[a-zA-Z]:[\\/]/.test(trimmed) ||
    /^file:/i.test(trimmed)
  ) {
    return trimmed;
  }
  const base = cwd.trim().replace(/[\\/]+$/, "");
  const sep = base.includes("\\") && !base.includes("/") ? "\\" : "/";
  return `${base}${sep}${trimmed}`;
}

export async function openDefaultApplication(
  path: string,
  cwd?: string | null,
): Promise<OpenExternalEditorResult> {
  const webUrl = parseHttpWebUrl(path);
  if (webUrl) {
    if (typeof window !== "undefined" && typeof window.lensElectron?.openExternal === "function") {
      await window.lensElectron.openExternal(webUrl);
      return {
        ok: true,
        target: webUrl,
        command: ["shell.openExternal", webUrl],
      };
    }
    throw new Error("External browser opener is unavailable.");
  }
  if (typeof window !== "undefined" && typeof window.lensElectron?.openPath === "function") {
    const target = joinRelativeTarget(path, cwd);
    const result = await window.lensElectron.openPath(target);
    return {
      ok: result.ok,
      target: result.path,
      command: ["shell.openPath", result.path],
    };
  }
  return invokeBackend<OpenExternalEditorResult>("workspace.open_external_editor", {
    path,
    cwd: cwd ?? null,
    command: null,
    use_default_application: true,
  });
}

export async function invokeScaffold(
  scaffold_type: string,
  operation: string,
  params: Record<string, unknown> = {},
  session_id?: string | null,
  agent_id?: string | null,
  action_id?: string | null,
): Promise<InvokeScaffoldResult> {
  return invokeBackend<InvokeScaffoldResult>("scaffolds.invoke_scaffold", {
    scaffold_type,
    scaffold_key: scaffold_type,
    operation,
    params,
    session_id: session_id ?? null,
    agent_id: agent_id ?? null,
    action_id: action_id ?? null,
  });
}

export async function onToken(
  handler: (delta: string, meta?: RuntimeEventMeta) => void,
): Promise<UnlistenFn> {
  return tauriListen<{ delta: string; channel?: string | null; visibility?: string | null } & RuntimeEventMeta>("token", (event) => {
    handler(event.payload.delta, event.payload);
  });
}

// Tool lifecycle event from the agent's pre/post-call hooks. The same
// event name carries all phases — discriminate via `phase`.
export type ToolEvent = RuntimeEventMeta &
  (
    | { phase: "start"; name: string; params: Record<string, unknown> }
    | {
        phase: "end";
        name: string;
        params: Record<string, unknown>;
        result: unknown;
        duration_ms: number | null;
        ok: boolean;
      }
    | { phase: "error"; name: string; error: string }
  ) & {
    event?: string;
    event_class?: string;
    signature?: string;
    tool_call_id?: string;
    event_id?: string;
    seq?: number | null;
    timestamp_ms?: number | null;
    item?: ToolCallChip | null;
  };

export async function onToolEvent(
  handler: (ev: ToolEvent) => void,
): Promise<UnlistenFn> {
  return tauriListen<ToolEvent>("tool_event", (event) => {
    handler(event.payload);
  });
}

export interface OverseerEvent extends RuntimeEventMeta {
  trigger_id?: string | null;
  phase: "start" | "end" | "skip" | "error" | string;
  stage?: string | null;
  kind?: string;
  reason?: string | null;
  auxiliary_id?: string | null;
  branch_id?: string | null;
  branch_kind?: "worker" | "auxiliary" | string | null;
  auxiliary_session_id?: string | null;
  auxiliary_branch_id?: string | null;
  internal_agent_id?: string | null;
  branch_session_id?: string | null;
  target_branch_id?: string | null;
  run_id?: string | null;
  event_ids?: string[];
  hop?: number | null;
  tool_count?: number | null;
  tool_name?: string | null;
  tool_call_id?: string | null;
  status?: string | null;
  provider?: string | null;
  model?: string | null;
  mode?: string | null;
  prompt_chars?: number | null;
  response_type?: string | null;
  notes?: number | null;
  goals?: number | null;
  memories?: number | null;
  interventions?: number | null;
  scaffold_mutations?: number | null;
  auxiliary_calls?: number | null;
  duration_ms?: number | null;
  error?: string | null;
  result?: Record<string, unknown> | null;
  timestamp_ms?: number | null;
}

export async function onOverseerEvent(
  handler: (ev: OverseerEvent) => void,
): Promise<UnlistenFn> {
  return tauriListen<OverseerEvent>("overseer_event", (event) => {
    handler(event.payload);
  });
}

export interface SessionUiRowUpsertPayload {
  session_id?: string | null;
  task_id?: string | null;
  event_id?: string | null;
  seq?: number | null;
  item: ToolCallChip;
}

export async function onSessionUiRowUpsert(
  handler: (payload: SessionUiRowUpsertPayload) => void,
): Promise<UnlistenFn> {
  return tauriListen<SessionUiRowUpsertPayload>(
    "session_ui_row_upsert",
    (event) => {
      handler(event.payload);
    },
  );
}

export interface ToolUiDebugDumpResult {
  session_id: string;
  events: Record<string, unknown>[];
  projected_rows: ToolCallChip[];
  duplicate_groups: Record<string, unknown>[];
}

export async function getToolUiDebugDump(
  session_id: string,
): Promise<ToolUiDebugDumpResult> {
  return invokeBackend<ToolUiDebugDumpResult>("sessions.get_tool_ui_debug_dump", {
    session_id,
  });
}

export async function getLensUiProjection(
  session_id: string,
): Promise<LensUiProjectionEnvelope> {
  return invokeBackend<LensUiProjectionEnvelope>("sessions.get_lens_ui_projection", {
    session_id,
  });
}

export async function getLensUiProjectionWindow(
  session_id: string,
  options: {
    anchor_row_id?: string | null;
    anchor_seq?: number | null;
    direction?: "before" | "after" | "around" | string;
    limit?: number;
  } = {},
): Promise<LensProjectionWindow> {
  return invokeBackend<LensProjectionWindow>("sessions.get_lens_ui_projection_window", {
    session_id,
    anchor_row_id: options.anchor_row_id ?? null,
    anchor_seq: options.anchor_seq ?? null,
    direction: options.direction ?? "before",
    limit: options.limit ?? 80,
  });
}

export async function getPactStream(
  session_id: string,
  options: {
    agent_id?: string | null;
    mode?: "current_surface" | "activity_surface" | string;
    anchor_row_id?: string | null;
    anchor_seq?: number | null;
    direction?: "before" | "after" | "around" | string;
    limit?: number;
  } = {},
): Promise<LensProjectionWindow> {
  return invokeBackend<LensProjectionWindow>("sessions.get_pact_stream", {
    session_id,
    agent_id: options.agent_id ?? null,
    mode: options.mode ?? "activity_surface",
    anchor_row_id: options.anchor_row_id ?? null,
    anchor_seq: options.anchor_seq ?? null,
    direction: options.direction ?? "before",
    limit: options.limit ?? 80,
  });
}

// ----- Display shape broker ------------------------------------------------
//
// SQLite is a thin broker for display shape, paging, and layout memory. PACT
// stays the source of truth: indexing derives the display skeleton from the
// current PACT head, windows are viewport-scoped (one selector per window, not
// per row), and content is hydrated back from PACT for a padded window.

export async function indexDisplayShape(
  session_id?: string | null,
  options: { pact_head_id?: string | null; force?: boolean } = {},
): Promise<DisplayShapeRevisionResult> {
  return invokeBackend<DisplayShapeRevisionResult>("display_shape.index", {
    session_id: session_id ?? null,
    pact_head_id: options.pact_head_id ?? null,
    force: options.force ?? false,
  });
}

export async function getDisplayWindow(
  session_id: string,
  options: {
    anchor?: DisplayWindowAnchor | null;
    direction?: DisplayWindowDirection;
    visible_limit?: number;
    overscan_before?: number;
    overscan_after?: number;
    layout_context_key?: string;
  } = {},
): Promise<DisplayWindowResult> {
  return invokeBackend<DisplayWindowResult>("display_shape.window", {
    session_id,
    anchor: options.anchor ?? null,
    direction: options.direction ?? "around",
    visible_limit: options.visible_limit ?? 60,
    overscan_before: options.overscan_before ?? 40,
    overscan_after: options.overscan_after ?? 40,
    layout_context_key: options.layout_context_key ?? "default",
  });
}

export async function hydratePactViewport(
  selector: string,
  options: { session_id?: string | null; shape_revision?: string | null } = {},
): Promise<HydratePactViewportResult> {
  return invokeBackend<HydratePactViewportResult>("display_shape.hydrate", {
    session_id: options.session_id ?? null,
    selector,
    shape_revision: options.shape_revision ?? null,
  });
}

export async function recordLayoutMeasurements(
  session_id: string,
  layout_context_key: string,
  measurements: RecordLayoutMeasurementInput[],
): Promise<RecordLayoutResult> {
  return invokeBackend<RecordLayoutResult>("display_shape.measure", {
    session_id,
    layout_context_key,
    measurements,
  });
}

// A display-shape revision was written (lens.core/sessions, audit D4).
export async function onDisplayShapeUpdated(
  handler: (payload: DisplayShapeUpdatedNotice) => void,
): Promise<UnlistenFn> {
  return listenWindowEvent<DisplayShapeUpdatedNotice>(CHANNEL_WINDOW_EVENTS.display_shape_updated, handler);
}

// Snapshot pushed mid-turn (e.g. after each tool call) so scaffold panels
// reflect the workspace as the LLM is operating in it, not just at end of
// turn. Same shape as the snapshot returned from sendMessage.
export async function onSnapshot(
  handler: (snap: ContextSnapshot, meta?: RuntimeEventMeta) => void,
): Promise<UnlistenFn> {
  return tauriListen<ContextSnapshot & RuntimeEventMeta>("snapshot", (event) => {
    handler(event.payload, event.payload);
  });
}

// Final delivery for a send_message turn — replaces the awaited return
// value of the old synchronous-style sendMessage. Status is "ok" with
// message+snapshot on success, "stopped" on user cancel, "error" with
// an error string on failure. Match by task_id against the value
// returned from sendMessage().
export async function onTurnComplete(
  handler: (payload: TurnCompletePayload) => void,
): Promise<UnlistenFn> {
  return tauriListen<TurnCompletePayload>("turn_complete", (event) => {
    handler(event.payload);
  });
}

// ----- Lens pub/sub --------------------------------------------------------
//
// Generalized state-change notifications. Backend mutations call
// `_emit_change(app_handle, channel, payload?)` after writing; panels
// subscribe at mount via `subscribe(channel, handler)` (or
// `useSubscribe` for the React-hook flavor) and re-fetch on signal.
// Replaces the manual `refreshKey` / `refresh()` polling pattern.
//
