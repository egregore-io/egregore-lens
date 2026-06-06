import { FolderPlus } from "lucide-react";
import { IconButton, ScrollArea } from "@/ui/design/primitives";
import type { ProjectMeta, SessionMeta } from "@/ports";
import { type SessionView } from "../projectRailData";
import type {
  SessionGroup as ProviderSessionGroup,
  SessionTreeNode,
} from "../projectRailUtils";
import { ProjectGroup, SessionGroup } from "./projectGroups";
import { RunningCount, SectionHeader, SessionViewToggle } from "./sectionChrome";
import { SessionRow, SessionTreeList } from "./sessionTree";

type ProjectSessionGroup = {
  project: ProjectMeta;
  sessions: SessionMeta[];
};

type ProjectsRailSectionsProps = {
  activeAncestorIds: Set<string>;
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
  onRemoveSessionFromProject: (session: SessionMeta) => void;
  onRenameSession: (session: SessionMeta) => void;
  onStartNewChat: (project?: ProjectMeta | null) => void;
  onTogglePin: (sessionId: string) => void;
  pinnedOpen: boolean;
  pinnedSessions: SessionMeta[];
  profileGroups: ProviderSessionGroup[];
  projectGroups: ProjectSessionGroup[];
  projectNameById: Map<string, string>;
  projects: ProjectMeta[];
  projectsError: string | null;
  projectsOpen: boolean;
  runningOpen: boolean;
  runningSessions: SessionMeta[];
  sessionSectionSessions: SessionMeta[];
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
  onRemoveSessionFromProject,
  onRenameSession,
  onStartNewChat,
  onTogglePin,
  pinnedOpen,
  pinnedSessions,
  profileGroups,
  projectGroups,
  projectNameById,
  projects,
  projectsError,
  projectsOpen,
  runningOpen,
  runningSessions,
  sessionSectionSessions,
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
  return (
    <ScrollArea className="min-h-0 flex-1 overflow-hidden" viewportClassName="min-h-0">
      <SectionHeader
        label="Running sessions"
        open={runningOpen}
        onToggle={() => setRunningOpen(!runningOpen)}
        right={<RunningCount count={runningSessions.length} />}
      />
      {runningOpen && (
        <div className="flex flex-col gap-0.5 px-2 py-1">
          {runningSessions.length === 0 ? (
            <div className="lens-rail-meta px-2 py-1 text-muted-foreground">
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

      <SectionHeader
        label="Pinned"
        open={pinnedOpen}
        onToggle={() => setPinnedOpen(!pinnedOpen)}
      />
      {pinnedOpen && (
        <div className="flex flex-col gap-0.5 px-2 py-1">
          {pinnedSessions.length === 0 ? (
            <div className="lens-rail-meta px-2 py-1 text-muted-foreground">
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
            className="size-5 min-h-5 min-w-5 text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <FolderPlus className="size-3.5" />
          </IconButton>
        }
      />
      {projectsOpen && (
        <div className="flex flex-col gap-0.5 px-2 py-1">
          {projectsError && projectGroups.length === 0 ? (
            <div className="lens-rail-meta rounded-md px-2 py-2 text-destructive">
              {projectsError}
            </div>
          ) : (
            <>
              {projectsError && (
                <div className="lens-rail-meta rounded-md px-2 py-1 text-destructive">
                  {projectsError}
                </div>
              )}
              {projectGroups.length === 0 ? (
                <div className="lens-rail-meta px-2 py-1 text-muted-foreground">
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
                    onOpenSession={onOpenSession}
                  />
                ))
              )}
            </>
          )}
        </div>
      )}

      <SectionHeader
        label="Sessions"
        open={sessionsOpen}
        onToggle={() => setSessionsOpen(!sessionsOpen)}
        right={
          <div className="flex items-center gap-1.5">
            <span className="lens-rail-tiny normal-case tracking-normal text-muted-foreground">
              {sessionsLoading ? "loading" : sessionSectionSessions.length}
            </span>
            <SessionViewToggle view={view} onChange={setView} />
          </div>
        }
      />
      {sessionsOpen && (
        <div className="flex flex-col gap-0.5 px-2 py-1">
          {sessionsError ? (
            <div className="lens-rail-meta rounded-md px-2 py-2 text-destructive">
              {sessionsError}
            </div>
          ) : sessionSectionSessions.length === 0 ? (
            <div className="lens-rail-meta px-2 py-2 text-muted-foreground">
              {sessionsLoading ? "Loading sessions..." : "No sessions yet."}
            </div>
          ) : view === "recent" ? (
            <SessionTreeList
              nodes={sessionTree}
              comfortable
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
    </ScrollArea>
  );
}
