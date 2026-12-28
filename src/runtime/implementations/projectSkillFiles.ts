import { invokeBackend } from "../transports/nativeBackend";

/** One saved version of a project skill file (newest first in a read). */
export type ProjectSkillFileVersion = Readonly<{
  id: string;
  seq: number;
  /** Milliseconds since the epoch. */
  at: number;
  by: string;
  size: number;
}>;

/** Single-copy global team rules `.md` file on disk (`LENS_DATA_HOME/team-rules.md`, D-115). */
export type TeamRulesFile = Readonly<{
  path: string;
  exists: boolean;
  body: string;
  sha256: string;
  mtime_ms?: number | null;
  size?: number;
  default_body?: string;
}>;

/** A project's skill file: `lens-projects` (the base skill) or
 *  `role-<role id>`, kept in the project's Lens home with every save as a
 *  version. */
export type ProjectSkillFile = Readonly<{
  project_id: string;
  name: string;
  path: string;
  exists: boolean;
  body: string;
  sha256?: string;
  versions: readonly ProjectSkillFileVersion[];
}>;

export type ProjectSkillFileVersionBody = Readonly<{
  project_id: string;
  name: string;
  version_id: string;
  body: string;
}>;

/** A project's role policy (default holders plus idle alerts and thresholds per role). */
export type ProjectRolePolicy = Readonly<{
  pm?: string | null;
  reviewer?: string | null;
  merger?: string | null;
  coalesceWindowSec?: number;
  idleThresholdSec?: number;
  roleOverrides?: Readonly<Record<string, Readonly<{ idleAlerts?: boolean; idleThresholdSec?: number }>>>;
  members?: Readonly<Record<string, Readonly<{ roles?: readonly string[]; idleAlerts?: boolean; idleThresholdSec?: number }>>>;
}>;

export async function readProjectRolePolicy(projectId: string): Promise<ProjectRolePolicy> {
  return invokeBackend<ProjectRolePolicy>("projects.role_policy_get", { projectId });
}

export async function saveProjectRolePolicy(
  projectId: string,
  policy: Partial<ProjectRolePolicy>,
  options?: { patch?: boolean },
): Promise<ProjectRolePolicy> {
  return invokeBackend<ProjectRolePolicy>("projects.role_policy_set", {
    projectId,
    policy,
    ...(options?.patch ? { patch: true } : {}),
  });
}

export type KnownRoleIdentity = Readonly<{
  label: string;
  icon: string;
  color: string;
}>;

export type BaseSkillsDelta = Readonly<{
  skillsAdd: readonly string[];
  skillsRemove: readonly string[];
}>;

export type TeamRoleJobLink = Readonly<{
  name: string;
  run: "each" | "one";
}>;

export type TeamRoleJob = Readonly<{
  name: string;
  kind: "routine" | "notice";
  when: string;
  summary: string;
}>;

export type TeamRoleBundle = Readonly<{
  skills: readonly string[];
  disabledSkills?: readonly string[];
  mcpServers?: Readonly<Record<string, unknown>>;
  hubGrants?: Readonly<Record<string, "allow" | "deny">>;
  jobs: readonly TeamRoleJobLink[];
}>;

export type TeamRoleDelta = Readonly<{
  source: string;
  knownAs?: KnownRoleIdentity | null;
  label?: string | null;
  summary?: string | null;
  icon?: string | null;
  color?: string | null;
  skillsAdd?: readonly string[];
  skillsRemove?: readonly string[];
  disabledSkillsAdd?: readonly string[];
  disabledSkillsRemove?: readonly string[];
  hubGrants?: Readonly<Record<string, "allow" | "deny">>;
  hubGrantsRemove?: readonly string[];
  mcpServers?: Readonly<Record<string, unknown>>;
  mcpServersRemove?: readonly string[];
  jobsAdd?: readonly TeamRoleJobLink[];
  jobsRemove?: readonly string[];
  jobsRun?: Readonly<Record<string, "each" | "one">>;
  jobsDisabled?: readonly string[];
}>;

export type TakenOutRole = Readonly<{
  id: string;
  source: string;
  at: number;
  knownAs?: KnownRoleIdentity | null;
  previousDelta?: TeamRoleDelta | null;
}>;

export type LocalRoleDefinition = Readonly<{
  id: string;
  source: string;
  label: string;
  summary: string;
  icon: string;
  color: string;
  knownAs?: KnownRoleIdentity | null;
}>;

export type ResolvedTeamRole = Readonly<{
  id: string;
  source: string;
  label: string;
  summary: string;
  icon: string;
  color: string;
  pluginUnavailable: boolean;
  hasProjectGuide: boolean;
  differences: readonly string[];
  disabledJobs: readonly string[];
  bundle: TeamRoleBundle;
}>;

export type TeamRoleChangeEntry = Readonly<{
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
  noteStatus: "accepted" | "unknown";
}>;

export type TeamRolesDocument = Readonly<{
  version: number;
  projectId: string;
  path: string;
  exists: boolean;
  migrated: boolean;
  revision: number;
  updatedAt: number | null;
  uses: readonly string[];
  takenOut: readonly TakenOutRole[];
  base: BaseSkillsDelta;
  effectiveBaseSkills: readonly string[];
  memberRoles: Readonly<Record<string, string | null>>;
  roleDeltas: Readonly<Record<string, TeamRoleDelta>>;
  localRoles: Readonly<Record<string, LocalRoleDefinition>>;
  resolvedRoles: readonly ResolvedTeamRole[];
  jobs: readonly TeamRoleJob[];
  changes: readonly TeamRoleChangeEntry[];
}>;

export type TeamRolesSaveInput = Readonly<{
  projectId: string;
  uses?: readonly string[];
  takenOut?: readonly TakenOutRole[];
  base?: BaseSkillsDelta;
  memberRoles?: Readonly<Record<string, string | null>>;
  roles?: Readonly<Record<string, TeamRoleDelta>>;
  localRoles?: Readonly<Record<string, LocalRoleDefinition>>;
  jobs?: readonly TeamRoleJob[];
  changes?: readonly TeamRoleChangeEntry[];
  expectedRevision?: number | null;
}>;

export async function readTeamRoles(projectId: string): Promise<TeamRolesDocument> {
  return invokeBackend<TeamRolesDocument>("projects.team_roles_read", { projectId });
}

export async function saveTeamRoles(input: TeamRolesSaveInput): Promise<TeamRolesDocument> {
  return invokeBackend<TeamRolesDocument>("projects.team_roles_save", { ...input });
}

export async function resetTeamRoleToLibrary(
  projectId: string,
  roleId: string,
  expectedRevision?: number | null,
): Promise<TeamRolesDocument> {
  return invokeBackend<TeamRolesDocument>("projects.team_role_reset", {
    projectId,
    roleId,
    ...(expectedRevision !== undefined ? { expectedRevision } : {}),
  });
}

export async function takeOutTeamRole(
  projectId: string,
  roleId: string,
  expectedRevision?: number | null,
): Promise<TeamRolesDocument> {
  return invokeBackend<TeamRolesDocument>("projects.team_role_take_out", {
    projectId,
    roleId,
    ...(expectedRevision !== undefined ? { expectedRevision } : {}),
  });
}

export async function putBackTeamRole(
  projectId: string,
  roleId: string,
  expectedRevision?: number | null,
): Promise<TeamRolesDocument> {
  return invokeBackend<TeamRolesDocument>("projects.team_role_put_back", {
    projectId,
    roleId,
    ...(expectedRevision !== undefined ? { expectedRevision } : {}),
  });
}

export async function readTeamRulesFile(): Promise<TeamRulesFile> {
  return invokeBackend<TeamRulesFile>("projects.team_rules_file_read", {});
}

export async function saveTeamRulesFile(
  body: string,
  base_sha256?: string | null,
): Promise<TeamRulesFile> {
  return invokeBackend<TeamRulesFile>("projects.team_rules_file_save", {
    body,
    ...(base_sha256 !== undefined ? { base_sha256 } : {}),
  });
}

export async function readTeamBriefFile(): Promise<TeamRulesFile> {
  return invokeBackend<TeamRulesFile>("projects.team_brief_file_read", {});
}

export async function saveTeamBriefFile(
  body: string,
  base_sha256?: string | null,
): Promise<TeamRulesFile> {
  return invokeBackend<TeamRulesFile>("projects.team_brief_file_save", {
    body,
    ...(base_sha256 !== undefined ? { base_sha256 } : {}),
  });
}

export async function readProjectSkillFile(project_id: string, name: string): Promise<ProjectSkillFile> {
  return invokeBackend<ProjectSkillFile>("projects.project_skill_file_read", { project_id, name });
}

export async function readProjectSkillFileVersion(
  project_id: string,
  name: string,
  version_id: string,
): Promise<ProjectSkillFileVersionBody> {
  return invokeBackend<ProjectSkillFileVersionBody>("projects.project_skill_file_version", {
    project_id,
    name,
    version_id,
  });
}

/** Saves a new version. `base_version` is the version the text was edited
 *  from (null when the file had none); a stale base or hand-edited sha256 is refused. */
export async function saveProjectSkillFile(
  project_id: string,
  name: string,
  body: string,
  base_version: string | null,
  base_sha256?: string | null,
): Promise<ProjectSkillFile> {
  return invokeBackend<ProjectSkillFile>("projects.project_skill_file_save", {
    project_id,
    name,
    body,
    base_version,
    ...(base_sha256 !== undefined ? { base_sha256 } : {}),
  });
}
