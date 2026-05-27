import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal, flushSync } from "react-dom";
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
  DropdownMenuItem,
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
  Cloud,
  Code2,
  Eye,
  Folder,
  FolderMinus,
  FolderPlus,
  Database,
  Gamepad2,
  GitBranch,
  Inbox,
  Loader2,
  Link2,
  MessageSquarePlus,
  MoreHorizontal,
  Network,
  Pencil,
  Pin,
  PinOff,
  Plug,
  Plus,
  Search,
  Settings,
  Sparkles,
  SquareTerminal,
  Tag,
  Trash2,
  Wrench,
  X,
  type LucideIcon,
} from "lucide-react";
import { ProviderLogo } from "@/components/ProviderLogo";
import { PretextText } from "@/components/PretextText";
import {
  archiveSession,
  addProjectResource,
  createProject,
  generateSessionTitle,
  listProjects,
  listSessions,
  renameSession,
  setSessionProject,
  updateProject,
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
//   - projects: Lens-owned operational buckets that group sessions today and
//     are being upgraded into richer project objects with resources, links,
//     policy, and bundled Project View dashboards.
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

const PROJECT_THEME_COLORS = [
  { label: "Red", value: "#ef4444", className: "bg-red-500" },
  { label: "Orange", value: "#f97316", className: "bg-orange-500" },
  { label: "Amber", value: "#f59e0b", className: "bg-amber-500" },
  { label: "Green", value: "#22c55e", className: "bg-green-500" },
  { label: "Blue", value: "#3b82f6", className: "bg-blue-500" },
  { label: "Indigo", value: "#6366f1", className: "bg-indigo-500" },
  { label: "Purple", value: "#a855f7", className: "bg-purple-500" },
  { label: "Pink", value: "#ec4899", className: "bg-pink-500" },
];

const PROJECT_ICONS: Array<{ label: string; value: string; Icon: LucideIcon }> = [
  { label: "Folder", value: "folder", Icon: Folder },
  { label: "Code", value: "code", Icon: Code2 },
  { label: "Database", value: "database", Icon: Database },
  { label: "Cloud", value: "cloud", Icon: Cloud },
  { label: "Terminal", value: "terminal", Icon: SquareTerminal },
  { label: "Network", value: "network", Icon: Network },
  { label: "Game", value: "game", Icon: Gamepad2 },
  { label: "More", value: "more", Icon: MoreHorizontal },
];

function projectIconForValue(value?: string | null): LucideIcon {
  return PROJECT_ICONS.find((item) => item.value === value)?.Icon ?? Folder;
}

function projectAccentStyle(project: Pick<ProjectMeta, "color">) {
  return project.color ? { color: project.color } : undefined;
}

async function pickNativeFolderPath(): Promise<string | null | undefined> {
  if (typeof window === "undefined") return null;
  if (window.lensElectron?.pickFolderPath) {
    try {
      const picked = await window.lensElectron.pickFolderPath();
      return picked?.trim() || null;
    } catch (error) {
      console.warn("[projects] native folder picker unavailable; falling back to file input", error);
      return undefined;
    }
  }
  return undefined;
}

function inferFolderPathFromFiles(files: FileList | File[]): string | null {
  const first = Array.from(files)[0];
  if (!first) return null;
  const fileWithPath = first as File & { path?: string };
  const nativePath = typeof fileWithPath.path === "string" ? fileWithPath.path : "";
  const relativePath = first.webkitRelativePath || "";
  if (nativePath && relativePath) {
    const relativeParts = relativePath.split("/").filter(Boolean);
    if (relativeParts.length > 0 && nativePath.endsWith(relativePath)) {
      return nativePath.slice(0, -relativePath.length) + relativeParts[0];
    }
    const fileName = relativeParts[relativeParts.length - 1] || first.name;
    if (fileName && nativePath.endsWith(fileName)) {
      return nativePath.slice(0, -fileName.length).replace(/\/+$/, "");
    }
  }
  if (nativePath) {
    return nativePath.replace(/\/[^/]*$/, "");
  }
  return relativePath.split("/").filter(Boolean)[0] || null;
}

function pickFolderPathWithInput(input: HTMLInputElement | null): Promise<string | null> {
  if (!input) return Promise.resolve(null);
  return new Promise((resolve) => {
    input.value = "";
    input.onchange = () => {
      const folderPath = input.files ? inferFolderPathFromFiles(input.files) : null;
      input.onchange = null;
      resolve(folderPath);
    };
    input.click();
  });
}

async function pickFolderPath(input?: HTMLInputElement | null): Promise<string | null> {
  const nativePath = await pickNativeFolderPath();
  if (nativePath !== undefined) return nativePath;
  return pickFolderPathWithInput(input ?? null);
}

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
      let project = await createProject(projectName);
      if (options?.color || options?.icon) {
        const updated = await updateProject(project.id, {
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
        await addProjectResource(project.id, input);
      }
      await refresh();
    } catch (e) {
      setProjectsError(`Create project failed: ${String(e)}`);
      await refresh();
      throw e;
    }
  }, [projectByNormalizedName, refresh]);
  const handleAddProjectFolder = useCallback(
    async (project: ProjectMeta) => {
      const folderPath = await pickFolderPath();
      if (!folderPath) return;
      setProjectsError(null);
      const input = projectFolderResourceInput(project.name, folderPath);
      if (!input) return;
      try {
        await addProjectResource(project.id, input);
        await refresh();
      } catch (e) {
        setProjectsError(`Add folder failed: ${String(e)}`);
        await refresh();
      }
    },
    [refresh],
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
  const startNewChat = useCallback(
    (project?: ProjectMeta | null) => {
      closePage();
      void actions.newChat({ projectId: project?.id ?? null });
    },
    [actions, closePage],
  );

  return (
    // lens-header-offset reserves space for the transparent AppHeader overlay above
    // (the rail-control buttons live in that strip). See PanelSurface for
    // the same pattern on chat / explorer / notes.
    <div className="lens-projects-rail lens-header-offset flex h-full w-full flex-col">
      {!actionBoardActive && (
        <>
          <div className="flex flex-col gap-0.5 px-2 py-2">
            <NavItem
              icon={<MessageSquarePlus className="size-4" />}
              label="New chat"
              disabled={!ready}
              onClick={() => {
                const activeProject = actionBoardProjectId
                  ? projects.find((project) => project.id === actionBoardProjectId)
                  : null;
                startNewChat(activeProject ?? null);
              }}
            />
            <NavItem
              icon={<Search className="size-4" />}
              label="Search"
              onClick={closePage}
            />
            <div className="my-1 border-t border-white/[0.04]" />
            <ExtensionsNavGroup
              open={extensionsOpen}
              active={
                activePage === "extensions" ||
                activePage === "extension-surface"
              }
              activeExtensionSurfaceKey={activeExtensionSurfaceKey}
              extensionSurfaces={extensionSurfaces}
              onToggle={() => setExtensionsOpen((value) => !value)}
              onOpenExtensions={() => openPage("extensions")}
              onOpenExtensionSurface={(extensionId, surfaceId) =>
                openPage("extension-surface", {
                  kind: "extension-surface",
                  extensionId,
                  surfaceId,
                })
              }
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

      {actionBoardActive ? (
          <ActionBoardRailPanel
            activeFilter={actionBoardFilter}
            activeProjectId={actionBoardProjectId}
            activeProjectName={actionBoardProjectName}
            counts={actionBoardCounts}
            projects={projects}
            onCreateProject={handleOpenCreateProject}
            onAddProjectFolder={handleAddProjectFolder}
            onNewChatInProject={startNewChat}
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
      />
    </div>
  );
}

function CreateProjectModal({
  open,
  onCreate,
  onOpenChange,
}: {
  open: boolean;
  onCreate: (
    name: string,
    folderPaths: string[],
    options?: { color?: string | null; icon?: string | null },
  ) => Promise<void>;
  onOpenChange: (open: boolean) => void;
}) {
  const [name, setName] = useState("");
  const [foldersText, setFoldersText] = useState("");
  const [folderEntries, setFolderEntries] = useState<string[]>([]);
  const [selectedColor, setSelectedColor] = useState(PROJECT_THEME_COLORS[4].value);
  const [selectedIcon, setSelectedIcon] = useState(PROJECT_ICONS[0].value);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [pickingFolder, setPickingFolder] = useState(false);
  const folderPickerInputRef = useRef<HTMLInputElement | null>(null);
  const folderPaths = useMemo(() => {
    const paths = [
      ...folderEntries,
      ...foldersText.split("\n"),
    ]
      .map((item) => item.trim())
      .filter(Boolean);
    return Array.from(new Set(paths));
  }, [folderEntries, foldersText]);
  useEffect(() => {
    if (!open) return;
    setName("");
    setFoldersText("");
    setFolderEntries([]);
    setSelectedColor(PROJECT_THEME_COLORS[4].value);
    setSelectedIcon(PROJECT_ICONS[0].value);
    setError(null);
    setSubmitting(false);
    setPickingFolder(false);
  }, [open]);

  if (!open) return null;

  return createPortal(
    <div
      className="lens-modal-overlay fixed inset-0 z-50 flex items-center justify-center px-4"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !submitting) {
          onOpenChange(false);
        }
      }}
    >
      <form
        role="dialog"
        aria-modal="true"
        aria-labelledby="create-project-title"
        className="lens-modal-panel lens-create-project-modal w-full max-w-[30.75rem] overflow-hidden border text-sm"
        onSubmit={async (event) => {
          event.preventDefault();
          setError(null);
          try {
            setSubmitting(true);
            await onCreate(name, folderPaths, {
              color: selectedColor,
              icon: selectedIcon,
            });
            onOpenChange(false);
          } catch (e) {
            setError(String(e instanceof Error ? e.message : e));
          } finally {
            setSubmitting(false);
          }
        }}
      >
        <div className="lens-modal-titlebar flex items-center justify-between border-b px-6 py-4">
          <div className="min-w-0">
            <h2
              id="create-project-title"
              className="truncate text-lg font-semibold text-white"
            >
              Create project
            </h2>
          </div>
          <button
            type="button"
            className="lens-create-project-close flex size-7 items-center justify-center rounded-md text-muted-foreground"
            disabled={submitting}
            onClick={() => onOpenChange(false)}
            aria-label="Close"
          >
            <X className="size-4" />
          </button>
        </div>

        <div className="lens-create-project-body max-h-[70vh] overflow-y-auto px-6 py-5">
          <div className="space-y-6">
            <section className="space-y-4">
              <label className="block space-y-1.5">
                <span className="lens-create-project-label">
                  Name
                </span>
                <input
                  autoFocus
                  className="lens-create-project-input h-10 w-full px-3 text-sm outline-none"
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  placeholder="Egregore Lens"
                />
              </label>
            </section>

            <section className="space-y-4">
              <div className="flex items-center justify-between">
                <span className="lens-create-project-label">
                  Folders
                </span>
                <button
                  type="button"
                  className="lens-add-path-button flex items-center gap-1 text-xs font-semibold"
                  disabled={submitting || pickingFolder}
                  onClick={async () => {
                    setError(null);
                    setPickingFolder(true);
                    try {
                      const folderPath = await pickFolderPath(folderPickerInputRef.current);
                      if (!folderPath) return;
                      setFolderEntries((prev) =>
                        prev.includes(folderPath) ? prev : [...prev, folderPath],
                      );
                    } catch (e) {
                      setError(`Pick folder failed: ${String(e instanceof Error ? e.message : e)}`);
                    } finally {
                      setPickingFolder(false);
                    }
                  }}
                >
                  {pickingFolder ? (
                    <Loader2 className="size-3.5 animate-spin" />
                  ) : (
                    <Plus className="size-3.5" />
                  )}
                  Add Path
                </button>
                <input
                  ref={folderPickerInputRef}
                  type="file"
                  className="hidden"
                  // Browser fallback for builds whose Electron main process
                  // has not picked up the native dialog IPC yet.
                  {...({ webkitdirectory: "", directory: "" } as Record<string, string>)}
                  multiple
                  tabIndex={-1}
                  aria-hidden="true"
                />
              </div>

              <div className="lens-folder-field overflow-hidden rounded-lg border">
                <div className="lens-folder-header flex items-center gap-2 border-b px-3 py-2.5 text-sm">
                  <Folder className="size-4 shrink-0" />
                  <span>Folder paths</span>
                  {folderPaths.length > 0 && (
                    <span className="lens-folder-count ml-auto rounded px-1.5 py-0.5 text-[0.68rem]">
                      {folderPaths.length}
                    </span>
                  )}
                </div>

                {folderEntries.length > 0 && (
                  <div className="space-y-1 p-2">
                    {folderEntries.map((folderPath, index) => (
                      <div
                        key={index}
                        className="lens-folder-row group flex items-center gap-2 rounded border px-3 py-2 transition-colors"
                      >
                        <input
                          className="h-auto min-w-0 flex-1 border-0 bg-transparent p-0 font-mono text-sm outline-none transition-colors"
                          value={folderPath}
                          onChange={(event) => {
                            const nextValue = event.target.value;
                            setFolderEntries((prev) =>
                              prev.map((item, itemIndex) => itemIndex === index ? nextValue : item),
                            );
                          }}
                          placeholder="/home/developer/Projects/..."
                          spellCheck={false}
                        />
                        <button
                          type="button"
                          className="lens-folder-remove flex size-6 shrink-0 items-center justify-center rounded opacity-70 transition-all group-hover:opacity-100"
                          onClick={() => {
                            setFolderEntries((prev) => prev.filter((_, itemIndex) => itemIndex !== index));
                          }}
                          aria-label="Remove path"
                        >
                          <Trash2 className="size-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}

                <textarea
                  className="lens-folder-paste w-full resize-none border-0 border-t px-3 py-2.5 font-mono text-sm leading-5 outline-none"
                  value={foldersText}
                  onChange={(event) => setFoldersText(event.target.value)}
                  placeholder="Or paste paths here, one per line..."
                  rows={2}
                  spellCheck={false}
                />
              </div>
            </section>

            <section className="space-y-5 pt-1">
              <h3 className="lens-create-project-section-title border-b pb-2 text-sm font-semibold">
                Customization
              </h3>
              <div className="grid grid-cols-2 gap-6">
                <div className="space-y-2">
                  <span className="lens-create-project-sub-label block text-xs font-semibold">
                    Theme Color
                  </span>
                  <div className="flex flex-wrap gap-2">
                    {PROJECT_THEME_COLORS.map((color) => (
                      <button
                        key={color.value}
                        type="button"
                        aria-label={`Select ${color.label} color`}
                        className={`lens-project-swatch size-6 rounded-full ${color.className} cursor-pointer ring-2 transition-all ${
                          selectedColor === color.value
                            ? "lens-project-swatch-active"
                            : "ring-transparent"
                        }`}
                        onClick={() => setSelectedColor(color.value)}
                      />
                    ))}
                  </div>
                </div>

                <div className="space-y-2">
                  <span className="lens-create-project-sub-label block text-xs font-semibold">
                    Project Icon
                  </span>
                  <div className="grid grid-cols-4 gap-2">
                    {PROJECT_ICONS.map(({ label, value, Icon }) => {
                      const active = selectedIcon === value;
                      return (
                        <button
                          key={value}
                          type="button"
                          aria-label={`${label} icon${active ? " active" : ""}`}
                          className={`lens-project-icon-option flex size-9 items-center justify-center rounded border transition-colors ${
                            active ? "lens-project-icon-option-active" : ""
                          }`}
                          onClick={() => setSelectedIcon(value)}
                        >
                          <Icon className="size-4.5" />
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>
            </section>

            {error && (
              <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                {error}
              </div>
            )}
          </div>
        </div>

        <div className="lens-create-project-footer flex items-center justify-between gap-3 border-t px-6 py-4">
          <span className="text-sm">
            {folderPaths.length
              ? `${folderPaths.length} folder${folderPaths.length === 1 ? "" : "s"} will be linked`
              : "Folders can be added later"}
          </span>
          <div className="flex items-center gap-3">
            <button
              type="button"
              className="lens-create-project-cancel"
              disabled={submitting}
              onClick={() => onOpenChange(false)}
            >
              Cancel
            </button>
            <button
              type="submit"
              className="lens-create-project-submit flex items-center gap-2"
              disabled={submitting || !name.trim()}
            >
              {submitting ? (
                <Loader2 className="size-3.5 animate-spin" />
              ) : (
                <FolderPlus className="size-3.5" />
              )}
              Create
            </button>
          </div>
        </div>
      </form>
    </div>,
    document.body,
  );
}

function ActionBoardRailPanel({
  activeFilter,
  activeProjectId,
  activeProjectName,
  counts,
  projects,
  onCreateProject,
  onAddProjectFolder,
  onNewChatInProject,
  onOpenFilter,
  onOpenProject,
}: {
  activeFilter: ActionBoardFilter;
  activeProjectId: string;
  activeProjectName: string;
  counts: ActionBoardCounts;
  projects: ProjectMeta[];
  onCreateProject: () => void;
  onAddProjectFolder: (project: ProjectMeta) => void;
  onNewChatInProject: (project: ProjectMeta) => void;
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

        <ActionBoardRailSection
          title="Projects"
          right={
            <button
              type="button"
              title="Create project"
              aria-label="Create project"
              className="flex size-5 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
              onClick={onCreateProject}
            >
              <FolderPlus className="size-3.5" />
            </button>
          }
        >
          {projects.length === 0 ? (
            <button
              type="button"
              className="lens-rail-meta flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-muted-foreground hover:bg-accent hover:text-foreground"
              onClick={onCreateProject}
            >
              <FolderPlus className="size-3.5" />
              <span>No Lens projects yet</span>
            </button>
          ) : (
            projects.map((project) => (
              <ActionBoardProjectRailItem
                key={project.id}
                active={
                  activeProjectId
                    ? activeProjectId === project.id
                    : activeProjectName === project.name
                }
                project={project}
                onAddFolder={() => onAddProjectFolder(project)}
                onNewChat={() => onNewChatInProject(project)}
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
  right,
  title,
}: {
  children: React.ReactNode;
  right?: React.ReactNode;
  title: string;
}) {
  return (
    <div className="mt-5">
      <div className="flex items-center justify-between gap-2 px-2 pb-1">
        <div className="lens-rail-section uppercase tracking-wide text-muted-foreground">
          {title}
        </div>
        {right}
      </div>
      <div className="flex flex-col gap-0.5">{children}</div>
    </div>
  );
}

function ActionBoardProjectRailItem({
  active = false,
  project,
  onAddFolder,
  onNewChat,
  onClick,
}: {
  active?: boolean;
  project: ProjectMeta;
  onAddFolder: () => void;
  onNewChat: () => void;
  onClick: () => void;
}) {
  const ProjectIcon = projectIconForValue(project.icon);
  const accentStyle = projectAccentStyle(project);
  return (
    <div
      className={`lens-rail-label group/project flex items-center gap-2 rounded-md px-2 py-1.5 ${
        active
          ? "bg-accent text-foreground"
          : "text-muted-foreground hover:bg-accent hover:text-foreground"
      }`}
    >
      <button
        type="button"
        className="flex min-w-0 flex-1 items-center gap-2 text-left"
        onClick={onClick}
      >
        <ProjectIcon className="size-4 shrink-0" style={accentStyle} />
        <span className="min-w-0 flex-1 truncate">{project.name}</span>
      </button>
      <ProjectOverflowMenu
        onAddFolder={onAddFolder}
        onOpenProject={onClick}
      />
      <button
        type="button"
        title="New chat in project"
        aria-label={`New chat in ${project.name}`}
        className="flex size-5 shrink-0 items-center justify-center rounded opacity-0 hover:bg-background/80 group-hover/project:opacity-100 focus:opacity-100"
        onClick={onNewChat}
      >
        <MessageSquarePlus className="size-3.5" />
      </button>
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

function ExtensionsNavGroup({
  activeExtensionSurfaceKey,
  extensionSurfaces,
  open,
  active,
  onToggle,
  onOpenExtensionSurface,
  onOpenExtensions,
}: {
  activeExtensionSurfaceKey: string | null;
  extensionSurfaces: ReturnType<typeof listExtensionSurfaces>;
  open: boolean;
  active: boolean;
  onToggle: () => void;
  onOpenExtensionSurface: (extensionId: string, surfaceId: string) => void;
  onOpenExtensions: () => void;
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

function AgentsNavGroup({
  active,
  open,
  profilesActive,
  scaffoldsActive,
  onOpenAgents,
  onOpenProfiles,
  onOpenScaffolds,
  onToggle,
}: {
  active: boolean;
  open: boolean;
  profilesActive: boolean;
  scaffoldsActive: boolean;
  onOpenAgents: () => void;
  onOpenProfiles: () => void;
  onOpenScaffolds: () => void;
  onToggle: () => void;
}) {
  return (
    <div className="flex flex-col gap-0.5">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => {
          onToggle();
          onOpenAgents();
        }}
        className={`lens-rail-label flex items-center gap-2 rounded-md px-2 py-1.5 text-foreground hover:bg-accent ${
          active ? "bg-accent" : ""
        }`}
      >
        <Bot
          className={`size-4 transition-transform duration-200 ${
            open ? "scale-110" : ""
          }`}
        />
        <span className="min-w-0 truncate">Agents</span>
      </button>
      <div
        className={`grid transition-[grid-template-rows,opacity] duration-200 ease-out ${
          open ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0"
        }`}
      >
        <div className="ml-6 flex min-h-0 flex-col gap-0.5 overflow-hidden border-l border-border/60 pl-2">
          <NavItem
            icon={<Sparkles className="size-4" />}
            label="Profiles"
            active={profilesActive}
            onClick={onOpenProfiles}
            nested
          />
          <NavItem
            icon={<Blocks className="size-4" />}
            label="Scaffolds"
            active={scaffoldsActive}
            onClick={onOpenScaffolds}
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
      className={`lens-rail-label flex items-center gap-2 rounded-md px-2 py-2 ${tone} hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50 ${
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
      className={`lens-rail-label flex cursor-not-allowed items-center gap-2 rounded-md px-2 py-2 ${tone}`}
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

function projectFolderResourceInput(projectName: string, folderPath: string) {
  const normalizedPath = folderPath.trim().replace(/\/+$/, "") || folderPath.trim();
  if (!normalizedPath) return null;
  const pathParts = normalizedPath.split("/").filter(Boolean);
  const label = pathParts[pathParts.length - 1] || projectName;
  return {
    kind: "folder",
    label,
    uri: normalizedPath.startsWith("/") ? `file://${normalizedPath}` : normalizedPath,
    path: normalizedPath,
    external_source: null,
    external_id: null,
    role: "supporting",
    trust_level: "ask",
    metadata: {},
  };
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

function formatRelative(ms: number): string {
  if (!ms) return "—";
  const diff = Date.now() - ms;
  if (diff < 60_000) return "now";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h`;
  if (diff < 7 * 86_400_000) return `${Math.floor(diff / 86_400_000)}d`;
  return new Date(ms).toLocaleDateString();
}
