import { useSyncExternalStore } from "react";

/**
 * Per-project role setup (T-646, register R). The role LIST (id, name, icon,
 * colour) is the one shared catalogue in
 * `@/stores/workbench/appChrome/jobRolesSettings`; this store holds only what
 * a role means inside one project, keyed by the catalogue's stable role id:
 * the skills every agent preloads here, the skills each role preloads here,
 * the Jobs each role brings here, and the project's record of role changes.
 *
 * Nothing here limits what an agent may do: no permission or Gateway auth
 * role is read or written.
 */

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

export type ProjectRoleSetup = Readonly<{
  skills: readonly string[];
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
  roles: Readonly<Record<string, ProjectRoleSetup>>;
  /** Jobs created from a role page in this project. */
  jobs: readonly RoleJob[];
  /** Newest first. */
  changes: readonly RoleChange[];
}>;

export const PROJECT_ROLES_STORAGE_KEY = "lens.project-roles.v1";
export const DEFAULT_BASE_SKILLS: readonly string[] = Object.freeze(["nexus-bus", "lens-commands"]);
const MAX_CHANGES = 50;
const SKILL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;
const JOB_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

const EMPTY_SETUP: ProjectRoleSetup = Object.freeze({ skills: Object.freeze([]), jobs: Object.freeze([]) });

function defaultState(): ProjectRolesState {
  return { baseSkills: [...DEFAULT_BASE_SKILLS], roles: {}, jobs: [], changes: [] };
}

const listeners = new Set<() => void>();
let memory: Record<string, ProjectRolesState> | null = null;
let cachedRaw: string | null | undefined;
const snapshots = new Map<string, ProjectRolesState>();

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
  return { skills: uniqueStrings(record.skills, (s) => SKILL_NAME_RE.test(s)), jobs };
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
  return {
    baseSkills: Array.isArray(record.baseSkills)
      ? uniqueStrings(record.baseSkills, (s) => SKILL_NAME_RE.test(s))
      : [...DEFAULT_BASE_SKILLS],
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

function update(projectId: string, change: (state: ProjectRolesState) => ProjectRolesState): ProjectRolesState {
  const all = readAll();
  const next = change(readProjectRoles(projectId));
  writeAll({ ...all, [projectId]: next });
  return next;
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
  if (typeof window !== "undefined") {
    try {
      window.localStorage.removeItem(PROJECT_ROLES_STORAGE_KEY);
    } catch {
      // ignore
    }
  }
  for (const listener of [...listeners]) listener();
}
