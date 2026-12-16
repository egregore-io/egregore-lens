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

/** A project's role policy (idle alerts and thresholds per role, T-1297). */
export type ProjectRolePolicy = Readonly<{
  idleThresholdSec?: number;
  roleOverrides?: Readonly<Record<string, Readonly<{ idleAlerts?: boolean; idleThresholdSec?: number }>>>;
}>;

export async function readProjectRolePolicy(projectId: string): Promise<ProjectRolePolicy> {
  return invokeBackend<ProjectRolePolicy>("projects.role_policy_get", { projectId });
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
