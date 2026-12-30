import { countedActionItems, countsInMetrics, isDone, isOpen, itemKind, useActionColumnScopes, useActionColumnsRevision } from "./actionBoardColumns";
import { useCallback, useEffect, useMemo, useState } from "react";
import { projectIconForValue } from "@/ui/design/projectIcons";
import { useQuietLayout } from "@/lib/lensTheme";
import { egregoreChatEnabled } from "@/lib/buildFeatures";
import {
  Archive,
  CalendarCheck,
  CalendarDays,
  Check,
  Circle,
  ClipboardList,
  Folder,
  FolderPlus,
  Inbox,
  Lightbulb,
  Link2,
  MessageSquarePlus,
  MoreHorizontal,
  Tag,
} from "lucide-react";
import {
  Button,
  IconButton,
  ScrollArea,
} from "@/ui/design/primitives";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/ui/design/primitives";
import type { ExtensionRailProject, ExtensionRailRenderProps } from "@/ports";
import type { RailContract } from "@/ui/workbench/contracts";
import type { PaneParams } from "@/ui/workbench/protocol";
import { useNavigation, type ViewRef } from "@/ui/extensions/host";
import {
  readActionBoardItems,
  subscribeActionBoardItems,
} from "./actionBoardStore";

import { EMPTY_LIST_FILTER, decisionScope } from "./actionBoardListModel";
import { statusLabel, type ActionItem } from "./actionBoardModel";
import { useStandsInRail } from "./boardRailShown";
import { useTicketViewPrefs } from "./settings/ticketViewPrefs";
import "./action-board-rail.css";

type ActionBoardFilter =
  | "all"
  | "today"
  | "next7"
  | "inbox"
  | "noproject"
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
  noProject: number;
  staging: number;
  review: number;
  agent: number;
  human: number;
  linear: number;
  done: number;
  ideas: number;
  projectIds: Record<string, number>;
  projectNames: Record<string, number>;
};

const PROJECTS_SHOWN = 6;

export function ActionBoardRail({
  activePane,
  contract,
  extension,
}: ExtensionRailRenderProps) {
  useStandsInRail();
  const deco = useQuietLayout();
  const counts = useActionBoardCounts(deco);
  const navigation = useNavigation();
  const activeParams =
    activeRailPaneParams(contract, activePane) ?? activePane?.params ?? {};
  const projectCapability = contract.capabilities.project.available
    ? contract.capabilities.project
    : null;
  const railProjects = projectCapability?.projects ?? [];
  const addProjectFolderAction =
    projectCapability?.addProjectFolder ?? noopProjectAction;
  const createProjectAction = projectCapability?.createProject ?? noopAction;
  const newChatInProjectAction =
    projectCapability?.newChatInProject ?? noopProjectChatAction;
  const activeFilter = normalizeActionBoardFilter(
    typeof activeParams.filter === "string"
      ? activeParams.filter
      : undefined,
  );
  const activeProjectId =
    typeof activeParams.projectId === "string"
      ? activeParams.projectId
      : "";
  const activeProjectName =
    typeof activeParams.project === "string"
      ? activeParams.project
      : "";
  // Picking a filter opens Settings > Action Board's default view (List
  // unless changed; the Projects view is retired, C-094).
  const prefs = useTicketViewPrefs();
  const filterView = prefs.defaultView;
  const activeView = typeof activeParams.view === "string" ? activeParams.view : "";
  // A long list of projects waits behind "n more"; the one that is open always stands there.
  const [allProjects, setAllProjects] = useState(false);
  const shownProjects = !deco || allProjects || railProjects.length <= PROJECTS_SHOWN + 1 ? railProjects
    : railProjects.filter((project, at) => at < PROJECTS_SHOWN || (activeProjectId ? project.id === activeProjectId : project.name === activeProjectName));
  const openFilter = useCallback(
    (filter: ActionBoardFilter, view: string = filterView) => {
      openActionBoardRailSurface({
        extensionId: extension.id,
        navigate: (ref) => navigation.to(ref),
        params: {
          filter,
          project: "",
          projectId: "",
          q: "",
          view,
        },
      });
    },
    [extension.id, filterView, navigation],
  );
  const openProject = useCallback(
    (project: ExtensionRailProject) => {
      openActionBoardRailSurface({
        extensionId: extension.id,
        navigate: (ref) => navigation.to(ref),
        params: {
          filter: "all",
          project: project.name,
          projectId: project.id,
          q: "",
          view: filterView,
        },
      });
    },
    [extension.id, filterView, navigation],
  );

  return (
    <ScrollArea className="u-flex-1">
      <div className="lens-board-rail-wrap u-stack">
        <div className="lens-board-rail-heading">
          <ClipboardList className="lens-board-rail-heading-glyph" />
          <span>Action Board</span>
        </div>
        <div className="lens-board-rail-items">
          <ActionBoardRailItem
            active={activeFilter === "all" && activeView !== "ideas" && activeView !== "archived"}
            count={counts.all}
            icon={<Inbox className="lens-board-rail-heading-glyph" />}
            label="All"
            onClick={() => openFilter("all")}
          />
          <ActionBoardRailItem
            active={activeFilter === "today"}
            count={counts.today}
            icon={<CalendarCheck className="lens-board-rail-heading-glyph" />}
            label="Today"
            onClick={() => openFilter("today")}
          />
          <ActionBoardRailItem
            active={activeFilter === "next7"}
            count={counts.next7}
            icon={<CalendarDays className="lens-board-rail-heading-glyph" />}
            label="Next 7 Days"
            onClick={() => openFilter("next7")}
          />
          <ActionBoardRailItem
            active={activeFilter === "inbox"}
            count={counts.inbox}
            icon={<Archive className="lens-board-rail-heading-glyph" />}
            label="Inbox"
            onClick={() => openFilter("inbox")}
          />
          <ActionBoardRailItem
            active={activeFilter === "noproject"}
            count={counts.noProject}
            icon={<Circle className="lens-board-rail-heading-glyph" />}
            label="No project"
            onClick={() => openFilter("noproject")}
          />
          {deco ? <>
            <ActionBoardRailItem active={activeView === "ideas"} count={counts.ideas} icon={<Lightbulb className="lens-board-rail-heading-glyph" />}
              label="Ideas" onClick={() => openFilter("all", "ideas")} />
            {prefs.showArchived ? <ActionBoardRailItem active={activeView === "archived"} icon={<Archive className="lens-board-rail-heading-glyph" />}
              label="Archived" onClick={() => openFilter("all", "archived")} /> : null}
          </> : null}
        </div>

        <ActionBoardRailSection
          title="Projects"
          right={
            <IconButton
              type="button"
              title="Create project"
              aria-label="Create project"
              variant="ghost"
              size="icon-xs"
              className="lens-board-rail-create-btn"
              onClick={createProjectAction}
            >
              <FolderPlus className="lens-board-rail-heading-glyph" style={{ width: 14, height: 14 }} />
            </IconButton>
          }
        >
          {railProjects.length === 0 ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="lens-rail-meta lens-board-rail-item"
              onClick={createProjectAction}
            >
              <FolderPlus className="lens-board-rail-heading-glyph" style={{ width: 14, height: 14 }} />
              <span>No Lens projects yet</span>
            </Button>
          ) : (
            shownProjects.map((project) => (
              <ActionBoardProjectRailItem
                key={project.id}
                active={
                  activeProjectId
                    ? activeProjectId === project.id
                    : activeProjectName === project.name
                }
                project={project}
                onAddFolder={() => addProjectFolderAction(project)}
                onNewChat={() => newChatInProjectAction(project)}
                onClick={() => openProject(project)}
              />
            ))
          )}
          {shownProjects.length < railProjects.length ? (
            <Button type="button" variant="ghost" size="xs" className="lens-rail-label lens-board-rail-item lens-board-rail-rest" onClick={() => setAllProjects(true)}>
              {railProjects.length - shownProjects.length} more
            </Button>
          ) : null}
        </ActionBoardRailSection>

        <ActionBoardRailSection title="Filters">
          <ActionBoardRailItem
            active={activeFilter === "staging"}
            count={counts.staging}
            icon={<Circle className="lens-board-rail-heading-glyph" />}
            label="Unassigned"
            onClick={() => openFilter("staging")}
          />
          <ActionBoardRailItem
            active={activeFilter === "review"}
            count={counts.review}
            icon={<Check className="lens-board-rail-heading-glyph" />}
            label={statusLabel("in_review")}
            onClick={() => openFilter("review")}
          />
          <ActionBoardRailItem
            active={activeFilter === "done"}
            count={counts.done}
            icon={<Folder className="lens-board-rail-heading-glyph" />}
            label={statusLabel("done")}
            onClick={() => openFilter("done")}
          />
        </ActionBoardRailSection>

        <ActionBoardRailSection title="Tags">
          {/* Tickets no longer say whether an agent or a person has them; the owner does. */}
          {deco ? null : <>
          <ActionBoardRailTag
            active={activeFilter === "agent"}
            color="sky"
            count={counts.agent}
            label="agent"
            onClick={() => openFilter("agent")}
          />
          <ActionBoardRailTag
            active={activeFilter === "human"}
            color="emerald"
            count={counts.human}
            label="human"
            onClick={() => openFilter("human")}
          />
          </>}
          <ActionBoardRailTag
            active={activeFilter === "linear"}
            color="violet"
            count={counts.linear}
            label="linear"
            onClick={() => openFilter("linear")}
          />
        </ActionBoardRailSection>

        <div className="lens-board-rail-footer">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="lens-rail-label lens-board-rail-footer-btn"
            onClick={() => openFilter("linear")}
          >
            <Link2 className="lens-board-rail-heading-glyph" />
            <span className="u-min-w-0 u-truncate">Link Linear item</span>
          </Button>
        </div>
      </div>
    </ScrollArea>
  );
}

export function openActionBoardRailSurface({
  extensionId,
  navigate,
  params,
  surfaceId = "action-board",
}: {
  extensionId: string;
  navigate?: (ref: ViewRef) => void;
  params: PaneParams;
  surfaceId?: string;
}): string | null {
  if (navigate) {
    navigate({
      kind: "extension-surface",
      extensionId,
      extensionSurfaceId: surfaceId,
      params: primitiveNavParams(params),
      title: "Action Board",
    });
  }
  return null;
}

function primitiveNavParams(
  params: PaneParams,
): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(params)) {
    if (
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean"
    ) {
      out[key] = value;
    }
  }
  return out;
}

function matchesActiveRailPane(
  candidate: {
    paneId?: string;
    surfaceId?: string;
    extensionSurfaceId?: string;
  },
  activePane: ExtensionRailRenderProps["activePane"] | undefined,
): boolean {
  if (!activePane) return false;
  return (
    (candidate.paneId !== undefined && candidate.paneId === activePane.id) ||
    (activePane.id !== undefined && candidate.surfaceId === activePane.id) ||
    (activePane.surfaceId !== undefined &&
      (candidate.surfaceId === activePane.surfaceId ||
        candidate.extensionSurfaceId === activePane.surfaceId)) ||
    (activePane.extensionSurfaceId !== undefined &&
      candidate.extensionSurfaceId === activePane.extensionSurfaceId)
  );
}

function activeRailPaneParams(
  contract: RailContract | undefined,
  activePane: ExtensionRailRenderProps["activePane"] | undefined,
): PaneParams | undefined {
  const composition = contract?.composition;
  if (!composition) return undefined;
  if (composition.kind === "single") {
    return matchesActiveRailPane(composition.pane, activePane)
      ? composition.pane.params
      : undefined;
  }
  if (composition.kind === "tabs") {
    const matchingPane =
      composition.panes.find(
        (pane) =>
          (pane.paneId === composition.activePaneId ||
            pane.surfaceId === composition.activePaneId) &&
          matchesActiveRailPane(pane, activePane),
      ) ?? composition.panes.find((pane) => matchesActiveRailPane(pane, activePane));
    return matchingPane?.params;
  }
  const matchingPane = composition.panes.find((pane) =>
    matchesActiveRailPane(pane, activePane),
  );
  return matchingPane?.params;
}

function noopAction() {}
function noopProjectAction(_project: ExtensionRailProject) {}
function noopProjectChatAction(_project: ExtensionRailProject | null) {}

function useActionBoardCounts(asListed: boolean): ActionBoardCounts {
  const [counts, setCounts] = useState<ActionBoardCounts>(() =>
    readActionBoardCounts(asListed),
  );

  useEffect(() => {
    const refresh = () => setCounts(readActionBoardCounts(asListed));
    return subscribeActionBoardItems(refresh);
  }, [asListed]);
  // Review and done counts read each board's columns: read the boards the tickets are on, and recount when they land.
  const columnsRevision = useActionColumnsRevision();
  useEffect(() => setCounts(readActionBoardCounts(asListed)), [columnsRevision, asListed]);
  useActionColumnScopes(useMemo(() => ["", ...Object.keys(counts.projectIds)], [counts.projectIds]));

  return counts;
}

function readActionBoardCounts(asListed: boolean): ActionBoardCounts {
  try {
    return countActionBoardItems(readActionBoardItems(), asListed);
  } catch {
    return countActionBoardItems([]);
  }
}

/**
 * The scope rail's counts, by the one counting rule (`countedActionItems`: subtasks, Ideas and uncounted columns out).
 * `asListed`: as many as the list each line opens shows, so subtasks too, and only open ones but for Done.
 */
export function countActionBoardItems(parsed: readonly ActionItem[], asListed = false): ActionBoardCounts {
  const empty: ActionBoardCounts = {
    all: 0,
    today: 0,
    next7: 0,
    inbox: 0,
    noProject: 0,
    staging: 0,
    review: 0,
    agent: 0,
    human: 0,
    linear: 0,
    done: 0,
    ideas: parsed.reduce((sum, item) => sum + Number(Boolean(item.idea)), 0),
    projectIds: {},
    projectNames: {},
  };
  {
    const today = toDateKey(new Date());
    const weekEnd = toDateKey(addDays(new Date(), 7));
    // Totals count stories and standalone tickets, never subtasks too.
    for (const item of asListed ? decisionScope(parsed, EMPTY_LIST_FILTER).filter(countsInMetrics) : countedActionItems(parsed)) {
      if (asListed && !isOpen(item)) {
        if (isDone(item)) empty.done += 1;
        continue;
      }
      const {
        dueDate,
        egregoreProjectId: projectId,
        owner,
        project,
        source,
      } = item;
      empty.all += 1;
      if (dueDate === today) empty.today += 1;
      if (dueDate && dueDate >= today && dueDate <= weekEnd) empty.next7 += 1;
      if (!project) empty.inbox += 1;
      if (!projectId) empty.noProject += 1;
      if (!item.assignee.id) empty.staging += 1;
      if (itemKind(item) === "review") empty.review += 1;
      if (owner === "agent" || owner === "mixed") empty.agent += 1;
      if (owner === "human" || owner === "mixed") empty.human += 1;
      if (source === "linear") empty.linear += 1;
      if (isDone(item)) empty.done += 1;
      if (projectId)
        empty.projectIds[projectId] = (empty.projectIds[projectId] ?? 0) + 1;
      if (project)
        empty.projectNames[project] = (empty.projectNames[project] ?? 0) + 1;
    }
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
    <div className="lens-board-rail-section">
      <div className="lens-board-rail-section-header">
        <div className="lens-board-rail-section-label lens-rail-section">
          {title}
        </div>
        {right}
      </div>
      <div className="lens-board-rail-items">{children}</div>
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
      className="lens-rail-label lens-board-rail-project-row"
      data-active={active ? "true" : "false"}
    >
      <Button
        type="button"
        variant="ghost"
        size="xs"
        className="lens-board-rail-project-open u-row u-min-w-0 u-flex-1 u-gap-2"
        onClick={onClick}
      >
        <ProjectIcon className="lens-board-rail-heading-glyph u-shrink-0" style={accentStyle} />
        <span className="u-min-w-0 u-flex-1 u-truncate">{project.name}</span>
      </Button>
      <ProjectOverflowMenu onAddFolder={onAddFolder} onOpenProject={onClick} />
      {egregoreChatEnabled && <IconButton
        type="button"
        title="New chat in project"
        aria-label={`New chat in ${project.name}`}
        variant="ghost"
        size="icon-xs"
        className="lens-board-rail-icon-btn"
        onClick={onNewChat}
      >
        <MessageSquarePlus className="lens-board-rail-heading-glyph" style={{ width: 14, height: 14 }} />
      </IconButton>}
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
        <IconButton
          type="button"
          title="Project actions"
          aria-label="Project actions"
          variant="ghost"
          size="icon-xs"
          className="lens-board-rail-icon-btn"
          data-state-trigger
        >
          <MoreHorizontal className="lens-board-rail-heading-glyph" style={{ width: 14, height: 14 }} />
        </IconButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-40">
        <DropdownMenuItem onSelect={onOpenProject}>
          <Folder className="lens-board-rail-heading-glyph" style={{ marginRight: 8, width: 14, height: 14 }} />
          Open project
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={onAddFolder}>
          <FolderPlus className="lens-board-rail-heading-glyph" style={{ marginRight: 8, width: 14, height: 14 }} />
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
  count?: number;
  icon: React.ReactNode;
  label: string;
  onClick: () => void;
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      className="lens-rail-label lens-board-rail-item"
      data-active={active ? "true" : "false"}
      onClick={onClick}
    >
      {icon}
      <span className="u-min-w-0 u-flex-1 u-truncate">{label}</span>
      <span className="lens-board-rail-item-count">
        {count}
      </span>
    </Button>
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
  color: "sky" | "emerald" | "violet";
  count: number;
  label: string;
  onClick: () => void;
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      className="lens-rail-label lens-board-rail-item"
      data-active={active ? "true" : "false"}
      onClick={onClick}
    >
      <Tag className="lens-board-rail-heading-glyph" />
      <span className="u-min-w-0 u-flex-1 u-truncate">{label}</span>
      <span className="lens-board-rail-tag-dot" data-color={color} />
      <span className="lens-board-rail-tag-count">
        {count || ""}
      </span>
    </Button>
  );
}

function normalizeActionBoardFilter(
  value: string | undefined,
): ActionBoardFilter {
  const filters: ActionBoardFilter[] = [
    "all",
    "today",
    "next7",
    "inbox",
    "noproject",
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
