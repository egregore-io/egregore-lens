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
): Promise<SendResult> {
  return pyInvoke<SendResult>("send_message", { content, mode });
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

export interface InvokeScaffoldResult {
  ok: boolean;
  result: unknown;
  snapshot: ContextSnapshot;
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
