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

/** A project's skill file: `lens-projects` (the base skill) or
 *  `role-<role id>`, kept in the project's Lens home with every save as a
 *  version. */
export type ProjectSkillFile = Readonly<{
  project_id: string;
  name: string;
  path: string;
  exists: boolean;
  body: string;
  versions: readonly ProjectSkillFileVersion[];
}>;

export type ProjectSkillFileVersionBody = Readonly<{
  project_id: string;
  name: string;
  version_id: string;
  body: string;
}>;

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
 *  from (null when the file had none); a stale base is refused. */
export async function saveProjectSkillFile(
  project_id: string,
  name: string,
  body: string,
  base_version: string | null,
): Promise<ProjectSkillFile> {
  return invokeBackend<ProjectSkillFile>("projects.project_skill_file_save", {
    project_id,
    name,
    body,
    base_version,
  });
}
