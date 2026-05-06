// Frontend → Python via tauri-plugin-pytauri-api's pyInvoke().
// listen() from @tauri-apps/api/event picks up Python's app_handle.emit("token", ...).

import { pyInvoke } from "tauri-plugin-pytauri-api";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { ChatMessage, ContextSnapshot, ProviderGroup, ScaffoldInfo } from "./types";

export interface InitResult {
  agent_id: string;
  provider: string;
  scaffolds: string[];
  snapshot: ContextSnapshot;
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
}

export interface ProviderListResult {
  groups: ProviderGroup[];
}

export interface ScaffoldListResult {
  scaffolds: ScaffoldInfo[];
}

export async function listProviders(): Promise<ProviderListResult> {
  return pyInvoke<ProviderListResult>("list_providers", {});
}

export async function listScaffolds(): Promise<ScaffoldListResult> {
  return pyInvoke<ScaffoldListResult>("list_scaffolds", {});
}

export async function initAgent(provider: string, scaffolds: string[] = []): Promise<InitResult> {
  return pyInvoke<InitResult>("init_agent", { provider, scaffolds });
}

export type SendMode = "acall" | "call" | "astream" | "stream" | "events";

export async function sendMessage(
  content: string,
  mode: SendMode = "acall",
): Promise<SendStartResult> {
  return pyInvoke<SendStartResult>("send_message", { content, mode });
}

export async function stopSend(): Promise<StopSendResult> {
  return pyInvoke<StopSendResult>("stop_send", {});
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
): Promise<InjectMessageResult> {
  return pyInvoke<InjectMessageResult>("inject_message", { text, priority });
}

export async function getContext(): Promise<ContextSnapshot> {
  return pyInvoke<ContextSnapshot>("get_context", {});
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
export async function getMessages(): Promise<RestoredMessage[]> {
  return pyInvoke<RestoredMessage[]>("get_messages", {});
}

// ----- Frontend message cache (snappy session switching) -----------
//
// Per-session chat messages persisted to <lens-data>/cache/messages/.
// The UI hydrates from this on session click *before* awaiting the
// backend's load_session — instant transcript while the agent rebuilds
// in the background. Backend writes the cache after every snapshot
// update so stays in sync.

export interface CachedMessagesResult {
  // null when no cache exists; an empty list means cache exists but
  // the session has no messages yet.
  messages: ChatMessage[] | null;
}

export async function getCachedMessages(
  session_id: string,
): Promise<CachedMessagesResult> {
  return pyInvoke<CachedMessagesResult>("get_cached_messages", { session_id });
}

export async function setCachedMessages(
  session_id: string,
  messages: ChatMessage[],
): Promise<boolean> {
  return pyInvoke<boolean>("set_cached_messages", { session_id, messages });
}

export async function deleteCachedMessages(
  session_id: string,
): Promise<boolean> {
  return pyInvoke<boolean>("delete_cached_messages", { session_id });
}

export interface ExportConversationResult {
  path: string;
}

export async function exportConversation(
  content: string,
  filename?: string,
): Promise<ExportConversationResult> {
  return pyInvoke<ExportConversationResult>("export_conversation", {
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

export async function readWorkspaceFile(
  path: string,
  cwd?: string | null,
): Promise<WorkspaceFileReadResult> {
  return pyInvoke<WorkspaceFileReadResult>("read_workspace_file", {
    path,
    cwd: cwd ?? null,
  });
}

export async function invokeScaffold(
  scaffold_type: string,
  operation: string,
  params: Record<string, unknown> = {},
): Promise<InvokeScaffoldResult> {
  return pyInvoke<InvokeScaffoldResult>("invoke_scaffold", {
    scaffold_type,
    operation,
    params,
  });
}

export async function onToken(handler: (delta: string) => void): Promise<UnlistenFn> {
  return listen<{ delta: string }>("token", (event) => {
    handler(event.payload.delta);
  });
}

// Tool lifecycle event from the agent's pre/post-call hooks. The same
// event name carries all phases — discriminate via `phase`.
export type ToolEvent =
  | { phase: "start"; name: string; params: Record<string, unknown> }
  | {
      phase: "end";
      name: string;
      params: Record<string, unknown>;
      result: unknown;
      duration_ms: number | null;
      ok: boolean;
    }
  | { phase: "error"; name: string; error: string };

export async function onToolEvent(
  handler: (ev: ToolEvent) => void,
): Promise<UnlistenFn> {
  return listen<ToolEvent>("tool_event", (event) => {
    handler(event.payload);
  });
}

// Snapshot pushed mid-turn (e.g. after each tool call) so scaffold panels
// reflect the workspace as the LLM is operating in it, not just at end of
// turn. Same shape as the snapshot returned from sendMessage.
export async function onSnapshot(
  handler: (snap: ContextSnapshot) => void,
): Promise<UnlistenFn> {
  return listen<ContextSnapshot>("snapshot", (event) => {
    handler(event.payload);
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
  return listen<TurnCompletePayload>("turn_complete", (event) => {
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
  | "profiles_changed"
  | "sessions_changed"
  | "scaffold_configs_changed"
  | "instructions_changed"
  | "agent_settings_changed";

export async function subscribe<T = unknown>(
  channel: LensChannel | string,
  handler: (payload: T) => void,
): Promise<UnlistenFn> {
  return listen<T>(channel, (event) => {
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
  is_current: boolean;
}

export interface SessionListResult {
  sessions: SessionMeta[];
  current_session_id: string | null;
}

export interface SaveSessionResult {
  session_id: string;
  meta: SessionMeta;
}

export async function listSessions(): Promise<SessionListResult> {
  return pyInvoke<SessionListResult>("list_sessions", {});
}

export async function saveSession(title?: string): Promise<SaveSessionResult> {
  return pyInvoke<SaveSessionResult>("save_session", { title: title ?? null });
}

export async function loadSession(session_id: string): Promise<InitResult> {
  return pyInvoke<InitResult>("load_session", { session_id });
}

export async function newSession(provider: string, scaffolds: string[] = []): Promise<InitResult> {
  return pyInvoke<InitResult>("new_session", { provider, scaffolds });
}

export async function renameSession(session_id: string, title: string): Promise<SessionMeta> {
  return pyInvoke<SessionMeta>("rename_session", { session_id, title });
}

export async function deleteSession(session_id: string): Promise<boolean> {
  return pyInvoke<boolean>("delete_session", { session_id });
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
// (max_tool_hops, max_tool_executions, tool_retention, reasoning,
// api_call_delay, instructions). Per-scaffold params live separately
// in get_scaffold_schemas / update_scaffold_configs.
export interface AgentSettingsResult {
  settings: Record<string, unknown>;
  mutable_fields: string[];
}

export async function getAgentSettings(): Promise<AgentSettingsResult> {
  return pyInvoke<AgentSettingsResult>("get_agent_settings", {});
}

export async function updateAgentSettings(
  updates: Record<string, unknown>,
): Promise<AgentSettingsResult> {
  return pyInvoke<AgentSettingsResult>("update_agent_settings", { updates });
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

export async function getScaffoldSchemas(): Promise<ScaffoldSchemasResult> {
  return pyInvoke<ScaffoldSchemasResult>("get_scaffold_schemas", {});
}

export async function getScaffoldConfigs(): Promise<ScaffoldConfigsResult> {
  return pyInvoke<ScaffoldConfigsResult>("get_scaffold_configs", {});
}

export async function updateScaffoldConfigs(
  configs: Record<string, Record<string, unknown>>,
): Promise<InitResult> {
  return pyInvoke<InitResult>("update_scaffold_configs", { configs });
}

// ----- Instructions panel --------------------------------------------------
//
// System instructions live in a markdown file (per-session, with a
// default-instructions.md fallback). The Instructions panel reads the
// current content + writes back. The backend hot-applies via
// ConfigAccessor so the running agent picks up edits immediately.

export interface InstructionsResult {
  content: string;
  path: string;
}

export async function getInstructions(): Promise<InstructionsResult> {
  return pyInvoke<InstructionsResult>("get_instructions", {});
}

export async function updateInstructions(content: string): Promise<InstructionsResult> {
  return pyInvoke<InstructionsResult>("update_instructions", { content });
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
  scaffolds: string[];
  created_at: number;
  updated_at: number;
}

// Full profile shape — what the editor reads/writes via get_profile /
// save_profile_bundle / get_active_profile. Mirrors the Python
// ProfileBundle pydantic model.
export interface ProfileBundle {
  id: string;
  name: string;
  provider: string;
  instructions: string;
  scaffolds: string[];
  scaffold_configs: Record<string, Record<string, unknown>>;
  call_mode: "call" | "acall" | "astream";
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
  instructions: string;
  scaffolds: string[];
  scaffold_configs: Record<string, Record<string, unknown>>;
  call_mode: "call" | "acall" | "astream";
  agent_settings: Record<string, unknown>;
  profile_id?: string | null;
}

// `get_active_profile` returns whichever profile the running agent was
// last booted from. Used by the unified Settings panel to know which
// profile its draft state is editing.
export interface ActiveProfileResult {
  profile_id: string;
  bundle: ProfileBundle;
}

export interface ProfileListResult {
  profiles: ProfileMeta[];
}

export async function listProfiles(): Promise<ProfileListResult> {
  return pyInvoke<ProfileListResult>("list_profiles", {});
}

export async function saveProfile(name: string, profile_id?: string): Promise<ProfileMeta> {
  return pyInvoke<ProfileMeta>("save_profile", { name, profile_id: profile_id ?? null });
}

export async function saveProfileBundle(bundle: ProfileBundleInput): Promise<ProfileMeta> {
  return pyInvoke<ProfileMeta>("save_profile_bundle", {
    name: bundle.name,
    provider: bundle.provider,
    instructions: bundle.instructions,
    scaffolds: bundle.scaffolds,
    scaffold_configs: bundle.scaffold_configs,
    call_mode: bundle.call_mode,
    agent_settings: bundle.agent_settings,
    profile_id: bundle.profile_id ?? null,
  });
}

export async function saveCurrentProfileBundle(bundle: ProfileBundleInput): Promise<ActiveProfileResult> {
  return pyInvoke<ActiveProfileResult>("save_current_profile_bundle", {
    name: bundle.name,
    provider: bundle.provider,
    instructions: bundle.instructions,
    scaffolds: bundle.scaffolds,
    scaffold_configs: bundle.scaffold_configs,
    call_mode: bundle.call_mode,
    agent_settings: bundle.agent_settings,
    profile_id: bundle.profile_id ?? null,
  });
}

export async function getProfile(profile_id: string): Promise<ProfileBundle> {
  return pyInvoke<ProfileBundle>("get_profile", { profile_id });
}

export async function getActiveProfile(): Promise<ActiveProfileResult> {
  return pyInvoke<ActiveProfileResult>("get_active_profile", {});
}

export async function applyProfile(profile_id: string): Promise<InitResult> {
  return pyInvoke<InitResult>("apply_profile", { profile_id });
}

export async function renameProfile(profile_id: string, name: string): Promise<ProfileMeta> {
  return pyInvoke<ProfileMeta>("rename_profile", { profile_id, name });
}

export async function deleteProfile(profile_id: string): Promise<boolean> {
  return pyInvoke<boolean>("delete_profile", { profile_id });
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

export async function getSubscriptionUsage(): Promise<UsageResult> {
  return pyInvoke<UsageResult>("get_subscription_usage", {});
}
