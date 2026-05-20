import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  ChevronDown,
  ChevronRight,
  Archive,
  ArchiveRestore,
  Blocks,
  Bot,
  CalendarCheck,
  CalendarDays,
  Check,
  Circle,
  ClipboardList,
  Eye,
  Folder,
  FolderMinus,
  FolderPlus,
  GitBranch,
  Inbox,
  Loader2,
  Link2,
  MessageSquarePlus,
  Network,
  Pencil,
  Pin,
  PinOff,
  Plug,
  Search,
  Settings,
  Sparkles,
  Tag,
  Trash2,
  Wrench,
} from "lucide-react";
import { ProviderLogo } from "@/components/ProviderLogo";
import { PretextText } from "@/components/PretextText";
import {
  archiveSession,
  createProject,
  generateSessionTitle,
  listProjects,
  listSessions,
  renameSession,
  setSessionProject,
  type ProjectMeta,
  type SessionMeta,
} from "@/lib/ipc";
import { useSubscribe } from "@/lib/useSubscribe";
import { useWorkspace } from "@/workspace/WorkspaceProvider";
import { useSettings } from "@/shell/SettingsContext";
import { useAppPage } from "@/shell/AppPageContext";
import { listExtensionSurfaces } from "@/extensions/registry";

// Lens-shell concern (not an egregore scaffold). Codex-shape rail:
//   - head: sidebar toggle + back/forward (within-panel navigation)
//   - top nav: New chat, Search, scaffolds/profiles controls
//   - projects: things-you-want-to-work-on (cwd + instructions + linked
//     sessions). Stage 0a placeholder until Lens-side projects.json store
//     + CRUD lands; egregore-v2 itself doesn't carry a project_id on
//     SessionMeta.
//   - sessions: every chat the agent has run. Default is a flat
//     reverse-chronological list; a header-level toggle lets the user
//     group by profile (== provider key) instead.
//   - foot: Settings pinned at the bottom.

type SessionView = "recent" | "by-profile";
type ActionBoardFilter =
  | "all"
  | "today"
  | "next7"
  | "inbox"
  | "staging"
  | "review"
  | "agent"
  | "human"
  | "linear"
  | "done";

interface ActionBoardCounts {
  all: number;
  today: number;
  next7: number;
  inbox: number;
  staging: number;
  review: number;
  agent: number;
  human: number;
  linear: number;
  done: number;
  projectIds: Record<string, number>;
  projectNames: Record<string, number>;
}

const VIEW_LABEL: Record<SessionView, string> = {
  recent: "Recent",
  "by-profile": "By profile",
};

// Pin set lives in localStorage so the user's pins survive reloads
// without a backend round-trip. When egregore-v2 grows a `pinned` flag
// on SessionMeta we can swap the storage to that and drop this hook.
const PIN_STORAGE_KEY = "lens.pinned-sessions";
const ACTION_BOARD_STORAGE_KEY = "lens:action-board:v1";
const ACTION_BOARD_STORAGE_EVENT = "lens:action-board:changed";
const ACTION_BOARD_SURFACE_KEY = "lens.action-board:action-board";
const EMPTY_SESSION_ID_SET = new Set<string>();

function readPins(): Set<string> {
  if (typeof window === "undefined") return new Set();
  try {
    const raw = window.localStorage.getItem(PIN_STORAGE_KEY);
    if (!raw) return new Set();
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? new Set(arr.filter((x) => typeof x === "string")) : new Set();
  } catch {
    return new Set();
  }
}

function usePinnedSessions(): {
  pinned: Set<string>;
  isPinned: (id: string) => boolean;
  togglePin: (id: string) => void;
  removePin: (id: string) => void;
} {
  const [pinned, setPinned] = useState<Set<string>>(() => readPins());
  const persistPins = useCallback((next: Set<string>) => {
    try {
      window.localStorage.setItem(PIN_STORAGE_KEY, JSON.stringify([...next]));
    } catch {
      /* storage may be disabled - silently keep in-memory state */
    }
  }, []);
  const togglePin = useCallback((id: string) => {
    setPinned((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      persistPins(next);
      return next;
    });
  }, [persistPins]);
  const removePin = useCallback((id: string) => {
    setPinned((prev) => {
      if (!prev.has(id)) return prev;
      const next = new Set(prev);
      next.delete(id);
      persistPins(next);
      return next;
    });
  }, [persistPins]);
  const isPinned = useCallback((id: string) => pinned.has(id), [pinned]);
  return { pinned, isPinned, togglePin, removePin };
}

function useActionBoardCounts(): ActionBoardCounts {
  const [counts, setCounts] = useState<ActionBoardCounts>(() => readActionBoardCounts());

  useEffect(() => {
    const refresh = () => setCounts(readActionBoardCounts());
    window.addEventListener(ACTION_BOARD_STORAGE_EVENT, refresh);
    window.addEventListener("storage", refresh);
    return () => {
      window.removeEventListener(ACTION_BOARD_STORAGE_EVENT, refresh);
      window.removeEventListener("storage", refresh);
    };
  }, []);

  return counts;
}

function readActionBoardCounts(): ActionBoardCounts {
  const empty: ActionBoardCounts = {
    all: 0,
    today: 0,
    next7: 0,
    inbox: 0,
    staging: 0,
    review: 0,
    agent: 0,
    human: 0,
    linear: 0,
    done: 0,
    projectIds: {},
    projectNames: {},
  };
  if (typeof window === "undefined") return empty;
  try {
    const raw = window.localStorage.getItem(ACTION_BOARD_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(parsed)) return empty;
    const today = toDateKey(new Date());
    const weekEnd = toDateKey(addDays(new Date(), 7));
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const record = item as Record<string, unknown>;
      const dueDate = typeof record.dueDate === "string" ? record.dueDate : "";
      const owner = typeof record.owner === "string" ? record.owner : "";
      const status = typeof record.status === "string" ? record.status : "";
      const source = typeof record.source === "string" ? record.source : "";
      const project = typeof record.project === "string" ? record.project : "";
      const projectId =
        typeof record.egregoreProjectId === "string" ? record.egregoreProjectId : "";
      empty.all += 1;
      if (dueDate === today) empty.today += 1;
      if (dueDate && dueDate >= today && dueDate <= weekEnd) empty.next7 += 1;
      if (!project) empty.inbox += 1;
      if (owner === "unassigned") empty.staging += 1;
      if (status === "review") empty.review += 1;
      if (owner === "agent" || owner === "mixed") empty.agent += 1;
      if (owner === "human" || owner === "mixed") empty.human += 1;
      if (source === "linear") empty.linear += 1;
      if (status === "done") empty.done += 1;
      if (projectId) empty.projectIds[projectId] = (empty.projectIds[projectId] ?? 0) + 1;
      if (project) empty.projectNames[project] = (empty.projectNames[project] ?? 0) + 1;
    }
    return empty;
  } catch {
    return empty;
  }
}

function toDateKey(date: Date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function addDays(date: Date, days: number) {
  const next = new Date(date);
  next.setDate(next.getDate() + days);
  return next;
}

export function ProjectsRail() {
  const [sessions, setSessions] = useState<SessionMeta[]>([]);
  const [projects, setProjects] = useState<ProjectMeta[]>([]);
  const [view, setView] = useState<SessionView>("recent");
  const [extensionsOpen, setExtensionsOpen] = useState(true);
  const [sessionsOpen, setSessionsOpen] = useState(true);
  const [projectsOpen, setProjectsOpen] = useState(true);
  const [pinnedOpen, setPinnedOpen] = useState(true);
  const [runningOpen, setRunningOpen] = useState(false);
  const [sessionsLoading, setSessionsLoading] = useState(false);
  const [sessionsError, setSessionsError] = useState<string | null>(null);
  const [projectsError, setProjectsError] = useState<string | null>(null);
  const [generatingNameIds, setGeneratingNameIds] = useState<Set<string>>(
    () => new Set(),
  );
  const { actions, ready, sessionId: activeSessionId } = useWorkspace();
  const { openSettings } = useSettings();
  const { activeIntent, activePage, openPage, closePage } = useAppPage();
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
      listSessions(),
      listProjects(),
    ]);
    if (refreshEpochRef.current !== epoch) return;

    if (sessionResult.status === "fulfilled") {
      traceProjectsRail("sessions:refresh:done", {
        count: sessionResult.value.sessions.length,
        branches: sessionResult.value.sessions.filter((session) =>
          Boolean(session.parent_id),
        ).length,
      });
      mergeRefreshedSessions(sessionResult.value.sessions);
    } else {
      traceProjectsRail("sessions:refresh:error", {
        error: String(sessionResult.reason),
      });
      setSessionsError(String(sessionResult.reason));
    }

    if (projectResult.status === "fulfilled") {
      setProjects(projectResult.value.projects);
    } else {
      traceProjectsRail("projects:refresh:error", {
        error: String(projectResult.reason),
      });
      setProjectsError(String(projectResult.reason));
    }

    setSessionsLoading(false);
  }, [mergeRefreshedSessions]);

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
        const renamed = await generateSessionTitle(session.id);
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
    [refresh],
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
        const renamed = await renameSession(session.id, title);
        setSessions((prev) =>
          prev.map((item) => (item.id === renamed.id ? renamed : item)),
        );
        await refresh();
      } catch (e) {
        setSessionsError(`Rename failed: ${String(e)}`);
        await refresh();
      }
    },
    [refresh],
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
        const updated = await archiveSession(session.id, archived);
        setSessions((prev) =>
          prev.map((item) => (item.id === updated.id ? updated : item)),
        );
      } catch (e) {
        setSessionsError(`${archived ? "Archive" : "Restore"} failed: ${String(e)}`);
        await refresh();
      }
    },
    [refresh, removePin],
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
  const handleCreateProject = useCallback(async () => {
    const next = window.prompt("Project name:");
    if (next === null) return;
    const projectName = normalizeProjectName(next);
    if (!projectName) return;
    const existing = projectByNormalizedName.get(projectName.toLocaleLowerCase());
    if (existing) {
      setProjectsOpen(true);
      setProjectsError(`Project "${existing.name}" already exists.`);
      return;
    }
    setProjectsError(null);
    try {
      const project = await createProject(projectName);
      setProjects((prev) => upsertProject(prev, project));
      setProjectsOpen(true);
      await refresh();
    } catch (e) {
      setProjectsError(`Create project failed: ${String(e)}`);
      await refresh();
    }
  }, [projectByNormalizedName, refresh]);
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
        const updated = await setSessionProject(session.id, {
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
    [projectNameById, projects, refresh],
  );
  const handleMoveSessionToProject = useCallback(
    async (session: SessionMeta, project: ProjectMeta) => {
      if (session.project_id === project.id) return;
      setSessionsError(null);
      try {
        const updated = await setSessionProject(session.id, {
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
    [refresh],
  );
  const handleRemoveSessionFromProject = useCallback(
    async (session: SessionMeta) => {
      setSessionsError(null);
      try {
        const updated = await setSessionProject(session.id, {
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
    [refresh],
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
  const actionBoardCounts = useActionBoardCounts();
  const activeExtensionSurfaceKey =
    activePage === "extension-surface" && activeIntent?.kind === "extension-surface"
      ? `${activeIntent.extensionId}:${activeIntent.surfaceId}`
      : null;
  const actionBoardActive = activeExtensionSurfaceKey === ACTION_BOARD_SURFACE_KEY;
  const actionBoardFilter =
    actionBoardActive && activeIntent?.kind === "extension-surface"
      ? normalizeActionBoardFilter(activeIntent.params?.filter)
      : "all";
  const actionBoardProjectId =
    actionBoardActive && activeIntent?.kind === "extension-surface"
      ? activeIntent.params?.projectId ?? ""
      : "";
  const actionBoardProjectName =
    actionBoardActive && activeIntent?.kind === "extension-surface"
      ? activeIntent.params?.project ?? ""
      : "";
  const openActionBoardFilter = useCallback(
    (filter: ActionBoardFilter) => {
      openPage("extension-surface", {
        kind: "extension-surface",
        extensionId: "lens.action-board",
        surfaceId: "action-board",
        params: {
          filter,
          project: "",
          projectId: "",
          q:
            activeIntent?.kind === "extension-surface"
              ? activeIntent.params?.q ?? ""
              : "",
          view:
            activeIntent?.kind === "extension-surface"
              ? activeIntent.params?.view ?? "list"
              : "list",
        },
      });
    },
    [activeIntent, openPage],
  );
  const openActionBoardProject = useCallback(
    (project: ProjectMeta) => {
      openPage("extension-surface", {
        kind: "extension-surface",
        extensionId: "lens.action-board",
        surfaceId: "action-board",
        params: {
          filter: "all",
          project: project.name,
          projectId: project.id,
          q:
            activeIntent?.kind === "extension-surface"
              ? activeIntent.params?.q ?? ""
              : "",
          view:
            activeIntent?.kind === "extension-surface"
              ? activeIntent.params?.view ?? "list"
              : "list",
        },
      });
    },
    [activeIntent, openPage],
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
  const openSession = useCallback(
    (sessionId: string) => {
      closePage();
      void actions.loadSession(sessionId);
    },
    [actions, closePage],
  );
  const openSettingsPage = useCallback(() => {
    closePage();
    openSettings();
  }, [closePage, openSettings]);

  return (
    // lens-header-offset reserves space for the transparent AppHeader overlay above
    // (the rail-control buttons live in that strip). See PanelSurface for
    // the same pattern on chat / explorer / notes.
    <div className="lens-projects-rail lens-header-offset flex h-full w-full flex-col bg-card">
      {!actionBoardActive && (
        <>
          <div className="flex flex-col gap-0.5 px-2 py-2">
            <NavItem
              icon={<MessageSquarePlus className="size-4" />}
              label="New chat"
              disabled={!ready}
              onClick={() => {
                closePage();
                void actions.newChat();
              }}
            />
            <NavItem
              icon={<Search className="size-4" />}
              label="Search"
              onClick={closePage}
            />
            <ExtensionsNavGroup
              open={extensionsOpen}
              active={
                activePage === "extensions" ||
                activePage === "extension-surface" ||
                activePage === "scaffolds"
              }
              activeExtensionSurfaceKey={activeExtensionSurfaceKey}
              extensionSurfaces={extensionSurfaces}
              scaffoldsActive={activePage === "scaffolds"}
              onToggle={() => setExtensionsOpen((value) => !value)}
              onOpenExtensions={() => openPage("extensions")}
              onOpenExtensionSurface={(extensionId, surfaceId) =>
                openPage("extension-surface", {
                  kind: "extension-surface",
                  extensionId,
                  surfaceId,
                })
              }
              onOpenScaffolds={() => openPage("scaffolds", { kind: "catalog" })}
            />
            <NavItem
              icon={<Bot className="size-4" />}
              label="Profiles"
              active={activePage === "profiles"}
              onClick={() => openPage("profiles", { kind: "catalog" })}
            />
            <NavItem
              icon={<Sparkles className="size-4" />}
              label="Agents"
              active={activePage === "agents"}
              onClick={() => openPage("agents")}
            />
          </div>

          <Separator />
        </>
      )}

      {actionBoardActive ? (
          <ActionBoardRailPanel
            activeFilter={actionBoardFilter}
            activeProjectId={actionBoardProjectId}
            activeProjectName={actionBoardProjectName}
            counts={actionBoardCounts}
            projects={projects}
            onOpenFilter={openActionBoardFilter}
            onOpenProject={openActionBoardProject}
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
              onClick={handleCreateProject}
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
    </div>
  );
}

function ActionBoardRailPanel({
  activeFilter,
  activeProjectId,
  activeProjectName,
  counts,
  projects,
  onOpenFilter,
  onOpenProject,
}: {
  activeFilter: ActionBoardFilter;
  activeProjectId: string;
  activeProjectName: string;
  counts: ActionBoardCounts;
  projects: ProjectMeta[];
  onOpenFilter: (filter: ActionBoardFilter) => void;
  onOpenProject: (project: ProjectMeta) => void;
}) {
  return (
    <ScrollArea className="flex-1">
      <div className="flex min-h-full flex-col px-2 py-2">
        <div className="mb-2 flex items-center gap-2 px-2 py-1 text-sm font-semibold">
          <ClipboardList className="size-4 text-muted-foreground" />
          <span>Action Board</span>
        </div>
        <div className="flex flex-col gap-0.5">
          <ActionBoardRailItem
            active={activeFilter === "all"}
            count={counts.all}
            icon={<Inbox className="size-4" />}
            label="All"
            onClick={() => onOpenFilter("all")}
          />
          <ActionBoardRailItem
            active={activeFilter === "today"}
            count={counts.today}
            icon={<CalendarCheck className="size-4" />}
            label="Today"
            onClick={() => onOpenFilter("today")}
          />
          <ActionBoardRailItem
            active={activeFilter === "next7"}
            count={counts.next7}
            icon={<CalendarDays className="size-4" />}
            label="Next 7 Days"
            onClick={() => onOpenFilter("next7")}
          />
          <ActionBoardRailItem
            active={activeFilter === "inbox"}
            count={counts.inbox}
            icon={<Archive className="size-4" />}
            label="Inbox"
            onClick={() => onOpenFilter("inbox")}
          />
        </div>

        <ActionBoardRailSection title="Projects">
          {projects.length === 0 ? (
            <div className="lens-rail-meta px-2 py-1 text-muted-foreground">
              No Lens projects yet
            </div>
          ) : (
            projects.map((project) => (
              <ActionBoardRailItem
                key={project.id}
                active={
                  activeProjectId
                    ? activeProjectId === project.id
                    : activeProjectName === project.name
                }
                count={
                  counts.projectIds[project.id] ??
                  counts.projectNames[project.name] ??
                  0
                }
                icon={<Folder className="size-4" />}
                label={project.name}
                onClick={() => onOpenProject(project)}
              />
            ))
          )}
        </ActionBoardRailSection>

        <ActionBoardRailSection title="Filters">
          <ActionBoardRailItem
            active={activeFilter === "staging"}
            count={counts.staging}
            icon={<Circle className="size-4" />}
            label="Unassigned"
            onClick={() => onOpenFilter("staging")}
          />
          <ActionBoardRailItem
            active={activeFilter === "review"}
            count={counts.review}
            icon={<Check className="size-4" />}
            label="Review"
            onClick={() => onOpenFilter("review")}
          />
          <ActionBoardRailItem
            active={activeFilter === "done"}
            count={counts.done}
            icon={<Folder className="size-4" />}
            label="Done"
            onClick={() => onOpenFilter("done")}
          />
        </ActionBoardRailSection>

        <ActionBoardRailSection title="Tags">
          <ActionBoardRailTag
            active={activeFilter === "agent"}
            color="bg-sky-400"
            count={counts.agent}
            label="agent"
            onClick={() => onOpenFilter("agent")}
          />
          <ActionBoardRailTag
            active={activeFilter === "human"}
            color="bg-emerald-400"
            count={counts.human}
            label="human"
            onClick={() => onOpenFilter("human")}
          />
          <ActionBoardRailTag
            active={activeFilter === "linear"}
            color="bg-violet-400"
            count={counts.linear}
            label="linear"
            onClick={() => onOpenFilter("linear")}
          />
        </ActionBoardRailSection>

        <div className="mt-auto border-t border-border pt-2">
          <button
            type="button"
            className="lens-rail-label flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-muted-foreground hover:bg-accent hover:text-foreground"
            onClick={() => onOpenFilter("linear")}
          >
            <Link2 className="size-4" />
            <span className="min-w-0 truncate">Link Linear item</span>
          </button>
        </div>
      </div>
    </ScrollArea>
  );
}

function ActionBoardRailSection({
  children,
  title,
}: {
  children: React.ReactNode;
  title: string;
}) {
  return (
    <div className="mt-5">
      <div className="lens-rail-section px-2 pb-1 uppercase tracking-wide text-muted-foreground">
        {title}
      </div>
      <div className="flex flex-col gap-0.5">{children}</div>
    </div>
  );
}

function ActionBoardRailItem({
  active = false,
  count,
  icon,
  label,
  onClick,
}: {
  active?: boolean;
  count: number;
  icon: React.ReactNode;
  label: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className={`lens-rail-label flex items-center gap-2 rounded-md px-2 py-1.5 text-muted-foreground hover:bg-accent hover:text-foreground ${
        active ? "bg-accent text-foreground" : ""
      }`}
      onClick={onClick}
    >
      {icon}
      <span className="min-w-0 flex-1 truncate">{label}</span>
      <span className="ml-auto shrink-0 text-xs text-muted-foreground">{count}</span>
    </button>
  );
}

function ActionBoardRailTag({
  active = false,
  color,
  count,
  label,
  onClick,
}: {
  active?: boolean;
  color: string;
  count: number;
  label: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className={`lens-rail-label flex items-center gap-2 rounded-md px-2 py-1.5 text-muted-foreground hover:bg-accent hover:text-foreground ${
        active ? "bg-accent text-foreground" : ""
      }`}
      onClick={onClick}
    >
      <Tag className="size-4" />
      <span className="min-w-0 flex-1 truncate">{label}</span>
      <span className={`size-2 rounded-full ${color}`} />
      <span className="w-4 text-right text-xs text-muted-foreground">{count || ""}</span>
    </button>
  );
}

function normalizeActionBoardFilter(value: string | undefined): ActionBoardFilter {
  const filters: ActionBoardFilter[] = [
    "all",
    "today",
    "next7",
    "inbox",
    "staging",
    "review",
    "agent",
    "human",
    "linear",
    "done",
  ];
  return filters.includes(value as ActionBoardFilter)
    ? (value as ActionBoardFilter)
    : "all";
}

function SectionHeader({
  label,
  right,
  open,
  onToggle,
}: {
  label: string;
  right?: React.ReactNode;
  open?: boolean;
  onToggle?: () => void;
}) {
  return (
    <div className="lens-rail-section flex items-center justify-between gap-2 px-3 pt-3 pb-1 uppercase tracking-wide text-muted-foreground">
      <button
        type="button"
        onClick={onToggle}
        disabled={!onToggle}
        className="flex flex-1 items-center gap-1 text-left hover:text-foreground disabled:cursor-default"
      >
        {onToggle && (
          <ChevronRight
            className={`size-3 transition-transform ${open ? "rotate-90" : ""}`}
          />
        )}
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

function ExtensionsNavGroup({
  activeExtensionSurfaceKey,
  extensionSurfaces,
  open,
  active,
  scaffoldsActive,
  onToggle,
  onOpenExtensionSurface,
  onOpenExtensions,
  onOpenScaffolds,
}: {
  activeExtensionSurfaceKey: string | null;
  extensionSurfaces: ReturnType<typeof listExtensionSurfaces>;
  open: boolean;
  active: boolean;
  scaffoldsActive: boolean;
  onToggle: () => void;
  onOpenExtensionSurface: (extensionId: string, surfaceId: string) => void;
  onOpenExtensions: () => void;
  onOpenScaffolds: () => void;
}) {
  return (
    <div className="flex flex-col gap-0.5">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => {
          onToggle();
          onOpenExtensions();
        }}
        className={`lens-rail-label flex items-center gap-2 rounded-md px-2 py-1.5 text-foreground hover:bg-accent ${
          active ? "bg-accent" : ""
        }`}
      >
        <Plug
          className={`size-4 transition-transform duration-200 ${
            open ? "rotate-45 scale-110" : ""
          }`}
        />
        <span className="min-w-0 truncate">Extensions</span>
      </button>
      <div
        className={`grid transition-[grid-template-rows,opacity] duration-200 ease-out ${
          open ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0"
        }`}
      >
        <div className="ml-6 flex min-h-0 flex-col gap-0.5 overflow-hidden border-l border-border/60 pl-2">
          {extensionSurfaces.map(({ extension, surface }) => {
            const Icon = extension.Icon;
            const key = `${extension.id}:${surface.id}`;
            return (
              <NavItem
                key={key}
                icon={<Icon className="size-4" />}
                label={surface.label}
                active={activeExtensionSurfaceKey === key}
                onClick={() => onOpenExtensionSurface(extension.id, surface.id)}
                nested
              />
            );
          })}
          <NavItem
            icon={<Blocks className="size-4" />}
            label="Scaffolds"
            active={scaffoldsActive}
            onClick={onOpenScaffolds}
            nested
          />
          <ComingSoonNavItem
            icon={<Wrench className="size-4" />}
            label="Tools"
            nested
          />
          <ComingSoonNavItem
            icon={<Network className="size-4" />}
            label="MCPs"
            nested
          />
        </div>
      </div>
    </div>
  );
}

function NavItem({
  active = false,
  icon,
  label,
  onClick,
  disabled,
  right,
  nested = false,
}: {
  active?: boolean;
  icon: React.ReactNode;
  label: string;
  onClick?: () => void;
  disabled?: boolean;
  right?: React.ReactNode;
  nested?: boolean;
}) {
  const tone = nested ? "text-muted-foreground" : "text-foreground";

  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className={`lens-rail-label flex items-center gap-2 rounded-md px-2 py-1.5 ${tone} hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50 ${
        active ? "bg-accent" : ""
      }`}
    >
      {icon}
      <span className="min-w-0 truncate">{label}</span>
      {right}
    </button>
  );
}

function ComingSoonNavItem({
  icon,
  label,
  nested = false,
}: {
  icon: React.ReactNode;
  label: string;
  nested?: boolean;
}) {
  const tone = nested ? "text-muted-foreground/60" : "text-muted-foreground/70";

  return (
    <button
      type="button"
      disabled
      title={`${label} coming soon`}
      className={`lens-rail-label flex cursor-not-allowed items-center gap-2 rounded-md px-2 py-1.5 ${tone}`}
    >
      {icon}
      <span className="min-w-0 truncate">{label}</span>
      <span className="ml-auto shrink-0 text-xs text-muted-foreground/60">
        coming soon
      </span>
    </button>
  );
}

interface SessionGroup {
  id: string;
  name: string;
  sessions: SessionMeta[];
}

function groupByProvider(sessions: SessionMeta[]): SessionGroup[] {
  const groups = new Map<string, SessionGroup>();
  for (const s of sessions) {
    const id = s.provider || "unknown";
    if (!groups.has(id)) {
      groups.set(id, { id, name: prettyProvider(id), sessions: [] });
    }
    groups.get(id)!.sessions.push(s);
  }
  return Array.from(groups.values()).sort((a, b) => {
    const ma = Math.max(...a.sessions.map((s) => s.updated_at), 0);
    const mb = Math.max(...b.sessions.map((s) => s.updated_at), 0);
    return mb - ma;
  });
}

function isPlaceholderSessionTitle(title: string): boolean {
  const normalized = title.trim();
  return (
    normalized === "" ||
    normalized === "New session" ||
    normalized.startsWith("session ")
  );
}

function prettyProvider(id: string): string {
  // "codex-oauth:gpt-5.5" → "codex"; "anthropic-oauth:claude-opus-4-7" → "anthropic"
  const head = id.split(":")[0] ?? id;
  return head.replace(/-oauth$/, "").replace(/-/g, " ");
}

function normalizeProjectName(name: string): string {
  return name.trim().replace(/\s+/g, " ");
}

function findProjectByName(projects: ProjectMeta[], name: string) {
  const normalized = normalizeProjectName(name).toLocaleLowerCase();
  return projects.find(
    (project) => normalizeProjectName(project.name).toLocaleLowerCase() === normalized,
  );
}

function upsertProject(projects: ProjectMeta[], project: ProjectMeta) {
  const byId = new Map(projects.map((item) => [item.id, item]));
  byId.set(project.id, project);
  return Array.from(byId.values()).sort((a, b) => {
    if (b.updated_at !== a.updated_at) return b.updated_at - a.updated_at;
    return a.name.localeCompare(b.name);
  });
}

function traceProjectsRail(message: string, details?: Record<string, unknown>): void {
  const debugWindow = window as typeof window & {
    __lensDevTrace?: (level: string, message: string, details?: unknown) => void;
  };
  debugWindow.__lensDevTrace?.("projects", message, details);
  console.info(`[lens-projects] ${message}`, details ?? {});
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
  generatingNameIds: Set<string>;
  onArchiveSession?: (session: SessionMeta) => void;
  onDeleteSession?: (session: SessionMeta) => void;
  deletingSessionIds: Set<string>;
  activeAncestorIds: Set<string>;
  onOpenSession: (id: string) => void;
}) {
  const [open, setOpen] = useState(true);
  const tree = useMemo(() => buildSessionTree(sessions), [sessions]);

  return (
    <div className="flex flex-col">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="lens-rail-label grid grid-cols-[1rem_minmax(0,1fr)_auto] items-center gap-1 rounded-md px-2 py-1 text-muted-foreground hover:bg-accent hover:text-foreground"
      >
        <ChevronRight
          className={`size-3.5 transition-transform ${open ? "rotate-90" : ""}`}
        />
        <span className="flex min-w-0 items-center gap-1.5">
          <Folder className="size-3.5 shrink-0" />
          <PretextText className="min-w-0 flex-1 overflow-hidden">
            {project.name}
          </PretextText>
        </span>
        <span className="lens-rail-tiny text-muted-foreground">
          {sessions.length}
        </span>
      </button>
      {open && (
        <div className="ml-4 flex flex-col gap-0.5 border-l border-border/50 py-0.5 pl-2">
          {sessions.length === 0 ? (
            <div className="lens-rail-meta px-2 py-1 text-muted-foreground">
              No sessions
            </div>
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
  group: SessionGroup;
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

interface SessionTreeNode {
  session: SessionMeta;
  children: SessionTreeNode[];
}

function buildSessionTree(sessions: SessionMeta[]): SessionTreeNode[] {
  const nodes = new Map<string, SessionTreeNode>();
  for (const session of sessions) {
    nodes.set(session.id, { session, children: [] });
  }

  const roots: SessionTreeNode[] = [];
  for (const node of nodes.values()) {
    const parentId = node.session.parent_id;
    const parent = parentId ? nodes.get(parentId) : undefined;
    if (parent && !isPrimaryContinuationSession(node.session)) {
      parent.children.push(node);
    } else {
      roots.push(node);
    }
  }

  sortSessionTree(roots);
  return roots;
}

function sortSessionTree(nodes: SessionTreeNode[]) {
  for (const node of nodes) sortSessionTree(node.children);
  nodes.sort((a, b) => latestSessionTreeTimestamp(b) - latestSessionTreeTimestamp(a));
}

function latestSessionTreeTimestamp(node: SessionTreeNode): number {
  return Math.max(
    node.session.updated_at,
    ...node.children.map((child) => latestSessionTreeTimestamp(child)),
  );
}

function isAuxiliarySession(session: SessionMeta): boolean {
  return session.branch_kind === "auxiliary";
}

function forkRefString(session: SessionMeta, key: string): string {
  const value = session.fork_ref?.[key];
  return typeof value === "string" ? value : "";
}

function isPrimaryContinuationSession(session: SessionMeta): boolean {
  if (!session.parent_id || isAuxiliarySession(session)) return false;
  const kind = forkRefString(session, "kind").toLowerCase();
  if (kind === "edit_rerun" || kind === "undo") return true;
  const reason = forkRefString(session, "reason").toLowerCase();
  return reason.includes("edit rerun") || reason.includes("undo branch");
}

function collectAncestorSessionIds(
  sessions: SessionMeta[],
  activeSessionId: string | null,
): Set<string> {
  const ancestors = new Set<string>();
  if (!activeSessionId) return ancestors;
  const byId = new Map(sessions.map((session) => [session.id, session]));
  let cursor = byId.get(activeSessionId);
  const seen = new Set<string>();
  while (cursor?.parent_id && !seen.has(cursor.parent_id)) {
    seen.add(cursor.parent_id);
    ancestors.add(cursor.parent_id);
    cursor = byId.get(cursor.parent_id);
  }
  return ancestors;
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
  const { sessionId: activeSessionId } = useWorkspace();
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
            <PretextText className="min-w-0 flex-1 overflow-hidden text-foreground">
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
                  <Folder className="size-4" />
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

function formatRelative(ms: number): string {
  if (!ms) return "—";
  const diff = Date.now() - ms;
  if (diff < 60_000) return "now";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h`;
  if (diff < 7 * 86_400_000) return `${Math.floor(diff / 86_400_000)}d`;
  return new Date(ms).toLocaleDateString();
}
