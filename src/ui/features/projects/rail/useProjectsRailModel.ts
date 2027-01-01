import { showSettingsList } from "@/ui/features/app-pages/settings/settingsShellStore";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { ProjectMeta, SessionMeta } from "@/ports";
import { humanErrorMessage } from "@/lib/humanErrors";
import {
  getExtensionSurface,
  listRegisteredProjectIntegrations,
  useOpenExtensionSurface,
} from "@/stores/extensions";
import {
  surfaceContributionIsExclusive,
  runRailSurfaceOpen,
} from "./extensionSurfaceClaim";
import { egregoreChatEnabled } from "@/lib/buildFeatures";
import { toast } from "@/stores/toasts";
import { useChatPort } from "@/stores/session/sessions";
import { useSettings } from "@/stores/workbench/appChrome";
import { useLayoutPort } from "@/stores/workbench/layout";
import type { SurfaceInstance, WorkbenchLayoutState } from "@/ui/workbench/protocol/tiling";
import { usePaneNavigation, useWindowPort } from "@/stores/workbench/windows";
import { openOverlay } from "@/stores/workbench/overlays/overlayStore";
import {
  APP_PANE_CONTRIBUTION_IDS,
  activePaneContributionIdForState,
  type AppPaneContributionId,
} from "@/ui/workbench/protocol";
import { type SessionView } from "../projectRailData";
import type { InventoryWitness } from "@/ui/extensions/projects-dashboard/projectWaitingRequests";
import { pickFolderPath } from "../projectRailFolders";
import { useProjectRailSlots } from "../projectRailSlots";
import {
  buildSessionTree,
  collectAncestorSessionIds,
  findProjectByName,
  groupByProvider,
  normalizeProjectName,
} from "../projectRailUtils";
import { usePinnedSessions } from "../usePinnedSessions";
import { usePinnedExtensions } from "../usePinnedExtensions";
import { partitionRailSurfaces } from "../railSurfacePartition";
import { useProjectRailData } from "./useProjectRailData";
import {
  activeProjectIdForRail,
  buildActiveProjectRailScope,
  projectsDashboardHomeActive,
  recentProjectSessionsForRail,
} from "./projectRailScope";
import { useNavigation } from "@/stores/workbench/navigation/NavigationProvider";
import { appPageViewRef } from "@/stores/workbench/navigation/appPageViewRef";
import { markNavDriven } from "@/ui/workbench/contracts/conformanceGate";
import { openWorkspaceFilesPane } from "@/ui/workbench/routing/openWorkspaceFilesPane";
import { requestPaneActivation } from "@/ui/workbench/routing/paneActivation";
import { BROWSER_SURFACE_ID } from "@/ui/features/browser/browserSurface";
import type { WorkbenchPane } from "@/ui/workbench/protocol";

const DELETE_UNDO_WINDOW_MS = 5000;
const READY_PROJECT_INTEGRATION = { status: "ready" } as const;
const subscribeNever = () => () => undefined;
const readReadyProjectIntegration = () => READY_PROJECT_INTEGRATION;
type NavigationParam = string | number | boolean;
type ExtensionSurfaceMatch = NonNullable<ReturnType<typeof getExtensionSurface>>;

function navigationParams(
  params: Record<string, unknown> | undefined,
  restorableKeys: readonly string[] | undefined,
): Record<string, NavigationParam> {
  if (!params || !restorableKeys?.length) return {};
  const next: Record<string, NavigationParam> = {};
  for (const key of restorableKeys) {
    const value = params[key];
    if (
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean"
    ) {
      next[key] = value;
    }
  }
  return next;
}

function hasTransientSurfaceParams(
  params: Record<string, unknown> | undefined,
  restorableKeys: readonly string[] | undefined,
): boolean {
  if (!params) return false;
  const restorable = new Set(restorableKeys ?? []);
  for (const [key, value] of Object.entries(params)) {
    if (!restorable.has(key)) return true;
    if (
      typeof value !== "string" &&
      typeof value !== "number" &&
      typeof value !== "boolean"
    ) {
      return true;
    }
  }
  return false;
}

function isMainHistorySurface(
  surface: ExtensionSurfaceMatch["surface"],
  placement: Partial<Pick<WorkbenchPane, "slot" | "chrome" | "title">> | undefined,
): boolean {
  const slot = placement?.slot ?? surface.preferredSlot;
  const chrome = placement?.chrome ?? surface.preferredChrome;
  return (slot == null || slot === "main") && (chrome == null || chrome === "main");
}

/** `wholeScreen`: the window that has the whole screen, which then counts as the one in the centre. */
export function useProjectsRailModel(wholeScreen: SurfaceInstance | null = null) {
  const [view, setView] = useState<SessionView>("recent");
  // B-051: Agent sessions starts folded by default with count + "N live" hint.
  const [contributedSurfacesOpen, setContributedSurfacesOpen] = useState(false);
  const [agentsOpen, setAgentsOpen] = useState(false);
  const [sessionsOpen, setSessionsOpen] = useState(false);
  const [projectsOpen, setProjectsOpen] = useState(true);
  const [pinnedOpen, setPinnedOpen] = useState(true);
  const [runningOpen, setRunningOpen] = useState(false);
  const [generatingNameIds, setGeneratingNameIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [deletingSessionIds, setDeletingSessionIds] = useState<Set<string>>(
    () => new Set(),
  );
  const deleteQueueRef = useRef(new Set<string>());
  const deleteFlushTimerRef = useRef<number | null>(null);
  const chat = useChatPort();
  const { ready, sessionId: activeSessionId } = chat;
  const navigation = useNavigation();
  const {
    archivePort,
    projects,
    projectsError,
    projectsLoading,
    projectsInventoryWitness,
    refresh,
    sessions,
    sessionsError,
    sessionsLoading,
    setProjectsError,
    setSessionArchivedVirtual,
    setSessions,
    setSessionsError,
  } = useProjectRailData(ready);
  const resolvedProjectsInventoryWitness = useMemo<InventoryWitness>(
    () => projectsInventoryWitness ?? { current: !projectsError },
    [projectsError, projectsInventoryWitness],
  );
  const { setSection } = useSettings();
  const {
    closeActivePaneIfContributionId,
  } = usePaneNavigation();
  const openExtensionSurface = useOpenExtensionSurface();
  const windows = useWindowPort();
  const layout = useLayoutPort();
  // App pages and primary extension views live in the main region; keep the
  // main surface's contextual rail active even when focus moves to a right-rail
  // side chat or panel (e.g. CLI Manager open in main + chat open in right rail).
  const mainRegion = layout.state.regions.main;
  const mainSurface = wholeScreen ?? (mainRegion.activeSurfaceId
    ? layout.state.surfaces[mainRegion.activeSurfaceId] ?? null
    : null);
  const focusedSurface = railFocusedSurface(layout.state);
  const { activeRailSlot, activeSurfaceKey, surfaces } =
    useProjectRailSlots(windows, focusedSurface, mainSurface);
  const {
    isPinned: isExtensionPinned,
    togglePin: toggleExtensionPin,
  } = usePinnedExtensions();
  const { pinnedSurfaces, groupedSurfaces } = useMemo(
    () => partitionRailSurfaces(surfaces, isExtensionPinned),
    [surfaces, isExtensionPinned],
  );
  const { isPinned, togglePin, removePin } = usePinnedSessions();
  const mainPageContributionId =
    mainSurface?.kind === "page" &&
    typeof mainSurface.params?.contributionId === "string"
      ? mainSurface.params.contributionId
      : null;
  const activeProjectDashboardId = activeProjectIdForRail({
    currentSessionId: activeSessionId ?? null,
    sessions,
    surface: mainSurface,
  });
  const projectsHomeActive = projectsDashboardHomeActive(mainSurface);
  const activePaneContributionId =
    mainPageContributionId ?? activePaneContributionIdForState(windows);

  const sortedFlat = useMemo(
    () => [...sessions].sort((a, b) => b.updated_at - a.updated_at),
    [sessions],
  );
  const activeSessions = useMemo(
    () => sortedFlat.filter((session) => !session.archived_at),
    [sortedFlat],
  );
  const recentProjectSessions = useMemo(
    () => recentProjectSessionsForRail(activeSessions),
    [activeSessions],
  );
  const sessionSectionSessions = useMemo(
    () =>
      projectsHomeActive
        ? recentProjectSessions.visible
        : activeSessions.filter((session) => !session.project_id),
    [activeSessions, projectsHomeActive, recentProjectSessions],
  );
  const sessionSectionSummary = projectsHomeActive
    ? `Recent ${recentProjectSessions.limit} · ${recentProjectSessions.total} total`
    : null;
  const nexusIntegration = listRegisteredProjectIntegrations().find(
    ({ extension, integration }) =>
      extension.id === "lens.nexus" && integration.id === "nexus",
  )?.integration;
  const nexusActivation = nexusIntegration?.activation;
  const nexusActivationStatus = useSyncExternalStore(
    nexusActivation?.subscribe ?? subscribeNever,
    nexusActivation?.getSnapshot ?? readReadyProjectIntegration,
    nexusActivation?.getSnapshot ?? readReadyProjectIntegration,
  );
  const sessionSourceById = useMemo(() => {
    const projectSessions = activeSessions.filter((session) => session.project_id);
    const nexusIds =
      nexusActivationStatus.status === "ready"
        ? nexusIntegration?.sessionProvenance?.(
            projectSessions.map((session) => session.id),
          ) ?? new Set<string>()
        : new Set<string>();
    return new Map(
      projectSessions.map((session) => [
        session.id,
        nexusIds.has(session.id) ? "N" : "E",
      ] as const),
    );
  }, [activeSessions, nexusActivationStatus, nexusIntegration]);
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
  const runningSessions = useMemo(
    () => activeSessions.filter((session) => session.is_running),
    [activeSessions],
  );
  const profileGroups = useMemo(
    () => groupByProvider(sessionSectionSessions),
    [sessionSectionSessions],
  );
  const pinnedSessions = useMemo(
    () => activeSessions.filter((session) => isPinned(session.id)),
    [activeSessions, isPinned],
  );
  const activeProjectRailScope = useMemo(
    () =>
      buildActiveProjectRailScope({
        projectId: activeProjectDashboardId,
        projects,
        sessions: activeSessions,
      }),
    [activeProjectDashboardId, projects, activeSessions],
  );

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

  const [sessionPrompt, setSessionPrompt] = useState<
    | { kind: "rename-session"; session: SessionMeta }
    | { kind: "session-project"; session: SessionMeta }
    | null
  >(null);

  const handleRenameSession = useCallback((session: SessionMeta) => {
    setSessionPrompt({ kind: "rename-session", session });
  }, []);

  const submitRenameSession = useCallback(
    async (session: SessionMeta, raw: string) => {
      const title = raw.trim();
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

  const submitSessionProject = useCallback(
    async (session: SessionMeta, raw: string) => {
      const projectName = normalizeProjectName(raw);
      if (!projectName) return;
      setSessionsError(null);
      try {
        const existingProject = findProjectByName(projects, projectName);
        // The backend acknowledges with `true`; the refresh reads the result.
        await archivePort.setSessionProject(session.id, {
          project_id: existingProject?.id ?? null,
          project_name: existingProject ? null : projectName,
        });
        await refresh();
      } catch (e) {
        setSessionsError(`Add to project failed: ${String(e)}`);
        await refresh();
      }
    },
    [archivePort, projects, refresh],
  );

  const submitSessionPrompt = useCallback(
    (value: string) => {
      const request = sessionPrompt;
      setSessionPrompt(null);
      if (!request) return;
      if (request.kind === "rename-session") {
        void submitRenameSession(request.session, value);
      } else {
        void submitSessionProject(request.session, value);
      }
    },
    [sessionPrompt, submitRenameSession, submitSessionProject],
  );

  const cancelSessionPrompt = useCallback(() => {
    setSessionPrompt(null);
  }, []);

  const handleSetSessionArchived = useCallback(
    (session: SessionMeta, archived: boolean) => {
      setSessionsError(null);
      setSessionArchivedVirtual(session.id, archived); // optimistic
      if (archived) removePin(session.id);
      // Persist to the backend; revert the optimistic flip on failure.
      void archivePort
        .archiveSession(session.id, archived)
        .catch((err: unknown) => {
          setSessionArchivedVirtual(session.id, !archived);
          setSessionsError(
            `${archived ? "Archive" : "Restore"} failed: ${String(err)}`,
          );
        });
    },
    [archivePort, removePin, setSessionArchivedVirtual, setSessionsError],
  );

  const flushDeleteQueue = useCallback(() => {
    const ids = [...deleteQueueRef.current];
    deleteQueueRef.current.clear();
    deleteFlushTimerRef.current = null;
    if (ids.length === 0) return;

    // Backend delete_session refuses a live session ("archive before deleting"),
    // so a rail Delete archives-then-deletes: one click = permanent removal.
    void Promise.allSettled(
      ids.map((id) =>
        archivePort
          .archiveSession(id, true)
          .then(() => archivePort.deleteSession(id)),
      ),
    )
      .then((results) => {
        const failedIds = ids.filter(
          (_id, index) => results[index]?.status === "rejected",
        );
        const deletedIds = new Set(
          ids.filter((id) => !failedIds.includes(id)),
        );
        if (deletedIds.size > 0) {
          setSessions((prev) =>
            prev.filter((session) => !deletedIds.has(session.id)),
          );
        }
        if (failedIds.length > 0) {
          const firstFailure = results.find(
            (result): result is PromiseRejectedResult =>
              result.status === "rejected",
          );
          setSessionsError(
            `Delete failed: ${String(firstFailure?.reason ?? "unknown error")}`,
          );
          void refresh();
        }
      })
      .finally(() => {
        setDeletingSessionIds((prev) => {
          const next = new Set(prev);
          for (const id of ids) next.delete(id);
          return next;
        });
      });
  }, [archivePort, refresh, setSessions, setSessionsError]);

  const handleDeleteSession = useCallback(
    (session: SessionMeta) => {
      setSessionsError(null);
      deleteQueueRef.current.add(session.id);
      setDeletingSessionIds((prev) => new Set(prev).add(session.id));
      if (deleteFlushTimerRef.current != null) {
        window.clearTimeout(deleteFlushTimerRef.current);
      }
      // The row disappears immediately, but the backend delete waits out an
      // undo window. Undo pulls the id back out of the queue before flush.
      deleteFlushTimerRef.current = window.setTimeout(
        flushDeleteQueue,
        DELETE_UNDO_WINDOW_MS,
      );
      toast({
        message: `Deleted "${session.title || "session"}"`,
        actionLabel: "Undo",
        durationMs: DELETE_UNDO_WINDOW_MS - 200,
        onAction: () => {
          deleteQueueRef.current.delete(session.id);
          setDeletingSessionIds((prev) => {
            const next = new Set(prev);
            next.delete(session.id);
            return next;
          });
        },
      });
    },
    [flushDeleteQueue, setSessionsError],
  );

  useEffect(
    () => () => {
      if (deleteFlushTimerRef.current != null) {
        window.clearTimeout(deleteFlushTimerRef.current);
      }
      const ids = [...deleteQueueRef.current];
      deleteQueueRef.current.clear();
      if (ids.length > 0) {
        void Promise.allSettled(
          ids.map((id) =>
            archivePort
              .archiveSession(id, true)
              .then(() => archivePort.deleteSession(id)),
          ),
        );
      }
    },
    [archivePort],
  );

  const handleOpenCreateProject = useCallback(() => {
    setProjectsError(null);
    openOverlay({ kind: "create-project" });
  }, [setProjectsError]);

  const handleAddProjectFolder = useCallback(
    async (project: ProjectMeta) => {
      const folderPath = await pickFolderPath(windows.pickFolderPath);
      if (!folderPath) return;
      setProjectsError(null);
      try {
        // The project page's link (C44): the host validates the path and
        // decides repo or folder; a folder already linked is not added twice.
        await archivePort.linkProjectFolder(project.id, folderPath);
        await refresh();
      } catch (e) {
        setProjectsError(`Add folder failed: ${humanErrorMessage(e, "Could not add folder.")}`);
        await refresh();
      }
    },
    [archivePort, refresh, windows],
  );

  const handleAddSessionToProject = useCallback((session: SessionMeta) => {
    setSessionPrompt({ kind: "session-project", session });
  }, []);

  const handleMoveSessionToProject = useCallback(
    async (session: SessionMeta, project: ProjectMeta) => {
      if (session.project_id === project.id) return;
      setSessionsError(null);
      try {
        await archivePort.setSessionProject(session.id, {
          project_id: project.id,
        });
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
        await archivePort.setSessionProject(session.id, {
          project_name: "",
        });
        await refresh();
      } catch (e) {
        setSessionsError(`Remove from project failed: ${String(e)}`);
        await refresh();
      }
    },
    [archivePort, refresh],
  );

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

  const closePage = useCallback(() => {
    closeActivePaneIfContributionId(APP_PANE_CONTRIBUTION_IDS, "chat");
    // App pages are main-region surfaces — leaving one restores chat.
    const region = layout.state.regions.main;
    const surface = region.activeSurfaceId
      ? layout.state.surfaces[region.activeSurfaceId]
      : null;
    if (surface?.kind === "page") {
      layout.replaceRegionSurface("main", {
        kind: "chat",
        navProvenance: markNavDriven("reconcile"),
        title: "New conversation",
      });
    }
  }, [closeActivePaneIfContributionId, layout]);

  const openSession = useCallback(
    (sessionId: string) => {
      // navigation.to realizer runs closePane() + focusMainChat() + loadSession(),
      // which subsumes the previous closePage() + chat.selectSession() pair.
      navigation.to({ kind: "session", sessionId });
    },
    [navigation],
  );
  const openSessionSearch = useCallback(() => {
    openOverlay({ kind: "session-search" });
  }, []);
  const openCommandPalette = useCallback(() => {
    openOverlay({ kind: "command-palette" });
  }, []);
  const openFilesSurface = useCallback(() => {
    openWorkspaceFilesPane(layout, { mode: "browse", floatIfRightUnavailable: true });
  }, [layout]);
  const openBrowserSurface = useCallback(() => {
    // railfix: the one Browser tab is focused where
    // it lives, else opened in the right rail, through the pane door.
    if (requestPaneActivation(BROWSER_SURFACE_ID, { reveal: true })) return;
    layout.openSurface({
      kind: "browser",
      title: "Browser",
      placement: "tab",
      regionAffinity: "right",
    });
  }, [layout]);
  const focusActiveOrLatestChat = useCallback(() => {
    closePage();
    if (activeSessionId) {
      navigation.to({ kind: "session", sessionId: activeSessionId });
      return;
    }
    const latest = activeSessions[0];
    if (latest) {
      navigation.to({ kind: "session", sessionId: latest.id });
      return;
    }
    navigation.focusMainChat();
  }, [activeSessionId, activeSessions, closePage, navigation]);

  const openSettingsPage = useCallback(() => {
    closePage();
    // navigation.to records AND activates exactly once; setSection resets
    // the panel to the appearance tab. Settings has no restorableParams.
    setSection("appearance");
    showSettingsList();
    navigation.to({ kind: "settings" });
  }, [closePage, navigation, setSection]);
  const startNewChat = useCallback(
    (project?: ProjectMeta | null) => {
      closePage();
      // Layout is NOT touched here: "every new chat is a clean slate" is
      // owned by the draft-transition watcher in LayoutStoreProvider (fires on
      // session→draft for EVERY entry path, not just this button).
      chat.newChat({ projectId: project?.id ?? null });
      navigation.focusMainChat();
    },
    [chat, closePage, navigation],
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
  const openRailSurface = useCallback(
    (
      ownerId: string,
      surfaceId: string,
      params?: Parameters<typeof openExtensionSurface>[2],
      placement?: Parameters<typeof openExtensionSurface>[3],
    ) => {
      const surface = getExtensionSurface(ownerId, surfaceId)?.surface;
      if (surface && isMainHistorySurface(surface, placement)) {
        const ref = {
          kind: "extension-surface",
          extensionId: ownerId,
          extensionSurfaceId: surfaceId,
          params: navigationParams(params, surface.restorableParams),
        } as const;
        if (hasTransientSurfaceParams(params, surface.restorableParams)) {
          const paneId = runRailSurfaceOpen({
            isExclusive: surfaceContributionIsExclusive(surface),
            openExtensionSurface: () =>
              openExtensionSurface(ownerId, surfaceId, params, {
                ...placement,
                navProvenance: markNavDriven("record"),
              }),
            closePage,
          });
          if (paneId) navigation.record(ref);
          return paneId;
        }
        navigation.to(ref);
        return null;
      }
      return runRailSurfaceOpen({
        isExclusive: surfaceContributionIsExclusive(surface),
        openExtensionSurface: () =>
          openExtensionSurface(ownerId, surfaceId, params, placement),
        closePage,
      });
    },
    [closePage, navigation, openExtensionSurface],
  );
  const openAppPane = useCallback(
    (paneId: AppPaneContributionId) => {
      if (!egregoreChatEnabled && paneId !== "extensions") return;
      navigation.to(appPageViewRef(paneId));
    },
    [navigation],
  );

  return {
    activeAncestorIds,
    activePaneContributionId,
    activeProjectRailScope,
    activeRailRender: activeRailSlot?.Render,
    activeRailSlot,
    activeSurfaceKey,
    addRailProjectFolder,
    agentsOpen,
    closePage,
    contributedSurfacesOpen,
    deletingSessionIds,
    generatingNameIds,
    handleAddProjectFolder,
    handleAddSessionToProject,
    handleGenerateSessionName,
    handleMoveSessionToProject,
    handleOpenCreateProject,
    handleDeleteSession,
    handleRemoveSessionFromProject,
    handleRenameSession,
    sessionPrompt,
    submitSessionPrompt,
    cancelSessionPrompt,
    handleSetSessionArchived,
    isPinned,
    openAppPane,
    openBrowserSurface,
    openCommandPalette,
    openFilesSurface,
    openRailSurface,
    openSettingsPage,
    openSession,
    openSessionSearch,
    focusActiveOrLatestChat,
    pinnedOpen,
    pinnedSessions,
    profileGroups,
    projectGroups,
    projectsHomeActive,
    projectNameById,
    projects,
    projectsError,
    projectsLoading,
    projectsInventoryWitness: resolvedProjectsInventoryWitness,
    projectsOpen,
    ready,
    runningOpen,
    runningSessions,
    sessionSectionSessions,
    sessionSectionSummary,
    sessionSourceById,
    sessionTree,
    sessions,
    sessionsError,
    sessionsLoading,
    sessionsOpen,
    surfaces,
    pinnedSurfaces,
    groupedSurfaces,
    isExtensionPinned,
    toggleExtensionPin,
    setAgentsOpen,
    setContributedSurfacesOpen,
    setPinnedOpen,
    setProjectsOpen,
    setRunningOpen,
    setSessionsOpen,
    setView,
    shouldHighlightSession,
    startNewChat,
    startNewRailProjectChat,
    togglePin,
    view,
    windows,
  };
}

/**
 * The focused surface the left rail may follow: only one in the main region.
 * A right-rail panel (a ticket tab, a side chat) never takes the rail over
 * from the main surface, as the note above says; before, a focused ticket
 * tab swapped the project's rail for the global Action Board rail, because
 * the focused pane is resolved first and the Action Board has a single rail
 * that follows all its surfaces (gate 2 round 1).
 */
export function railFocusedSurface(
  state: Pick<WorkbenchLayoutState, "activeRegionId" | "activeSurfaceId" | "surfaces">,
): SurfaceInstance | null {
  if (state.activeRegionId !== "main") return null;
  return state.surfaces[state.activeSurfaceId] ?? null;
}
