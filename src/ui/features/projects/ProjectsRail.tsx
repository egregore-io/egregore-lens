import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { ScrollArea } from "@/ui/design/primitives";
import { Button } from "@/ui/design/primitives";
import { Separator } from "@/ui/design/primitives";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from "@/ui/design/primitives";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/ui/design/primitives";
import {
  ChevronDown,
  ChevronRight,
  Archive,
  ArchiveRestore,
  Bot,
  Eye,
  Folder,
  FolderMinus,
  FolderPlus,
  GitBranch,
  Loader2,
  MessageSquarePlus,
  MoreHorizontal,
  Pencil,
  Pin,
  PinOff,
  Settings,
  Sparkles,
  Trash2,
} from "lucide-react";
import { ProviderLogo } from "@/ui/components/ProviderLogo";
import { PretextText } from "@/ui/components/PretextText";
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
import {
  EMPTY_SESSION_ID_SET,
  type SessionView,
  VIEW_LABEL,
  projectAccentStyle,
  projectIconForValue,
} from "./projectRailData";
import { pickFolderPath } from "./projectRailFolders";
import {
  buildSessionTree,
  collectAncestorSessionIds,
  findProjectByName,
  formatRelative,
  groupByProvider,
  isAuxiliarySession,
  isPlaceholderSessionTitle,
  isPrimaryContinuationSession,
  normalizeProjectName,
  prettyProvider,
  projectFolderResourceInput,
  traceProjectsRail,
  upsertProject,
  type SessionGroup as SessionGroupData,
  type SessionTreeNode,
} from "./projectRailUtils";
import { usePinnedSessions } from "./usePinnedSessions";
import { CreateProjectModal } from "./CreateProjectModal";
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
        const previousById = new Map(prev.map((session) => [session.id, session]));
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
    window.addEventListener("lens:optimistic-session-upsert", onOptimisticSession);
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
        prev.map((item) => (item.id === session.id ? { ...item, title } : item)),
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
        setSessionsError(`${archived ? "Archive" : "Restore"} failed: ${String(e)}`);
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
  const handleCreateProject = useCallback(async (
    name: string,
    folderPaths: string[],
    options?: { color?: string | null; icon?: string | null },
  ) => {
    const projectName = normalizeProjectName(name);
    if (!projectName) throw new Error("Project name is required.");
    const existing = projectByNormalizedName.get(projectName.toLocaleLowerCase());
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
  }, [archivePort, projectByNormalizedName, refresh]);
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
        ? projectNameById.get(session.project_id) ?? ""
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
  ].find((pane) => pane.id === windows.activePaneId && pane.kind === "extension");
  const activeExtensionSurfaceKey = activeExtensionPane?.id ?? null;
  const activeRailContribution =
    activeExtensionPane && activeExtensionPane.extensionId && activeExtensionPane.surfaceId
      ? extensionRailContributions.find(
          ({ extension, rail }) =>
            extension.id === activeExtensionPane.extensionId &&
            rail.surfaceId === activeExtensionPane.surfaceId,
        ) ?? null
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
              active={activePage === "extensions" || Boolean(activeExtensionPane)}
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
                  projectName={s.project_id ? projectNameById.get(s.project_id) : undefined}
                  onTogglePin={() => togglePin(s.id)}
                  onRename={() => handleRenameSession(s)}
                  projectOptions={projects}
                  onAddToProject={() => handleAddSessionToProject(s)}
                  onMoveToProject={(project) => handleMoveSessionToProject(s, project)}
                  onRemoveFromProject={
                    s.project_id ? () => handleRemoveSessionFromProject(s) : undefined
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
                  projectName={s.project_id ? projectNameById.get(s.project_id) : undefined}
                  onTogglePin={() => togglePin(s.id)}
                  onRename={() => handleRenameSession(s)}
                  projectOptions={projects}
                  onAddToProject={() => handleAddSessionToProject(s)}
                  onMoveToProject={(project) => handleMoveSessionToProject(s, project)}
                  onRemoveFromProject={
                    s.project_id ? () => handleRemoveSessionFromProject(s) : undefined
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
                      onRemoveSessionFromProject={handleRemoveSessionFromProject}
                      onGenerateSessionName={handleGenerateSessionName}
                      onAddProjectFolder={handleAddProjectFolder}
                      onNewChatInProject={startNewChat}
                      generatingNameIds={generatingNameIds}
                      onArchiveSession={(session) => handleSetSessionArchived(session, true)}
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
                onArchiveSession={(session) => handleSetSessionArchived(session, true)}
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
                  onArchiveSession={(session) => handleSetSessionArchived(session, true)}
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

function ProjectOverflowMenu({
  onAddFolder,
  onOpenProject,
}: {
  onAddFolder: () => void;
  onOpenProject?: () => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          title="Project actions"
          aria-label="Project actions"
          className="flex size-5 shrink-0 items-center justify-center rounded opacity-0 hover:bg-background/80 group-hover/project:opacity-100 focus:opacity-100 data-[state=open]:opacity-100"
        >
          <MoreHorizontal className="size-3.5" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-40">
        {onOpenProject && (
          <DropdownMenuItem onSelect={onOpenProject}>
            <Folder className="mr-2 size-3.5" />
            Open project
          </DropdownMenuItem>
        )}
        <DropdownMenuItem onSelect={onAddFolder}>
          <FolderPlus className="mr-2 size-3.5" />
          Add folder
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function SectionHeader({
  label,
  right,
  onToggle,
}: {
  label: string;
  right?: React.ReactNode;
  open?: boolean;
  onToggle?: () => void;
}) {
  return (
    <div className="lens-rail-section flex items-center justify-between gap-2 px-3 pt-5 pb-1 text-muted-foreground">
      <button
        type="button"
        onClick={onToggle}
        disabled={!onToggle}
        className="flex flex-1 items-center gap-1 text-left hover:text-foreground disabled:cursor-default"
      >
        <span>{label}</span>
      </button>
      {right}
    </div>
  );
}

function RunningCount({ count }: { count: number }) {
  if (count === 0) {
    return (
      <span className="lens-rail-tiny inline-flex h-5 items-center rounded px-1.5 normal-case tracking-normal text-muted-foreground">
        0
      </span>
    );
  }

  return (
    <span className="lens-rail-tiny inline-flex h-5 items-center gap-1 rounded px-1.5 normal-case tracking-normal text-sky-300">
      <Loader2 className="size-3 animate-spin" />
      {count}
    </span>
  );
}

function SessionViewToggle({
  view,
  onChange,
}: {
  view: SessionView;
  onChange: (v: SessionView) => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          title="Sort sessions"
          className="lens-rail-tiny flex h-5 items-center gap-0.5 rounded px-1 normal-case tracking-normal text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <span>{VIEW_LABEL[view]}</span>
          <ChevronDown className="size-3" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuRadioGroup
          value={view}
          onValueChange={(v) => onChange(v as SessionView)}
        >
          <DropdownMenuRadioItem value="recent">
            Recent (date)
          </DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="by-profile">
            Group by profile
          </DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function ProjectGroup({
  project,
  sessions,
  projectNameById,
  projectOptions,
  shouldHighlightSession,
  isPinned,
  onTogglePin,
  onRenameSession,
  onAddSessionToProject,
  onMoveSessionToProject,
  onRemoveSessionFromProject,
  onGenerateSessionName,
  onAddProjectFolder,
  onNewChatInProject,
  generatingNameIds,
  onArchiveSession,
  onDeleteSession,
  deletingSessionIds,
  activeAncestorIds,
  onOpenSession,
}: {
  project: ProjectMeta;
  sessions: SessionMeta[];
  projectNameById: Map<string, string>;
  projectOptions: ProjectMeta[];
  shouldHighlightSession: (session: SessionMeta) => boolean;
  isPinned: (id: string) => boolean;
  onTogglePin: (id: string) => void;
  onRenameSession: (session: SessionMeta) => void;
  onAddSessionToProject: (session: SessionMeta) => void;
  onMoveSessionToProject: (session: SessionMeta, project: ProjectMeta) => void;
  onRemoveSessionFromProject: (session: SessionMeta) => void;
  onGenerateSessionName: (session: SessionMeta) => void;
  onAddProjectFolder: (project: ProjectMeta) => void;
  onNewChatInProject: (project: ProjectMeta) => void;
  generatingNameIds: Set<string>;
  onArchiveSession?: (session: SessionMeta) => void;
  onDeleteSession?: (session: SessionMeta) => void;
  deletingSessionIds: Set<string>;
  activeAncestorIds: Set<string>;
  onOpenSession: (id: string) => void;
}) {
  const [open, setOpen] = useState(true);
  const tree = useMemo(() => buildSessionTree(sessions), [sessions]);
  const ProjectIcon = projectIconForValue(project.icon);
  const accentStyle = projectAccentStyle(project);

  return (
    <div className="flex flex-col">
      <div className="lens-rail-label group/project grid grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-1 rounded-md px-2 py-1 text-muted-foreground hover:bg-accent hover:text-foreground">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="grid min-w-0 grid-cols-[1rem_minmax(0,1fr)] items-center gap-1 text-left"
        >
          <ChevronRight
            className={`size-3.5 transition-transform ${open ? "rotate-90" : ""}`}
          />
          <span className="flex min-w-0 items-center gap-1.5">
            <ProjectIcon className="size-3.5 shrink-0" style={accentStyle} />
            <PretextText className="min-w-0 flex-1 overflow-hidden">
              {project.name}
            </PretextText>
          </span>
        </button>
        <ProjectOverflowMenu onAddFolder={() => onAddProjectFolder(project)} />
        <button
          type="button"
          title="New chat in project"
          aria-label={`New chat in ${project.name}`}
          className="flex size-5 items-center justify-center rounded opacity-0 hover:bg-background/80 group-hover/project:opacity-100 focus:opacity-100"
          onClick={() => onNewChatInProject(project)}
        >
          <MessageSquarePlus className="size-3.5" />
        </button>
      </div>
      {open && (
        <div className="ml-4 flex flex-col gap-0.5 border-l border-border/50 py-0.5 pl-2">
          {sessions.length === 0 ? (
            <button
              type="button"
              className="lens-rail-meta flex items-center gap-2 rounded px-2 py-1 text-left text-muted-foreground hover:bg-accent hover:text-foreground"
              onClick={() => onNewChatInProject(project)}
            >
              <MessageSquarePlus className="size-3.5" />
              <span>New chat</span>
            </button>
          ) : (
            <SessionTreeList
              nodes={tree}
              isPinned={isPinned}
              onTogglePin={onTogglePin}
              onRenameSession={onRenameSession}
              projectNameById={projectNameById}
              projectOptions={projectOptions}
              shouldHighlightSession={shouldHighlightSession}
              onAddSessionToProject={onAddSessionToProject}
              onMoveSessionToProject={onMoveSessionToProject}
              onRemoveSessionFromProject={onRemoveSessionFromProject}
              onGenerateSessionName={onGenerateSessionName}
              generatingNameIds={generatingNameIds}
              onArchiveSession={onArchiveSession}
              onDeleteSession={onDeleteSession}
              deletingSessionIds={deletingSessionIds}
              activeAncestorIds={activeAncestorIds}
              onOpenSession={onOpenSession}
            />
          )}
        </div>
      )}
    </div>
  );
}

function SessionGroup({
  group,
  isPinned,
  onTogglePin,
  onRenameSession,
  projectNameById,
  projectOptions,
  shouldHighlightSession,
  onAddSessionToProject,
  onMoveSessionToProject,
  onRemoveSessionFromProject,
  onGenerateSessionName,
  generatingNameIds,
  onArchiveSession,
  onDeleteSession,
  deletingSessionIds,
  activeAncestorIds,
  onOpenSession,
}: {
  group: SessionGroupData;
  isPinned: (id: string) => boolean;
  onTogglePin: (id: string) => void;
  onRenameSession: (session: SessionMeta) => void;
  projectNameById: Map<string, string>;
  projectOptions: ProjectMeta[];
  shouldHighlightSession: (session: SessionMeta) => boolean;
  onAddSessionToProject: (session: SessionMeta) => void;
  onMoveSessionToProject: (session: SessionMeta, project: ProjectMeta) => void;
  onRemoveSessionFromProject: (session: SessionMeta) => void;
  onGenerateSessionName: (session: SessionMeta) => void;
  generatingNameIds: Set<string>;
  onArchiveSession?: (session: SessionMeta) => void;
  onDeleteSession?: (session: SessionMeta) => void;
  deletingSessionIds: Set<string>;
  activeAncestorIds: Set<string>;
  onOpenSession: (id: string) => void;
}) {
  const [open, setOpen] = useState(true);
  const SHOW_LIMIT = 4;
  const [expanded, setExpanded] = useState(false);
  const visible = expanded
    ? group.sessions
    : group.sessions.slice(0, SHOW_LIMIT);
  const hidden = group.sessions.length - visible.length;
  const tree = useMemo(() => buildSessionTree(visible), [visible]);
  const providerKey = group.sessions[0]?.provider ?? "";

  return (
    <div className="flex flex-col">
      <button
        onClick={() => setOpen((v) => !v)}
        className="lens-rail-label flex items-center gap-1 rounded-md px-2 py-1 hover:bg-accent"
      >
        <ChevronRight
          className={`size-3.5 text-muted-foreground transition-transform ${
            open ? "rotate-90" : ""
          }`}
        />
        {providerKey ? (
          <ProviderLogo providerKey={providerKey} size={14} className="text-muted-foreground" />
        ) : (
          <Folder className="size-3.5 text-muted-foreground" />
        )}
        <PretextText className="min-w-0 flex-1 overflow-hidden text-left">
          {group.name}
        </PretextText>
      </button>
      {open && (
        <div className="ml-4 flex flex-col gap-0.5 border-l border-border/50 pl-2 py-0.5">
          <SessionTreeList
            nodes={tree}
            isPinned={isPinned}
            onTogglePin={onTogglePin}
            onRenameSession={onRenameSession}
            projectNameById={projectNameById}
            projectOptions={projectOptions}
            shouldHighlightSession={shouldHighlightSession}
            onAddSessionToProject={onAddSessionToProject}
            onMoveSessionToProject={onMoveSessionToProject}
            onRemoveSessionFromProject={onRemoveSessionFromProject}
            onGenerateSessionName={onGenerateSessionName}
            generatingNameIds={generatingNameIds}
            onArchiveSession={onArchiveSession}
            onDeleteSession={onDeleteSession}
            deletingSessionIds={deletingSessionIds}
            activeAncestorIds={activeAncestorIds}
            onOpenSession={onOpenSession}
          />
          {hidden > 0 && (
            <button
              onClick={() => setExpanded(true)}
              className="lens-rail-section px-2 py-1 text-left text-muted-foreground hover:text-foreground"
            >
              Show more ({hidden})
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function SessionTreeList({
  nodes,
  connected = false,
  isPinned,
  onTogglePin,
  onRenameSession,
  projectNameById,
  projectOptions,
  shouldHighlightSession,
  onAddSessionToProject,
  onMoveSessionToProject,
  onRemoveSessionFromProject,
  onGenerateSessionName,
  generatingNameIds,
  onArchiveSession,
  onDeleteSession,
  deletingSessionIds,
  activeAncestorIds,
  onOpenSession,
}: {
  nodes: SessionTreeNode[];
  connected?: boolean;
  isPinned: (id: string) => boolean;
  onTogglePin: (id: string) => void;
  onRenameSession: (session: SessionMeta) => void;
  projectNameById: Map<string, string>;
  projectOptions: ProjectMeta[];
  shouldHighlightSession: (session: SessionMeta) => boolean;
  onAddSessionToProject: (session: SessionMeta) => void;
  onMoveSessionToProject: (session: SessionMeta, project: ProjectMeta) => void;
  onRemoveSessionFromProject: (session: SessionMeta) => void;
  onGenerateSessionName: (session: SessionMeta) => void;
  generatingNameIds: Set<string>;
  onArchiveSession?: (session: SessionMeta) => void;
  onDeleteSession?: (session: SessionMeta) => void;
  deletingSessionIds: Set<string>;
  activeAncestorIds: Set<string>;
  onOpenSession: (id: string) => void;
}) {
  const hasActiveListPath = nodes.some(
    (node) => activeAncestorIds.has(node.session.id) || Boolean(node.session.is_current),
  );

  return (
    <div className="relative min-w-0">
      {connected && (
        <span
          className={`pointer-events-none absolute -left-2 -top-3 bottom-4 z-10 w-px ${
            hasActiveListPath ? "bg-foreground/70" : "bg-border/50"
          }`}
        />
      )}
      {nodes.map((node) => {
        const isActiveBranchPath =
          activeAncestorIds.has(node.session.id) || Boolean(node.session.is_current);
        return (
          <div key={node.session.id} className="relative min-w-0">
            {connected && (
              <>
                <svg
                  aria-hidden="true"
                  className={`pointer-events-none absolute -left-2 top-0 z-10 h-8 w-10 overflow-visible ${
                    isActiveBranchPath ? "text-foreground/70" : "text-border/60"
                  }`}
                  viewBox="0 0 40 32"
                  fill="none"
                >
                  <path
                    d="M0 8 C0 13 5 16 12 16 H36"
                    stroke="currentColor"
                    strokeLinecap="round"
                    strokeWidth="1"
                    vectorEffect="non-scaling-stroke"
                  />
                </svg>
                <span
                  className={`pointer-events-none absolute left-[1.75rem] top-[0.8125rem] z-10 size-1.5 rounded-full border ${
                    isActiveBranchPath
                      ? "border-foreground bg-foreground"
                      : "border-border/70 bg-card"
                  }`}
                />
              </>
            )}
            <SessionTreeItem
              node={node}
              isPinned={isPinned}
              onTogglePin={onTogglePin}
              onRenameSession={onRenameSession}
              projectNameById={projectNameById}
              projectOptions={projectOptions}
              shouldHighlightSession={shouldHighlightSession}
              onAddSessionToProject={onAddSessionToProject}
              onMoveSessionToProject={onMoveSessionToProject}
              onRemoveSessionFromProject={onRemoveSessionFromProject}
              onGenerateSessionName={onGenerateSessionName}
              generatingNameIds={generatingNameIds}
              onArchiveSession={onArchiveSession}
              onDeleteSession={onDeleteSession}
              deletingSessionIds={deletingSessionIds}
              activeAncestorIds={activeAncestorIds}
              onOpenSession={onOpenSession}
            />
          </div>
        );
      })}
    </div>
  );
}

function SessionTreeItem({
  node,
  isPinned,
  onTogglePin,
  onRenameSession,
  projectNameById,
  projectOptions,
  shouldHighlightSession,
  onAddSessionToProject,
  onMoveSessionToProject,
  onRemoveSessionFromProject,
  onGenerateSessionName,
  generatingNameIds,
  onArchiveSession,
  onDeleteSession,
  deletingSessionIds,
  activeAncestorIds,
  onOpenSession,
}: {
  node: SessionTreeNode;
  isPinned: (id: string) => boolean;
  onTogglePin: (id: string) => void;
  onRenameSession: (session: SessionMeta) => void;
  projectNameById: Map<string, string>;
  projectOptions: ProjectMeta[];
  shouldHighlightSession: (session: SessionMeta) => boolean;
  onAddSessionToProject: (session: SessionMeta) => void;
  onMoveSessionToProject: (session: SessionMeta, project: ProjectMeta) => void;
  onRemoveSessionFromProject: (session: SessionMeta) => void;
  onGenerateSessionName: (session: SessionMeta) => void;
  generatingNameIds: Set<string>;
  onArchiveSession?: (session: SessionMeta) => void;
  onDeleteSession?: (session: SessionMeta) => void;
  deletingSessionIds: Set<string>;
  activeAncestorIds: Set<string>;
  onOpenSession: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [auxiliariesOpen, setAuxiliariesOpen] = useState(false);
  const { session, children } = node;
  const forkChildren = useMemo(
    () =>
      children.filter(
        (child) =>
          !isAuxiliarySession(child.session) &&
          !isPrimaryContinuationSession(child.session),
      ),
    [children],
  );
  const auxiliaryChildren = useMemo(
    () => children.filter((child) => isAuxiliarySession(child.session)),
    [children],
  );
  const hasForkChildren = forkChildren.length > 0;
  const hasAuxiliaryChildren = auxiliaryChildren.length > 0;
  const hasActiveDescendant = activeAncestorIds.has(session.id);
  const openSession = useCallback(() => {
    onOpenSession(session.id);
  }, [onOpenSession, session.id]);

  return (
    <div className="flex min-w-0 flex-col">
      <div className="min-w-0">
        <SessionRow
          session={session}
          pinned={isPinned(session.id)}
          highlightActive={shouldHighlightSession(session)}
          projectName={session.project_id ? projectNameById.get(session.project_id) : undefined}
          branchCount={forkChildren.length}
          branchesOpen={open}
          hasActiveBranch={hasActiveDescendant && hasForkChildren}
          onToggleBranches={hasForkChildren ? () => setOpen((v) => !v) : undefined}
          auxiliaryCount={auxiliaryChildren.length}
          auxiliariesOpen={auxiliariesOpen}
          hasActiveAuxiliary={hasActiveDescendant && hasAuxiliaryChildren}
          onToggleAuxiliaries={
            hasAuxiliaryChildren ? () => setAuxiliariesOpen((v) => !v) : undefined
          }
          onTogglePin={() => onTogglePin(session.id)}
          onRename={() => onRenameSession(session)}
          projectOptions={projectOptions}
          onAddToProject={() => onAddSessionToProject(session)}
          onMoveToProject={(project) => onMoveSessionToProject(session, project)}
          onRemoveFromProject={
            session.project_id ? () => onRemoveSessionFromProject(session) : undefined
          }
          onGenerateName={() => onGenerateSessionName(session)}
          generatingName={generatingNameIds.has(session.id)}
          onArchive={onArchiveSession ? () => onArchiveSession(session) : undefined}
          onDelete={onDeleteSession ? () => onDeleteSession(session) : undefined}
          deleting={deletingSessionIds.has(session.id)}
          onOpen={openSession}
        />
      </div>
      {hasForkChildren && open && (
        <div className="relative ml-5 mt-0.5 flex min-w-0 flex-col py-0.5 pl-4 pr-1">
          <SessionTreeList
            nodes={forkChildren}
            connected
            isPinned={isPinned}
            onTogglePin={onTogglePin}
            onRenameSession={onRenameSession}
            projectNameById={projectNameById}
            projectOptions={projectOptions}
            shouldHighlightSession={shouldHighlightSession}
            onAddSessionToProject={onAddSessionToProject}
            onMoveSessionToProject={onMoveSessionToProject}
            onRemoveSessionFromProject={onRemoveSessionFromProject}
            onGenerateSessionName={onGenerateSessionName}
            generatingNameIds={generatingNameIds}
            onArchiveSession={onArchiveSession}
            onDeleteSession={onDeleteSession}
            deletingSessionIds={deletingSessionIds}
            activeAncestorIds={activeAncestorIds}
            onOpenSession={onOpenSession}
          />
        </div>
      )}
      {hasAuxiliaryChildren && auxiliariesOpen && (
        <div className="relative ml-5 mt-0.5 flex min-w-0 flex-col py-0.5 pl-4 pr-1">
          <div className="lens-rail-tiny mb-0.5 flex items-center gap-1 px-2 text-amber-300/80">
            <Eye className="size-3" />
            Auxiliaries
          </div>
          <SessionTreeList
            nodes={auxiliaryChildren}
            connected
            isPinned={isPinned}
            onTogglePin={onTogglePin}
            onRenameSession={onRenameSession}
            projectNameById={projectNameById}
            projectOptions={projectOptions}
            shouldHighlightSession={shouldHighlightSession}
            onAddSessionToProject={onAddSessionToProject}
            onMoveSessionToProject={onMoveSessionToProject}
            onRemoveSessionFromProject={onRemoveSessionFromProject}
            onGenerateSessionName={onGenerateSessionName}
            generatingNameIds={generatingNameIds}
            onArchiveSession={onArchiveSession}
            onDeleteSession={onDeleteSession}
            deletingSessionIds={deletingSessionIds}
            activeAncestorIds={activeAncestorIds}
            onOpenSession={onOpenSession}
          />
        </div>
      )}
    </div>
  );
}

function SessionRow({
  session,
  pinned = false,
  running = false,
  deleting = false,
  generatingName = false,
  highlightActive = true,
  projectName,
  branchCount = 0,
  branchesOpen = false,
  hasActiveBranch = false,
  auxiliaryCount = 0,
  auxiliariesOpen = false,
  hasActiveAuxiliary = false,
  onOpen,
  onTogglePin,
  onToggleBranches,
  onToggleAuxiliaries,
  onRename,
  projectOptions = [],
  onAddToProject,
  onMoveToProject,
  onRemoveFromProject,
  onGenerateName,
  onArchive,
  onRestore,
  onDelete,
}: {
  session: SessionMeta;
  pinned?: boolean;
  running?: boolean;
  deleting?: boolean;
  generatingName?: boolean;
  highlightActive?: boolean;
  projectName?: string;
  branchCount?: number;
  branchesOpen?: boolean;
  hasActiveBranch?: boolean;
  auxiliaryCount?: number;
  auxiliariesOpen?: boolean;
  hasActiveAuxiliary?: boolean;
  onOpen: () => void;
  onTogglePin?: () => void;
  onToggleBranches?: () => void;
  onToggleAuxiliaries?: () => void;
  onRename?: () => void;
  projectOptions?: ProjectMeta[];
  onAddToProject?: () => void;
  onMoveToProject?: (project: ProjectMeta) => void;
  onRemoveFromProject?: () => void;
  onGenerateName?: () => void;
  onArchive?: () => void;
  onRestore?: () => void;
  onDelete?: () => void;
}) {
  const isRunning = running || Boolean(session.is_running);
  const isAuxiliaryBranch = session.branch_kind === "auxiliary";
  const { sessionId: activeSessionId } = useChatPort();
  const isActive =
    highlightActive && (activeSessionId === session.id || session.is_current);
  const providerLabel = session.provider ? prettyProvider(session.provider) : "unknown provider";
  const [menuResetKey, setMenuResetKey] = useState(0);
  const hoverCloseTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearDelayedClose = useCallback(() => {
    if (hoverCloseTimer.current !== null) {
      clearTimeout(hoverCloseTimer.current);
      hoverCloseTimer.current = null;
    }
  }, []);
  const closeMenu = useCallback(() => {
    clearDelayedClose();
    setMenuResetKey((key) => key + 1);
  }, [clearDelayedClose]);
  const scheduleDelayedClose = useCallback(() => {
    clearDelayedClose();
    hoverCloseTimer.current = setTimeout(() => {
      hoverCloseTimer.current = null;
      closeMenu();
    }, 1000);
  }, [clearDelayedClose, closeMenu]);
  const runMenuAction = useCallback(
    (action?: () => void) => {
      if (!action) return;
      flushSync(closeMenu);
      action();
    },
    [closeMenu],
  );
  const projectMenuProjects = useMemo(
    () =>
      [...projectOptions].sort((a, b) =>
        a.name.localeCompare(b.name, undefined, { sensitivity: "base" }),
      ),
    [projectOptions],
  );
  useEffect(() => clearDelayedClose, [clearDelayedClose]);

  return (
    <ContextMenu
      key={menuResetKey}
      onOpenChange={() => {
        clearDelayedClose();
      }}
    >
      <ContextMenuTrigger asChild>
        <div
          className={`lens-rail-label group grid w-full min-w-0 grid-cols-[1.25rem_minmax(0,1fr)_5.25rem] items-center gap-1.5 overflow-hidden rounded px-2 py-1 hover:bg-accent ${
            isActive ? "bg-accent text-foreground" : "text-muted-foreground"
          }`}
        >
          <div className="flex size-5 items-center justify-center">
            {isAuxiliaryBranch ? (
              <span
                title={`${session.auxiliary_kind ?? "Auxiliary"} branch`}
                className="flex size-5 items-center justify-center rounded text-amber-300"
              >
                <Eye className="size-3.5" />
              </span>
            ) : onTogglePin ? (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onTogglePin();
                }}
                title={pinned ? "Unpin" : "Pin"}
                aria-label={pinned ? "Unpin session" : "Pin session"}
                // Always visible when pinned (so the user can find what's
                // pinned at a glance); otherwise reveal on row hover.
                className={`flex size-5 items-center justify-center rounded text-muted-foreground hover:bg-secondary hover:text-foreground ${
                  pinned ? "opacity-100" : "opacity-0 group-hover:opacity-100"
                }`}
              >
                {pinned ? <PinOff className="size-3" /> : <Pin className="size-3" />}
              </button>
            ) : null}
          </div>
          <button
            type="button"
            onClick={onOpen}
            title={`${session.title} · ${providerLabel}`}
            className="flex min-w-0 items-center gap-2 overflow-hidden text-left"
          >
            {isRunning && (
              <Loader2 className="size-3 shrink-0 animate-spin text-sky-300" />
            )}
            {session.provider ? (
              <ProviderLogo
                providerKey={session.provider}
                size={14}
                className="shrink-0 text-muted-foreground"
              />
            ) : (
              <Bot className="size-3.5 shrink-0 text-muted-foreground" />
            )}
            <PretextText className="min-w-0 flex-1 overflow-hidden">
              {session.title}
            </PretextText>
          </button>
          <div className="relative flex h-5 min-w-0 items-center justify-end gap-1 overflow-hidden">
            {onToggleBranches && branchCount > 0 && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onToggleBranches();
                }}
                title={branchesOpen ? "Hide forks" : "View forks"}
                aria-label={branchesOpen ? "Hide forks" : "View forks"}
                className={`flex size-5 shrink-0 items-center justify-center rounded transition-colors hover:bg-secondary hover:text-foreground ${
                  branchesOpen || hasActiveBranch
                    ? "text-foreground"
                    : "text-muted-foreground"
                }`}
              >
                <GitBranch className="size-3" />
              </button>
            )}
            {onToggleAuxiliaries && auxiliaryCount > 0 && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onToggleAuxiliaries();
                }}
                title={auxiliariesOpen ? "Hide auxiliaries" : "Show auxiliaries"}
                aria-label={auxiliariesOpen ? "Hide auxiliaries" : "Show auxiliaries"}
                className={`flex size-5 shrink-0 items-center justify-center rounded transition-colors hover:bg-secondary hover:text-foreground ${
                  auxiliariesOpen || hasActiveAuxiliary
                    ? "text-amber-300"
                    : "text-muted-foreground"
                }`}
              >
                <Eye className="size-3" />
              </button>
            )}
            {generatingName ? (
              <Loader2 className="size-3 animate-spin text-sky-300" />
            ) : (
              <span
                className={`lens-rail-meta truncate transition-opacity ${
                  onArchive || onDelete ? "group-hover:opacity-0" : ""
                } ${deleting ? "opacity-0" : ""} ${
                  isRunning ? "text-sky-300" : "text-muted-foreground"
                }`}
              >
                {isRunning ? "running" : formatRelative(session.updated_at)}
              </span>
            )}
            {(onArchive || onDelete) && !generatingName && (
              <button
                type="button"
                onPointerDown={(e) => {
                  e.stopPropagation();
                }}
                onClick={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  if (deleting) return;
                  if (onArchive) onArchive();
                  else onDelete?.();
                }}
                disabled={deleting}
                title={onArchive ? "Archive" : "Delete"}
                aria-label={`${onArchive ? "Archive" : "Delete"} session ${session.title}`}
                className={`pointer-events-auto absolute right-0 z-20 flex size-5 items-center justify-center rounded text-muted-foreground transition-opacity disabled:opacity-70 ${
                  onArchive
                    ? "hover:bg-secondary hover:text-foreground"
                    : "hover:bg-destructive/15 hover:text-destructive"
                } ${
                  deleting ? "opacity-100" : "opacity-0 group-hover:opacity-100"
                }`}
              >
                {deleting ? (
                  <Loader2 className="size-3 animate-spin" />
                ) : onArchive ? (
                  <Archive className="size-3" />
                ) : (
                  <Trash2 className="size-3" />
                )}
              </button>
            )}
          </div>
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent
        onPointerEnter={clearDelayedClose}
        onPointerLeave={scheduleDelayedClose}
      >
        {onToggleBranches && branchCount > 0 && (
          <ContextMenuItem
            onSelect={(event) => {
              event.preventDefault();
              runMenuAction(onToggleBranches);
            }}
          >
            <GitBranch className="size-4" />
            {branchesOpen ? "Hide forks" : "View forks"}
          </ContextMenuItem>
        )}
        {onToggleAuxiliaries && auxiliaryCount > 0 && (
          <ContextMenuItem
            onSelect={(event) => {
              event.preventDefault();
              runMenuAction(onToggleAuxiliaries);
            }}
          >
            <Eye className="size-4" />
            {auxiliariesOpen ? "Hide auxiliaries" : "Show auxiliaries"}
          </ContextMenuItem>
        )}
        {((onToggleBranches && branchCount > 0) ||
          (onToggleAuxiliaries && auxiliaryCount > 0)) && (
          <ContextMenuSeparator />
        )}
        {onRename && (
          <ContextMenuItem
            onSelect={(event) => {
              event.preventDefault();
              runMenuAction(onRename);
            }}
          >
            <Pencil className="size-4" />
            Rename
          </ContextMenuItem>
        )}
        {(onAddToProject || onMoveToProject) && projectMenuProjects.length === 0 && (
          <ContextMenuItem
            onSelect={(event) => {
              event.preventDefault();
              runMenuAction(onAddToProject);
            }}
          >
            <FolderPlus className="size-4" />
            {projectName ? "Move to project" : "Add to project"}
          </ContextMenuItem>
        )}
        {(onAddToProject || onMoveToProject) && projectMenuProjects.length > 0 && (
          <ContextMenuSub>
            <ContextMenuSubTrigger className="gap-2">
              <FolderPlus className="size-4" />
              {projectName ? "Move to project" : "Add to project"}
            </ContextMenuSubTrigger>
            <ContextMenuSubContent
              className="max-h-72 min-w-56 overflow-y-auto"
              onPointerEnter={clearDelayedClose}
              onPointerLeave={scheduleDelayedClose}
            >
              {projectMenuProjects.map((project) => (
                <ContextMenuItem
                  key={project.id}
                  disabled={project.id === session.project_id}
                  onSelect={(event) => {
                    event.preventDefault();
                    runMenuAction(() => onMoveToProject?.(project));
                  }}
                >
                  {(() => {
                    const ProjectIcon = projectIconForValue(project.icon);
                    return (
                      <ProjectIcon
                        className="size-4"
                        style={projectAccentStyle(project)}
                      />
                    );
                  })()}
                  <PretextText className="block w-48 overflow-hidden">
                    {project.name}
                  </PretextText>
                </ContextMenuItem>
              ))}
              {onAddToProject && (
                <>
                  <ContextMenuSeparator />
                  <ContextMenuItem
                    onSelect={(event) => {
                      event.preventDefault();
                      runMenuAction(onAddToProject);
                    }}
                  >
                    <FolderPlus className="size-4" />
                    New project...
                  </ContextMenuItem>
                </>
              )}
            </ContextMenuSubContent>
          </ContextMenuSub>
        )}
        {session.project_id && onRemoveFromProject && (
          <ContextMenuItem
            onSelect={(event) => {
              event.preventDefault();
              runMenuAction(onRemoveFromProject);
            }}
          >
            <FolderMinus className="size-4" />
            Remove from project
          </ContextMenuItem>
        )}
        {onGenerateName && (
          <ContextMenuItem
            disabled={generatingName}
            onSelect={(event) => {
              event.preventDefault();
              if (!generatingName) runMenuAction(onGenerateName);
            }}
          >
            <Sparkles className="size-4" />
            Generate name
          </ContextMenuItem>
        )}
        {onArchive && (
          <ContextMenuItem
            onSelect={(event) => {
              event.preventDefault();
              runMenuAction(onArchive);
            }}
          >
            <Archive className="size-4" />
            Archive
          </ContextMenuItem>
        )}
        {onRestore && (
          <ContextMenuItem
            onSelect={(event) => {
              event.preventDefault();
              runMenuAction(onRestore);
            }}
          >
            <ArchiveRestore className="size-4" />
            Restore
          </ContextMenuItem>
        )}
        {(onRename ||
          onAddToProject ||
          onRemoveFromProject ||
          onGenerateName ||
          onArchive ||
          onRestore) &&
          onDelete && <ContextMenuSeparator />}
        {onDelete && (
          <ContextMenuItem
            variant="destructive"
            disabled={deleting}
            onSelect={(event) => {
              event.preventDefault();
              if (!deleting) runMenuAction(onDelete);
            }}
          >
            {deleting ? (
              <Loader2 className="size-4 animate-spin" />
            ) : (
              <Trash2 className="size-4" />
            )}
            Delete
          </ContextMenuItem>
        )}
      </ContextMenuContent>
    </ContextMenu>
  );
}
