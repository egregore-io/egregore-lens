import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ScrollArea } from "@/ui/design/primitives";
import { Button } from "@/ui/design/primitives";
import { Separator } from "@/ui/design/primitives";
import { FolderPlus, Settings } from "lucide-react";
import type { ProjectMeta, SessionMeta } from "@/ports";
import { useSubscribe } from "@/lib/useSubscribe";
import { useChatPort } from "@/stores/session/sessions";
import { useSessionArchivePort } from "@/stores/session/sessionArchive";
import { useSettings } from "@/stores/workbench/appChrome";
import { useAppPage } from "@/stores/workbench/appChrome";
import {
  listExtensionRailContributions,
  listExtensionSurfaces,
  useOpenExtensionSurface,
} from "@/stores/extensions";
import { useWindowPort } from "@/stores/workbench/windows";
import { EMPTY_SESSION_ID_SET, type SessionView } from "./projectRailData";
import { pickFolderPath } from "./projectRailFolders";
import {
  buildSessionTree,
  collectAncestorSessionIds,
  findProjectByName,
  groupByProvider,
  isPlaceholderSessionTitle,
  normalizeProjectName,
  projectFolderResourceInput,
  traceProjectsRail,
  upsertProject,
} from "./projectRailUtils";
import { usePinnedSessions } from "./usePinnedSessions";
import { CreateProjectModal } from "./CreateProjectModal";
import {
  ProjectGroup,
  RunningCount,
  SectionHeader,
  SessionGroup,
  SessionRow,
  SessionTreeList,
  SessionViewToggle,
} from "./rail";
import {
  AgentsNavGroup,
  ExtensionsNavGroup,
  PrimaryRailNav,
} from "./ProjectRailNav";

// Lens-shell concern (not an egregore scaffold). Codex-shape rail:
//   - head: sidebar toggle + back/forward (within-panel navigation)
//   - top nav: New chat, Search, scaffolds/profiles controls
//   - projects: Lens-owned operational buckets that group sessions today and
//     are being upgraded into richer project objects with resources, links,
//     policy, and bundled Project View dashboards.
//   - sessions: every chat the agent has run. Default is a flat
//     reverse-chronological list; a header-level toggle lets the user
//     group by profile (== provider key) instead.
//   - foot: Settings pinned at the bottom.

export function ProjectsRail() {
  const [sessions, setSessions] = useState<SessionMeta[]>([]);
  const [projects, setProjects] = useState<ProjectMeta[]>([]);
  const [view, setView] = useState<SessionView>("recent");
  const [extensionsOpen, setExtensionsOpen] = useState(true);
  const [agentsOpen, setAgentsOpen] = useState(true);
  const [sessionsOpen, setSessionsOpen] = useState(true);
  const [projectsOpen, setProjectsOpen] = useState(true);
  const [createProjectModalOpen, setCreateProjectModalOpen] = useState(false);
  const [pinnedOpen, setPinnedOpen] = useState(true);
  const [runningOpen, setRunningOpen] = useState(false);
  const [sessionsLoading, setSessionsLoading] = useState(false);
  const [sessionsError, setSessionsError] = useState<string | null>(null);
  const [projectsError, setProjectsError] = useState<string | null>(null);
  const [generatingNameIds, setGeneratingNameIds] = useState<Set<string>>(
    () => new Set(),
  );
  const chat = useChatPort();
  const archivePort = useSessionArchivePort();
  const { ready, sessionId: activeSessionId } = chat;
  const { openSettings } = useSettings();
  const { activePage, openPage, closePage } = useAppPage();
  const openExtensionSurface = useOpenExtensionSurface();
  const windows = useWindowPort();
  const { isPinned, togglePin, removePin } = usePinnedSessions();
  const refreshEpochRef = useRef(0);

  const mergeRefreshedSessions = useCallback(
    (incoming: SessionMeta[]) =>
      setSessions((prev) => {
        const previousById = new Map(
          prev.map((session) => [session.id, session]),
        );
        return incoming.map((session) => {
          const previous = previousById.get(session.id);
          if (
            previous &&
            isPlaceholderSessionTitle(session.title) &&
            !isPlaceholderSessionTitle(previous.title)
          ) {
            return { ...session, title: previous.title };
          }
          return session;
        });
      }),
    [],
  );

  const refresh = useCallback(async () => {
    const epoch = refreshEpochRef.current + 1;
    refreshEpochRef.current = epoch;
    traceProjectsRail("sessions:refresh:start", {});
    setSessionsLoading(true);
    setSessionsError(null);
    setProjectsError(null);

    const [sessionResult, projectResult] = await Promise.allSettled([
      archivePort.listSessions(),
      archivePort.listProjects(),
    ]);
    if (refreshEpochRef.current !== epoch) return;

    if (sessionResult.status === "fulfilled") {
      traceProjectsRail("sessions:refresh:done", {
        count: sessionResult.value.length,
        branches: sessionResult.value.filter((session) =>
          Boolean(session.parent_id),
        ).length,
      });
      mergeRefreshedSessions(sessionResult.value);
    } else {
      traceProjectsRail("sessions:refresh:error", {
        error: String(sessionResult.reason),
      });
      setSessionsError(String(sessionResult.reason));
    }

    if (projectResult.status === "fulfilled") {
      setProjects(projectResult.value);
    } else {
      traceProjectsRail("projects:refresh:error", {
        error: String(projectResult.reason),
      });
      setProjectsError(String(projectResult.reason));
    }

    setSessionsLoading(false);
  }, [archivePort, mergeRefreshedSessions]);

  useEffect(() => {
    void refresh();
  }, [refresh, ready]);
  useEffect(() => {
    window.addEventListener("lens:sessions-refresh", refresh);
    return () => window.removeEventListener("lens:sessions-refresh", refresh);
  }, [refresh]);
  useEffect(() => {
    const onOptimisticSession = (event: Event) => {
      if (!(event instanceof CustomEvent)) return;
      const incoming = event.detail as Partial<SessionMeta> | null | undefined;
      if (!incoming?.id || !incoming.parent_id) return;
      const optimisticId = incoming.id;
      const parentId = incoming.parent_id;
      traceProjectsRail("branch:optimistic-upsert", {
        id: optimisticId,
        parentId,
        title: incoming.title,
      });
      setSessions((prev) => {
        const parent = prev.find((session) => session.id === parentId);
        const optimistic: SessionMeta = {
          id: optimisticId,
          title: incoming.title || "Branch",
          provider: incoming.provider || parent?.provider || "",
          scaffolds: incoming.scaffolds || parent?.scaffolds || [],
          created_at: incoming.created_at || Date.now(),
          updated_at: incoming.updated_at || Date.now(),
          parent_id: parentId,
          branch_kind: incoming.branch_kind ?? "worker",
          auxiliary_kind: incoming.auxiliary_kind ?? null,
          target_branch_id: incoming.target_branch_id ?? null,
          fork_ref: incoming.fork_ref ?? null,
          project_id: incoming.project_id ?? parent?.project_id ?? null,
          is_current: Boolean(incoming.is_current),
          is_running: Boolean(incoming.is_running),
          active_task_id: incoming.active_task_id ?? null,
          hydration_state: incoming.hydration_state ?? "branching",
        };
        const withoutExisting = prev
          .filter((session) => session.id !== optimistic.id)
          .map((session) => ({
            ...session,
            is_current: optimistic.is_current ? false : session.is_current,
          }));
        return [optimistic, ...withoutExisting];
      });
    };
    window.addEventListener(
      "lens:optimistic-session-upsert",
      onOptimisticSession,
    );
    return () =>
      window.removeEventListener(
        "lens:optimistic-session-upsert",
        onOptimisticSession,
      );
  }, []);
  useSubscribe("sessions_changed", refresh);
  useSubscribe("projects_changed", refresh);

  const handleGenerateSessionName = useCallback(
    async (session: SessionMeta) => {
      setGeneratingNameIds((prev) => new Set(prev).add(session.id));
      setSessionsError(null);
      try {
        const renamed = await archivePort.generateSessionTitle(session.id);
        setSessions((prev) =>
          prev.map((item) => (item.id === renamed.id ? renamed : item)),
        );
        await refresh();
      } catch (e) {
        setSessionsError(String(e));
      } finally {
        setGeneratingNameIds((prev) => {
          const next = new Set(prev);
          next.delete(session.id);
          return next;
        });
      }
    },
    [archivePort, refresh],
  );

  const handleRenameSession = useCallback(
    async (session: SessionMeta) => {
      const next = window.prompt("Rename session:", session.title);
      if (next === null) return;
      const title = next.trim();
      if (!title || title === session.title) return;
      setSessionsError(null);
      setSessions((prev) =>
        prev.map((item) =>
          item.id === session.id ? { ...item, title } : item,
        ),
      );
      try {
        const renamed = await archivePort.renameSession(session.id, title);
        setSessions((prev) =>
          prev.map((item) => (item.id === renamed.id ? renamed : item)),
        );
        await refresh();
      } catch (e) {
        setSessionsError(`Rename failed: ${String(e)}`);
        await refresh();
      }
    },
    [archivePort, refresh],
  );

  const handleSetSessionArchived = useCallback(
    async (session: SessionMeta, archived: boolean) => {
      setSessionsError(null);
      const archivedAt = archived ? Date.now() : null;
      setSessions((prev) =>
        prev.map((item) =>
          item.id === session.id ? { ...item, archived_at: archivedAt } : item,
        ),
      );
      if (archived) removePin(session.id);
      try {
        const updated = await archivePort.archiveSession(session.id, archived);
        setSessions((prev) =>
          prev.map((item) => (item.id === updated.id ? updated : item)),
        );
      } catch (e) {
        setSessionsError(
          `${archived ? "Archive" : "Restore"} failed: ${String(e)}`,
        );
        await refresh();
      }
    },
    [archivePort, refresh, removePin],
  );

  const sortedFlat = useMemo(
    () => [...sessions].sort((a, b) => b.updated_at - a.updated_at),
    [sessions],
  );
  const activeSessions = useMemo(
    () => sortedFlat.filter((session) => !session.archived_at),
    [sortedFlat],
  );
  const sessionSectionSessions = useMemo(
    () => activeSessions.filter((session) => !session.project_id),
    [activeSessions],
  );
  const activeAncestorIds = useMemo(
    () => collectAncestorSessionIds(sessions, activeSessionId),
    [sessions, activeSessionId],
  );
  const sessionTree = useMemo(
    () => buildSessionTree(sessionSectionSessions),
    [sessionSectionSessions],
  );
  const projectNameById = useMemo(
    () => new Map(projects.map((project) => [project.id, project.name])),
    [projects],
  );
  const projectByNormalizedName = useMemo(
    () =>
      new Map(
        projects.map((project) => [
          normalizeProjectName(project.name).toLocaleLowerCase(),
          project,
        ]),
      ),
    [projects],
  );
  const projectGroups = useMemo(() => {
    const sessionMap = new Map<string, SessionMeta[]>();
    for (const session of activeSessions) {
      if (!session.project_id) continue;
      const bucket = sessionMap.get(session.project_id) ?? [];
      bucket.push(session);
      sessionMap.set(session.project_id, bucket);
    }
    return projects
      .map((project) => ({
        project,
        sessions: sessionMap.get(project.id) ?? [],
      }))
      .filter((group) => group.project.name);
  }, [projects, activeSessions]);
  const handleOpenCreateProject = useCallback(() => {
    setProjectsError(null);
    setCreateProjectModalOpen(true);
  }, []);
  const handleCreateProject = useCallback(
    async (
      name: string,
      folderPaths: string[],
      options?: { color?: string | null; icon?: string | null },
    ) => {
      const projectName = normalizeProjectName(name);
      if (!projectName) throw new Error("Project name is required.");
      const existing = projectByNormalizedName.get(
        projectName.toLocaleLowerCase(),
      );
      if (existing) {
        setProjectsOpen(true);
        throw new Error(`Project "${existing.name}" already exists.`);
      }
      setProjectsError(null);
      try {
        let project = await archivePort.createProject(projectName);
        if (options?.color || options?.icon) {
          const updated = await archivePort.updateProject(project.id, {
            color: options.color ?? null,
            icon: options.icon ?? null,
          });
          project = {
            ...project,
            color: updated.color,
            icon: updated.icon,
            updated_at: updated.updated_at,
          };
        }
        setProjects((prev) => upsertProject(prev, project));
        setProjectsOpen(true);
        for (const folderPath of folderPaths) {
          const input = projectFolderResourceInput(project.name, folderPath);
          if (!input) continue;
          await archivePort.addProjectResource(project.id, input);
        }
        await refresh();
      } catch (e) {
        setProjectsError(`Create project failed: ${String(e)}`);
        await refresh();
        throw e;
      }
    },
    [archivePort, projectByNormalizedName, refresh],
  );
  const handleAddProjectFolder = useCallback(
    async (project: ProjectMeta) => {
      const folderPath = await pickFolderPath(windows.pickFolderPath);
      if (!folderPath) return;
      setProjectsError(null);
      const input = projectFolderResourceInput(project.name, folderPath);
      if (!input) return;
      try {
        await archivePort.addProjectResource(project.id, input);
        await refresh();
      } catch (e) {
        setProjectsError(`Add folder failed: ${String(e)}`);
        await refresh();
      }
    },
    [archivePort, refresh, windows],
  );
  const handleAddSessionToProject = useCallback(
    async (session: SessionMeta) => {
      const currentProjectName = session.project_id
        ? (projectNameById.get(session.project_id) ?? "")
        : "";
      const next = window.prompt("Project name:", currentProjectName);
      if (next === null) return;
      const projectName = normalizeProjectName(next);
      if (!projectName) return;
      setSessionsError(null);
      try {
        const existingProject = findProjectByName(projects, projectName);
        const updated = await archivePort.setSessionProject(session.id, {
          project_id: existingProject?.id ?? null,
          project_name: existingProject ? null : projectName,
        });
        setSessions((prev) =>
          prev.map((item) => (item.id === updated.id ? updated : item)),
        );
        await refresh();
      } catch (e) {
        setSessionsError(`Add to project failed: ${String(e)}`);
        await refresh();
      }
    },
    [archivePort, projectNameById, projects, refresh],
  );
  const handleMoveSessionToProject = useCallback(
    async (session: SessionMeta, project: ProjectMeta) => {
      if (session.project_id === project.id) return;
      setSessionsError(null);
      try {
        const updated = await archivePort.setSessionProject(session.id, {
          project_id: project.id,
        });
        setSessions((prev) =>
          prev.map((item) => (item.id === updated.id ? updated : item)),
        );
        await refresh();
      } catch (e) {
        setSessionsError(`Add to project failed: ${String(e)}`);
        await refresh();
      }
    },
    [archivePort, refresh],
  );
  const handleRemoveSessionFromProject = useCallback(
    async (session: SessionMeta) => {
      setSessionsError(null);
      try {
        const updated = await archivePort.setSessionProject(session.id, {
          project_name: "",
        });
        setSessions((prev) =>
          prev.map((item) => (item.id === updated.id ? updated : item)),
        );
        await refresh();
      } catch (e) {
        setSessionsError(`Remove from project failed: ${String(e)}`);
        await refresh();
      }
    },
    [archivePort, refresh],
  );
  const runningSessions = useMemo(
    () => activeSessions.filter((s) => s.is_running),
    [activeSessions],
  );
  const profileGroups = useMemo(
    () => groupByProvider(sessionSectionSessions),
    [sessionSectionSessions],
  );
  // Pinned sessions are sourced from the same `sessions` list — the pin
  // set is just an ID filter, so unpinning anywhere immediately removes
  // it from the Pinned section.
  const pinnedSessions = useMemo(
    () => activeSessions.filter((s) => isPinned(s.id)),
    [activeSessions, isPinned],
  );
  const extensionSurfaces = useMemo(() => listExtensionSurfaces(), []);
  const extensionRailContributions = useMemo(
    () => listExtensionRailContributions(),
    [],
  );
  const activeExtensionPane = [
    ...Object.values(windows.slots).flat(),
    ...windows.floatingPanes,
  ].find(
    (pane) => pane.id === windows.activePaneId && pane.kind === "extension",
  );
  const activeExtensionSurfaceKey = activeExtensionPane?.id ?? null;
  const activeRailContribution =
    activeExtensionPane &&
    activeExtensionPane.extensionId &&
    activeExtensionPane.surfaceId
      ? (extensionRailContributions.find(
          ({ extension, rail }) =>
            extension.id === activeExtensionPane.extensionId &&
            rail.surfaceId === activeExtensionPane.surfaceId,
        ) ?? null)
      : null;
  const shouldHighlightSession = useCallback(
    (
      session: SessionMeta,
      section: "running" | "pinned" | "project" | "sessions",
    ) => {
      if (session.archived_at) return false;
      if (session.is_running) return section === "running";
      if (session.project_id) return section === "project";
      if (isPinned(session.id)) return section === "pinned";
      return section === "sessions";
    },
    [isPinned],
  );
  const openSession = useCallback(
    (sessionId: string) => {
      closePage();
      void chat.selectSession(sessionId);
    },
    [chat, closePage],
  );
  const openSettingsPage = useCallback(() => {
    closePage();
    openSettings();
  }, [closePage, openSettings]);
  const startNewChat = useCallback(
    (project?: ProjectMeta | null) => {
      closePage();
      void chat.newChat({ projectId: project?.id ?? null });
    },
    [chat, closePage],
  );
  const resolveRailProject = useCallback(
    (project: { id: string }) =>
      projects.find((candidate) => candidate.id === project.id) ?? null,
    [projects],
  );
  const addRailProjectFolder = useCallback(
    (project: { id: string }) => {
      const resolved = resolveRailProject(project);
      if (resolved) void handleAddProjectFolder(resolved);
    },
    [handleAddProjectFolder, resolveRailProject],
  );
  const startNewRailProjectChat = useCallback(
    (project: { id: string } | null) => {
      startNewChat(project ? resolveRailProject(project) : null);
    },
    [resolveRailProject, startNewChat],
  );
  const ActiveRailRender = activeRailContribution?.rail.Render;

  return (
    // lens-header-offset reserves space for the transparent AppHeader overlay above
    // (the rail-control buttons live in that strip). See PanelSurface for
    // the same pattern on chat / explorer / notes.
    <div className="lens-projects-rail lens-header-offset flex h-full w-full flex-col">
      {!activeRailContribution && (
        <>
          <div className="flex flex-col gap-0.5 px-2 py-2">
            <PrimaryRailNav
              ready={ready}
              onNewChat={() => startNewChat(null)}
              onSearch={closePage}
            />
            <div className="my-1 border-t border-white/[0.04]" />
            <ExtensionsNavGroup
              open={extensionsOpen}
              active={
                activePage === "extensions" || Boolean(activeExtensionPane)
              }
              activeExtensionSurfaceKey={activeExtensionSurfaceKey}
              extensionSurfaces={extensionSurfaces}
              onToggle={() => setExtensionsOpen((value) => !value)}
              onOpenExtensions={() => openPage("extensions")}
              onOpenExtensionSurface={(extensionId, surfaceId) => {
                openExtensionSurface(extensionId, surfaceId);
                closePage();
              }}
            />
            <div className="my-1 border-t border-white/[0.04]" />
            <AgentsNavGroup
              open={agentsOpen}
              active={
                activePage === "agents" ||
                activePage === "profiles" ||
                activePage === "scaffolds"
              }
              profilesActive={activePage === "profiles"}
              scaffoldsActive={activePage === "scaffolds"}
              onToggle={() => setAgentsOpen((value) => !value)}
              onOpenAgents={() => openPage("agents")}
              onOpenProfiles={() => openPage("profiles", { kind: "catalog" })}
              onOpenScaffolds={() => openPage("scaffolds", { kind: "catalog" })}
            />
          </div>

          <Separator />
        </>
      )}

      {activeRailContribution && activeExtensionPane && ActiveRailRender ? (
        <ActiveRailRender
          activePane={activeExtensionPane}
          addProjectFolder={addRailProjectFolder}
          contribution={activeRailContribution.rail}
          createProject={handleOpenCreateProject}
          extension={activeRailContribution.extension}
          newChatInProject={startNewRailProjectChat}
          openSurface={(surfaceId, params = {}, placement) => {
            const paneId = openExtensionSurface(
              activeRailContribution.extension.id,
              surfaceId,
              params,
              placement,
            );
            closePage();
            return paneId;
          }}
          projects={projects}
        />
      ) : (
        <ScrollArea className="flex-1">
          <SectionHeader
            label="Running sessions"
            open={runningOpen}
            onToggle={() => setRunningOpen((v) => !v)}
            right={<RunningCount count={runningSessions.length} />}
          />
          {runningOpen && (
            <div className="flex flex-col gap-0.5 px-2 py-1">
              {runningSessions.length === 0 ? (
                <div className="lens-rail-meta px-2 py-1 text-muted-foreground">
                  No running sessions.
                </div>
              ) : (
                runningSessions.map((s) => (
                  <SessionRow
                    key={s.id}
                    session={s}
                    pinned={isPinned(s.id)}
                    running
                    highlightActive={shouldHighlightSession(s, "running")}
                    projectName={
                      s.project_id
                        ? projectNameById.get(s.project_id)
                        : undefined
                    }
                    onTogglePin={() => togglePin(s.id)}
                    onRename={() => handleRenameSession(s)}
                    projectOptions={projects}
                    onAddToProject={() => handleAddSessionToProject(s)}
                    onMoveToProject={(project) =>
                      handleMoveSessionToProject(s, project)
                    }
                    onRemoveFromProject={
                      s.project_id
                        ? () => handleRemoveSessionFromProject(s)
                        : undefined
                    }
                    onGenerateName={() => handleGenerateSessionName(s)}
                    generatingName={generatingNameIds.has(s.id)}
                    onArchive={() => handleSetSessionArchived(s, true)}
                    deleting={EMPTY_SESSION_ID_SET.has(s.id)}
                    onOpen={() => openSession(s.id)}
                  />
                ))
              )}
            </div>
          )}

          <SectionHeader
            label="Pinned"
            open={pinnedOpen}
            onToggle={() => setPinnedOpen((v) => !v)}
          />
          {pinnedOpen && (
            <div className="flex flex-col gap-0.5 px-2 py-1">
              {pinnedSessions.length === 0 ? (
                <div className="lens-rail-meta px-2 py-1 text-muted-foreground">
                  Nothing pinned. Hover a session to pin it.
                </div>
              ) : (
                pinnedSessions.map((s) => (
                  <SessionRow
                    key={s.id}
                    session={s}
                    pinned
                    highlightActive={shouldHighlightSession(s, "pinned")}
                    projectName={
                      s.project_id
                        ? projectNameById.get(s.project_id)
                        : undefined
                    }
                    onTogglePin={() => togglePin(s.id)}
                    onRename={() => handleRenameSession(s)}
                    projectOptions={projects}
                    onAddToProject={() => handleAddSessionToProject(s)}
                    onMoveToProject={(project) =>
                      handleMoveSessionToProject(s, project)
                    }
                    onRemoveFromProject={
                      s.project_id
                        ? () => handleRemoveSessionFromProject(s)
                        : undefined
                    }
                    onGenerateName={() => handleGenerateSessionName(s)}
                    generatingName={generatingNameIds.has(s.id)}
                    onArchive={() => handleSetSessionArchived(s, true)}
                    deleting={EMPTY_SESSION_ID_SET.has(s.id)}
                    onOpen={() => openSession(s.id)}
                  />
                ))
              )}
            </div>
          )}

          <SectionHeader
            label="Projects"
            open={projectsOpen}
            onToggle={() => setProjectsOpen((v) => !v)}
            right={
              <button
                type="button"
                title="Create project"
                aria-label="Create project"
                onClick={handleOpenCreateProject}
                className="flex size-5 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                <FolderPlus className="size-3.5" />
              </button>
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
                        onTogglePin={togglePin}
                        onRenameSession={handleRenameSession}
                        projectOptions={projects}
                        shouldHighlightSession={(session) =>
                          shouldHighlightSession(session, "project")
                        }
                        onAddSessionToProject={handleAddSessionToProject}
                        onMoveSessionToProject={handleMoveSessionToProject}
                        onRemoveSessionFromProject={
                          handleRemoveSessionFromProject
                        }
                        onGenerateSessionName={handleGenerateSessionName}
                        onAddProjectFolder={handleAddProjectFolder}
                        onNewChatInProject={startNewChat}
                        generatingNameIds={generatingNameIds}
                        onArchiveSession={(session) =>
                          handleSetSessionArchived(session, true)
                        }
                        deletingSessionIds={EMPTY_SESSION_ID_SET}
                        activeAncestorIds={activeAncestorIds}
                        onOpenSession={openSession}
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
            onToggle={() => setSessionsOpen((v) => !v)}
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
                  isPinned={isPinned}
                  onTogglePin={togglePin}
                  onRenameSession={handleRenameSession}
                  projectNameById={projectNameById}
                  projectOptions={projects}
                  shouldHighlightSession={(session) =>
                    shouldHighlightSession(session, "sessions")
                  }
                  onAddSessionToProject={handleAddSessionToProject}
                  onMoveSessionToProject={handleMoveSessionToProject}
                  onRemoveSessionFromProject={handleRemoveSessionFromProject}
                  onGenerateSessionName={handleGenerateSessionName}
                  generatingNameIds={generatingNameIds}
                  onArchiveSession={(session) =>
                    handleSetSessionArchived(session, true)
                  }
                  deletingSessionIds={EMPTY_SESSION_ID_SET}
                  activeAncestorIds={activeAncestorIds}
                  onOpenSession={openSession}
                />
              ) : (
                profileGroups.map((g) => (
                  <SessionGroup
                    key={g.id}
                    group={g}
                    isPinned={isPinned}
                    onTogglePin={togglePin}
                    onRenameSession={handleRenameSession}
                    projectNameById={projectNameById}
                    projectOptions={projects}
                    shouldHighlightSession={(session) =>
                      shouldHighlightSession(session, "sessions")
                    }
                    onAddSessionToProject={handleAddSessionToProject}
                    onMoveSessionToProject={handleMoveSessionToProject}
                    onRemoveSessionFromProject={handleRemoveSessionFromProject}
                    onGenerateSessionName={handleGenerateSessionName}
                    generatingNameIds={generatingNameIds}
                    onArchiveSession={(session) =>
                      handleSetSessionArchived(session, true)
                    }
                    deletingSessionIds={EMPTY_SESSION_ID_SET}
                    activeAncestorIds={activeAncestorIds}
                    onOpenSession={openSession}
                  />
                ))
              )}
            </div>
          )}
        </ScrollArea>
      )}

      <Separator />
      <div className="px-2 py-2">
        <Button
          variant="ghost"
          size="sm"
          className="w-full justify-start gap-2"
          onClick={openSettingsPage}
        >
          <Settings className="size-4" />
          Settings
        </Button>
      </div>
      <CreateProjectModal
        open={createProjectModalOpen}
        onOpenChange={setCreateProjectModalOpen}
        onCreate={handleCreateProject}
        pickNativeFolderPath={windows.pickFolderPath}
      />
    </div>
  );
}
