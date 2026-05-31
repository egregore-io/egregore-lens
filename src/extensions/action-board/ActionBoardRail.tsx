import { useCallback, useEffect, useState } from "react";
import {
  Archive,
  CalendarCheck,
  CalendarDays,
  Check,
  Circle,
  ClipboardList,
  Code2,
  Database,
  Folder,
  FolderPlus,
  Gamepad2,
  Inbox,
  Link2,
  MessageSquarePlus,
  MoreHorizontal,
  Network,
  SquareTerminal,
  Tag,
  type LucideIcon,
} from "lucide-react";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type {
  ExtensionRailProject,
  ExtensionRailRenderProps,
} from "@/ports/ExtensionPort";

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

type ActionBoardCounts = {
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
};

const STORAGE_KEY = "lens:action-board:v1";
const STORAGE_EVENT = "lens:action-board:changed";

const PROJECT_ICONS: Array<{ value: string; Icon: LucideIcon }> = [
  { value: "folder", Icon: Folder },
  { value: "code", Icon: Code2 },
  { value: "database", Icon: Database },
  { value: "terminal", Icon: SquareTerminal },
  { value: "network", Icon: Network },
  { value: "game", Icon: Gamepad2 },
];

export function ActionBoardRail({
  activePane,
  addProjectFolder,
  createProject,
  newChatInProject,
  openSurface,
  projects,
}: ExtensionRailRenderProps) {
  const counts = useActionBoardCounts();
  const activeFilter = normalizeActionBoardFilter(
    typeof activePane.params?.filter === "string"
      ? activePane.params.filter
      : undefined,
  );
  const activeProjectId =
    typeof activePane.params?.projectId === "string"
      ? activePane.params.projectId
      : "";
  const activeProjectName =
    typeof activePane.params?.project === "string" ? activePane.params.project : "";
  const openFilter = useCallback(
    (filter: ActionBoardFilter) => {
      openSurface("action-board", {
        filter,
        project: "",
        projectId: "",
        q: "",
        view: "list",
      });
    },
    [openSurface],
  );
  const openProject = useCallback(
    (project: ExtensionRailProject) => {
      openSurface("action-board", {
        filter: "all",
        project: project.name,
        projectId: project.id,
        q: "",
        view: "list",
      });
    },
    [openSurface],
  );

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
            onClick={() => openFilter("all")}
          />
          <ActionBoardRailItem
            active={activeFilter === "today"}
            count={counts.today}
            icon={<CalendarCheck className="size-4" />}
            label="Today"
            onClick={() => openFilter("today")}
          />
          <ActionBoardRailItem
            active={activeFilter === "next7"}
            count={counts.next7}
            icon={<CalendarDays className="size-4" />}
            label="Next 7 Days"
            onClick={() => openFilter("next7")}
          />
          <ActionBoardRailItem
            active={activeFilter === "inbox"}
            count={counts.inbox}
            icon={<Archive className="size-4" />}
            label="Inbox"
            onClick={() => openFilter("inbox")}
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
              onClick={createProject}
            >
              <FolderPlus className="size-3.5" />
            </button>
          }
        >
          {projects.length === 0 ? (
            <button
              type="button"
              className="lens-rail-meta flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-muted-foreground hover:bg-accent hover:text-foreground"
              onClick={createProject}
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
                onAddFolder={() => addProjectFolder(project)}
                onNewChat={() => newChatInProject(project)}
                onClick={() => openProject(project)}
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
            onClick={() => openFilter("staging")}
          />
          <ActionBoardRailItem
            active={activeFilter === "review"}
            count={counts.review}
            icon={<Check className="size-4" />}
            label="Review"
            onClick={() => openFilter("review")}
          />
          <ActionBoardRailItem
            active={activeFilter === "done"}
            count={counts.done}
            icon={<Folder className="size-4" />}
            label="Done"
            onClick={() => openFilter("done")}
          />
        </ActionBoardRailSection>

        <ActionBoardRailSection title="Tags">
          <ActionBoardRailTag
            active={activeFilter === "agent"}
            color="bg-sky-400"
            count={counts.agent}
            label="agent"
            onClick={() => openFilter("agent")}
          />
          <ActionBoardRailTag
            active={activeFilter === "human"}
            color="bg-emerald-400"
            count={counts.human}
            label="human"
            onClick={() => openFilter("human")}
          />
          <ActionBoardRailTag
            active={activeFilter === "linear"}
            color="bg-violet-400"
            count={counts.linear}
            label="linear"
            onClick={() => openFilter("linear")}
          />
        </ActionBoardRailSection>

        <div className="mt-auto border-t border-border pt-2">
          <button
            type="button"
            className="lens-rail-label flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-muted-foreground hover:bg-accent hover:text-foreground"
            onClick={() => openFilter("linear")}
          >
            <Link2 className="size-4" />
            <span className="min-w-0 truncate">Link Linear item</span>
          </button>
        </div>
      </div>
    </ScrollArea>
  );
}

function useActionBoardCounts(): ActionBoardCounts {
  const [counts, setCounts] = useState<ActionBoardCounts>(() => readActionBoardCounts());

  useEffect(() => {
    const refresh = () => setCounts(readActionBoardCounts());
    window.addEventListener(STORAGE_EVENT, refresh);
    window.addEventListener("storage", refresh);
    return () => {
      window.removeEventListener(STORAGE_EVENT, refresh);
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
    const raw = window.localStorage.getItem(STORAGE_KEY);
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
  project: ExtensionRailProject;
  onAddFolder: () => void;
  onNewChat: () => void;
  onClick: () => void;
}) {
  const ProjectIcon = projectIconForValue(project.icon);
  const accentStyle = project.color ? { color: project.color } : undefined;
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
      <ProjectOverflowMenu onAddFolder={onAddFolder} onOpenProject={onClick} />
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
  onOpenProject: () => void;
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
        <DropdownMenuItem onSelect={onOpenProject}>
          <Folder className="mr-2 size-3.5" />
          Open project
        </DropdownMenuItem>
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

function projectIconForValue(value?: string | null): LucideIcon {
  return PROJECT_ICONS.find((item) => item.value === value)?.Icon ?? Folder;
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
