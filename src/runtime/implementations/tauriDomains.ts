import type { UnlistenFn } from "@tauri-apps/api/event";
import type {
  ProviderGroup,
  ScaffoldInfo,
} from "@/lib/types";
import { devJsonFallback } from "../transports/devFallback";
import {
  hasBackendBridge,
  invokeBackend,
  PROFILE_COMMAND_TIMEOUT_MS,
  withTimeout,
} from "../transports/nativeBackend";
import { nativeListen as tauriListen } from "../transports/nativeEvents";
import type {
  InitResult,
  StoredCallMode,
} from "./tauriCommands";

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

// ---------------------------------------------------------------------------
// Themes (Obsidian-style community theming: css-consolidation-plan.md 5.5)
// ---------------------------------------------------------------------------

export type ThemeMeta = {
  id: string;
  name: string;
  version?: string | null;
  author?: string | null;
  min_lens_version?: string | null;
};

export type SnippetMeta = { id: string; name: string };

export type ThemeListResult = {
  themes: ThemeMeta[];
  snippets: SnippetMeta[];
  root: string;
};

export async function listThemes(): Promise<ThemeListResult> {
  return invokeBackend<ThemeListResult>("list_themes", {});
}

export async function readThemeCss(themeId: string): Promise<string> {
  const result = await invokeBackend<{ css: string }>("read_theme_css", {
    asset_id: themeId,
  });
  return result.css;
}

export async function readSnippetCss(snippetId: string): Promise<string> {
  const result = await invokeBackend<{ css: string }>("read_snippet_css", {
    asset_id: snippetId,
  });
  return result.css;
}

export async function openThemesFolder(): Promise<string> {
  const result = await invokeBackend<{ path: string }>(
    "open_themes_folder",
    {},
  );
  return result.path;
}
