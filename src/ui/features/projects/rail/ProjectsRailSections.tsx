import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { Bot, FolderPlus, Home, MessageSquarePlus, Repeat2, Search, SquarePlus } from "lucide-react";
import { Button, IconButton, ScrollArea } from "@/ui/design/primitives";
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
import { ProjectGroup, SessionGroup } from "./projectGroups";
import {
  RunningCount,
  RunningGlassCard,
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
  /** The project whose dashboard the centre shows right now, if any. */
  activeDashboardProjectId?: string | null;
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
  onOpenProjectDashboard: (projectId: string | null) => void;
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
  projectsHomeActive: boolean;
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

export function ProjectsRailSections({
  activeAncestorIds,
  activeDashboardProjectId = null,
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
  onOpenProjectDashboard,
  onRemoveSessionFromProject,
  onRenameSession,
  onStartNewChat,
  onTogglePin,
  pinnedOpen,
  pinnedSessions,
  projectRailScope,
  profileGroups,
  projectGroups,
  projectNameById,
  projects,
  projectsError,
  projectsHomeActive,
  projectsOpen,
  runningOpen,
  runningSessions,
  sessionSectionSessions,
  sessionSectionSummary,
  sessionSourceById,
  sessionTree,
  sessionsError,
  sessionsLoading,
  sessionsOpen,
  setPinnedOpen,
  setProjectsOpen,
  setRunningOpen,
  setSessionsOpen,
  setView,
  shouldHighlightSession,
  view,
}: ProjectsRailSectionsProps) {
  const bandSet = new Set(
    projectsHomeActive ? (["projects", "sessions"] as const) : bands,
  );
  const rowFocus = useProjectRowFocusHandoff(
    projectRailScope?.project.id ?? null,
    onOpenProjectDashboard,
  );

  if (projectRailScope) {
    return (
      <ProjectScopedRail
        activeAncestorIds={activeAncestorIds}
        dashboardActive={activeDashboardProjectId === projectRailScope.project.id}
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

  return (
    // The column scrolls as a whole (safety net, nothing clips), and each
    // section body caps its own height + scrolls internally so a long section
    // (Projects/Sessions) never buries the others — Running/Pinned stay in view
    // (Owner). Two-level: section scroll first, outer scroll for the rest.
    // Wire 2a scroll model (Owner): the rail itself NEVER scrolls — the
    // running card and section headers stay pinned; Projects and Sessions
    // each scroll internally.
    <div className="lens-rail-sections lens-rail-sections-pinned u-min-h-0 u-flex-1">
      {bandSet.has("running-sessions") && (
        <div data-rail-band="running-sessions">
          <RunningGlassCard
            count={runningSessions.length}
            sub={
              runningSessions.length > 0
                ? `live · ${[
                    ...new Set(
                      runningSessions.map(
                        (s) => s.provider.split(":")[0] || "session",
                      ),
                    ),
                  ]
                    .slice(0, 2)
                    .join(" · ")}`
                : "no live sessions"
            }
            open={runningOpen}
            onToggle={() => setRunningOpen(!runningOpen)}
          />
          {runningOpen && (
            <div className="lens-rail-section-body u-stack">
              {runningSessions.length === 0 ? (
                <div className="lens-rail-meta lens-rail-note lens-rail-muted">
                  No running sessions.
                </div>
              ) : (
                runningSessions.map((session) => (
                  <SessionRow
                    key={session.id}
                    session={session}
                    pinned={isPinned(session.id)}
                    running
                    highlightActive={shouldHighlightSession(session, "running")}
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
                ))
              )}
            </div>
          )}
        </div>
      )}

      {bandSet.has("pinned-sessions") && (
        <div data-rail-band="pinned-sessions">
          <SectionHeader
            label="Pinned"
            open={pinnedOpen}
            onToggle={() => setPinnedOpen(!pinnedOpen)}
          />
          {pinnedOpen && (
            <div className="lens-rail-section-body u-stack">
              {pinnedSessions.length === 0 ? (
                <div className="lens-rail-meta lens-rail-note lens-rail-muted">
                  Nothing pinned. Hover a session to pin it.
                </div>
              ) : (
                pinnedSessions.map((session) => (
                  <SessionRow
                    key={session.id}
                    session={session}
                    pinned
                    highlightActive={shouldHighlightSession(session, "pinned")}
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
                ))
              )}
            </div>
          )}
        </div>
      )}

      {bandSet.has("projects") && (
        <div data-rail-band="projects" data-open={projectsOpen ? "true" : "false"}>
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
                <SquarePlus className="lens-rail-icon-sm"/>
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
                  {projectsHomeActive ? (
                    <ProjectHomeIndex
                      groups={projectGroups}
                      onOpenProjectDashboard={rowFocus.openFromRow}
                    />
                  ) : projectGroups.length === 0 ? (
                    <div className="lens-rail-meta lens-rail-note lens-rail-muted">
                      No projects yet.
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

      {bandSet.has("sessions") && (
        <div data-rail-band="sessions" data-open={sessionsOpen ? "true" : "false"}>
          <SectionHeader
            label="Sessions"
            open={sessionsOpen}
            onToggle={() => setSessionsOpen(!sessionsOpen)}
            right={
              <div className="lens-rail-section-tools u-row">
                <span className="lens-rail-tiny lens-rail-plain lens-rail-muted">
                  {sessionsLoading
                    ? "loading"
                    : sessionSectionSummary ?? sessionSectionSessions.length}
                </span>
                <SessionViewToggle view={view} onChange={setView} />
              </div>
            }
          />
          {sessionsOpen && (
            <div className="lens-rail-section-body u-stack">
              {sessionsError ? (
                <div className="lens-rail-meta lens-rail-error">
                  {sessionsError}
                </div>
              ) : sessionSectionSessions.length === 0 ? (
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
                  onArchiveSession={(session) => onArchiveSession(session, true)}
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
                    onArchiveSession={(session) => onArchiveSession(session, true)}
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
 * A rail row that opens a project (a default-rail project row, a Projects home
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

function ProjectHomeIndex({
  groups,
  onOpenProjectDashboard,
}: {
  groups: ProjectSessionGroup[];
  onOpenProjectDashboard(projectId: string | null, row?: HTMLElement): void;
}) {
  const [query, setQuery] = useState("");
  const normalized = query.trim().toLocaleLowerCase();
  const visible = groups.filter(({ project }) =>
    project.name.toLocaleLowerCase().includes(normalized),
  );
  return (
    <div className="lens-projects-home-rail-index">
      <label className="lens-projects-home-rail-search">
        <Search className="lens-rail-icon-sm" />
        <input
          aria-label="Search projects"
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Search projects…"
          type="search"
          value={query}
        />
      </label>
      <button
        className="lens-projects-home-rail-row"
        data-kind="home"
        onClick={() => onOpenProjectDashboard(null)}
        type="button"
      >
        <span className="lens-projects-home-rail-monogram">⊞</span>
        <strong>Projects</strong>
        <small>{groups.length}</small>
      </button>
      {visible.map(({ project, sessions }) => {
        const running = sessions.filter((session) => session.is_running).length;
        const lastActivity = sessions.reduce(
          (latest, session) => Math.max(latest, session.updated_at),
          0,
        );
        return (
          <button
            key={project.id}
            className="lens-projects-home-rail-row"
            onClick={(event) => onOpenProjectDashboard(project.id, event.currentTarget)}
            type="button"
          >
            <span
              className="lens-projects-home-rail-monogram"
              style={projectAccentStyle(project)}
            >
              {project.name.slice(0, 2).toLocaleUpperCase()}
            </span>
            <strong>{project.name}</strong>
            <small title={`${running} running`}>{running > 0 ? `${running}›` : "—"}</small>
            <small title={`Last activity ${formatRelative(lastActivity)}`}>
              {formatRelative(lastActivity)}
            </small>
          </button>
        );
      })}
      {visible.length === 0 ? (
        <span className="lens-rail-meta lens-rail-note lens-rail-muted">
          No projects match.
        </span>
      ) : null}
    </div>
  );
}

function ProjectScopedRail({
  activeAncestorIds,
  dashboardActive,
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
  onOpenProjectDashboard,
  onOpenSession,
  onRemoveSessionFromProject,
  onRenameSession,
  onTogglePin,
  projectButtonRef,
  projectNameById,
  projectOptions,
  projects,
  scope,
  shouldHighlightSession,
  sessionSourceById,
}: {
  activeAncestorIds: Set<string>;
  /** The centre shows this project's dashboard right now. */
  dashboardActive: boolean;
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
  onOpenProjectDashboard: (projectId: string | null, row?: HTMLElement) => void;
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
  const { openProjectProfile } = useProjectProfileNavigation();
  const ProjectIcon = projectIconForValue(scope.project.icon);
  const accentStyle = projectAccentStyle(scope.project);
  const switchProjects = projects.filter((project) => project.id !== scope.project.id);
  const projectSessionTree = buildSessionTree(scope.sessions);
  // Provider-linked members (e.g. linked agents). Not sessions: they never
  // reach the session row controls and never count as running.
  const linkedFleet = useProjectLinkedFleetAndLinks(scope.project.id);
  // The project's agents and channels with the actions the Overview widget
  // had (PM, Unlink, link picker, open); generic Fleet rows when unavailable.
  const agentsChannels = useProjectRailAgentsChannels({
    projectId: scope.project.id,
    links: linkedFleet.links,
    refreshLinks: linkedFleet.refreshLinks,
  });
  const openFleetProfile = () => {
    void openProjectProfile({
      projectId: scope.project.id,
    });
  };

  return (
    <ScrollArea className="u-min-h-0 u-flex-1" viewportClassName="u-min-h-0">
      <div className="lens-rail-project-scope u-stack">
        <Button
          variant="ghost"
          size="sm"
          className="lens-rail-label lens-rail-nav-item lens-rail-strong"
          onClick={() => onOpenProjectDashboard(null)}
        >
          <Home className="lens-rail-icon" />
          <span className="u-min-w-0 u-truncate">Projects home</span>
        </Button>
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
            onClick={() => onOpenProjectDashboard(scope.project.id)}
          >
            <ProjectIcon aria-hidden="true" className="lens-rail-icon-sm" style={accentStyle} />
            <span className="u-min-w-0 u-truncate">{scope.project.name}</span>
          </button>
          <div className="lens-rail-project-scope-actions">
            <IconButton
              variant="ghost"
              size="icon-xs"
              title="Add project folder"
              aria-label={`Add folder to ${scope.project.name}`}
              onClick={() => onAddProjectFolder(scope.project)}
            >
              <FolderPlus className="lens-rail-icon-sm" />
            </IconButton>
            <IconButton
              variant="ghost"
              size="icon-xs"
              title="New chat in project"
              aria-label={`New chat in ${scope.project.name}`}
              onClick={() => onNewChatInProject(scope.project)}
            >
              <MessageSquarePlus className="lens-rail-icon-sm" />
            </IconButton>
          </div>
        </div>
      </div>

      <SectionHeader
        label="Fleet"
        right={
          <>
            {/* Everything listed below: running sessions and linked agents. */}
            <RunningCount
              count={scope.runningSessions.length}
              total={scope.runningSessions.length + linkedFleet.members.length}
            />
            {agentsChannels.header}
          </>
        }
      />
      <div className="lens-rail-section-body u-stack">
        {scope.runningSessions.length === 0 && linkedFleet.members.length === 0 && !agentsChannels.ready ? (
          <div className="lens-rail-meta lens-rail-note lens-rail-muted">
            No working agents in this project.
          </div>
        ) : (
          scope.runningSessions.map((session) => (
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
        {agentsChannels.ready ? agentsChannels.body : linkedFleet.members.length > 0 ? (
          <div className="lens-rail-lanes u-stack" aria-label="Linked agents">
            {linkedFleet.members.map((member) => (
              <FleetLinkRow
                key={member.id}
                member={member}
                onOpen={() => linkedFleet.open(member)}
              />
            ))}
          </div>
        ) : null}
      </div>

      <SectionHeader
        label="Project sessions"
        right={
          <span className="lens-rail-tiny lens-rail-plain lens-rail-muted">
            {scope.sessions.length} in project
          </span>
        }
      />
      <div className="lens-rail-section-body u-stack">
        {scope.sessions.length === 0 ? (
          <div className="lens-rail-meta lens-rail-note lens-rail-muted">
            No sessions linked to this project.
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
      </div>

      <SectionHeader
        label="Switch project"
        right={<Repeat2 className="lens-rail-icon-sm lens-rail-muted" />}
      />
      <div className="lens-rail-section-body u-stack">
        {switchProjects.length === 0 ? (
          <div className="lens-rail-meta lens-rail-note lens-rail-muted">
            No other projects.
          </div>
        ) : (
          switchProjects.map((project) => {
            const Icon = projectIconForValue(project.icon);
            return (
              <Button
                key={project.id}
                variant="ghost"
                size="xs"
                className="lens-rail-label lens-rail-switch-project lens-rail-muted"
                onClick={(event) => onOpenProjectDashboard(project.id, event.currentTarget)}
              >
                <Icon
                  className="lens-rail-icon-sm"
                  style={projectAccentStyle(project)}
                />
                <span className="u-min-w-0 u-truncate">{project.name}</span>
              </Button>
            );
          })
        )}
      </div>
    </ScrollArea>
  );
}

function FleetLinkRow({
  member,
  onOpen,
}: {
  member: ProjectFleetLinkMember;
  onOpen: () => void;
}) {
  // Provider detail (e.g. a harness) when given, else the declared label.
  // Presence is the dot; a state word appears only when not online.
  const secondary = member.detail ?? member.kindLabel;
  const stateWord = member.state === "online" ? null : member.statusLabel;
  // The row owns the focus; the mark is not a tab stop of its own, so the
  // row's focus also shows the mark's tooltip.
  const [focused, setFocused] = useState(false);
  return (
    <button
      type="button"
      className="lens-rail-lane lens-rail-fleet-link u-row u-gap-2 u-min-w-0"
      data-fleet-link={member.linkId}
      data-status={member.state}
      data-live={member.live ? "true" : "false"}
      disabled={!member.openable}
      aria-label={[member.label, secondary, member.statusLabel].join(", ")}
      title={`Open in ${member.providerTitle}`}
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
