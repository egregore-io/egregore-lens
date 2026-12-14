import type {
  Project,
  ProjectMeta,
  ProjectResource,
} from "@/runtime/types/projects";
import type { SessionMeta } from "@/runtime/types/sessions";
import type { ChatMessage } from "@/lib/types";

export type ProjectResourceInput = Omit<
  ProjectResource,
  "id" | "project_id" | "created_at" | "updated_at"
>;

export type ProjectPatch = Partial<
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
>;

export type { ProjectMeta, SessionMeta };

export type SessionArchivePort = {
  /** The one folder link (C44): the host validates the path and decides repo or folder. */
  linkProjectFolder(projectId: string, path: string): Promise<unknown>;
  addProjectResource(
    projectId: string,
    input: ProjectResourceInput,
  ): Promise<ProjectResource>;
  archiveSession(sessionId: string, archived: boolean): Promise<SessionMeta>;
  createProject(name: string, options?: {
    purpose?: string; color?: string; icon?: string; cover?: string;
  }): Promise<ProjectMeta>;
  deleteSession(sessionId: string): Promise<boolean>;
  generateSessionTitle(sessionId: string): Promise<SessionMeta>;
  getSessionTranscript(sessionId: string): Promise<ChatMessage[]>;
  listProjects(): Promise<ProjectMeta[]>;
  listSessions(): Promise<SessionMeta[]>;
  renameSession(sessionId: string, title: string): Promise<SessionMeta>;
  setSessionProject(
    sessionId: string,
    options: { project_id?: string | null; project_name?: string | null },
  ): Promise<boolean>;
  updateProject(projectId: string, patch: ProjectPatch): Promise<Project>;
};
