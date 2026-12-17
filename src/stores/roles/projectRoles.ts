import { useSyncExternalStore } from "react";
import {
  isJobRoleColorToken,
  isJobRoleIconId,
  type JobRoleColorToken,
  type JobRoleIconId,
} from "@/ui/design/patterns/badges/jobRoleVisuals";

/**
 * Per-project role definitions & setup (T-646, T-1611, T-1769). Each project
 * owns its own role definitions (id, label, icon, colour, retired tombstones)
 * alongside what each role means inside that project (base skills, per-role
 * skills, MCP servers, Hub tool grants, Jobs, and role-change history),
 * persisted durably in `LENS_DATA_HOME/projects/<projectId>/roles.json`.
 *
 * Nothing here limits what an agent may do: no permission or Gateway auth
 * role is read or written.
 */

export type ProjectRoleDefinition = Readonly<{
  id: string;
  label: string;
  icon: JobRoleIconId;
  color: JobRoleColorToken;
}>;

export const DEFAULT_PROJECT_ROLE_DEFINITIONS: readonly ProjectRoleDefinition[] = Object.freeze([
  { id: "pm", label: "PM", icon: "compass", color: "amber" },
  { id: "designer", label: "Designer", icon: "palette", color: "pink" },
  { id: "builder-backend", label: "Builder backend", icon: "server", color: "blue" },
  { id: "builder-ui", label: "Builder UI", icon: "layout", color: "indigo" },
  { id: "reviewer", label: "Reviewer", icon: "shield-check", color: "purple" },
  { id: "evaluator", label: "Evaluator", icon: "gauge", color: "green" },
  { id: "integrator", label: "Integrator", icon: "git-merge", color: "orange" },
  { id: "researcher", label: "Researcher", icon: "search", color: "red" },
  { id: "assistant", label: "Assistant", icon: "sparkles", color: "neutral" },
]);

const LEGACY_GLOBAL_ROLES_STORAGE_KEY = "lens.agent-job-roles.v1";
export const PROJECT_ROLE_DEFINITIONS_MIGRATED_KEY = "lens.project-role-definitions.migrated.v1";

export type RoleJobKind = "routine" | "notice";
/** "each": every holder runs its own copy (default). "one": it runs once,
 *  for one holder of the role (ruling, 2 Dec). */
export type RoleJobRun = "each" | "one";

export type RoleJob = Readonly<{
  name: string;
  kind: RoleJobKind;
  /** A schedule for a routine ("every hour"), a trigger for a notice. */
  when: string;
  summary: string;
}>;

export type RoleJobLink = Readonly<{ name: string; run: RoleJobRun }>;

export type RoleMcpServerSpec =
  | Readonly<{ type: "stdio"; command: string; args?: readonly string[]; env?: Readonly<Record<string, string>> }>
  | Readonly<{ type: "http"; url: string; headers?: Readonly<Record<string, string>> }>;

export type RoleMcpServerEntry = Readonly<{
  enabled: boolean;
  spec?: RoleMcpServerSpec;
}>;

export type ProjectRoleSetup = Readonly<{
  skills: readonly string[];
  disabledSkills?: readonly string[];
  mcpServers?: Readonly<Record<string, RoleMcpServerEntry>>;
  hubGrants?: Readonly<Record<string, "allow" | "deny">>;
  jobs: readonly RoleJobLink[];
}>;

export type RoleChange = Readonly<{
  id: string;
  agentId: string;
  agentName: string;
  fromRoleId: string | null;
  fromLabel: string;
  toRoleId: string | null;
  toLabel: string;
  at: number;
  by: string;
  note: string;
  /** "unknown": the role changed but Nexus could not confirm the note. */
  noteStatus: "accepted" | "unknown";
}>;

export type ProjectRolesState = Readonly<{
  /** Skills every agent in this project preloads, after the base skill. */
  baseSkills: readonly string[];
  /** Per-project role definitions (names, icons, colours) (T-1769). */
  definitions?: readonly ProjectRoleDefinition[];
  /** Role IDs retired (deleted) inside this project only (T-1769). */
  retiredRoleIds?: readonly string[];
  /** Preserved metadata for retired role IDs so history stays resolvable (T-1769). */
  retiredDefinitions?: readonly ProjectRoleDefinition[];
  /** True once this project's role definitions were explicitly stored/migrated. */
  definitionsMigrated?: boolean;
  /** Per-project agent role assignments preserving three-state semantics (T-1770):
   *  absent key = legacy fallback; key -> null = explicitly unassigned; key -> roleId = assigned. */
  memberRoles?: Readonly<Record<string, string | null>>;
  roles: Readonly<Record<string, ProjectRoleSetup>>;
  /** Jobs created from a role page in this project. */
  jobs: readonly RoleJob[];
  /** Newest first. */
  changes: readonly RoleChange[];
}>;

export const PROJECT_ROLES_STORAGE_KEY = "lens.project-roles.v1";
export const PROJECT_ROLES_MIGRATED_KEY = "lens.project-roles.migrated.v1";
export const DEFAULT_BASE_SKILLS: readonly string[] = Object.freeze(["nexus-bus", "lens-commands"]);
const MAX_CHANGES = 50;
const SKILL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;
const JOB_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MCP_SERVER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const HUB_GRANT_TARGET_RE = /^(\*|[A-Za-z0-9_-]{1,64}(\/[A-Za-z0-9_-]{1,64})?)$/;

export type ProjectRolesPersistenceDoc = Readonly<{
  exists: boolean;
  revision: number;
  definitionsMigrated?: boolean;
  baseSkills: readonly string[];
  definitions?: readonly ProjectRoleDefinition[];
  retiredRoleIds?: readonly string[];
  retiredDefinitions?: readonly ProjectRoleDefinition[];
  memberRoles?: Readonly<Record<string, string | null>>;
  roles: Readonly<Record<string, ProjectRoleSetup>>;
  jobs: readonly RoleJob[];
  changes: readonly RoleChange[];
  globalDefaults?: Readonly<Record<string, ProjectRoleSetup>>;
}>;

export type ProjectRolesPersistence = Readonly<{
  read(projectId: string): Promise<ProjectRolesPersistenceDoc>;
  save(projectId: string, state: ProjectRolesState, expectedRevision?: number | null): Promise<ProjectRolesPersistenceDoc>;
  importLegacy(projectId: string, state: ProjectRolesState): Promise<ProjectRolesPersistenceDoc>;
}>;

const EMPTY_SETUP: ProjectRoleSetup = Object.freeze({ skills: Object.freeze([]), jobs: Object.freeze([]) });

function defaultState(): ProjectRolesState {
  return { baseSkills: [...DEFAULT_BASE_SKILLS], roles: {}, jobs: [], changes: [] };
}

const listeners = new Set<() => void>();
let memory: Record<string, ProjectRolesState> | null = null;
let cachedRaw: string | null | undefined;
const snapshots = new Map<string, ProjectRolesState>();
let persistence: ProjectRolesPersistence | null = null;
const revisions = new Map<string, number>();
const saveChains = new Map<string, Promise<void>>();
const syncedProjectMembers = new Set<string>();
let globalDefaultsCache: Readonly<Record<string, ProjectRoleSetup>> = Object.freeze({});

function uniqueStrings(input: unknown, valid: (value: string) => boolean): string[] {
  if (!Array.isArray(input)) return [];
  const out: string[] = [];
  for (const item of input) {
    if (typeof item !== "string") continue;
    const clean = item.trim();
    if (clean && valid(clean) && !out.includes(clean)) out.push(clean);
  }
  return out;
}

function normalizeJob(input: unknown): RoleJob | null {
  if (!input || typeof input !== "object") return null;
  const record = input as Record<string, unknown>;
  const name = typeof record.name === "string" ? record.name.trim() : "";
  if (!JOB_NAME_RE.test(name)) return null;
  return {
    name,
    kind: record.kind === "notice" ? "notice" : "routine",
    when: typeof record.when === "string" ? record.when.trim() : "",
    summary: typeof record.summary === "string" ? record.summary.trim() : "",
  };
}

function normalizeMcpServers(input: unknown): Record<string, RoleMcpServerEntry> | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
  const out: Record<string, RoleMcpServerEntry> = {};
  for (const [name, raw] of Object.entries(input as Record<string, unknown>)) {
    if (!MCP_SERVER_NAME_RE.test(name)) continue;
    const norm = name.trim().toLowerCase().replace(/-/g, "_");
    if (norm === "nexus_bus") continue;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const entry = raw as Record<string, unknown>;
    const enabled = typeof entry.enabled === "boolean" ? entry.enabled : true;
    const spec = entry.spec && typeof entry.spec === "object" && !Array.isArray(entry.spec)
      ? (entry.spec as RoleMcpServerSpec)
      : undefined;
    out[name] = spec ? { enabled, spec } : { enabled };
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeHubGrants(input: unknown): Record<string, "allow" | "deny"> | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
  const out: Record<string, "allow" | "deny"> = {};
  for (const [rawTarget, effect] of Object.entries(input as Record<string, unknown>)) {
    const target = rawTarget.trim();
    if (!HUB_GRANT_TARGET_RE.test(target)) continue;
    if (effect === "allow" || effect === "deny") out[target] = effect;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeSetup(input: unknown): ProjectRoleSetup {
  if (!input || typeof input !== "object") return EMPTY_SETUP;
  const record = input as Record<string, unknown>;
  const jobs: RoleJobLink[] = [];
  if (Array.isArray(record.jobs)) {
    for (const item of record.jobs) {
      if (!item || typeof item !== "object") continue;
      const link = item as Record<string, unknown>;
      const name = typeof link.name === "string" ? link.name.trim() : "";
      if (!name || jobs.some((job) => job.name === name)) continue;
      jobs.push({ name, run: link.run === "one" ? "one" : "each" });
    }
  }
  const disabledSkills = uniqueStrings(record.disabledSkills, (s) => SKILL_NAME_RE.test(s));
  const mcpServers = normalizeMcpServers(record.mcpServers);
  const hubGrants = normalizeHubGrants(record.hubGrants);
  return {
    skills: uniqueStrings(record.skills, (s) => SKILL_NAME_RE.test(s)),
    ...(disabledSkills.length > 0 ? { disabledSkills } : {}),
    ...(mcpServers ? { mcpServers } : {}),
    ...(hubGrants ? { hubGrants } : {}),
    jobs,
  };
}

function normalizeChange(input: unknown): RoleChange | null {
  if (!input || typeof input !== "object") return null;
  const r = input as Record<string, unknown>;
  const str = (value: unknown) => (typeof value === "string" ? value : "");
  const optional = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : null);
  if (!str(r.id) || !str(r.agentId) || typeof r.at !== "number") return null;
  return {
    id: str(r.id),
    agentId: str(r.agentId),
    agentName: str(r.agentName) || str(r.agentId),
    fromRoleId: optional(r.fromRoleId),
    fromLabel: str(r.fromLabel) || "No role",
    toRoleId: optional(r.toRoleId),
    toLabel: str(r.toLabel) || "No role",
    at: r.at,
    by: str(r.by),
    note: str(r.note),
    noteStatus: r.noteStatus === "unknown" ? "unknown" : "accepted",
  };
}

function normalizeRoleDefinitionsList(input: unknown): ProjectRoleDefinition[] | undefined {
  if (!Array.isArray(input)) return undefined;
  const seen = new Set<string>();
  const out: ProjectRoleDefinition[] = [];
  for (const item of input) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    const id = typeof record.id === "string" ? record.id.trim().toLowerCase() : "";
    const label = typeof record.label === "string" ? record.label.trim() : "";
    if (!id || !label || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      label,
      icon: isJobRoleIconId(record.icon) ? record.icon : "tag",
      color: isJobRoleColorToken(record.color) ? record.color : "neutral",
    });
  }
  return out;
}

function normalizeRetiredRoleIdsList(
  input: unknown,
  active: readonly ProjectRoleDefinition[] | undefined,
): string[] {
  if (!Array.isArray(input)) return [];
  const activeIds = new Set((active ?? []).map((r) => r.id.toLowerCase()));
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of input) {
    if (typeof item !== "string") continue;
    const clean = item.trim().toLowerCase();
    if (!clean || activeIds.has(clean) || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

function readLegacyGlobalRoleSnapshot(): {
  roles: ProjectRoleDefinition[];
  retiredIds: string[];
  hasCustomStorage: boolean;
} {
  const defaults = DEFAULT_PROJECT_ROLE_DEFINITIONS.map((r) => ({ ...r }));
  if (typeof window === "undefined") {
    return { roles: defaults, retiredIds: [], hasCustomStorage: false };
  }
  try {
    const raw = window.localStorage.getItem(LEGACY_GLOBAL_ROLES_STORAGE_KEY);
    if (!raw) return { roles: defaults, retiredIds: [], hasCustomStorage: false };
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      const roles = normalizeRoleDefinitionsList(parsed) ?? defaults;
      return { roles, retiredIds: [], hasCustomStorage: true };
    }
    if (parsed && typeof parsed === "object") {
      const rec = parsed as Record<string, unknown>;
      if (Array.isArray(rec.roles)) {
        const roles = normalizeRoleDefinitionsList(rec.roles) ?? defaults;
        return {
          roles,
          retiredIds: normalizeRetiredRoleIdsList(rec.retiredIds, roles),
          hasCustomStorage: true,
        };
      }
    }
  } catch {
    // Fall back to defaults on corrupt legacy localStorage.
  }
  return { roles: defaults, retiredIds: [], hasCustomStorage: false };
}

function normalizeMemberRolesMap(input: unknown): Record<string, string | null> | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
  const out: Record<string, string | null> = {};
  for (const [rawAid, rawRole] of Object.entries(input as Record<string, unknown>)) {
    const aid = rawAid.trim();
    if (!aid) continue;
    if (rawRole === null) {
      out[aid] = null;
    } else if (typeof rawRole === "string") {
      const clean = rawRole.trim();
      out[aid] = clean || null;
    }
  }
  return out;
}

export function normalizeProjectRolesState(input: unknown): ProjectRolesState {
  if (!input || typeof input !== "object" || Array.isArray(input)) return defaultState();
  const record = input as Record<string, unknown>;
  const roles: Record<string, ProjectRoleSetup> = {};
  if (record.roles && typeof record.roles === "object" && !Array.isArray(record.roles)) {
    for (const [id, setup] of Object.entries(record.roles as Record<string, unknown>)) {
      if (id.trim()) roles[id] = normalizeSetup(setup);
    }
  }
  const jobs: RoleJob[] = [];
  if (Array.isArray(record.jobs)) {
    for (const item of record.jobs) {
      const job = normalizeJob(item);
      if (job && !jobs.some((j) => j.name === job.name)) jobs.push(job);
    }
  }
  const changes = Array.isArray(record.changes)
    ? record.changes.map(normalizeChange).filter((c): c is RoleChange => c !== null).slice(0, MAX_CHANGES)
    : [];
  const definitions = normalizeRoleDefinitionsList(record.definitions);
  const retiredRoleIds = normalizeRetiredRoleIdsList(record.retiredRoleIds, definitions);
  const retiredDefinitions = normalizeRoleDefinitionsList(record.retiredDefinitions);
  const definitionsMigrated =
    typeof record.definitionsMigrated === "boolean"
      ? record.definitionsMigrated
      : definitions !== undefined;
  const memberRoles = normalizeMemberRolesMap(record.memberRoles);
  return {
    baseSkills: Array.isArray(record.baseSkills)
      ? uniqueStrings(record.baseSkills, (s) => SKILL_NAME_RE.test(s))
      : [...DEFAULT_BASE_SKILLS],
    ...(definitions !== undefined ? { definitions } : {}),
    ...(retiredRoleIds.length > 0 ? { retiredRoleIds } : {}),
    ...(retiredDefinitions && retiredDefinitions.length > 0 ? { retiredDefinitions } : {}),
    ...(definitionsMigrated ? { definitionsMigrated: true } : {}),
    ...(memberRoles !== undefined ? { memberRoles } : {}),
    roles,
    jobs,
    changes,
  };
}

function readAll(): Record<string, ProjectRolesState> {
  if (typeof window === "undefined") return memory ?? {};
  let raw: string | null = null;
  try {
    raw = window.localStorage.getItem(PROJECT_ROLES_STORAGE_KEY);
  } catch {
    return memory ?? {};
  }
  if (memory !== null && raw === cachedRaw) return memory;
  let parsed: unknown = null;
  try {
    parsed = raw === null ? null : JSON.parse(raw);
  } catch {
    parsed = null;
  }
  const next: Record<string, ProjectRolesState> = {};
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    for (const [projectId, state] of Object.entries(parsed as Record<string, unknown>)) {
      next[projectId] = normalizeProjectRolesState(state);
    }
  }
  memory = next;
  cachedRaw = raw;
  snapshots.clear();
  return next;
}

function writeAll(next: Record<string, ProjectRolesState>): void {
  memory = next;
  snapshots.clear();
  if (typeof window !== "undefined") {
    const serialized = JSON.stringify(next);
    try {
      window.localStorage.setItem(PROJECT_ROLES_STORAGE_KEY, serialized);
      cachedRaw = serialized;
    } catch {
      cachedRaw = undefined;
    }
  }
  for (const listener of [...listeners]) listener();
}

export function readProjectRoles(projectId: string): ProjectRolesState {
  const all = readAll();
  const cached = snapshots.get(projectId);
  if (cached) return cached;
  const state = all[projectId] ?? defaultState();
  snapshots.set(projectId, state);
  return state;
}

function enqueueDurableSave(projectId: string, next: ProjectRolesState): void {
  const driver = persistence;
  if (!driver || !projectId) return;
  const prev = saveChains.get(projectId) ?? Promise.resolve();
  const chain = prev
    .catch(() => {})
    .then(async () => {
      if (persistence !== driver) return;
      const expected = revisions.get(projectId);
      const saved = await driver.save(projectId, next, expected);
      revisions.set(projectId, saved.revision);
    })
    .catch(() => {
      // Surface-level callers can inspect durable state via hydrateProjectRoles; never reject sync writers.
    });
  saveChains.set(projectId, chain);
}

function update(projectId: string, change: (state: ProjectRolesState) => ProjectRolesState): ProjectRolesState {
  const all = readAll();
  const next = change(readProjectRoles(projectId));
  writeAll({ ...all, [projectId]: next });
  enqueueDurableSave(projectId, next);
  return next;
}

export function registerProjectRolesPersistence(next: ProjectRolesPersistence | null): () => void {
  persistence = next;
  return () => {
    if (persistence === next) persistence = null;
  };
}

export function readGlobalRoleDefaultsCache(): Readonly<Record<string, ProjectRoleSetup>> {
  return globalDefaultsCache;
}

function readMigratedSet(): Set<string> {
  if (typeof window === "undefined") return new Set();
  try {
    const raw = window.localStorage.getItem(PROJECT_ROLES_MIGRATED_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : []);
  } catch {
    return new Set();
  }
}

function markMigrated(projectId: string): void {
  if (typeof window === "undefined") return;
  try {
    const set = readMigratedSet();
    set.add(projectId);
    window.localStorage.setItem(PROJECT_ROLES_MIGRATED_KEY, JSON.stringify([...set]));
  } catch {
    // ignore storage quota / private mode
  }
}

function readLegacyLocalEntry(projectId: string): ProjectRolesState | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(PROJECT_ROLES_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const entry = (parsed as Record<string, unknown>)[projectId];
    if (!entry || typeof entry !== "object") return null;
    return normalizeProjectRolesState(entry);
  } catch {
    return null;
  }
}

function readDefinitionsMigratedSet(): Set<string> {
  if (typeof window === "undefined") return new Set();
  try {
    const raw = window.localStorage.getItem(PROJECT_ROLE_DEFINITIONS_MIGRATED_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : []);
  } catch {
    return new Set();
  }
}

function markDefinitionsMigrated(projectId: string): void {
  if (typeof window === "undefined") return;
  try {
    const set = readDefinitionsMigratedSet();
    set.add(projectId);
    window.localStorage.setItem(PROJECT_ROLE_DEFINITIONS_MIGRATED_KEY, JSON.stringify([...set]));
  } catch {
    // ignore storage quota / private mode
  }
}

/** Update per-project role definitions & retired tombstones atomically with durable persistence (T-1769). */
export function updateProjectRoleDefinitionsState(
  projectId: string,
  change: (current: {
    definitions: readonly ProjectRoleDefinition[];
    retiredRoleIds: readonly string[];
    retiredDefinitions: readonly ProjectRoleDefinition[];
  }) => {
    definitions: readonly ProjectRoleDefinition[];
    retiredRoleIds: readonly string[];
    retiredDefinitions: readonly ProjectRoleDefinition[];
  },
): ProjectRolesState {
  return update(projectId, (state) => {
    const fallbackGlobal = state.definitions === undefined ? readLegacyGlobalRoleSnapshot() : null;
    const baseDefs = state.definitions ?? fallbackGlobal?.roles ?? DEFAULT_PROJECT_ROLE_DEFINITIONS;
    const baseRetired = state.retiredRoleIds ?? fallbackGlobal?.retiredIds ?? [];
    const baseRetiredDefs = state.retiredDefinitions ?? [];
    const next = change({
      definitions: baseDefs,
      retiredRoleIds: baseRetired,
      retiredDefinitions: baseRetiredDefs,
    });
    const normDefs = next.definitions.map((d) => ({ ...d }));
    const normRetired = normalizeRetiredRoleIdsList(next.retiredRoleIds, normDefs);
    const activeSet = new Set(normDefs.map((d) => d.id.toLowerCase()));
    const normRetiredDefs = next.retiredDefinitions
      .filter((d) => !activeSet.has(d.id.toLowerCase()))
      .map((d) => ({ ...d }));
    return {
      ...state,
      definitions: normDefs,
      retiredRoleIds: normRetired,
      retiredDefinitions: normRetiredDefs,
      definitionsMigrated: true,
    };
  });
}

/** Hydrate one project's durable role setup & definitions from disk, performing an idempotent
 *  one-time import from legacy browser localStorage (`lens.project-roles.v1` and global
 *  `lens.agent-job-roles.v1`) without overwriting durable disk truth. */
export async function hydrateProjectRoles(projectId: string): Promise<ProjectRolesState> {
  const driver = persistence;
  if (!driver || !projectId) return readProjectRoles(projectId);
  let doc = await driver.read(projectId);
  const legacyGlobal = readLegacyGlobalRoleSnapshot();
  const needsLegacySetupImport = !doc.exists && !readMigratedSet().has(projectId);
  const needsGlobalDefsImport =
    !doc.definitionsMigrated &&
    !readDefinitionsMigratedSet().has(projectId) &&
    legacyGlobal.hasCustomStorage;
  if (needsLegacySetupImport) {
    const legacy = readLegacyLocalEntry(projectId);
    if (legacy || needsGlobalDefsImport) {
      const merged: ProjectRolesState = {
        ...(legacy ?? defaultState()),
        ...(legacy?.definitions
          ? {}
          : needsGlobalDefsImport
            ? {
                definitions: legacyGlobal.roles,
                retiredRoleIds: legacyGlobal.retiredIds,
              }
            : {}),
      };
      doc = await driver.importLegacy(projectId, merged);
    }
    markMigrated(projectId);
  } else {
    if (doc.exists) markMigrated(projectId);
    if (needsGlobalDefsImport) {
      doc = await driver.importLegacy(projectId, {
        baseSkills: doc.baseSkills,
        roles: doc.roles,
        jobs: doc.jobs,
        changes: doc.changes,
        definitions: legacyGlobal.roles,
        retiredRoleIds: legacyGlobal.retiredIds,
      });
    }
  }
  if (doc.definitionsMigrated) markDefinitionsMigrated(projectId);
  const normalized = normalizeProjectRolesState({
    baseSkills: doc.baseSkills,
    definitions: doc.definitions,
    retiredRoleIds: doc.retiredRoleIds,
    retiredDefinitions: doc.retiredDefinitions,
    definitionsMigrated: doc.definitionsMigrated,
    memberRoles: doc.memberRoles,
    roles: doc.roles,
    jobs: doc.jobs,
    changes: doc.changes,
  });
  revisions.set(projectId, doc.revision);
  if (doc.globalDefaults && typeof doc.globalDefaults === "object") {
    const normGlobal: Record<string, ProjectRoleSetup> = {};
    for (const [rid, setup] of Object.entries(doc.globalDefaults)) {
      if (rid.trim()) normGlobal[rid] = normalizeSetup(setup);
    }
    globalDefaultsCache = normGlobal;
  }
  const all = readAll();
  const merged =
    syncedProjectMembers.has(projectId) && all[projectId]?.memberRoles !== undefined
      ? { ...normalized, memberRoles: all[projectId].memberRoles }
      : normalized;
  writeAll({ ...all, [projectId]: merged });
  return merged;
}

export async function flushProjectRolesSavesForTest(projectId?: string): Promise<void> {
  if (projectId) {
    await (saveChains.get(projectId) ?? Promise.resolve());
    return;
  }
  await Promise.all([...saveChains.values()]);
}

export function roleSetup(state: ProjectRolesState, roleId: string | null | undefined): ProjectRoleSetup {
  return (roleId && state.roles[roleId]) || EMPTY_SETUP;
}

function updateRole(projectId: string, roleId: string, change: (setup: ProjectRoleSetup) => ProjectRoleSetup) {
  return update(projectId, (state) => ({
    ...state,
    roles: { ...state.roles, [roleId]: change(roleSetup(state, roleId)) },
  }));
}

function cleanSkill(name: string): string {
  const clean = name.trim();
  if (!SKILL_NAME_RE.test(clean)) throw new Error(`"${name}" is not a skill name.`);
  return clean;
}

export function addBaseSkill(projectId: string, name: string): void {
  const clean = cleanSkill(name);
  update(projectId, (state) =>
    state.baseSkills.includes(clean) ? state : { ...state, baseSkills: [...state.baseSkills, clean] });
}

export function removeBaseSkill(projectId: string, name: string): void {
  update(projectId, (state) => ({ ...state, baseSkills: state.baseSkills.filter((s) => s !== name) }));
}

export function addRoleSkill(projectId: string, roleId: string, name: string): void {
  const clean = cleanSkill(name);
  updateRole(projectId, roleId, (setup) =>
    setup.skills.includes(clean) ? setup : { ...setup, skills: [...setup.skills, clean] });
}

export function removeRoleSkill(projectId: string, roleId: string, name: string): void {
  updateRole(projectId, roleId, (setup) => ({ ...setup, skills: setup.skills.filter((s) => s !== name) }));
}

export function setRoleMcpServer(
  projectId: string,
  roleId: string,
  name: string,
  entry: RoleMcpServerEntry,
): void {
  const clean = name.trim();
  if (!MCP_SERVER_NAME_RE.test(clean)) throw new Error(`"${name}" is not a valid MCP server name.`);
  if (clean.toLowerCase().replace(/-/g, "_") === "nexus_bus") {
    throw new Error('Cannot override reserved MCP server "nexus-bus".');
  }
  updateRole(projectId, roleId, (setup) => ({
    ...setup,
    mcpServers: { ...(setup.mcpServers ?? {}), [clean]: entry },
  }));
}

export function removeRoleMcpServer(projectId: string, roleId: string, name: string): void {
  updateRole(projectId, roleId, (setup) => {
    const next = { ...(setup.mcpServers ?? {}) };
    delete next[name];
    const { mcpServers: _dropped, ...rest } = setup;
    return Object.keys(next).length > 0 ? { ...rest, mcpServers: next } : rest;
  });
}

export function setRoleHubGrant(
  projectId: string,
  roleId: string,
  target: string,
  effect: "allow" | "deny",
): void {
  const clean = target.trim();
  if (!HUB_GRANT_TARGET_RE.test(clean)) throw new Error(`"${target}" is not a valid Hub grant target.`);
  updateRole(projectId, roleId, (setup) => ({
    ...setup,
    hubGrants: { ...(setup.hubGrants ?? {}), [clean]: effect },
  }));
}

export function removeRoleHubGrant(projectId: string, roleId: string, target: string): void {
  updateRole(projectId, roleId, (setup) => {
    const next = { ...(setup.hubGrants ?? {}) };
    delete next[target];
    const { hubGrants: _dropped, ...rest } = setup;
    return Object.keys(next).length > 0 ? { ...rest, hubGrants: next } : rest;
  });
}

export function addRoleJob(projectId: string, roleId: string, name: string): void {
  const clean = name.trim();
  if (!clean) return;
  updateRole(projectId, roleId, (setup) =>
    setup.jobs.some((job) => job.name === clean)
      ? setup
      : { ...setup, jobs: [...setup.jobs, { name: clean, run: "each" }] });
}

/** Stop bringing a job with this role. The job itself stays in Jobs. */
export function removeRoleJob(projectId: string, roleId: string, name: string): void {
  updateRole(projectId, roleId, (setup) => ({ ...setup, jobs: setup.jobs.filter((job) => job.name !== name) }));
}

export function setRoleJobRun(projectId: string, roleId: string, name: string, run: RoleJobRun): void {
  updateRole(projectId, roleId, (setup) => ({
    ...setup,
    jobs: setup.jobs.map((job) => (job.name === name ? { ...job, run } : job)),
  }));
}

export function slugifyJobName(name: string): string {
  return name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64);
}

/** Creates a job in this project's Jobs and adds it to the role. */
export function createRoleJob(
  projectId: string,
  roleId: string,
  input: { name: string; kind: RoleJobKind; when: string; summary?: string },
  roleLabel?: string,
): RoleJob {
  const name = slugifyJobName(input.name);
  if (!JOB_NAME_RE.test(name)) throw new Error("A job needs a name.");
  const when = input.when.trim();
  if (!when) throw new Error(input.kind === "notice" ? "A notice needs a trigger." : "A routine needs a schedule.");
  const job: RoleJob = {
    name,
    kind: input.kind,
    when,
    summary: input.summary?.trim() || (roleLabel ? `Created for the ${roleLabel} role` : ""),
  };
  update(projectId, (state) => {
    if (state.jobs.some((j) => j.name === name)) throw new Error(`A job named "${name}" already exists.`);
    const setup = roleSetup(state, roleId);
    return {
      ...state,
      jobs: [...state.jobs, job],
      roles: { ...state.roles, [roleId]: { ...setup, jobs: [...setup.jobs, { name, run: "each" }] } },
    };
  });
  return job;
}

export type EffectiveProjectMemberRole = Readonly<{
  /** True when an explicit per-project entry exists (including explicit null). */
  memberPresent: boolean;
  /** Raw stored per-project roleId (null if absent or explicitly unassigned). */
  storedRoleId: string | null;
  /** Effective raw roleId for this project (never falls back to fleet when memberPresent is true). */
  effectiveRoleId: string | null;
}>;

/** Resolve one agent's three-state role assignment in one project (T-1770):
 *  - Absent entry: falls back to `legacyFleetRole` (unless retired in this project).
 *  - Explicit `null`: unassigned (`effectiveRoleId: null`), NEVER falls back to legacy fleet role.
 *  - Explicit role ID: assigned (`effectiveRoleId: roleId`). */
export function resolveEffectiveProjectMemberRole(
  state: ProjectRolesState | null | undefined,
  agentId: string,
  legacyFleetRole: string | null | undefined,
): EffectiveProjectMemberRole {
  const cleanAgent = agentId.trim();
  const map = state?.memberRoles;
  if (cleanAgent && map && Object.prototype.hasOwnProperty.call(map, cleanAgent)) {
    const stored = map[cleanAgent] ?? null;
    return {
      memberPresent: true,
      storedRoleId: stored,
      effectiveRoleId: stored,
    };
  }
  const fallback = typeof legacyFleetRole === "string" && legacyFleetRole.trim()
    ? legacyFleetRole.trim()
    : null;
  if (
    fallback &&
    state?.retiredRoleIds?.some((rid) => rid.toLowerCase() === fallback.toLowerCase())
  ) {
    return {
      memberPresent: false,
      storedRoleId: null,
      effectiveRoleId: null,
    };
  }
  return {
    memberPresent: false,
    storedRoleId: null,
    effectiveRoleId: fallback,
  };
}

/** Persist one agent's explicit per-project role assignment (including explicit `null` for unassigned) (T-1770). */
export function setProjectMemberRole(
  projectId: string,
  agentId: string,
  roleId: string | null,
): void {
  const cleanAgent = agentId.trim();
  if (!cleanAgent) return;
  const cleanRole = typeof roleId === "string" && roleId.trim() ? roleId.trim() : null;
  update(projectId, (state) => ({
    ...state,
    memberRoles: { ...(state.memberRoles ?? {}), [cleanAgent]: cleanRole },
  }));
}

/** Remove an explicit per-project member role entry back to absent (used when compensating a refused first write).
 *  Preserves an explicit `{}` when the last entry is removed so durable `roles.json` clears the stale key on disk. */
export function clearProjectMemberRoleEntry(projectId: string, agentId: string): void {
  const cleanAgent = agentId.trim();
  if (!cleanAgent) return;
  update(projectId, (state) => {
    if (!state.memberRoles || !Object.prototype.hasOwnProperty.call(state.memberRoles, cleanAgent)) {
      return state;
    }
    const next = { ...state.memberRoles };
    delete next[cleanAgent];
    return { ...state, memberRoles: next };
  });
}

/** Reconcile authoritative `agent_config.projectMembers[projectId]` into the local project store
 *  (adding/updating present entries AND pruning removed members) without redundant writes when
 *  values already match (T-1770). */
export function syncProjectMemberRoles(
  projectId: string,
  members: Readonly<Record<string, Readonly<{ roleId: string | null }>>> | null | undefined,
): void {
  if (!projectId || members === null || members === undefined) return;
  syncedProjectMembers.add(projectId);
  const current = readProjectRoles(projectId);
  const existing = current.memberRoles ?? {};
  const next: Record<string, string | null> = {};
  for (const [rawAid, entry] of Object.entries(members)) {
    const aid = rawAid.trim();
    if (!aid || !entry || typeof entry !== "object") continue;
    const roleId = typeof entry.roleId === "string" && entry.roleId.trim() ? entry.roleId.trim() : null;
    next[aid] = roleId;
  }
  const existingKeys = Object.keys(existing);
  const nextKeys = Object.keys(next);
  const same =
    existingKeys.length === nextKeys.length &&
    nextKeys.every((aid) => Object.prototype.hasOwnProperty.call(existing, aid) && existing[aid] === next[aid]);
  if (same) return;
  update(projectId, (state) => ({ ...state, memberRoles: next }));
}

export function recordRoleChange(projectId: string, change: Omit<RoleChange, "id">): RoleChange {
  const entry: RoleChange = { ...change, id: `${change.at}-${change.agentId}` };
  update(projectId, (state) => ({ ...state, changes: [entry, ...state.changes].slice(0, MAX_CHANGES) }));
  return entry;
}

export function subscribeProjectRoles(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useProjectRoles(projectId: string): ProjectRolesState {
  return useSyncExternalStore(
    subscribeProjectRoles,
    () => readProjectRoles(projectId),
    () => readProjectRoles(projectId),
  );
}

export function resetProjectRolesStoreForTest(): void {
  memory = null;
  cachedRaw = undefined;
  snapshots.clear();
  persistence = null;
  revisions.clear();
  saveChains.clear();
  syncedProjectMembers.clear();
  globalDefaultsCache = Object.freeze({});
  if (typeof window !== "undefined") {
    try {
      window.localStorage.removeItem(PROJECT_ROLES_STORAGE_KEY);
      window.localStorage.removeItem(PROJECT_ROLES_MIGRATED_KEY);
      window.localStorage.removeItem(PROJECT_ROLE_DEFINITIONS_MIGRATED_KEY);
    } catch {
      // ignore
    }
  }
  for (const listener of [...listeners]) listener();
}
