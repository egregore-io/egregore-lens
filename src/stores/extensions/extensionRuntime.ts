import { useMemo } from "react";
import { LENS_PROJECTS_REFRESH_EVENT } from "@/lib/protocol";
import { getLensRuntime, lensRuntimeVisit, useLensRuntimeOptional, type LensRuntimeContract } from "@/runtime";
import type {
  ActionDecisionAnswerInput,
  ActionDecisionWriteResult,
  ActionDecisionsListResult,
} from "@/runtime/types/projects";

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
/** Where projects are read from now. Its identity is the key of the shared read cache. */
export const currentProjects = (): ProjectsRuntime => getLensRuntime().projects;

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
/** One first page of OPEN decisions (C43) for a scope, from one runtime instance. */
export type OpenDecisionsReader = (
  scope: Readonly<{ projectId: string | null }>,
  limit: number,
  cursor?: string,
) => Promise<ActionDecisionsListResult>;

/**
 * The Needs you panel's read door (C35 "Decisions source"): bound to the
 * runtime this hook resolved, like useProjectsListReader, and never
 * re-resolved, so another runtime cannot answer it. Null with no runtime or
 * no decisions binding. Its identity is stable per binding. It sends
 * `{project_id?, state: "open", limit}` plus a cursor when paging that same scope.
 */
export function useOpenDecisionsReader(): OpenDecisionsReader | null {
  const actionItems = useLensRuntimeOptional()?.actionItems ?? null;
  return useMemo(() => {
    if (!actionItems || typeof actionItems.listDecisions !== "function") return null;
    return (scope, limit, cursor) => actionItems.listDecisions({
      state: "open", limit,
      ...(scope.projectId === null ? {} : { project_id: scope.projectId }),
      ...(cursor ? { cursor } : {}),
    });
  }, [actionItems]);
}
/**
 * The Decisions tab's write door (C43 answer and reopen) and its read of
 * DECIDED decisions, bound like {@link useOpenDecisionsReader} to the runtime
 * this hook resolved and never re-resolved. Every write carries the decision
 * id and the revision the user was looking at; the store commits only at that
 * revision, in its own transaction, and otherwise answers `conflict`.
 */
export type DecisionWriter = Readonly<{
  answer(id: string, expectedRevision: number, answer: ActionDecisionAnswerInput): Promise<ActionDecisionWriteResult>;
  reopen(id: string, expectedRevision: number): Promise<ActionDecisionWriteResult>;
  /** Take an open decision off the board (C43 withdraw); reopen puts it back. */
  withdraw(id: string, expectedRevision: number): Promise<ActionDecisionWriteResult>;
  listDecided(scope: Readonly<{ projectId: string | null }>, limit: number): Promise<ActionDecisionsListResult>;
}>;

export function useDecisionWriter(): DecisionWriter | null {
  const actionItems = useLensRuntimeOptional()?.actionItems ?? null;
  return useMemo(() => {
    if (
      !actionItems ||
      typeof actionItems.answerDecision !== "function" ||
      typeof actionItems.reopenDecision !== "function" ||
      typeof actionItems.withdrawDecision !== "function" ||
      typeof actionItems.listDecisions !== "function"
    ) {
      return null;
    }
    return Object.freeze({
      answer: (id: string, expectedRevision: number, answer: ActionDecisionAnswerInput) =>
        actionItems.answerDecision(id, expectedRevision, answer),
      reopen: (id: string, expectedRevision: number) => actionItems.reopenDecision(id, expectedRevision),
      withdraw: (id: string, expectedRevision: number) => actionItems.withdrawDecision(id, expectedRevision),
      listDecided: (scope: Readonly<{ projectId: string | null }>, limit: number) =>
        actionItems.listDecisions(
          scope.projectId === null
            ? { state: "decided", limit }
            : { project_id: scope.projectId, state: "decided", limit },
        ),
    });
  }, [actionItems]);
}
export const getProject: ProjectsRuntime["get"] = (...args) =>
  getLensRuntime().projects.get(...args);
export const ensureProjectConciergeSession: ProjectsRuntime["ensureConciergeSession"] = (...args) =>
  getLensRuntime().projects.ensureConciergeSession(...args);
export const updateProject: ProjectsRuntime["update"] = (...args) =>
  getLensRuntime().projects.update(...args);
export const saveProjectAsset: NonNullable<ProjectsRuntime["saveAsset"]> = (...args) => {
  const fn = getLensRuntime().projects.saveAsset;
  if (!fn) return Promise.reject(new Error("Project image uploads are unavailable in this runtime."));
  return fn(...args);
};
export const readProjectAsset: NonNullable<ProjectsRuntime["readAsset"]> = (...args) => {
  const fn = getLensRuntime().projects.readAsset;
  return fn ? fn(...args) : Promise.resolve(null);
};
export const clearProjectAsset: NonNullable<ProjectsRuntime["clearAsset"]> = (...args) => {
  const fn = getLensRuntime().projects.clearAsset;
  if (!fn) return Promise.reject(new Error("Project image clearing is unavailable in this runtime."));
  return fn(...args);
};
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
// Iteration 6 Nerve Center pages.
export const searchProjectDocs: ProjectsRuntime["searchDocs"] = (...args) =>
  getLensRuntime().projects.searchDocs(...args);
export const readProjectSections: ProjectsRuntime["readSections"] = (...args) =>
  getLensRuntime().projects.readSections(...args);
export const addProjectSection: ProjectsRuntime["addSection"] = (...args) =>
  getLensRuntime().projects.addSection(...args);
export const updateProjectSection: ProjectsRuntime["updateSection"] = (...args) =>
  getLensRuntime().projects.updateSection(...args);
export const listProjectPageTemplates: ProjectsRuntime["listPageTemplates"] = (...args) =>
  getLensRuntime().projects.listPageTemplates(...args);
export const createProjectPage: ProjectsRuntime["createPage"] = (...args) =>
  getLensRuntime().projects.createPage(...args);
export const listProjectPageReads: ProjectsRuntime["listPageReads"] = (...args) =>
  getLensRuntime().projects.listPageReads(...args);
export const readProjectKnowledge: ProjectsRuntime["readProjectKnowledge"] = (...args) =>
  getLensRuntime().projects.readProjectKnowledge(...args);
export const reviewProjectKnowledge: ProjectsRuntime["reviewProjectKnowledge"] = (...args) =>
  getLensRuntime().projects.reviewProjectKnowledge(...args);
export const readProjectPageCoverage: ProjectsRuntime["readPageCoverage"] = (...args) =>
  getLensRuntime().projects.readPageCoverage(...args);
export const readProjectPageReview: ProjectsRuntime["readPageReview"] = (...args) =>
  getLensRuntime().projects.readPageReview(...args);
export const approveProjectPage: ProjectsRuntime["approvePage"] = (...args) =>
  getLensRuntime().projects.approvePage(...args);
export const markProjectPageRead: ProjectsRuntime["markPageRead"] = (...args) =>
  getLensRuntime().projects.markPageRead(...args);
/** Resolve only the requested project's records and their events on the same runtime.
 * Missing/partial history must not be replaced with a current ruling. */
export function usePageRulingsReader() {
  const items = useLensRuntimeOptional()?.actionItems;
  return useMemo(() => !items ? null : async (projectId: string, refs: Set<string>, asOf: number) => {
    const result = new Map<string, string>();
    let cursor: string | undefined;
    for (let i = 0; i < 20 && result.size < refs.size; i++) {
      const page = await items.listDecisions({project_id: projectId, limit: 100, cursor});
      for (const decision of page.decisions) {
        if (decision.project_id !== projectId || !refs.has(decision.ref) || decision.created_at > asOf) continue;
        const history = await items.listDecisionEvents(decision.id, {limit:100});
        if (history.decision_id !== decision.id || history.has_more || history.total !== history.events.length ||
            history.events.some((event, n) => event.number !== n+1 || event.decision_id !== decision.id)) continue;
        const event = history.events.filter(row => row.created_at <= asOf).at(-1);
        if (!event && decision.origin !== "import") result.set(decision.ref, "Open");
        else if (event) {
          const answer = event.action === "reopen" ? "Open" : event.action === "withdraw" ? "Withdrawn"
            : event.option_label || event.text;
          if (answer) result.set(decision.ref, answer);
        }
      }
      if (!page.has_more || !page.next_cursor) break;
      cursor = page.next_cursor;
    }
    return result;
  }, [items]);
}
export const resolveProjectCommits: ProjectsRuntime["resolveCommits"] = (...args) =>
  getLensRuntime().projects.resolveCommits(...args);
export const readProjectCommit: ProjectsRuntime["readCommit"] = (...args) =>
  getLensRuntime().projects.readCommit(...args);
export const readProjectPageHistory: ProjectsRuntime["pageHistory"] = (...args) =>
  getLensRuntime().projects.pageHistory(...args);
export const readProjectPageDiff: ProjectsRuntime["pageDiff"] = (...args) =>
  getLensRuntime().projects.pageDiff(...args);
export const readProjectStatistics: ProjectsRuntime["statistics"] = (...args) =>
  getLensRuntime().projects.statistics(...args);
export const readProjectPageInventory: ProjectsRuntime["pageInventory"] = (...args) =>
  getLensRuntime().projects.pageInventory(...args);
export const enrollProjectPages: ProjectsRuntime["enrollPages"] = (...args) =>
  getLensRuntime().projects.enrollPages(...args);
export const readProjectPageState: NonNullable<ProjectsRuntime["pageState"]> = (...args) => {
  const fn = getLensRuntime().projects.pageState;
  if (!fn) return Promise.reject(new Error("Page history state is not available in this runtime."));
  return fn(...args);
};
export const readProjectGitStatus: NonNullable<ProjectsRuntime["gitStatus"]> = (...args) => {
  const fn = getLensRuntime().projects.gitStatus;
  if (!fn) return Promise.reject(new Error("Project history status is not available in this runtime."));
  return fn(...args);
};
export const capturePendingProjectPages: NonNullable<ProjectsRuntime["capturePendingPages"]> = (...args) => {
  const fn = getLensRuntime().projects.capturePendingPages;
  if (!fn) return Promise.reject(new Error("Retrying pending page history is not available in this runtime."));
  return fn(...args);
};
export const finishPartialProjectPage: NonNullable<ProjectsRuntime["finishPartialPage"]> = (...args) => {
  const fn = getLensRuntime().projects.finishPartialPage;
  if (!fn) return Promise.reject(new Error("Finishing incomplete page history is not available in this runtime."));
  return fn(...args);
};
export const reviewProjectPageTemplate: ProjectsRuntime["reviewTemplate"] = (...args) =>
  getLensRuntime().projects.reviewTemplate(...args);
export const readProjectDecisionBacklinks: ProjectsRuntime["decisionBacklinks"] = (...args) =>
  getLensRuntime().projects.decisionBacklinks(...args);
export const readProjectDashboardLayout: ProjectsRuntime["readDashboardLayout"] = (...args) =>
  getLensRuntime().projects.readDashboardLayout(...args);
export const writeProjectDashboardLayout: ProjectsRuntime["writeDashboardLayout"] = (...args) =>
  getLensRuntime().projects.writeDashboardLayout(...args);
export const readTeamRulesFile = () => {
  const fn = getLensRuntime().projects.readTeamRulesFile;
  if (!fn) {
    return Promise.reject(new Error("Global team rules file is not available in this runtime."));
  }
  return fn();
};
export const saveTeamRulesFile = (body: string, base_sha256?: string | null) => {
  const fn = getLensRuntime().projects.saveTeamRulesFile;
  if (!fn) {
    return Promise.reject(new Error("Global team rules file is not available in this runtime."));
  }
  return fn(body, base_sha256);
};
export const readTeamBriefFile = () => {
  const fn = getLensRuntime().projects.readTeamBriefFile;
  if (!fn) {
    return Promise.reject(new Error("Global team brief file is not available in this runtime."));
  }
  return fn();
};
export const saveTeamBriefFile = (body: string, base_sha256?: string | null) => {
  const fn = getLensRuntime().projects.saveTeamBriefFile;
  if (!fn) {
    return Promise.reject(new Error("Global team brief file is not available in this runtime."));
  }
  return fn(body, base_sha256);
};
export const readProjectRolePolicy = (projectId: string) => {
  const fn = getLensRuntime().projects.readRolePolicy;
  return fn ? fn(projectId) : Promise.resolve(null);
};
export const saveProjectRolePolicy = (
  projectId: string,
  policy: Parameters<NonNullable<ProjectsRuntime["saveRolePolicy"]>>[1],
  options?: { patch?: boolean },
) => {
  const fn = getLensRuntime().projects.saveRolePolicy;
  if (!fn) {
    return Promise.reject(new Error("Project role policy saving is not available in this runtime."));
  }
  return fn(projectId, policy, options);
};
export const readTeamRoles = (projectId: string) => {
  const fn = getLensRuntime().projects.readTeamRoles;
  return fn ? fn(projectId) : Promise.resolve(null);
};
export const saveTeamRoles = (
  input: Parameters<NonNullable<ProjectsRuntime["saveTeamRoles"]>>[0],
) => {
  const fn = getLensRuntime().projects.saveTeamRoles;
  if (!fn) {
    return Promise.reject(new Error("Project team roles saving is not available in this runtime."));
  }
  return fn(input);
};
export const resetTeamRoleToLibrary = (
  projectId: string,
  roleId: string,
  expectedRevision?: number | null,
) => {
  const fn = getLensRuntime().projects.resetTeamRoleToLibrary;
  if (!fn) {
    return Promise.reject(new Error("Resetting a role to the library is not available in this runtime."));
  }
  return fn(projectId, roleId, expectedRevision);
};
export const takeOutTeamRole = (
  projectId: string,
  roleId: string,
  expectedRevision?: number | null,
) => {
  const fn = getLensRuntime().projects.takeOutTeamRole;
  if (!fn) {
    return Promise.reject(new Error("Taking out a role is not available in this runtime."));
  }
  return fn(projectId, roleId, expectedRevision);
};
export const putBackTeamRole = (
  projectId: string,
  roleId: string,
  expectedRevision?: number | null,
) => {
  const fn = getLensRuntime().projects.putBackTeamRole;
  if (!fn) {
    return Promise.reject(new Error("Putting back a role is not available in this runtime."));
  }
  return fn(projectId, roleId, expectedRevision);
};
export const listJiraProjectLinks = (input: { includeDefault?: boolean } = {}) => {
  const fn = getLensRuntime().actionItems.jiraProjectLinks;
  return fn ? fn(input) : Promise.resolve(null);
};
export const readProjectSkillFile: ProjectsRuntime["readSkillFile"] = (...args) =>
  getLensRuntime().projects.readSkillFile(...args);
export const readProjectSkillFileVersion: ProjectsRuntime["readSkillFileVersion"] = (...args) =>
  getLensRuntime().projects.readSkillFileVersion(...args);
export const saveProjectSkillFile: ProjectsRuntime["saveSkillFile"] = (...args) =>
  getLensRuntime().projects.saveSkillFile(...args);
export const openProjectWorkspaceFolder: ProjectsRuntime["openWorkspaceFolder"] = (...args) =>
  getLensRuntime().projects.openWorkspaceFolder(...args);
export const projectGitChanges: ProjectsRuntime["gitChanges"] = (...args) =>
  getLensRuntime().projects.gitChanges(...args);
export const projectStatusDigest: ProjectsRuntime["statusDigest"] = (...args) =>
  getLensRuntime().projects.statusDigest(...args);
export const listProjectActivity = (
  input: Parameters<NonNullable<ProjectsRuntime["listActivity"]>>[0],
) => {
  const fn = getLensRuntime().projects.listActivity;
  if (!fn) {
    return Promise.resolve({
      items: [],
      has_more: false,
      next_cursor: null,
      actors: [],
      kinds: [],
    });
  }
  return fn(input);
};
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
/** The action-items door of the runtime installed now (the owner a board write goes to). */
export const currentActionItemsDoor = (): ActionItemsRuntime => getLensRuntime().actionItems;
/** The current runtime installation (a new visit on every install, the same runtime again included). */
export const currentActionItemsVisit = (): number => lensRuntimeVisit();
export const createActionItem: ActionItemsRuntime["create"] = (...args) =>
  getLensRuntime().actionItems.create(...args);
export const updateActionItem: ActionItemsRuntime["update"] = (...args) =>
  getLensRuntime().actionItems.update(...args);
export const deleteActionItem: ActionItemsRuntime["delete"] = (...args) =>
  getLensRuntime().actionItems.delete(...args);
export const checkActionItemDuplicates = (
  input: Parameters<NonNullable<ActionItemsRuntime["checkDuplicates"]>>[0],
) => {
  const fn = getLensRuntime().actionItems.checkDuplicates;
  if (!fn) {
    return Promise.resolve({
      mode: "lexical_fallback" as const,
      model_id: "",
      verdict: "clear" as const,
      blocked: false,
      strong_threshold: 0.78,
      medium_threshold: 0.6,
      matches: [],
    });
  }
  return fn(input);
};
export const archiveActionItem = (
  input: Parameters<NonNullable<ActionItemsRuntime["archive"]>>[0],
) => {
  const fn = getLensRuntime().actionItems.archive;
  if (!fn) return Promise.reject(new Error("Archiving is not available in this window."));
  return fn(input);
};
export const restoreActionItem = (
  input: Parameters<NonNullable<ActionItemsRuntime["restore"]>>[0],
) => {
  const fn = getLensRuntime().actionItems.restore;
  if (!fn) return Promise.reject(new Error("Restoring archived tickets is not available in this window."));
  return fn(input);
};
export const listArchivedActionItems = (
  input?: Parameters<NonNullable<ActionItemsRuntime["listArchived"]>>[0],
) => {
  const fn = getLensRuntime().actionItems.listArchived;
  if (!fn) return Promise.resolve({ items: [], headSeq: 0 });
  return fn(input ?? {});
};
export const runActionDedupeSweep = (
  input?: Parameters<NonNullable<ActionItemsRuntime["runDedupeSweep"]>>[0],
) => {
  const fn = getLensRuntime().actionItems.runDedupeSweep;
  if (!fn) return Promise.reject(new Error("Duplicate sweep is not available in this window."));
  return fn(input ?? {});
};
export const getActionDedupeSweepSchedule = () => {
  const fn = getLensRuntime().actionItems.getDedupeSweepSchedule;
  if (!fn) {
    return Promise.resolve({
      paused: true,
      interval_secs: 7 * 24 * 3600,
      max_open: 5,
      last_run_at_ms: null,
      next_run_at_ms: null,
      updated_by: "default",
      updated_at_ms: null,
    });
  }
  return fn();
};
export const setActionDedupeSweepSchedule = (
  input: Parameters<NonNullable<ActionItemsRuntime["setDedupeSweepSchedule"]>>[0],
) => {
  const fn = getLensRuntime().actionItems.setDedupeSweepSchedule;
  if (!fn) return Promise.reject(new Error("Duplicate sweep schedule is not available in this window."));
  return fn(input);
};
export const listActionItemAssociations: ActionItemsRuntime["listAssociations"] = (...args) =>
  getLensRuntime().actionItems.listAssociations(...args);
export const addActionItemDocument: ActionItemsRuntime["addDocument"] = (...args) =>
  getLensRuntime().actionItems.addDocument(...args);
export const removeActionItemDocument: ActionItemsRuntime["removeDocument"] = (...args) =>
  getLensRuntime().actionItems.removeDocument(...args);
export const readActionItemDocumentImage: ActionItemsRuntime["readDocumentImage"] = (...args) =>
  getLensRuntime().actionItems.readDocumentImage(...args);
export const addActionItemLink: ActionItemsRuntime["addLink"] = (...args) =>
  getLensRuntime().actionItems.addLink(...args);
export const updateActionItemLink: ActionItemsRuntime["updateLink"] = (...args) =>
  getLensRuntime().actionItems.updateLink(...args);
export const removeActionItemLink: ActionItemsRuntime["removeLink"] = (...args) =>
  getLensRuntime().actionItems.removeLink(...args);
export const listActionItemUpdates = (itemId: string) => {
  const fn = getLensRuntime().actionItems.listUpdates;
  if (!fn) return Promise.resolve({ updates: [] });
  return fn(itemId);
};
export const addActionItemUpdate = (input: Parameters<NonNullable<ActionItemsRuntime["addUpdate"]>>[0]) => {
  const fn = getLensRuntime().actionItems.addUpdate;
  if (!fn) return Promise.reject(new Error("Action item updates are not available in this window."));
  return fn(input);
};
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

/**
 * Intentional local window invalidation for operator-initiated Projects Home
 * refresh (C-125/C-131).
 *
 * Unlike a backend mutation or ad-hoc sibling-surface event bus, clicking
 * Refresh in Projects Home asks every mounted projects/sessions reader in the
 * current window to evict local read caches and re-query the runtime. Owning
 * the dispatch at the extension-runtime seam keeps raw browser events out of
 * extension render surfaces while preserving the canonical invalidation signals
 * (`LENS_PROJECTS_REFRESH_EVENT` and `"lens:sessions-refresh"`).
 */
export function requestProjectsHomeRefresh(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(LENS_PROJECTS_REFRESH_EVENT));
  window.dispatchEvent(new CustomEvent("lens:sessions-refresh"));
}

export type { RestoredMessage, TurnCompletePayload } from "@/runtime/types/chat";
export type { WorkspaceTreeResult } from "@/runtime/types/workspace";
export type {
  ActionItemAssociationsResult,
  ActionItemDocument,
  ActionItemDocumentImageResult,
  ActionItemDocumentKind,
  ActionItemLink,
  ActionItemLinkKind,
  ActionItemAutoUpdateKind,
  ActionItemLatestUpdate,
  ActionItemManualUpdateKind,
  ActionItemUpdate,
  ActionItemUpdateAddInput,
  ActionItemUpdateKind,
  ActionItemUpdateSource,
  ActionItemUpdatesListResult,
  PersistedActionItem,
  ProjectActivityEntry,
  ProjectActivityListInput,
  ProjectActivityListResult,
  ProjectAssetData,
  ProjectAssetSlot,
  ProjectDoc,
  ProjectDocIndexResult,
  ProjectDocsListResult,
  ProjectDocSummary,
  ProjectDashboardLayoutResult,
  SaveProjectAssetResult,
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
