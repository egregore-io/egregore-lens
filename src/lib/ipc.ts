// Frontend → Python via tauri-plugin-pytauri-api's pyInvoke().
// listen() from @tauri-apps/api/event picks up Python's app_handle.emit("token", ...).

import { pyInvoke } from "tauri-plugin-pytauri-api";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type {
  ChatMessage,
  ContextSnapshot,
  LensProjectionWindow,
  FileTreeNode,
  LensUiProjectionEnvelope,
  ProviderGroup,
  RewindPolicy,
  ScaffoldInfo,
  ScaffoldPanelData,
  ToolCallChip,
} from "./types";
import type {
  SessionEvent,
  SessionUiHydration,
  SessionUiRow,
  UiRowWindowRequest,
} from "./sessionEvents";
import type {
  DisplayShapeRevisionResult,
  DisplayShapeUpdatedPayload,
  DisplayWindowAnchor,
  DisplayWindowDirection,
  DisplayWindowResult,
  HydratePactViewportResult,
  RecordLayoutMeasurementInput,
  RecordLayoutResult,
} from "@/stores/session/sessions/displayShape/types";

async function devJsonFallback<T>(
  url: string,
  init?: RequestInit,
): Promise<T> {
  const response = await fetch(url, init);
  if (!response.ok) {
    throw new Error(`${url} returned ${response.status}`);
  }
  return response.json() as Promise<T>;
}

async function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  label: string,
): Promise<T> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => {
      reject(new Error(`${label} timed out after ${ms}ms`));
    }, ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
}

const PROFILE_COMMAND_TIMEOUT_MS = 20000;

function hasElectronBridge(): boolean {
  return typeof window !== "undefined" && Boolean(window.lensElectron);
}

export function hasBackendBridge(): boolean {
  return (
    hasElectronBridge() ||
    (typeof window !== "undefined" && "__TAURI_INTERNALS__" in window)
  );
}

async function invokeBackend<T>(
  command: string,
  args: Record<string, unknown>,
): Promise<T> {
  if (hasElectronBridge()) {
    return window.lensElectron!.invoke<T>(command, args);
  }
  if (!hasBackendBridge()) {
    throw new Error(`Lens backend bridge is not available for ${command}.`);
  }
  return pyInvoke<T>(command, args);
}

function emptyContextSnapshot(sessionId?: string | null): ContextSnapshot {
  return {
    episode: 0,
    scaffolds: [],
    history: [],
    active: null,
    provider: undefined,
    messages: [],
    context_debug: {
      source: "frontend-bridge-unavailable",
      warnings: [
        sessionId
          ? `Lens backend bridge is not available for session ${sessionId}.`
          : "Lens backend bridge is not available.",
      ],
    },
  };
}

async function tauriListen<T>(
  event: string,
  handler: Parameters<typeof listen<T>>[1],
): Promise<UnlistenFn> {
  if (hasElectronBridge()) {
    return window.lensElectron!.on<T>(event, (payload) => {
      handler({ payload } as Parameters<typeof handler>[0]);
    });
  }
  if (
    typeof window === "undefined" ||
    !("__TAURI_INTERNALS__" in window)
  ) {
    return () => {};
  }
  return listen<T>(event, handler);
}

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
  return invokeBackend<ProviderListResult>("list_providers", {});
}

export async function listScaffolds(): Promise<ScaffoldListResult> {
  return invokeBackend<ScaffoldListResult>("list_scaffolds", {});
}

export async function initAgent(
  provider: string,
  scaffolds: string[] = [],
  session_id?: string | null,
  navigation_epoch?: number,
  navigation_client_id?: string,
): Promise<InitResult> {
  return invokeBackend<InitResult>("init_agent", {
    provider,
    scaffolds,
    session_id: session_id ?? null,
    navigation_epoch: navigation_epoch ?? null,
    navigation_client_id: navigation_client_id ?? null,
  });
}

export type SendMode = "call" | "stream";
export type StoredCallMode = SendMode | "acall" | "astream" | "events";

export async function sendMessage(
  content: string,
  mode: SendMode = "call",
  session_id?: string | null,
  navigation_epoch?: number,
  navigation_client_id?: string,
): Promise<SendStartResult> {
  return invokeBackend<SendStartResult>("send_message", {
    content,
    mode,
    session_id: session_id ?? null,
    navigation_epoch: navigation_epoch ?? null,
    navigation_client_id: navigation_client_id ?? null,
  });
}

export async function continueSession(
  session_id: string,
  navigation_epoch?: number,
  navigation_client_id?: string,
): Promise<SendStartResult> {
  return invokeBackend<SendStartResult>("continue_session", {
    session_id,
    navigation_epoch: navigation_epoch ?? null,
    navigation_client_id: navigation_client_id ?? null,
  });
}

export async function stopSend(
  session_id?: string | null,
  options: { discard_started_turn?: boolean } = {},
): Promise<StopSendResult> {
  return invokeBackend<StopSendResult>("stop_send", {
    session_id: session_id ?? null,
    discard_started_turn: options.discard_started_turn ?? false,
  });
}

export type InjectPriority = "now" | "later";

export interface InjectMessageResult {
  queued: boolean;
  in_flight: boolean;
  priority: InjectPriority;
}

// Mid-loop / queued user message. Routes through Context.queue_injection
// on the backend; the YIELD hook between hops drains the queue and the
// agent sees injected user messages naturally in its next prompt.
//   priority="now"   — drain at the next between-hops yield
//   priority="later" — queue for the next turn (post tool-loop completion)
// If no turn is in flight, both priorities behave identically — the
// message lands on the next turn.
//
// Use this for the Claude-Code-style "type while the agent is working"
// flow. Use stopSend() only for genuine abandon (Stop button).
export async function injectMessage(
  text: string,
  priority: InjectPriority = "later",
  session_id?: string | null,
): Promise<InjectMessageResult> {
  return invokeBackend<InjectMessageResult>("inject_message", {
    text,
    priority,
    session_id: session_id ?? null,
  });
}

export async function getContext(session_id?: string | null): Promise<ContextSnapshot> {
  if (!hasBackendBridge()) {
    return emptyContextSnapshot(session_id);
  }
  return invokeBackend<ContextSnapshot>("get_context", { session_id: session_id ?? null });
}

export async function getAuxiliaryBranchTranscript(
  session_id?: string | null,
): Promise<ContextSnapshot> {
  return invokeBackend<ContextSnapshot>("get_auxiliary_branch_transcript", {
    session_id: session_id ?? null,
  });
}

export async function getContextExplorerSnapshot(
  selector: number | string = "current",
  session_id?: string | null,
): Promise<ContextSnapshot> {
  if (!hasBackendBridge()) {
    return emptyContextSnapshot(session_id);
  }
  return invokeBackend<ContextSnapshot>("get_context_explorer_snapshot", {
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

export async function listRewindSnapshots(
  session_id?: string | null,
): Promise<RewindSnapshotsResult> {
  return invokeBackend<RewindSnapshotsResult>("list_rewind_snapshots", {
    session_id: session_id ?? null,
  });
}

export async function resolveRewindTargetForMessage(
  message_id: string,
  mode: "before" | "at" = "before",
  session_id?: string | null,
): Promise<ResolveRewindTargetResult> {
  return invokeBackend<ResolveRewindTargetResult>(
    "resolve_rewind_target_for_message",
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
  return invokeBackend<RewindSessionResult>("rewind_session", {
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
  return invokeBackend<RestoredMessage[]>("get_messages", { session_id: session_id ?? null });
}

export interface CachedScaffoldsResult {
  scaffolds: ScaffoldPanelData[] | null;
}

export async function getCachedScaffolds(
  session_id: string,
): Promise<CachedScaffoldsResult> {
  try {
    return await withTimeout(
      invokeBackend<CachedScaffoldsResult>("get_cached_scaffolds", { session_id }),
      800,
      "get_cached_scaffolds",
    );
  } catch {
    return devJsonFallback<CachedScaffoldsResult>(
      `/__lens/cache/scaffolds/${encodeURIComponent(session_id)}`,
    );
  }
}

export async function setCachedScaffolds(
  session_id: string,
  scaffolds: ScaffoldPanelData[],
): Promise<boolean> {
  return invokeBackend<boolean>("set_cached_scaffolds", { session_id, scaffolds });
}

export async function deleteCachedScaffolds(
  session_id: string,
): Promise<boolean> {
  return invokeBackend<boolean>("delete_cached_scaffolds", { session_id });
}

export async function appendSessionEvent(
  event: Omit<SessionEvent, "id" | "seq">,
): Promise<SessionEvent> {
  return invokeBackend<SessionEvent>("append_session_event", event);
}

export async function listSessionEvents(
  session_id: string,
  options: { after_seq?: number; limit?: number } = {},
): Promise<{ events: SessionEvent[] }> {
  return invokeBackend<{ events: SessionEvent[] }>("list_session_events", {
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
  try {
    return await withTimeout(
      invokeBackend<{ events: SessionEvent[] }>(
        "list_session_tool_timeline_events",
        args,
      ),
      800,
      "list_session_tool_timeline_events",
    );
  } catch {
    const params = new URLSearchParams({
      after_seq: String(args.after_seq),
      limit: String(args.limit),
    });
    return devJsonFallback<{ events: SessionEvent[] }>(
      `/__lens/events/tool-timeline/${encodeURIComponent(session_id)}?${params}`,
    );
  }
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
  return invokeBackend<Record<string, unknown>>("upsert_session_ui_state", {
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
  return invokeBackend<Record<string, unknown>>("upsert_session_surface_state", {
    session_id,
    surface,
    state: state.state ?? {},
    viewport: state.viewport ?? {},
  });
}

export async function upsertSessionUiRow(
  row: Omit<SessionUiRow, "created_at_ms" | "updated_at_ms">,
): Promise<SessionUiRow> {
  return invokeBackend<SessionUiRow>("upsert_session_ui_row", {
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
  return invokeBackend<{ rows: SessionUiRow[] }>("replace_session_ui_rows", {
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
  return invokeBackend<SessionUiHydration>("get_session_ui_hydration", {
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
  return invokeBackend<ExportConversationResult>("export_conversation", {
    content,
    filename: filename ?? null,
  });
}

export interface InvokeScaffoldResult {
  ok: boolean;
  result: unknown;
  snapshot: ContextSnapshot;
}

export interface WorkspaceFileReadResult {
  path: string;
  contents: string;
  lines: number;
  tokens: number;
  size_bytes: number;
  truncated: boolean;
  binary: boolean;
}

export interface FileManagerTreeResult {
  tree: FileTreeNode | null;
  active_directory?: string | null;
  working_dir?: string | null;
}

export async function readWorkspaceFile(
  path: string,
  cwd?: string | null,
): Promise<WorkspaceFileReadResult> {
  if (!hasBackendBridge()) {
    const params = new URLSearchParams({ path });
    if (cwd) params.set("cwd", cwd);
    return devJsonFallback<WorkspaceFileReadResult>(
      `/__lens/workspace-file?${params.toString()}`,
    );
  }
  return invokeBackend<WorkspaceFileReadResult>("read_workspace_file", {
    path,
    cwd: cwd ?? null,
  });
}

export async function getFileManagerTree(
  session_id?: string | null,
): Promise<FileManagerTreeResult> {
  if (!hasBackendBridge()) {
    const params = new URLSearchParams();
    if (session_id) params.set("session_id", session_id);
    return devJsonFallback<FileManagerTreeResult>(
      `/__lens/file-tree?${params.toString()}`,
    );
  }
  return invokeBackend<FileManagerTreeResult>("get_file_manager_tree", {
    session_id: session_id ?? null,
  });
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
  return invokeBackend<OpenExternalEditorResult>("open_external_editor", {
    path,
    cwd: cwd ?? null,
    command: command ?? null,
  });
}

export async function invokeScaffold(
  scaffold_type: string,
  operation: string,
  params: Record<string, unknown> = {},
  session_id?: string | null,
): Promise<InvokeScaffoldResult> {
  return invokeBackend<InvokeScaffoldResult>("invoke_scaffold", {
    scaffold_type,
    operation,
    params,
    session_id: session_id ?? null,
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
  return invokeBackend<ToolUiDebugDumpResult>("get_tool_ui_debug_dump", {
    session_id,
  });
}

export async function getLensUiProjection(
  session_id: string,
): Promise<LensUiProjectionEnvelope> {
  return invokeBackend<LensUiProjectionEnvelope>("get_lens_ui_projection", {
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
  return invokeBackend<LensProjectionWindow>("get_lens_ui_projection_window", {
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
    mode?: "current_surface" | "activity_surface" | string;
    anchor_row_id?: string | null;
    anchor_seq?: number | null;
    direction?: "before" | "after" | "around" | string;
    limit?: number;
  } = {},
): Promise<LensProjectionWindow> {
  return invokeBackend<LensProjectionWindow>("get_pact_stream", {
    session_id,
    mode: options.mode ?? "activity_surface",
    anchor_row_id: options.anchor_row_id ?? null,
    anchor_seq: options.anchor_seq ?? null,
    direction: options.direction ?? "before",
    limit: options.limit ?? 80,
  });
}

export async function onSessionEvent(
  handler: (event: SessionEvent) => void,
): Promise<UnlistenFn> {
  return tauriListen<SessionEvent>("session_event", (event) => {
    handler(event.payload);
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
  return invokeBackend<DisplayShapeRevisionResult>("index_display_shape", {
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
  return invokeBackend<DisplayWindowResult>("get_display_window", {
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
  return invokeBackend<HydratePactViewportResult>("hydrate_pact_viewport", {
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
  return invokeBackend<RecordLayoutResult>("record_layout_measurements", {
    session_id,
    layout_context_key,
    measurements,
  });
}

// Emitted after the broker writes a display-shape revision in the background.
export async function onDisplayShapeUpdated(
  handler: (payload: DisplayShapeUpdatedPayload) => void,
): Promise<UnlistenFn> {
  return tauriListen<DisplayShapeUpdatedPayload>("display_shape_updated", (event) => {
    handler(event.payload);
  });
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
// Channels are strings, not a closed enum, so a panel can subscribe to
// a custom channel without changing this file. Add the well-known ones
// to the LensChannel union below for autocomplete + grep-ability.

export type LensChannel =
  | "agents_changed"
  | "profiles_changed"
  | "sessions_changed"
  | "projects_changed"
  | "overseer_profiles_changed"
  | "scaffold_profiles_changed"
  | "scaffold_configs_changed"
  | "instructions_changed"
  | "agent_settings_changed"
  | "display_shape_updated";

export async function subscribe<T = unknown>(
  channel: LensChannel | string,
  handler: (payload: T) => void,
): Promise<UnlistenFn> {
  return tauriListen<T>(channel, (event) => {
    handler(event.payload);
  });
}

// ----- Sessions ------------------------------------------------------------
//
// Sessions persist the running agent + its conversation across Lens
// restarts. The Python side auto-saves at the end of every send_message;
// these commands let the UI explicitly browse, rename, delete, switch
// between, and start fresh sessions.

export interface SessionMeta {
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
}

export interface SessionListResult {
  sessions: SessionMeta[];
  current_session_id: string | null;
}

export interface SessionDetailsResult {
  session_id?: string | null;
  directory?: string | null;
  exists: boolean;
  meta?: Record<string, unknown> | null;
  raw_request_count?: number | null;
  raw_requests_path?: string | null;
}

export interface ProjectMeta {
  id: string;
  name: string;
  created_at: number;
  updated_at: number;
  session_count: number;
  description?: string;
  status?: string;
  color?: string | null;
  icon?: string | null;
}

export interface ProjectListResult {
  projects: ProjectMeta[];
}

export interface ProjectTrustPolicy {
  default_resource_trust: string;
  allow_cross_resource_file_ops: boolean;
  allow_shell_in_trusted_repos: boolean;
  allow_network_connectors: boolean;
  require_review_for_external_write: boolean;
}

export interface Project {
  id: string;
  name: string;
  description: string;
  status: string;
  color?: string | null;
  icon?: string | null;
  created_at: number;
  updated_at: number;
  purpose: string;
  instructions: string;
  default_profile_id?: string | null;
  default_scaffold_profile_id?: string | null;
  trust_policy: ProjectTrustPolicy;
  metadata: Record<string, unknown>;
}

export interface ProjectResource {
  id: string;
  project_id: string;
  kind: string;
  label: string;
  uri: string;
  path?: string | null;
  external_source?: string | null;
  external_id?: string | null;
  role: string;
  trust_level: string;
  created_at: number;
  updated_at: number;
  metadata: Record<string, unknown>;
}

export interface ProjectResourceRelation {
  id: string;
  project_id: string;
  from_resource_id: string;
  to_resource_id: string;
  relation: string;
  created_at: number;
  metadata: Record<string, unknown>;
}

export interface ProjectRuntimeLink {
  id: string;
  project_id: string;
  kind: string;
  target_id: string;
  role: string;
  created_at: number;
  updated_at: number;
  metadata: Record<string, unknown>;
}

export interface ProjectWorkLink {
  id: string;
  project_id: string;
  source: string;
  target_id: string;
  role: string;
  created_at: number;
  updated_at: number;
  metadata: Record<string, unknown>;
}

export interface ProjectDetail {
  project: Project;
  resources: ProjectResource[];
  resource_relations: ProjectResourceRelation[];
  runtime_links: ProjectRuntimeLink[];
  work_links: ProjectWorkLink[];
  sessions: SessionMeta[];
}

export interface SaveSessionResult {
  session_id: string;
  meta: SessionMeta;
}

export async function listSessions(
  options: { fallback?: boolean } = {},
): Promise<SessionListResult> {
  try {
    return await withTimeout(
      invokeBackend<SessionListResult>("list_sessions", {}),
      3000,
      "list_sessions",
    );
  } catch (e) {
    if (options.fallback === false) throw e;
    return devJsonFallback<SessionListResult>("/__lens/sessions");
  }
}

export async function getSessionDetails(
  session_id?: string | null,
): Promise<SessionDetailsResult> {
  return invokeBackend<SessionDetailsResult>("get_session_details", {
    session_id: session_id ?? null,
  });
}

export async function saveSession(
  title?: string,
  session_id?: string | null,
): Promise<SaveSessionResult> {
  return invokeBackend<SaveSessionResult>("save_session", {
    title: title ?? null,
    session_id: session_id ?? null,
  });
}

export async function loadSession(
  session_id: string,
  navigation_epoch?: number,
  navigation_client_id?: string,
): Promise<InitResult> {
  return invokeBackend<InitResult>("load_session", {
    session_id,
    navigation_epoch: navigation_epoch ?? null,
    navigation_client_id: navigation_client_id ?? null,
  });
}

export async function clearCurrentSession(
  navigation_epoch?: number,
  navigation_client_id?: string,
): Promise<InitResult> {
  return invokeBackend<InitResult>("clear_current_session", {
    navigation_epoch: navigation_epoch ?? null,
    navigation_client_id: navigation_client_id ?? null,
  });
}

export async function newSession(
  provider: string,
  scaffolds: string[] = [],
  navigation_epoch?: number,
  navigation_client_id?: string,
  project_id?: string | null,
): Promise<InitResult> {
  return invokeBackend<InitResult>("new_session", {
    provider,
    scaffolds,
    navigation_epoch: navigation_epoch ?? null,
    navigation_client_id: navigation_client_id ?? null,
    project_id: project_id ?? null,
  });
}

export async function reserveBranchSession(options: {
  branch_session_id: string;
  parent_session_id?: string | null;
  title?: string | null;
  provider?: string | null;
  scaffolds?: string[];
  branch_kind?: "worker" | "auxiliary" | string | null;
  auxiliary_kind?: "overseer" | string | null;
  target_branch_id?: string | null;
  fork_ref?: Record<string, unknown> | null;
}): Promise<SessionMeta> {
  return invokeBackend<SessionMeta>("reserve_branch_session", {
    branch_session_id: options.branch_session_id,
    parent_session_id: options.parent_session_id ?? null,
    title: options.title ?? null,
    provider: options.provider ?? null,
    scaffolds: options.scaffolds ?? [],
    branch_kind: options.branch_kind ?? null,
    auxiliary_kind: options.auxiliary_kind ?? null,
    target_branch_id: options.target_branch_id ?? null,
    fork_ref: options.fork_ref ?? null,
  });
}

export async function renameSession(session_id: string, title: string): Promise<SessionMeta> {
  return invokeBackend<SessionMeta>("rename_session", { session_id, title });
}

export async function generateSessionTitle(session_id: string): Promise<SessionMeta> {
  return invokeBackend<SessionMeta>("generate_session_title", { session_id });
}

export async function archiveSession(
  session_id: string,
  archived = true,
): Promise<SessionMeta> {
  return invokeBackend<SessionMeta>("archive_session", { session_id, archived });
}

export async function listProjects(): Promise<ProjectListResult> {
  try {
    return await withTimeout(
      invokeBackend<ProjectListResult>("list_projects", {}),
      3000,
      "list_projects",
    );
  } catch {
    return devJsonFallback<ProjectListResult>("/__lens/projects");
  }
}

export async function createProject(name: string): Promise<ProjectMeta> {
  return invokeBackend<ProjectMeta>("create_project", { name });
}

export async function getProject(project_id: string): Promise<ProjectDetail> {
  return invokeBackend<ProjectDetail>("get_project", { project_id });
}

export async function updateProject(
  project_id: string,
  patch: Partial<
    Pick<
      Project,
      | "name"
      | "description"
      | "status"
      | "color"
      | "icon"
      | "purpose"
      | "instructions"
      | "default_profile_id"
      | "default_scaffold_profile_id"
      | "trust_policy"
      | "metadata"
    >
  >,
): Promise<Project> {
  return invokeBackend<Project>("update_project", { project_id, ...patch });
}

export async function addProjectResource(
  project_id: string,
  input: Omit<ProjectResource, "id" | "project_id" | "created_at" | "updated_at">,
): Promise<ProjectResource> {
  return invokeBackend<ProjectResource>("add_project_resource", { project_id, ...input });
}

export async function updateProjectResource(
  resource_id: string,
  patch: Partial<
    Omit<ProjectResource, "id" | "project_id" | "created_at" | "updated_at">
  >,
): Promise<ProjectResource> {
  return invokeBackend<ProjectResource>("update_project_resource", {
    resource_id,
    ...patch,
  });
}

export async function removeProjectResource(resource_id: string): Promise<boolean> {
  return invokeBackend<boolean>("remove_project_resource", { resource_id });
}

export async function setSessionProject(
  session_id: string,
  options: { project_id?: string | null; project_name?: string | null },
): Promise<SessionMeta> {
  return invokeBackend<SessionMeta>("set_session_project", {
    session_id,
    project_id: options.project_id ?? null,
    project_name: options.project_name ?? null,
  });
}

export async function deleteSession(session_id: string): Promise<boolean> {
  return invokeBackend<boolean>("delete_session", { session_id });
}

// ----- Scaffold config (Settings panel) ------------------------------------
//
// Settings panel exposes per-scaffold __init__ params introspected on the
// backend. Each field has a kind (int/float/bool/str/select/json) so the
// UI can render the right input. Applying changes requires rebuilding
// scaffolds (they're constructor-immutable) — the backend rebuilds the
// agent and reloads the current session's history to preserve the
// conversation across the swap.

export type ScaffoldFieldKind =
  | "int"
  | "float"
  | "bool"
  | "str"
  | "select"
  | "json";

export interface ScaffoldField {
  name: string;
  kind: ScaffoldFieldKind;
  default: unknown;
  description: string;
  optional: boolean;
  choices: string[] | null;
}

// Agent-level settings — mutable config on the running Agent
// (max_tool_hops, max_tool_executions, tool_retention, token_budget,
// reasoning, reasoning_effort, api_call_delay, instructions). Per-scaffold params live separately
// in get_scaffold_schemas / update_scaffold_configs.
export interface AgentSettingsResult {
  settings: Record<string, unknown>;
  mutable_fields: string[];
}

export async function getAgentSettings(): Promise<AgentSettingsResult> {
  return invokeBackend<AgentSettingsResult>("get_agent_settings", {});
}

export async function updateAgentSettings(
  updates: Record<string, unknown>,
): Promise<AgentSettingsResult> {
  return invokeBackend<AgentSettingsResult>("update_agent_settings", { updates });
}

export interface ScaffoldSchema {
  scaffold_id: string;
  label: string;
  description: string;
  fields: ScaffoldField[];
  // @operation method names. Used by SettingsPanel to render
  // disabled_operations as a checkbox picker (not a JSON textarea).
  operations: string[];
  // Field names hoisted out of per-scaffold rendering and into a
  // global "Agent" section in the Settings UI (e.g. operation_ttl,
  // operation_retention). Still applied per-scaffold on save.
  agent_section_fields: string[];
}

export interface ScaffoldSchemasResult {
  scaffolds: ScaffoldSchema[];
}

export interface ScaffoldConfigsResult {
  configs: Record<string, Record<string, unknown>>;
}

export interface ScaffoldProfileMeta {
  id: string;
  name: string;
  scaffolds: string[];
  instruction_profile_name?: string | null;
  created_at: number;
  updated_at: number;
  builtin: boolean;
}

export interface ScaffoldProfileBundle {
  id: string;
  name: string;
  scaffolds: string[];
  scaffold_configs: Record<string, Record<string, unknown>>;
  instruction_profile_name?: string | null;
  instructions?: string;
  builtin: boolean;
  created_at: number;
  updated_at: number;
}

export interface ActiveScaffoldProfileResult {
  profile_id: string;
  bundle: ScaffoldProfileBundle;
}

export interface ScaffoldProfileListResult {
  profiles: ScaffoldProfileMeta[];
}

export interface ScaffoldProfileBundleInput {
  name: string;
  scaffolds: string[];
  scaffold_configs: Record<string, Record<string, unknown>>;
  instruction_profile_name?: string | null;
  instructions?: string;
  profile_id?: string | null;
}

export async function getScaffoldSchemas(): Promise<ScaffoldSchemasResult> {
  return invokeBackend<ScaffoldSchemasResult>("get_scaffold_schemas", {});
}

export async function getScaffoldConfigs(): Promise<ScaffoldConfigsResult> {
  return invokeBackend<ScaffoldConfigsResult>("get_scaffold_configs", {});
}

export async function updateScaffoldConfigs(
  configs: Record<string, Record<string, unknown>>,
): Promise<InitResult> {
  return invokeBackend<InitResult>("update_scaffold_configs", { configs });
}

export async function listScaffoldProfiles(): Promise<ScaffoldProfileListResult> {
  return invokeBackend<ScaffoldProfileListResult>("list_scaffold_profiles", {});
}

export async function getActiveScaffoldProfile(): Promise<ActiveScaffoldProfileResult> {
  return invokeBackend<ActiveScaffoldProfileResult>("get_active_scaffold_profile", {});
}

export async function getScaffoldProfile(
  profile_id: string,
): Promise<ScaffoldProfileBundle> {
  return invokeBackend<ScaffoldProfileBundle>("get_scaffold_profile", { profile_id });
}

export async function saveScaffoldProfileBundle(
  bundle: ScaffoldProfileBundleInput,
): Promise<ScaffoldProfileMeta> {
  return invokeBackend<ScaffoldProfileMeta>("save_scaffold_profile_bundle", {
    name: bundle.name,
    scaffolds: bundle.scaffolds,
    scaffold_configs: bundle.scaffold_configs,
    instruction_profile_name: bundle.instruction_profile_name ?? null,
    instructions: bundle.instructions ?? "",
    profile_id: bundle.profile_id ?? null,
  });
}

export async function deleteScaffoldProfile(profile_id: string): Promise<boolean> {
  return invokeBackend<boolean>("delete_scaffold_profile", { profile_id });
}

export async function saveCurrentScaffoldProfileBundle(
  bundle: ScaffoldProfileBundleInput,
): Promise<ActiveScaffoldProfileResult> {
  return invokeBackend<ActiveScaffoldProfileResult>(
    "save_current_scaffold_profile_bundle",
    {
      name: bundle.name,
      scaffolds: bundle.scaffolds,
      scaffold_configs: bundle.scaffold_configs,
      instruction_profile_name: bundle.instruction_profile_name ?? null,
      instructions: bundle.instructions ?? "",
      profile_id: bundle.profile_id ?? null,
    },
  );
}

export async function applyScaffoldProfile(profile_id: string): Promise<InitResult> {
  return invokeBackend<InitResult>("apply_scaffold_profile", { profile_id });
}

// ----- Instructions panel --------------------------------------------------
//
// System instructions live in the current profile's markdown body. The
// Instructions panel reads the current content and writes back through the
// backend so the running agent picks up edits immediately.

export interface InstructionsResult {
  content: string;
  path: string;
}

export async function getInstructions(): Promise<InstructionsResult> {
  return invokeBackend<InstructionsResult>("get_instructions", {});
}

export async function updateInstructions(content: string): Promise<InstructionsResult> {
  return invokeBackend<InstructionsResult>("update_instructions", { content });
}

// ----- Profiles ------------------------------------------------------------
//
// A profile is a reusable agent boot bundle: model, system instructions,
// scaffolds + their configs. Apply = parameterized new_session — fresh
// agent built from the bundle, conversation starts clean. Profiles live
// at $XDG_DATA_HOME/egregore-lens/profiles/{id}.json.

export interface ProfileMeta {
  id: string;
  name: string;
  provider: string;
  scaffold_profile_id: string | null;
  scaffolds: string[];
  created_at: number;
  updated_at: number;
}

// Full profile shape — what the editor reads/writes via get_profile /
// save_profile_bundle / get_active_profile. Mirrors the Python
// ProfileBundle pydantic model.
export interface ProfileBundle {
  id: string;
  source_profile_id?: string | null;
  name: string;
  provider: string;
  scaffold_profile_id: string | null;
  instructions: string;
  scaffolds: string[];
  scaffold_configs: Record<string, Record<string, unknown>>;
  call_mode: StoredCallMode;
  // Mutable agent settings (max_tool_hops, tool_retention, etc.).
  // Empty {} = use LensAgent defaults.
  agent_settings: Record<string, unknown>;
  // True for the auto-bootstrapped default profile. UI hides destructive
  // actions when set.
  builtin: boolean;
  created_at: number;
  updated_at: number;
}

// Editor sends this to save (no id = create, id present = overwrite).
export interface ProfileBundleInput {
  name: string;
  provider: string;
  scaffold_profile_id?: string | null;
  instructions: string;
  scaffolds: string[];
  scaffold_configs: Record<string, Record<string, unknown>>;
  call_mode: StoredCallMode;
  agent_settings: Record<string, unknown>;
  profile_id?: string | null;
  session_id?: string | null;
}

// `get_active_profile` returns whichever profile the running agent was
// last booted from. Used by the unified Settings panel to know which
// profile its draft state is editing.
export interface ActiveProfileResult {
  profile_id: string;
  bundle: ProfileBundle;
  source_profile_id?: string | null;
  matched_profile_id?: string | null;
  is_saved_match?: boolean;
}

export interface ProfileListResult {
  profiles: ProfileMeta[];
}

export interface ProfileManagerSnapshotResult {
  active: ActiveProfileResult;
  profiles: ProfileMeta[];
  scaffold_profiles: ScaffoldProfileMeta[];
  overseer_profiles: OverseerProfileMeta[];
  provider_groups: ProviderGroup[];
  agents: AgentMeta[];
  scaffolds: ScaffoldInfo[];
  scaffold_schemas: ScaffoldSchema[];
}

export interface AgentDirective {
  id: string;
  label: string;
  text: string;
  enabled: boolean;
}

export interface AgentDefinition {
  id: string;
  name: string;
  short_code: string;
  description: string;
  profile_id: string;
  status: string;
  instructions: string;
  directives: AgentDirective[];
  tool_overrides: Record<string, unknown>;
  auxiliary_overrides: Record<string, unknown>;
  io: Record<string, unknown>;
  created_at: number;
  updated_at: number;
}

export interface AgentMeta {
  id: string;
  name: string;
  short_code: string;
  description: string;
  profile_id: string;
  status: string;
  created_at: number;
  updated_at: number;
  source?: "saved" | "runtime" | string;
  session_id?: string | null;
  session_title?: string | null;
  provider?: string | null;
  is_running?: boolean;
  active_task_id?: string | null;
  hydration_state?: string | null;
  runtime_source?: string | null;
}

export interface AgentListResult {
  agents: AgentMeta[];
}

export interface AgentResolvedRuntime {
  agent: AgentDefinition;
  profile: ProfileBundle;
  tools: Array<Record<string, unknown>>;
  auxiliaries: Array<Record<string, unknown>>;
  directives: Array<Record<string, unknown>>;
  composed_instructions: string;
  composed_profile: Record<string, unknown>;
}

export interface AgentTestRunResult {
  task_id: string;
  session_id: string;
}

export type AgentDefinitionInput = Omit<
  AgentDefinition,
  "id" | "created_at" | "updated_at"
> & {
  id?: string | null;
};

export async function listAgents(): Promise<AgentListResult> {
  return invokeBackend<AgentListResult>("list_agents", {});
}

export async function getAgent(agent_id: string): Promise<AgentDefinition> {
  return invokeBackend<AgentDefinition>("get_agent", { agent_id });
}

export async function saveAgent(agent: AgentDefinitionInput): Promise<AgentMeta> {
  return invokeBackend<AgentMeta>("save_agent", {
    id: agent.id ?? null,
    name: agent.name,
    short_code: agent.short_code,
    description: agent.description,
    profile_id: agent.profile_id,
    status: agent.status,
    instructions: agent.instructions,
    directives: agent.directives,
    tool_overrides: agent.tool_overrides,
    auxiliary_overrides: agent.auxiliary_overrides,
    io: agent.io,
  });
}

export async function deleteAgent(agent_id: string): Promise<boolean> {
  return invokeBackend<boolean>("delete_agent", { agent_id });
}

export async function resolveAgent(
  agent_id?: string | null,
  draft?: Partial<AgentDefinition> | null,
): Promise<AgentResolvedRuntime> {
  return invokeBackend<AgentResolvedRuntime>("resolve_agent", {
    agent_id: agent_id ?? null,
    draft: draft ?? null,
  });
}

export async function startAgentTestRun(
  agent_id: string,
  input: string,
): Promise<AgentTestRunResult> {
  return invokeBackend<AgentTestRunResult>("start_agent_test_run", {
    agent_id,
    input,
  });
}

export async function listProfiles(): Promise<ProfileListResult> {
  try {
    return await withTimeout(
      invokeBackend<ProfileListResult>("list_profiles", {}),
      PROFILE_COMMAND_TIMEOUT_MS,
      "list_profiles",
    );
  } catch (error) {
    if (hasBackendBridge()) throw error;
    return devJsonFallback<ProfileListResult>("/__lens/profiles");
  }
}

export async function getProfileManagerSnapshot(): Promise<ProfileManagerSnapshotResult> {
  try {
    return await withTimeout(
      invokeBackend<ProfileManagerSnapshotResult>(
        "get_profile_manager_snapshot",
        {},
      ),
      PROFILE_COMMAND_TIMEOUT_MS,
      "get_profile_manager_snapshot",
    );
  } catch (error) {
    if (hasBackendBridge()) throw error;
    const [active, profiles] = await Promise.all([
      devJsonFallback<ActiveProfileResult>("/__lens/active-profile"),
      devJsonFallback<ProfileListResult>("/__lens/profiles"),
    ]);
    return {
      active,
      profiles: profiles.profiles,
      scaffold_profiles: [],
      overseer_profiles: [],
      provider_groups: [],
      agents: [],
      scaffolds: [],
      scaffold_schemas: [],
    };
  }
}

export async function saveProfile(name: string, profile_id?: string): Promise<ProfileMeta> {
  return invokeBackend<ProfileMeta>("save_profile", { name, profile_id: profile_id ?? null });
}

export async function saveProfileBundle(bundle: ProfileBundleInput): Promise<ProfileMeta> {
  return invokeBackend<ProfileMeta>("save_profile_bundle", {
    name: bundle.name,
    provider: bundle.provider,
    scaffold_profile_id: bundle.scaffold_profile_id ?? null,
    instructions: bundle.instructions,
    scaffolds: bundle.scaffolds,
    scaffold_configs: bundle.scaffold_configs,
    call_mode: bundle.call_mode,
    agent_settings: bundle.agent_settings,
    profile_id: bundle.profile_id ?? null,
  });
}

export async function saveCurrentProfileBundle(bundle: ProfileBundleInput): Promise<ActiveProfileResult> {
  return invokeBackend<ActiveProfileResult>("save_current_profile_bundle", {
    name: bundle.name,
    provider: bundle.provider,
    scaffold_profile_id: bundle.scaffold_profile_id ?? null,
    instructions: bundle.instructions,
    scaffolds: bundle.scaffolds,
    scaffold_configs: bundle.scaffold_configs,
    call_mode: bundle.call_mode,
    agent_settings: bundle.agent_settings,
    profile_id: bundle.profile_id ?? null,
    session_id: bundle.session_id ?? null,
  });
}

export async function getProfile(profile_id: string): Promise<ProfileBundle> {
  try {
    return await withTimeout(
      invokeBackend<ProfileBundle>("get_profile", { profile_id }),
      PROFILE_COMMAND_TIMEOUT_MS,
      "get_profile",
    );
  } catch (error) {
    if (hasBackendBridge()) throw error;
    return devJsonFallback<ProfileBundle>(
      `/__lens/profile/${encodeURIComponent(profile_id)}`,
    );
  }
}

export async function getActiveProfile(): Promise<ActiveProfileResult> {
  try {
    return await withTimeout(
      invokeBackend<ActiveProfileResult>("get_active_profile", {}),
      PROFILE_COMMAND_TIMEOUT_MS,
      "get_active_profile",
    );
  } catch (error) {
    if (hasBackendBridge()) throw error;
    return devJsonFallback<ActiveProfileResult>("/__lens/active-profile");
  }
}

export async function applyProfile(
  profile_id: string,
  session_id?: string | null,
): Promise<InitResult> {
  try {
    return await withTimeout(
      invokeBackend<InitResult>("apply_profile", {
        profile_id,
        session_id: session_id ?? null,
      }),
      PROFILE_COMMAND_TIMEOUT_MS,
      "apply_profile",
    );
  } catch (error) {
    if (hasBackendBridge()) throw error;
    return devJsonFallback<InitResult>(
      `/__lens/apply-profile/${encodeURIComponent(profile_id)}`,
      { method: "POST" },
    );
  }
}

export async function renameProfile(profile_id: string, name: string): Promise<ProfileMeta> {
  return invokeBackend<ProfileMeta>("rename_profile", { profile_id, name });
}

export async function deleteProfile(profile_id: string): Promise<boolean> {
  return invokeBackend<boolean>("delete_profile", { profile_id });
}

// ----- Peer auxiliary profiles --------------------------------------------

export interface OverseerProfileMeta {
  id: string;
  name: string;
  provider: string | null;
  reasoning_effort: string;
  context_mode: string;
  overseer_mode: string;
  concurrency: string;
  first_wake: number;
  cadence: number;
  max_tool_failures: number | null;
  consecutive_tool_failures: number | null;
  overseer_awake: number;
  overseer_cadence: number;
  overseer_token_threshold: number | null;
  prompt_path: string | null;
  private_scaffold_profile_id: string | null;
  builtin: boolean;
  created_at: number;
  updated_at: number;
}

export interface OverseerProfileBundle extends OverseerProfileMeta {
  system_message: string | null;
  wake_ingress_template: string | null;
  first_wake_ingress_template: string | null;
  recurring_wake_ingress_template: string | null;
  introspection_request_template: string | null;
}

export interface OverseerProfileListResult {
  profiles: OverseerProfileMeta[];
}

export interface OverseerTemplateVariable {
  key: string;
  description: string;
  value: unknown;
  source: string;
  readonly: boolean;
}

export interface OverseerTemplateVariablesResult {
  variables: OverseerTemplateVariable[];
}

export interface OverseerProfileBundleInput {
  name: string;
  provider?: string | null;
  reasoning_effort?: string;
  context_mode?: string;
  overseer_mode?: string;
  concurrency?: string;
  first_wake?: number;
  cadence?: number;
  max_tool_failures?: number | null;
  consecutive_tool_failures?: number | null;
  overseer_awake?: number;
  overseer_cadence?: number;
  overseer_token_threshold?: number | null;
  system_message?: string | null;
  wake_ingress_template?: string | null;
  first_wake_ingress_template?: string | null;
  recurring_wake_ingress_template?: string | null;
  introspection_request_template?: string | null;
  prompt_path?: string | null;
  private_scaffold_profile_id?: string | null;
  profile_id?: string | null;
  target_profile_id?: string | null;
}

export async function listOverseerProfiles(): Promise<OverseerProfileListResult> {
  return invokeBackend<OverseerProfileListResult>("list_overseer_profiles", {});
}

export async function getOverseerProfile(
  profile_id: string,
): Promise<OverseerProfileBundle> {
  return invokeBackend<OverseerProfileBundle>("get_overseer_profile", {
    profile_id,
  });
}

export async function saveOverseerProfileBundle(
  bundle: OverseerProfileBundleInput,
): Promise<OverseerProfileMeta> {
  return invokeBackend<OverseerProfileMeta>("save_overseer_profile_bundle", {
    name: bundle.name,
    provider: bundle.provider ?? null,
    reasoning_effort: bundle.reasoning_effort ?? "auto",
    context_mode: bundle.context_mode ?? "summary",
    overseer_mode: bundle.overseer_mode ?? "wake",
    concurrency: bundle.concurrency ?? "concurrent",
    first_wake: bundle.first_wake ?? bundle.overseer_awake ?? 2,
    cadence: bundle.cadence ?? bundle.overseer_cadence ?? 5,
    max_tool_failures: bundle.max_tool_failures ?? null,
    consecutive_tool_failures: bundle.consecutive_tool_failures ?? null,
    overseer_awake: bundle.first_wake ?? bundle.overseer_awake ?? 2,
    overseer_cadence: bundle.cadence ?? bundle.overseer_cadence ?? 5,
    overseer_token_threshold: bundle.overseer_token_threshold ?? null,
    system_message: bundle.system_message ?? null,
    wake_ingress_template: bundle.wake_ingress_template ?? null,
    first_wake_ingress_template: bundle.first_wake_ingress_template ?? null,
    recurring_wake_ingress_template:
      bundle.recurring_wake_ingress_template ?? null,
    introspection_request_template: bundle.introspection_request_template ?? null,
    prompt_path: bundle.prompt_path ?? null,
    private_scaffold_profile_id: bundle.private_scaffold_profile_id ?? null,
    profile_id: bundle.profile_id ?? null,
  });
}

export async function deleteOverseerProfile(profile_id: string): Promise<boolean> {
  return invokeBackend<boolean>("delete_overseer_profile", { profile_id });
}

export async function applyOverseerProfile(
  profile_id: string,
  target_profile_id?: string | null,
): Promise<ActiveProfileResult> {
  return invokeBackend<ActiveProfileResult>("apply_overseer_profile", {
    profile_id,
    target_profile_id: target_profile_id ?? null,
  });
}

export async function getOverseerTemplateVariables(): Promise<OverseerTemplateVariablesResult> {
  return invokeBackend<OverseerTemplateVariablesResult>(
    "get_overseer_template_variables",
    {},
  );
}

export async function saveCurrentOverseerProfileBundle(
  bundle: OverseerProfileBundleInput,
): Promise<ActiveProfileResult> {
  return invokeBackend<ActiveProfileResult>(
    "save_current_overseer_profile_bundle",
    {
      name: bundle.name,
      provider: bundle.provider ?? null,
      reasoning_effort: bundle.reasoning_effort ?? "auto",
      context_mode: bundle.context_mode ?? "summary",
      overseer_mode: bundle.overseer_mode ?? "wake",
      concurrency: bundle.concurrency ?? "concurrent",
      first_wake: bundle.first_wake ?? bundle.overseer_awake ?? 2,
      cadence: bundle.cadence ?? bundle.overseer_cadence ?? 5,
      max_tool_failures: bundle.max_tool_failures ?? null,
      consecutive_tool_failures: bundle.consecutive_tool_failures ?? null,
      overseer_awake: bundle.first_wake ?? bundle.overseer_awake ?? 2,
      overseer_cadence: bundle.cadence ?? bundle.overseer_cadence ?? 5,
      overseer_token_threshold: bundle.overseer_token_threshold ?? null,
      system_message: bundle.system_message ?? null,
      wake_ingress_template: bundle.wake_ingress_template ?? null,
      first_wake_ingress_template: bundle.first_wake_ingress_template ?? null,
      recurring_wake_ingress_template:
        bundle.recurring_wake_ingress_template ?? null,
      introspection_request_template: bundle.introspection_request_template ?? null,
      prompt_path: bundle.prompt_path ?? null,
      private_scaffold_profile_id: bundle.private_scaffold_profile_id ?? null,
      profile_id: bundle.profile_id ?? null,
      target_profile_id: bundle.target_profile_id ?? null,
    },
  );
}

export interface UsageBucket {
  label: string;
  utilization_pct: number | null;
  resets_at: string | null;
}

export interface UsageExtra {
  is_enabled: boolean;
  monthly_limit: number | null;
  used_credits: number | null;
  utilization_pct: number | null;
  currency: string | null;
}

export interface UsageResult {
  available: boolean;
  provider: string | null;
  plan: string | null;
  buckets: UsageBucket[];
  extra: UsageExtra | null;
  fetched_at: string | null;
  error: string | null;
}

export async function getSubscriptionUsage(
  providerId?: string | null,
): Promise<UsageResult> {
  return invokeBackend<UsageResult>("get_subscription_usage", {
    provider_id: providerId ?? null,
  });
}
