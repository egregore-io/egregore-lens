// Frontend → Python via tauri-plugin-pytauri-api's pyInvoke().
// listen() from @tauri-apps/api/event picks up Python's app_handle.emit("token", ...).

import { pyInvoke } from "tauri-plugin-pytauri-api";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type {
  ChatMessage,
  ContextSnapshot,
  LensProjectionWindow,
  LensUiProjectionEnvelope,
  ProviderGroup,
  RewindPolicy,
  ScaffoldInfo,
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

export async function devJsonFallback<T>(
  url: string,
  init?: RequestInit,
): Promise<T> {
  const response = await fetch(url, init);
  if (!response.ok) {
    throw new Error(`${url} returned ${response.status}`);
  }
  return response.json() as Promise<T>;
}

export async function withTimeout<T>(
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

export const PROFILE_COMMAND_TIMEOUT_MS = 20000;

function hasElectronBridge(): boolean {
  return typeof window !== "undefined" && Boolean(window.lensElectron);
}

export function hasBackendBridge(): boolean {
  return (
    hasElectronBridge() ||
    (typeof window !== "undefined" && "__TAURI_INTERNALS__" in window)
  );
}

export async function invokeBackend<T>(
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

export async function tauriListen<T>(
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

export interface ScaffoldStateChangedPayload {
  session_id: string;
  appspace?: string | null;
  scaffold_key: string;
  agent_id?: string | null;
  changed_fields?: string[];
  revision?: number | null;
}

export async function getScaffoldState<T = Record<string, unknown>>(
  session_id: string,
  scaffold_key: string,
): Promise<ScaffoldStateResult<T>> {
  return invokeBackend<ScaffoldStateResult<T>>("get_scaffold_state", {
    session_id,
    scaffold_key,
  });
}

export async function listScaffoldStates(
  session_id: string,
): Promise<ScaffoldStatesResult> {
  return invokeBackend<ScaffoldStatesResult>("list_scaffold_states", {
    session_id,
  });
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
  path: string;
  contents: string;
  lines: number;
  tokens: number;
  size_bytes: number;
  truncated: boolean;
  binary: boolean;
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
  agent_id?: string | null,
): Promise<InvokeScaffoldResult> {
  return invokeBackend<InvokeScaffoldResult>("invoke_scaffold", {
    scaffold_type,
    scaffold_key: scaffold_type,
    operation,
    params,
    session_id: session_id ?? null,
    agent_id: agent_id ?? null,
  });
}

export async function onScaffoldStateChanged(
  handler: (payload: ScaffoldStateChangedPayload) => void,
): Promise<UnlistenFn> {
  return tauriListen<ScaffoldStateChangedPayload>(
    "lens:scaffold_state.changed",
    (event) => {
      handler(event.payload);
    },
  );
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

export * from "./ipc/domain";
