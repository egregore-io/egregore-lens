import { useState } from "react";
import { ListTodo } from "lucide-react";
import { updateActionItem, useOpenExtensionSurface } from "@/ui/extensions/host";
import { useNavigation } from "@/stores/workbench/navigation/NavigationProvider";
import type {
  ExtensionHost,
  PersistedActionItem,
  ProjectDashboardWidgetRenderProps,
  ProjectMeta,
} from "@/ui/extensions/host";
import { actionDisplayTitle } from "./actionBoardModel";
import { writeSelectedActionId } from "./actionBoardStore";

const MAX_VISIBLE_ACTIONS = 8;

export function registerActionBoardDashboardWidget(host: ExtensionHost): void {
  host.dashboardWidgets.register({
    id: "actions",
    title: "Actions",
    defaultSpan: "half",
    Icon: ListTodo,
    Render: ActionsWidget,
    DisabledRender: ActionsWidgetDisabled,
  });
}

function ActionsWidget({
  actions,
  onOpenProject,
  projects,
  scope,
}: ProjectDashboardWidgetRenderProps) {
  // The actions prop only refreshes when the dashboard reloads; completions
  // made here are tracked locally so the row strikes through immediately.
  const [completedIds, setCompletedIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const completeAction = (item: PersistedActionItem) => {
    setCompletedIds((current) => new Set(current).add(item.id));
    updateActionItem(item.id, { status: "done" }).catch(() => {
      setCompletedIds((current) => {
        const next = new Set(current);
        next.delete(item.id);
        return next;
      });
    });
  };
  const openExtensionSurface = useOpenExtensionSurface();
  const navigation = useNavigation();
  // "Open in Action Board" means exactly that: the board takes main and
  // reveals its detail companion itself (detail=1). The detail panel never
  // appears over the dashboard.
  const openDetail = (item: PersistedActionItem) => {
    writeSelectedActionId(item.id);
    openExtensionSurface("lens.action-board", "action-board", { detail: "1" });
    // record-only: self-realizes above. "detail" is a transient command param
    // (not in restorableParams), so params is {} after filtering.
    navigation.record({
      kind: "extension-surface",
      extensionId: "lens.action-board",
      extensionSurfaceId: "action-board",
      params: {},
    });
  };
  const open = actions
    .filter((item) => item.status !== "done" && item.status !== "cancelled")
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, MAX_VISIBLE_ACTIONS);
  if (!open.length) {
    return <div className="lens-projects-empty">No open actions in this scope.</div>;
  }
  if (scope.kind === "project") {
    return (
      <div className="lens-projects-list">
        {open.map((item) => (
          <ActionRow
            key={item.id}
            completed={completedIds.has(item.id)}
            item={item}
            onComplete={completeAction}
            onOpen={openDetail}
          />
        ))}
      </div>
    );
  }
  return (
    <div className="lens-projects-list">
      {groupActionsByProject(open, projects).map((group) => (
        <div key={group.id} className="lens-projects-action-group">
          <button
            type="button"
            className="lens-projects-action-group-head"
            disabled={!group.projectId}
            onClick={() => group.projectId && onOpenProject(group.projectId)}
          >
            <span
              className="lens-projects-group-dot"
              style={{ background: group.color }}
            />
            <span>{group.label}</span>
            <span className="lens-projects-muted">{group.items.length}</span>
          </button>
          {group.items.map((item) => (
            <ActionRow
              key={item.id}
              completed={completedIds.has(item.id)}
              item={item}
              onComplete={completeAction}
              onOpen={openDetail}
            />
          ))}
        </div>
      ))}
    </div>
  );
}

function ActionRow({
  completed,
  item,
  onComplete,
  onOpen,
}: {
  completed: boolean;
  item: PersistedActionItem;
  onComplete: (item: PersistedActionItem) => void;
  onOpen: (item: PersistedActionItem) => void;
}) {
  const stage = actionStage(item);
  const title = actionDisplayTitle(item);
  return (
    <div className="lens-projects-action-row" data-done={completed ? "true" : "false"}>
      <input
        type="checkbox"
        className="lens-projects-checkbox"
        checked={completed}
        disabled={completed}
        title="Mark done"
        aria-label={`Mark "${title}" done`}
        onChange={() => onComplete(item)}
      />
      <button
        type="button"
        className="lens-projects-action-open"
        title="Open in Action Board"
        onClick={() => onOpen(item)}
      >
        <span className="lens-projects-row-title">{title}</span>
      </button>
      <span className="lens-projects-stage-chip" data-stage={completed ? "plain" : stage.tone}>
        {completed ? "done" : stage.label}
      </span>
      <span className="lens-projects-action-col">{actionAgent(item)}</span>
      <span className="lens-projects-act-when">{relativeTime(item.updatedAt)}</span>
    </div>
  );
}

type ActionGroup = {
  id: string;
  projectId: string | null;
  label: string;
  color: string;
  items: PersistedActionItem[];
};

function groupActionsByProject(
  items: PersistedActionItem[],
  projects: ProjectMeta[],
): ActionGroup[] {
  const groups = new Map<string, ActionGroup>();
  for (const item of items) {
    const projectId = item.egregoreProjectId || "";
    const project = projectId
      ? projects.find((candidate) => candidate.id === projectId)
      : undefined;
    const key = projectId || "unassigned";
    const group = groups.get(key) ?? {
      id: key,
      projectId: projectId || null,
      label: project?.name ?? (projectId ? item.project || projectId : "Unassigned"),
      color: project?.color || "var(--lens-accent)",
      items: [],
    };
    group.items.push(item);
    groups.set(key, group);
  }
  return Array.from(groups.values()).sort((a, b) => {
    if (!a.projectId !== !b.projectId) return a.projectId ? -1 : 1;
    return a.label.localeCompare(b.label);
  });
}

function actionStage(item: PersistedActionItem): {
  label: string;
  tone: "active" | "waiting" | "plain";
} {
  if (`${item.metadata?.waiting_on ?? ""}` === "user") {
    return { label: "waiting on you", tone: "waiting" };
  }
  if (item.status === "in_progress") return { label: "executing", tone: "active" };
  if (item.status === "in_review") return { label: "in review", tone: "plain" };
  if (item.status === "blocked") return { label: "blocked", tone: "waiting" };
  if (item.status === "todo") return { label: "staged", tone: "plain" };
  return { label: "backlog", tone: "plain" };
}

function actionAgent(item: PersistedActionItem): string {
  if (item.assignee?.type === "profile" || item.assignee?.type === "squad") {
    return item.assignee.id || "—";
  }
  return item.owner || "—";
}

function relativeTime(timestamp: number): string {
  const deltaMs = Date.now() - timestamp;
  if (deltaMs < 60_000) return "now";
  const minutes = Math.floor(deltaMs / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

function ActionsWidgetDisabled() {
  return (
    <div className="lens-projects-empty">
      Enable the Action Board extension to show tickets in this dashboard.
    </div>
  );
}
