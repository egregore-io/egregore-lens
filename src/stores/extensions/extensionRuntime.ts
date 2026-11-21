import { useMemo } from "react";
import { getLensRuntime, useLensRuntimeOptional, type LensRuntimeContract } from "@/runtime";

type AgentsRuntime = LensRuntimeContract["agents"];
type ChatRuntime = LensRuntimeContract["chat"];
type EventsRuntime = LensRuntimeContract["events"];
type ProfilesRuntime = LensRuntimeContract["profiles"];
type ProjectsRuntime = LensRuntimeContract["projects"];
type ActionItemsRuntime = LensRuntimeContract["actionItems"];
type WorkspaceRuntime = LensRuntimeContract["workspace"];
type SessionsRuntime = LensRuntimeContract["sessions"];

export const getActiveProfile: ProfilesRuntime["getActive"] = (...args) =>
  getLensRuntime().profiles.getActive(...args);
export const getMessages: ChatRuntime["getMessages"] = (...args) =>
  getLensRuntime().chat.getMessages(...args);
export const listProjects: ProjectsRuntime["list"] = (...args) =>
  getLensRuntime().projects.list(...args);

/** Reads the projects list from one runtime instance (see useProjectsListReader). */
export type ProjectsListReader = ProjectsRuntime["list"];

/**
 * A projects list reader bound to the runtime this hook resolved when it
 * rendered (the nearest LensRuntimeProvider's), or null when there is none.
 * Unlike `listProjects`, calling it never re-resolves the global runtime, so
 * another runtime installed later, or a sibling provider's, cannot answer it.
 * Its identity is stable while that runtime's projects binding is, so a
 * consumer can key its reads on it.
 */
export function useProjectsListReader(): ProjectsListReader | null {
  const projects = useLensRuntimeOptional()?.projects ?? null;
  return useMemo(() => (projects ? (...args) => projects.list(...args) : null), [projects]);
}
export const getProject: ProjectsRuntime["get"] = (...args) =>
  getLensRuntime().projects.get(...args);
export const ensureProjectConciergeSession: ProjectsRuntime["ensureConciergeSession"] = (...args) =>
  getLensRuntime().projects.ensureConciergeSession(...args);
export const updateProject: ProjectsRuntime["update"] = (...args) =>
  getLensRuntime().projects.update(...args);
export const listProjectDocs: ProjectsRuntime["listDocs"] = (...args) =>
  getLensRuntime().projects.listDocs(...args);
export const readProjectDoc: ProjectsRuntime["readDoc"] = (...args) =>
  getLensRuntime().projects.readDoc(...args);
export const writeProjectDoc: ProjectsRuntime["writeDoc"] = (...args) =>
  getLensRuntime().projects.writeDoc(...args);
export const promoteProjectDoc: ProjectsRuntime["promoteDoc"] = (...args) =>
  getLensRuntime().projects.promoteDoc(...args);
export const indexProjectDocs: ProjectsRuntime["indexDocs"] = (...args) =>
  getLensRuntime().projects.indexDocs(...args);
export const readProjectDashboardLayout: ProjectsRuntime["readDashboardLayout"] = (...args) =>
  getLensRuntime().projects.readDashboardLayout(...args);
export const writeProjectDashboardLayout: ProjectsRuntime["writeDashboardLayout"] = (...args) =>
  getLensRuntime().projects.writeDashboardLayout(...args);
export const openProjectWorkspaceFolder: ProjectsRuntime["openWorkspaceFolder"] = (...args) =>
  getLensRuntime().projects.openWorkspaceFolder(...args);
export const projectGitChanges: ProjectsRuntime["gitChanges"] = (...args) =>
  getLensRuntime().projects.gitChanges(...args);
export const projectStatusDigest: ProjectsRuntime["statusDigest"] = (...args) =>
  getLensRuntime().projects.statusDigest(...args);
export const getProjectPlanComments: ProjectsRuntime["getComments"] = (...args) =>
  getLensRuntime().projects.getComments(...args);
export const addProjectPlanComment: ProjectsRuntime["addComment"] = (...args) =>
  getLensRuntime().projects.addComment(...args);
export const replyProjectPlanComment: ProjectsRuntime["replyComment"] = (...args) =>
  getLensRuntime().projects.replyComment(...args);
export const resolveProjectPlanComment: ProjectsRuntime["resolveComment"] = (...args) =>
  getLensRuntime().projects.resolveComment(...args);
export const listActionItems: ActionItemsRuntime["list"] = (...args) =>
  getLensRuntime().actionItems.list(...args);
export const createActionItem: ActionItemsRuntime["create"] = (...args) =>
  getLensRuntime().actionItems.create(...args);
export const updateActionItem: ActionItemsRuntime["update"] = (...args) =>
  getLensRuntime().actionItems.update(...args);
export const deleteActionItem: ActionItemsRuntime["delete"] = (...args) =>
  getLensRuntime().actionItems.delete(...args);
export const readWorkspaceFile: WorkspaceRuntime["readFile"] = (...args) =>
  getLensRuntime().workspace.readFile(...args);
export const readWorkspaceTree: WorkspaceRuntime["readTree"] = (...args) =>
  getLensRuntime().workspace.readTree(...args);
export const onTurnComplete: EventsRuntime["onTurnComplete"] = (...args) =>
  getLensRuntime().events.onTurnComplete(...args);
export const saveAgent: AgentsRuntime["save"] = (...args) =>
  getLensRuntime().agents.save(...args);
export const saveProfileBundle: ProfilesRuntime["saveBundle"] = (...args) =>
  getLensRuntime().profiles.saveBundle(...args);
export const sendMessage: ChatRuntime["sendMessage"] = (...args) =>
  getLensRuntime().chat.sendMessage(...args);
export const newSession: SessionsRuntime["create"] = (...args) =>
  getLensRuntime().sessions.create(...args);
export function supportsAgentExecution(): boolean {
  return getLensRuntime().capabilities.supportsAgentExecution;
}

export type { RestoredMessage, TurnCompletePayload } from "@/runtime/types/chat";
export type { WorkspaceTreeResult } from "@/runtime/types/workspace";
export type {
  PersistedActionItem,
  ProjectDoc,
  ProjectDocIndexResult,
  ProjectDocsListResult,
  ProjectDocSummary,
  ProjectDashboardLayoutResult,
  ProjectDetail,
  ProjectResource,
  ProjectGitChange,
  ProjectGitChangesResult,
  ProjectStatusDigestResult,
  ProjectMeta,
  ProjectPlanComment,
  ProjectPlanCommentAuthor,
  ProjectPlanCommentReply,
  ProjectPlanCommentsResult,
} from "@/runtime/types/projects";
