import { egregoreChatEnabled } from "@/lib/buildFeatures";
import { useProjectsDashboardPlace } from "@/ui/extensions/projects-dashboard/projectsDashboardNavigation";
import type { DashboardPlace } from "@/ui/extensions/projects-dashboard/projectsDashboardSubView";
import type { ProjectWikiKind } from "@/ui/extensions/project-wiki/projectWikiModel";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import {
  Activity,
  BookOpen,
  Bot,
  ChevronsUpDown,
  Compass,
  Folder,
  GitBranch,
  Home,
  Library,
  Link2,
  MessageSquarePlus,
  Plus,
  Search,
  SquarePlus,
  X,
} from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  IconButton,
  ScrollArea,
} from "@/ui/design/primitives";
import type { ProjectMeta, SessionMeta } from "@/ports";
import {
  projectAccentStyle,
  projectIconForValue,
  type SessionView,
} from "../projectRailData";
import type {
  SessionGroup as ProviderSessionGroup,
  SessionTreeNode,
} from "../projectRailUtils";
import { buildSessionTree, formatRelative } from "../projectRailUtils";
import type { ActiveProjectRailScope } from "./projectRailScope";
import { ProjectHomeIndex } from "./ProjectHomeIndex";
import { ProjectPages } from "./ProjectPages";
import { openMockupInPane } from "@/ui/workbench/routing/openMockup";
import { useQuietLayout } from "@/lib/lensTheme";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import {
  LENS_SESSION_LINK_KIND,
  LENS_SESSION_LINK_SOURCE,
  useSessionProjectLinks,
} from "./projectLinkIndex";
import { ProjectLinkPickerHostContext, type ProjectLinkPickerHost } from "./projectLinkPickerHost";
import { useProjectNerveIndex } from "./projectNerveIndex";
import { ProjectGroup, SessionGroup } from "./projectGroups";
import {
  RunningCount,
  SectionHeader,
  SessionViewToggle,
} from "./sectionChrome";
import { SessionRow, SessionTreeList } from "./sessionTree";
import { useProjectProfileNavigation } from "../projectProfileNavigation";
import type { RailBandKind } from "@/ui/workbench/contracts";
import type { ProjectFleetLinkMember } from "@/ui/extensions/projects-dashboard/projectFleet";
import { useProjectLinkedFleetAndLinks } from "@/ui/extensions/projects-dashboard/useProjectLinkedFleet";
import { useProjectRailAgentsChannels } from "@/ui/extensions/projects-dashboard/ProjectRailAgentsChannels";
import { PresentationMarkView } from "@/ui/workbench/chrome/header/PresentationMark";
import { resolveJobRole, useJobRoles } from "@/stores/workbench/appChrome/jobRolesSettings";

type ProjectSessionGroup = {
  project: ProjectMeta;
  sessions: SessionMeta[];
};

export type ProjectsRailSectionBandKind = Extract<
  RailBandKind,
  "running-sessions" | "pinned-sessions" | "projects" | "sessions"
>;

export const PROJECTS_RAIL_SECTION_BANDS: readonly ProjectsRailSectionBandKind[] = [
  "running-sessions",
  "pinned-sessions",
  "projects",
  "sessions",
];

type ProjectsRailSectionsProps = {
  activeAncestorIds: Set<string>;
  /** Every session the bar knows (a project's linked sessions resolve here). */
  allSessions?: readonly SessionMeta[];
  /** The project whose dashboard the centre shows right now, if any. */
  activeDashboardProjectId?: string | null;
  /** The plugin the open window belongs to. */
  windowOwner?: string | null;
  homePaneId?: string | null;
  bands?: readonly ProjectsRailSectionBandKind[];
  deletingSessionIds: Set<string>;
  generatingNameIds: Set<string>;
  isPinned: (sessionId: string) => boolean;
  onAddProjectFolder: (project: ProjectMeta) => void;
  onAddSessionToProject: (session: SessionMeta) => void;
  onArchiveSession: (session: SessionMeta, archived: boolean) => void;
  onCreateProject: () => void;
  onDeleteSession: (session: SessionMeta) => void;
  onGenerateSessionName: (session: SessionMeta) => void;
  onMoveSessionToProject: (session: SessionMeta, project: ProjectMeta) => void;
  onOpenSession: (sessionId: string) => void;
  onOpenSessionSearch?: () => void;
  onOpenProjectDashboard: (projectId: string | null) => void;
  /** Opens one of a project's Control Center places (a tab, a Nerve Center page). */
  onOpenProjectPlace?: (projectId: string, place: DashboardPlace) => void;
  /** Opens the Files door (a Sources row). */
  onOpenFiles?: () => void;
  onRemoveSessionFromProject: (session: SessionMeta) => void;
  onRenameSession: (session: SessionMeta) => void;
  onStartNewChat: (project?: ProjectMeta | null) => void;
  onTogglePin: (sessionId: string) => void;
  pinnedOpen: boolean;
  pinnedSessions: SessionMeta[];
  projectRailScope: ActiveProjectRailScope | null;
  profileGroups: ProviderSessionGroup[];
  projectGroups: ProjectSessionGroup[];
  projectNameById: Map<string, string>;
  projects: ProjectMeta[];
  projectsError: string | null;
  projectsLoading?: boolean;
  projectsHomeActive: boolean;
  /** The Projects Center is what main shows. */
  projectsCenterOpen?: boolean;
  /** After a project was chosen for its page. */
  onProjectChosen?(): void;
  projectsOpen: boolean;
  runningOpen: boolean;
  runningSessions: SessionMeta[];
  sessionSectionSessions: SessionMeta[];
  sessionSectionSummary: string | null;
  sessionSourceById: ReadonlyMap<string, "N" | "E">;
  sessionTree: SessionTreeNode[];
  sessionsError: string | null;
  sessionsLoading: boolean;
  sessionsOpen: boolean;
  setPinnedOpen: (open: boolean) => void;
  setProjectsOpen: (open: boolean) => void;
  setRunningOpen: (open: boolean) => void;
  setSessionsOpen: (open: boolean) => void;
  setView: (view: SessionView) => void;
  shouldHighlightSession: (
    session: SessionMeta,
    section: "running" | "pinned" | "project" | "sessions",
  ) => boolean;
  view: SessionView;
};

const NO_SESSIONS: readonly SessionMeta[] = [];
const noPlace = () => {};
const noFiles = () => {};

export function ProjectsRailSections({
  activeAncestorIds,
  allSessions = NO_SESSIONS,
  activeDashboardProjectId = null,
  windowOwner = null,
  homePaneId = null,
  bands = PROJECTS_RAIL_SECTION_BANDS,
  deletingSessionIds,
  generatingNameIds,
  isPinned,
  onAddProjectFolder,
  onAddSessionToProject,
  onArchiveSession,
  onCreateProject,
  onDeleteSession,
  onGenerateSessionName,
  onMoveSessionToProject,
  onOpenSession,
  onOpenSessionSearch,
  onOpenProjectDashboard,
  onOpenProjectPlace = noPlace,
  onOpenFiles = noFiles,
  onRemoveSessionFromProject,
  onRenameSession,
  onStartNewChat,
  onTogglePin,
  pinnedOpen: _pinnedOpen,
  pinnedSessions,
  projectRailScope,
  profileGroups,
  projectGroups,
  projectNameById,
  projects,
  projectsError,
  projectsLoading = false,
  projectsHomeActive,
  projectsCenterOpen,
  onProjectChosen,
  projectsOpen,
  runningOpen: _runningOpen,
  runningSessions,
  sessionSectionSessions,
  sessionSectionSummary,
  sessionSourceById,
  sessionTree,
  sessionsError,
  sessionsLoading,
  sessionsOpen,
  setPinnedOpen: _setPinnedOpen,
  setProjectsOpen,
  setRunningOpen: _setRunningOpen,
  setSessionsOpen,
  setView,
  shouldHighlightSession,
  view,
}: ProjectsRailSectionsProps) {
  const bandSet = new Set(bands);
  const rowFocus = useProjectRowFocusHandoff(
    projectRailScope?.project.id ?? null,
    onOpenProjectDashboard,
  );

  if (projectRailScope) {
    return (
      <ProjectScopedRail
        activeAncestorIds={activeAncestorIds}
        allSessions={Array.isArray(allSessions) ? allSessions : NO_SESSIONS}
        onOpenFiles={onOpenFiles}
        onOpenProjectPlace={onOpenProjectPlace}
        dashboardActive={activeDashboardProjectId === projectRailScope.project.id}
        windowOwner={windowOwner}
        deletingSessionIds={deletingSessionIds}
        generatingNameIds={generatingNameIds}
        isPinned={isPinned}
        onAddProjectFolder={onAddProjectFolder}
        onAddSessionToProject={onAddSessionToProject}
        onArchiveSession={onArchiveSession}
        onDeleteSession={onDeleteSession}
        onGenerateSessionName={onGenerateSessionName}
        onMoveSessionToProject={onMoveSessionToProject}
        onNewChatInProject={onStartNewChat}
        onOpenProjectDashboard={rowFocus.openFromRow}
        projectButtonRef={rowFocus.projectButtonRef}
        onOpenSession={onOpenSession}
        onRemoveSessionFromProject={onRemoveSessionFromProject}
        onRenameSession={onRenameSession}
        onTogglePin={onTogglePin}
        projectNameById={projectNameById}
        projectOptions={projects}
        projects={projects}
        scope={projectRailScope}
        shouldHighlightSession={shouldHighlightSession}
        sessionSourceById={sessionSourceById}
      />
    );
  }

  if (projectsHomeActive) {
    return <ProjectHomeIndex homePaneId={homePaneId} open={projectsCenterOpen} onChosen={onProjectChosen} groups={projectGroups} error={projectsError} loading={projectsLoading} onCreateProject={onCreateProject}
      onOpenProjectDashboard={rowFocus.openFromRow} />;
  }

  // merged default rail (B-051..B-062): one collapsible "Agent sessions"
  // band folded by default, carrying total count + "N live" hint, quick New
  // session (+), Search sessions, View toggle, and full session tree/groups
  // (running + pinned + recent/by-provider) when expanded.
  const totalSessionsCount =
    runningSessions.length +
    sessionSectionSessions.filter(
      (s) => !runningSessions.some((r) => r.id === s.id),
    ).length;

  return (
    <div className="lens-rail-sections lens-rl-sessions-wrap">
      {bandSet.has("projects") && (
        <div
          data-rail-band="projects"
          data-open={projectsOpen ? "true" : "false"}
        >
          <SectionHeader
            label="Projects"
            open={projectsOpen}
            onToggle={() => setProjectsOpen(!projectsOpen)}
            right={
              <IconButton
                variant="ghost"
                size="icon-xs"
                title="Create project"
                aria-label="Create project"
                onClick={onCreateProject}
                className="lens-rail-add-project lens-rail-muted"
              >
                <SquarePlus className="lens-rail-icon-sm" />
              </IconButton>
            }
          />
          {projectsOpen && (
            <div className="lens-rail-section-body u-stack">
              {projectsError && projectGroups.length === 0 ? (
                <div className="lens-rail-meta lens-rail-error">
                  {projectsError}
                </div>
              ) : (
                <>
                  {projectsError && (
                    <div className="lens-rail-meta lens-rail-error lens-rail-error-inline">
                      {projectsError}
                    </div>
                  )}
                  {projectGroups.length === 0 ? (
                    <div className="lens-rail-meta lens-rail-note lens-rail-muted">
                      {projectsLoading ? "Loading projects…" : "No projects yet."}
                    </div>
                  ) : (
                    projectGroups.map(({ project, sessions }) => (
                      <ProjectGroup
                        key={project.id}
                        project={project}
                        sessions={sessions}
                        projectNameById={projectNameById}
                        isPinned={isPinned}
                        onTogglePin={onTogglePin}
                        onRenameSession={onRenameSession}
                        projectOptions={projects}
                        shouldHighlightSession={(session) =>
                          shouldHighlightSession(session, "project")
                        }
                        onAddSessionToProject={onAddSessionToProject}
                        onMoveSessionToProject={onMoveSessionToProject}
                        onRemoveSessionFromProject={onRemoveSessionFromProject}
                        onGenerateSessionName={onGenerateSessionName}
                        onAddProjectFolder={onAddProjectFolder}
                        onNewChatInProject={onStartNewChat}
                        generatingNameIds={generatingNameIds}
                        onArchiveSession={(session) =>
                          onArchiveSession(session, true)
                        }
                        onDeleteSession={onDeleteSession}
                        deletingSessionIds={deletingSessionIds}
                        activeAncestorIds={activeAncestorIds}
                        onOpenProjectDashboard={rowFocus.openFromRow}
                        onOpenSession={onOpenSession}
                      />
                    ))
                  )}
                </>
              )}
            </div>
          )}
        </div>
      )}
      {egregoreChatEnabled && bandSet.has("sessions") && (
        <div
          data-rail-band="sessions"
          data-open={sessionsOpen ? "true" : "false"}
        >
          <SectionHeader
            label="Agent sessions"
            count={
              sessionsLoading
                ? "loading"
                : sessionSectionSummary ?? totalSessionsCount
            }
            open={sessionsOpen}
            onToggle={() => setSessionsOpen(!sessionsOpen)}
            right={
              <div className="lens-rail-section-tools u-row">
                {runningSessions.length > 0 ? (
                  <span className="lens-rl-sess-live">
                    {runningSessions.length} live
                  </span>
                ) : null}
                <IconButton
                  variant="ghost"
                  size="icon-xs"
                  title="New agent session"
                  aria-label="New agent session"
                  onClick={() => onStartNewChat(null)}
                  className="lens-rail-muted"
                >
                  <Plus className="lens-rail-icon-xs" />
                </IconButton>
                {onOpenSessionSearch ? (
                  <IconButton
                    variant="ghost"
                    size="icon-xs"
                    title="Search sessions"
                    aria-label="Search sessions"
                    onClick={onOpenSessionSearch}
                    className="lens-rail-muted"
                  >
                    <Search className="lens-rail-icon-xs" />
                  </IconButton>
                ) : null}
                {sessionsOpen ? (
                  <SessionViewToggle view={view} onChange={setView} />
                ) : null}
              </div>
            }
          />
          {sessionsOpen && (
            <div className="lens-rail-section-body u-stack">
              {runningSessions.length > 0 ? (
                <div
                  className="u-stack"
                  data-rail-band="running-sessions"
                >
                  {runningSessions.map((session) => (
                    <SessionRow
                      key={session.id}
                      session={session}
                      pinned={isPinned(session.id)}
                      running
                      highlightActive={shouldHighlightSession(
                        session,
                        "running",
                      )}
                      projectName={
                        session.project_id
                          ? projectNameById.get(session.project_id)
                          : undefined
                      }
                      onTogglePin={() => onTogglePin(session.id)}
                      onRename={() => onRenameSession(session)}
                      projectOptions={projects}
                      onAddToProject={() => onAddSessionToProject(session)}
                      onMoveToProject={(project) =>
                        onMoveSessionToProject(session, project)
                      }
                      onRemoveFromProject={
                        session.project_id
                          ? () => onRemoveSessionFromProject(session)
                          : undefined
                      }
                      onGenerateName={() => onGenerateSessionName(session)}
                      generatingName={generatingNameIds.has(session.id)}
                      onArchive={() => onArchiveSession(session, true)}
                      onDelete={() => onDeleteSession(session)}
                      deleting={deletingSessionIds.has(session.id)}
                      onOpen={() => onOpenSession(session.id)}
                    />
                  ))}
                </div>
              ) : null}
              {pinnedSessions.filter((s) => !s.is_running).length > 0 ? (
                <div
                  className="u-stack"
                  data-rail-band="pinned-sessions"
                >
                  {pinnedSessions
                    .filter((s) => !s.is_running)
                    .map((session) => (
                      <SessionRow
                        key={session.id}
                        session={session}
                        pinned
                        highlightActive={shouldHighlightSession(
                          session,
                          "pinned",
                        )}
                        projectName={
                          session.project_id
                            ? projectNameById.get(session.project_id)
                            : undefined
                        }
                        onTogglePin={() => onTogglePin(session.id)}
                        onRename={() => onRenameSession(session)}
                        projectOptions={projects}
                        onAddToProject={() => onAddSessionToProject(session)}
                        onMoveToProject={(project) =>
                          onMoveSessionToProject(session, project)
                        }
                        onRemoveFromProject={
                          session.project_id
                            ? () => onRemoveSessionFromProject(session)
                            : undefined
                        }
                        onGenerateName={() => onGenerateSessionName(session)}
                        generatingName={generatingNameIds.has(session.id)}
                        onArchive={() => onArchiveSession(session, true)}
                        onDelete={() => onDeleteSession(session)}
                        deleting={deletingSessionIds.has(session.id)}
                        onOpen={() => onOpenSession(session.id)}
                      />
                    ))}
                </div>
              ) : null}
              {sessionsError ? (
                <div className="lens-rail-meta lens-rail-error">
                  {sessionsError}
                </div>
              ) : sessionSectionSessions.length === 0 &&
                runningSessions.length === 0 ? (
                <div className="lens-rail-meta lens-rail-muted u-p-2">
                  {sessionsLoading ? "Loading sessions..." : "No sessions yet."}
                </div>
              ) : view === "recent" ? (
                <SessionTreeList
                  nodes={sessionTree}
                  isPinned={isPinned}
                  onTogglePin={onTogglePin}
                  onRenameSession={onRenameSession}
                  projectNameById={projectNameById}
                  projectOptions={projects}
                  shouldHighlightSession={(session) =>
                    shouldHighlightSession(session, "sessions")
                  }
                  onAddSessionToProject={onAddSessionToProject}
                  onMoveSessionToProject={onMoveSessionToProject}
                  onRemoveSessionFromProject={onRemoveSessionFromProject}
                  onGenerateSessionName={onGenerateSessionName}
                  generatingNameIds={generatingNameIds}
                  onArchiveSession={(session) =>
                    onArchiveSession(session, true)
                  }
                  onDeleteSession={onDeleteSession}
                  deletingSessionIds={deletingSessionIds}
                  activeAncestorIds={activeAncestorIds}
                  onOpenSession={onOpenSession}
                  sourceMarkerBySessionId={sessionSourceById}
                />
              ) : (
                profileGroups.map((group) => (
                  <SessionGroup
                    key={group.id}
                    group={group}
                    isPinned={isPinned}
                    onTogglePin={onTogglePin}
                    onRenameSession={onRenameSession}
                    projectNameById={projectNameById}
                    projectOptions={projects}
                    shouldHighlightSession={(session) =>
                      shouldHighlightSession(session, "sessions")
                    }
                    onAddSessionToProject={onAddSessionToProject}
                    onMoveSessionToProject={onMoveSessionToProject}
                    onRemoveSessionFromProject={onRemoveSessionFromProject}
                    onGenerateSessionName={onGenerateSessionName}
                    generatingNameIds={generatingNameIds}
                    onArchiveSession={(session) =>
                      onArchiveSession(session, true)
                    }
                    onDeleteSession={onDeleteSession}
                    deletingSessionIds={deletingSessionIds}
                    activeAncestorIds={activeAncestorIds}
                    onOpenSession={onOpenSession}
                  />
                ))
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * A rail row that opens a project (a default-rail project row, a Projects Center
 * row, a Switch project row) is gone once the rail swaps to that project's
 * scoped view, which would drop the row's focus to <body>. When the row held
 * focus in an active window (keyboard activation, or a click that focused
 * it), focus moves to the scoped view's project button as soon as that view
 * commits, unless focus has meanwhile gone anywhere else. A click that left
 * focus elsewhere, or an inactive window, moves nothing. The window is
 * checked again at the transfer: if it lost focus after the pick, the move is
 * discarded and not replayed when the window returns.
 */
function useProjectRowFocusHandoff(
  scopedProjectId: string | null,
  openProjectDashboard: (projectId: string | null) => void,
) {
  const pendingRef = useRef<{ projectId: string; row: HTMLElement } | null>(null);
  const projectButtonRef = useRef<HTMLButtonElement>(null);

  useLayoutEffect(() => {
    const pending = pendingRef.current;
    if (!pending) return;
    const focused = document.activeElement;
    if (scopedProjectId === pending.projectId && projectButtonRef.current) {
      pendingRef.current = null;
      if (
        document.hasFocus() &&
        (!focused || focused === document.body || focused === pending.row)
      ) {
        projectButtonRef.current.focus();
      }
      return;
    }
    // Keep waiting only while the row itself still holds focus.
    if (focused !== pending.row) pendingRef.current = null;
  });

  const openFromRow = (projectId: string | null, row?: HTMLElement) => {
    pendingRef.current =
      projectId && row && document.hasFocus() && document.activeElement === row
        ? { projectId, row }
        : null;
    openProjectDashboard(projectId);
  };

  return { openFromRow, projectButtonRef };
}

function ProjectScopedRail({
  activeAncestorIds,
  allSessions,
  dashboardActive,
  windowOwner,
  deletingSessionIds,
  generatingNameIds,
  isPinned,
  onAddProjectFolder,
  onAddSessionToProject,
  onArchiveSession,
  onDeleteSession,
  onGenerateSessionName,
  onMoveSessionToProject,
  onNewChatInProject,
  onOpenFiles,
  onOpenProjectDashboard,
  onOpenProjectPlace,
  projectButtonRef,
  onOpenSession,
  onRemoveSessionFromProject,
  onRenameSession,
  onTogglePin,
  projectNameById,
  projectOptions,
  projects,
  scope,
  shouldHighlightSession,
  sessionSourceById,
}: {
  activeAncestorIds: Set<string>;
  /** Every session the bar knows (resolves the project's linked sessions). */
  allSessions: readonly SessionMeta[];
  /** The centre shows this project's dashboard right now. */
  dashboardActive: boolean;
  windowOwner: string | null;
  deletingSessionIds: Set<string>;
  generatingNameIds: Set<string>;
  isPinned: (sessionId: string) => boolean;
  onAddProjectFolder: (project: ProjectMeta) => void;
  onAddSessionToProject: (session: SessionMeta) => void;
  onArchiveSession: (session: SessionMeta, archived: boolean) => void;
  onDeleteSession: (session: SessionMeta) => void;
  onGenerateSessionName: (session: SessionMeta) => void;
  onMoveSessionToProject: (session: SessionMeta, project: ProjectMeta) => void;
  onNewChatInProject: (project?: ProjectMeta | null) => void;
  onOpenFiles: () => void;
  onOpenProjectDashboard: (projectId: string | null, row?: HTMLElement) => void;
  onOpenProjectPlace: (projectId: string, place: DashboardPlace) => void;
  onOpenSession: (sessionId: string) => void;
  onRemoveSessionFromProject: (session: SessionMeta) => void;
  onRenameSession: (session: SessionMeta) => void;
  onTogglePin: (sessionId: string) => void;
  /** The project button below; a row that opened this project hands focus to it. */
  projectButtonRef: RefObject<HTMLButtonElement>;
  projectNameById: Map<string, string>;
  projectOptions: ProjectMeta[];
  projects: ProjectMeta[];
  scope: ActiveProjectRailScope;
  shouldHighlightSession: (
    session: SessionMeta,
    section: "running" | "pinned" | "project" | "sessions",
  ) => boolean;
  sessionSourceById: ReadonlyMap<string, "N" | "E">;
}) {
  // The rail names the project itself, so here stand only its pages, by name.
  const pagesOnly = useQuietLayout() && !usePhoneLayout();
  const { openProjectProfile } = useProjectProfileNavigation();
  const projectId = scope.project.id;
  const ProjectIcon = projectIconForValue(scope.project.icon);
  const accentStyle = projectAccentStyle(scope.project);
  const switchProjects = projects.filter((project) => project.id !== projectId);
  const projectSessionTree = buildSessionTree(scope.sessions);
  const visibleRunning = egregoreChatEnabled ? scope.runningSessions : NO_SESSIONS;
  const links = useSessionProjectLinks();
  const place = useProjectsDashboardPlace(projectId, dashboardActive);
  const nerveBand = useRef<HTMLElement>(null);
  const [nerveVisible, setNerveVisible] = useState(() => typeof IntersectionObserver === "undefined");
  useEffect(() => {
    if (!nerveBand.current || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(([entry]) => setNerveVisible(entry.isIntersecting));
    observer.observe(nerveBand.current);
    return () => observer.disconnect();
  }, []);
  const nerve = useProjectNerveIndex(nerveVisible ? projectId : null);
  const [openKind, setOpenKind] = useState<ProjectWikiKind | null>(null);
  useEffect(() => setOpenKind(null), [projectId]);
  // Provider-linked members (e.g. linked agents). Not sessions: they never
  // reach the session row controls and never count as running.
  const linkedFleet = useProjectLinkedFleetAndLinks(projectId);
  // The project's agents and channels with the actions the Overview widget
  // had (PM, Unlink, link picker, open); generic Fleet rows when unavailable.
  const agentsChannels = useProjectRailAgentsChannels({
    projectId,
    links: linkedFleet.links,
    refreshLinks: linkedFleet.refreshLinks,
    isCurrent: linkedFleet.isCurrent,
  });
  const openFleetProfile = () => {
    void openProjectProfile({ projectId });
  };
  // Agent sessions linked here from another project (ruling 1: a session can
  // belong to more than one project; linking never moves it).
  const sessionById = useMemo(() => new Map(allSessions.map((session) => [session.id, session])), [allSessions]);
  const linkedSessions = (links?.index.sessionLinksOf(projectId) ?? []).flatMap((link) => {
    const session = sessionById.get(link.target_id);
    return session && !session.archived_at && session.project_id !== projectId ? [session] : [];
  });
  const sources = links?.index.sourcesOf(projectId) ?? [];
  const pickerHost = useMemo<ProjectLinkPickerHost | null>(() => {
    if (!links) return null;
    const { index } = links;
    const sessions = (egregoreChatEnabled ? allSessions : NO_SESSIONS)
      .filter((session) => !session.archived_at)
      .slice()
      .sort((left, right) => Number(Boolean(right.is_running)) - Number(Boolean(left.is_running)) || right.updated_at - left.updated_at)
      .map((session) => {
        const own = session.project_id === projectId;
        const linked = own || index.isSessionLinked(projectId, session.id);
        return {
          id: session.id,
          title: session.title?.trim() || "Untitled session",
          detail: session.is_running ? "running" : formatRelative(session.updated_at),
          running: Boolean(session.is_running),
          linked,
          ...(linked ? { linkedLabel: own ? "In this project" : "Linked" } : {}),
          alsoIn: index.alsoIn(projectId, LENS_SESSION_LINK_KIND, LENS_SESSION_LINK_SOURCE, session.id),
        };
      });
    return {
      projectId,
      projectName: scope.project.name,
      sessions,
      alsoIn: (kind, source, targetId) => index.alsoIn(projectId, kind, source, targetId),
      linkSession: async (sessionId) => {
        const session = sessionById.get(sessionId);
        if (!session) return { ok: false, text: "That agent session is gone; nothing was linked." };
        const label = session.title?.trim() || "Untitled session";
        const ok = await index.linkSession(projectId, session);
        return ok
          ? { ok, text: `Linked ${label}. It stays in its own project too.` }
          : { ok, text: `Could not link ${label}.` };
      },
    };
  }, [allSessions, links, projectId, scope.project.name, sessionById]);

  const onOverview = dashboardActive && (place?.tab ?? "overview") === "overview";
  const onNerve = dashboardActive && place?.tab === "nerve-center";
  const openPage = place?.tab === "nerve-center" ? place.page : null;
  const fleetBody = agentsChannels.ready ? agentsChannels.body : linkedFleet.members.length > 0 ? (
    <div className="lens-rail-lanes u-stack" aria-label="Linked agents">
      {linkedFleet.members.map((member) => (
        <FleetLinkRow key={member.id} member={member} onOpen={() => linkedFleet.open(member)} />
      ))}
    </div>
  ) : null;

  return (
    <ScrollArea className="u-min-h-0 u-flex-1" viewportClassName="u-min-h-0 lens-rail-project-viewport">
      {pagesOnly ? (
        <ProjectPages projectId={projectId} projectName={scope.project.name} place={dashboardActive ? place : null} windowOwner={windowOwner} nerve={nerve}
          open={(next) => onOpenProjectPlace(projectId, next)} onMockups={() => openMockupInPane(null)} bandRef={nerveBand} />
      ) : <>
      <div className="lens-rail-project-scope u-stack">
        <div className="lens-rail-project-scope-card">
          {/* The project itself is the way back to its dashboard from any
              project view in the centre (conversation, Coding Mode, wiki,
              Action Board). Canonical navigation: already on that dashboard,
              it records nothing. */}
          <button
            ref={projectButtonRef}
            type="button"
            className="lens-rail-project-scope-chip"
            aria-current={dashboardActive ? "page" : "true"}
            title="Open Control Center"
            onClick={() => onOpenProjectDashboard(projectId)}
          >
            <ProjectIcon aria-hidden="true" className="lens-rail-icon-sm" style={accentStyle} />
            <span className="u-min-w-0 u-truncate">{scope.project.name}</span>
          </button>
          <div className="lens-rail-project-scope-actions">
            {egregoreChatEnabled && <IconButton
              variant="ghost"
              size="icon-xs"
              title="New agent session in project"
              aria-label={`New agent session in ${scope.project.name}`}
              onClick={() => onNewChatInProject(scope.project)}
            >
              <MessageSquarePlus className="lens-rail-icon-sm" />
            </IconButton>}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <IconButton
                  variant="ghost"
                  size="icon-xs"
                  title="Switch project"
                  aria-label="Switch project"
                  disabled={switchProjects.length === 0}
                >
                  <ChevronsUpDown className="lens-rail-icon-sm" />
                </IconButton>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="lens-rl-proj-menu">
                {switchProjects.map((project) => {
                  const Icon = projectIconForValue(project.icon);
                  return (
                    <DropdownMenuItem key={project.id} onSelect={() => onOpenProjectDashboard(project.id)}>
                      <Icon className="lens-rail-icon-sm" style={projectAccentStyle(project)} aria-hidden="true" />
                      <span className="lens-rl-row-txt">{project.name}</span>
                    </DropdownMenuItem>
                  );
                })}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>
        {/* C-015: Overview is its own row; it lands on the Overview tab from
            any other tab or view of this project. */}
        <button
          type="button"
          className={`lens-rl-row${onOverview ? " is-active" : ""}`}
          aria-current={onOverview ? "page" : undefined}
          onClick={() => onOpenProjectPlace(projectId, { tab: "overview", page: null })}
        >
          <Home className="lens-rail-icon-sm" aria-hidden="true" />
          <span className="lens-rl-row-txt">Overview</span>
        </button>
      </div>

      <section ref={nerveBand} className="lens-rail-project-band" aria-label="Nerve Center" data-rail-band="project-nerve">
        <SectionHeader label="Nerve Center" count={nerve.total ?? undefined} />
        <div className="lens-rail-section-body u-stack">
          <button
            type="button"
            className={`lens-rl-row${onNerve && !openPage ? " is-active" : ""}`}
            aria-current={onNerve && !openPage ? "page" : undefined}
            onClick={() => {
              setOpenKind(null);
              onOpenProjectPlace(projectId, { tab: "nerve-center", page: null });
            }}
          >
            <Library className="lens-rail-icon-sm" aria-hidden="true" />
            <span className="lens-rl-row-txt">Home</span>
          </button>
          {nerve.kinds.map(({ kind, label, docs }) => {
            const KindIcon = NERVE_KIND_ICONS[kind];
            const expanded = openKind === kind || (onNerve && openPage?.kind === kind);
            return (
              <div key={kind} className="u-stack" data-nerve-kind={kind}>
                <button
                  type="button"
                  className="lens-rl-row"
                  aria-expanded={docs && docs.length > 0 ? expanded : undefined}
                  onClick={() => {
                    setOpenKind(expanded ? null : kind);
                    onOpenProjectPlace(projectId, { tab: "nerve-center", page: null });
                  }}
                >
                  <KindIcon className="lens-rail-icon-sm" aria-hidden="true" />
                  <span className="lens-rl-row-txt">{label}</span>
                  <span className="lens-rail-row-count" aria-label={docs ? `${docs.length} pages` : "pages not read"}>
                    {docs ? docs.length : "–"}
                  </span>
                </button>
                {expanded && docs
                  ? docs.map((doc) => {
                      const current = onNerve && openPage?.kind === kind && openPage.slug === doc.slug;
                      return (
                        <button
                          key={doc.slug}
                          type="button"
                          className={`lens-rl-row lens-rail-page-row${current ? " is-active" : ""}`}
                          aria-current={current ? "page" : undefined}
                          title={doc.title}
                          onClick={() => onOpenProjectPlace(projectId, { tab: "nerve-center", page: { kind, slug: doc.slug } })}
                        >
                          <span className="lens-rl-row-txt">{doc.title || doc.slug}</span>
                        </button>
                      );
                    })
                  : null}
              </div>
            );
          })}
        </div>
      </section>
      </>}

      <section className="lens-rail-project-band" aria-label="Fleet" data-rail-band="project-fleet">
        <SectionHeader
          label={pagesOnly ? "Agents in this project" : "Fleet"}
          right={
            <>
              {/* Everything listed below: running sessions and linked agents. */}
              <RunningCount
                count={visibleRunning.length}
                total={visibleRunning.length + linkedFleet.members.length}
              />
              {agentsChannels.header}
            </>
          }
        />
        <div className="lens-rail-section-body u-stack">
          {visibleRunning.length === 0 && linkedFleet.members.length === 0 && !agentsChannels.ready ? (
            <div className="lens-rail-meta lens-rail-note lens-rail-muted">
              No working agents in this project.
            </div>
          ) : (
            visibleRunning.map((session) => (
              <SessionRow
                key={session.id}
                session={session}
                pinned={isPinned(session.id)}
                running
                highlightActive={shouldHighlightSession(session, "running")}
                projectName={scope.project.name}
                onTogglePin={() => onTogglePin(session.id)}
                onRename={() => onRenameSession(session)}
                projectOptions={projectOptions}
                onAddToProject={() => onAddSessionToProject(session)}
                onMoveToProject={(project) => onMoveSessionToProject(session, project)}
                onRemoveFromProject={() => onRemoveSessionFromProject(session)}
                onGenerateName={() => onGenerateSessionName(session)}
                generatingName={generatingNameIds.has(session.id)}
                onArchive={() => onArchiveSession(session, true)}
                onDelete={() => onDeleteSession(session)}
                deleting={deletingSessionIds.has(session.id)}
                onOpen={openFleetProfile}
              />
            ))
          )}
          {/* The provider's agents, then its channels (C-019, C-020). Its +
              (portalled into the FLEET header) also lists this bar's agent
              sessions through the picker host (C-023, C-024). */}
          {pickerHost && fleetBody ? (
            <ProjectLinkPickerHostContext.Provider value={pickerHost}>{fleetBody}</ProjectLinkPickerHostContext.Provider>
          ) : (
            fleetBody
          )}
        </div>
      </section>

      {egregoreChatEnabled && <section className="lens-rail-project-band" aria-label="Agent sessions" data-rail-band="project-sessions">
        <SectionHeader label="Sessions" count={scope.sessions.length + linkedSessions.length} />
        <div className="lens-rail-section-body u-stack">
          {scope.sessions.length === 0 && linkedSessions.length === 0 ? (
            <div className="lens-rail-meta lens-rail-note lens-rail-muted">
              No agent sessions in this project.
            </div>
          ) : (
            <SessionTreeList
              nodes={projectSessionTree}
              isPinned={isPinned}
              onTogglePin={onTogglePin}
              onRenameSession={onRenameSession}
              projectNameById={projectNameById}
              projectOptions={projectOptions}
              shouldHighlightSession={(session) =>
                shouldHighlightSession(session, "project")
              }
              onAddSessionToProject={onAddSessionToProject}
              onMoveSessionToProject={onMoveSessionToProject}
              onRemoveSessionFromProject={onRemoveSessionFromProject}
              onGenerateSessionName={onGenerateSessionName}
              generatingNameIds={generatingNameIds}
              onArchiveSession={(session) => onArchiveSession(session, true)}
              onDeleteSession={onDeleteSession}
              deletingSessionIds={deletingSessionIds}
              activeAncestorIds={activeAncestorIds}
              onOpenSession={onOpenSession}
              sourceMarkerBySessionId={sessionSourceById}
            />
          )}
          {linkedSessions.length > 0 ? (
            <div className="u-stack" aria-label="Linked agent sessions" role="group">
              {linkedSessions.map((session) => {
                const home = session.project_id ? projectNameById.get(session.project_id) : undefined;
                const title = session.title?.trim() || "Untitled session";
                return (
                  <div key={session.id} className="lens-rail-linked-session" data-linked-session={session.id}>
                    <button
                      type="button"
                      className="lens-rl-row"
                      title={home ? `${title} · from ${home}` : title}
                      onClick={() => onOpenSession(session.id)}
                    >
                      <Link2 className="lens-rail-icon-sm" aria-hidden="true" />
                      <span className="lens-rl-row-txt">{title}</span>
                      {home ? <span className="lens-rail-row-count">{home}</span> : null}
                    </button>
                    <IconButton
                      variant="ghost"
                      size="icon-xs"
                      className="lens-rail-linked-unlink"
                      title={`Unlink from ${scope.project.name} · the agent session itself stays`}
                      aria-label={`Unlink ${title}`}
                      onClick={() => void links?.index.unlinkSession(projectId, session.id)}
                    >
                      <X className="lens-rail-icon-xs" />
                    </IconButton>
                  </div>
                );
              })}
            </div>
          ) : null}
        </div>
      </section>}

      <section className="lens-rail-project-band" aria-label="Sources" data-rail-band="project-sources">
        <SectionHeader
          label="Sources"
          count={sources.length}
          right={
            <IconButton
              variant="ghost"
              size="icon-xs"
              title="Add folder"
              aria-label={`Add folder to ${scope.project.name}`}
              onClick={() => onAddProjectFolder(scope.project)}
            >
              <Plus className="lens-rail-icon-xs" />
            </IconButton>
          }
        />
        <div className="lens-rail-section-body u-stack">
          {sources.length === 0 ? (
            <div className="lens-rail-meta lens-rail-note lens-rail-muted">
              No folders or repositories linked.
            </div>
          ) : (
            sources.map((source) => {
              const SourceIcon = source.kind === "repo" ? GitBranch : Folder;
              return (
                <button
                  key={source.id}
                  type="button"
                  className="lens-rl-row"
                  title={`${source.path ?? source.label} · Open Files`}
                  data-source-kind={source.kind}
                  onClick={onOpenFiles}
                >
                  <SourceIcon className="lens-rail-icon-sm" aria-hidden="true" />
                  <span className="lens-rl-row-txt">{source.label}</span>
                </button>
              );
            })
          )}
        </div>
      </section>
    </ScrollArea>
  );
}

const NERVE_KIND_ICONS: Record<ProjectWikiKind, typeof Home> = {
  reports: Activity,
  plans: Compass,
  docs: BookOpen,
};

function FleetLinkRow({
  member,
  onOpen,
}: {
  member: ProjectFleetLinkMember;
  onOpen: () => void;
}) {
  const jobRoles = useJobRoles();
  const resolvedJobRole = resolveJobRole(jobRoles, member.jobRole);
  // Provider detail (e.g. a harness) when given, else the declared label.
  // Presence is the dot; a state word appears only when not online.
  const secondary = member.detail ?? member.kindLabel;
  const stateWord = member.state === "online" ? null : member.statusLabel;
  // The row owns the focus; the mark is not a tab stop of its own, so the
  // row's focus also shows the mark's tooltip.
  const [focused, setFocused] = useState(false);
  const hoverTitle = resolvedJobRole
    ? `${member.label} · ${resolvedJobRole.label} · Open in ${member.providerTitle}`
    : `Open in ${member.providerTitle}`;
  return (
    <button
      type="button"
      className="lens-rail-lane lens-rail-fleet-link u-row u-gap-2 u-min-w-0"
      data-fleet-link={member.linkId}
      data-status={member.state}
      data-live={member.live ? "true" : "false"}
      disabled={!member.openable}
      aria-label={[member.label, resolvedJobRole?.label, secondary, member.statusLabel].filter(Boolean).join(", ")}
      title={hoverTitle}
      onClick={onOpen}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
    >
      <span className="lens-rail-lane-dot" data-status={member.state} aria-hidden="true" />
      <span className="lens-rail-lane-name u-truncate">{member.label}</span>
      <span className="lens-rail-fleet-link-kind">
        {member.detailMark ? (
          <PresentationMarkView
            mark={member.detailMark}
            fallbackText={secondary}
            focusable={false}
            open={focused}
          />
        ) : (
          // No provider mark (agy, hermes, pi, ...): a neutral mark, the word on hover.
          <span className="lens-rail-fleet-link-neutral" title={secondary} data-fleet-neutral-mark>
            <Bot aria-hidden="true" className="lens-rail-icon-sm" />
          </span>
        )}
      </span>
      {stateWord ? (
        <span className="lens-rail-lane-status" data-status={member.state}>
          {stateWord}
        </span>
      ) : null}
    </button>
  );
}
