import {
  boardIntentCurrent,
  captureBoardIntent,
  countedActionItems,
  dispatchBoardGesture,
  doneColumnOf,
  NO_DONE_COLUMN,
  reportBoardGesture,
  isOpen,
  isDone,
  itemKind,
  itemScope,
  useActionColumnScopes,
  type BoardIntent,
} from "./actionBoardColumns";
import { useState } from "react";
import { ListTodo } from "lucide-react";
import { formatRelativeTime } from "@/ui/design/utils/relativeTime";
import {
  PeekFor,
  ProjectReferenceScope,
  TaskDiscussionMark,
  TaskDiscussionSummaries,
  useNavigation,
  useOpenExtensionSurface,
} from "@/ui/extensions/host";
import { markNavDriven } from "@/ui/workbench/contracts/conformanceGate";
import "./action-board.css";
import "../projects-dashboard/projects-dashboard.css";
import type {
  ExtensionHost,
  PersistedActionItem,
  ProjectDashboardWidgetRenderProps,
  ProjectMeta,
} from "@/ui/extensions/host";
import { actionDisplayTitle, statusLabel } from "./actionBoardModel";
import { updateActionBoardItem, writeSelectedActionId } from "./actionBoardStore";
import { useTicketOwnerDisplay } from "./ticketOwnerNames";
import { humanActionOwnerLabel } from "@/lib/humanLabels";

/** A refusal in words: the store's own message. */
const refusalWords = (error: unknown) => (error instanceof Error && error.message ? error.message : "The Action Board refused this.");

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

export function ActionsWidget({
  actions,
  onOpenProject,
  projects,
  scope,
}: ProjectDashboardWidgetRenderProps) {
  // Completions are marked locally so the row strikes through at once; the
  // store write then reaches the dashboard's actions prop, which drops it.
  // The mark is keyed by the visit the check was made on (shown only on that
  // visit), and cleared when that visit's write settles on another visit or
  // is refused: after A1 to B to A2 the A2 row is unticked and usable again.
  const [completedIds, setCompletedIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const shownVisit = captureBoardIntent("", "").visit;
  const markOf = (visit: number, id: string) => `${visit}\u0000${id}`;
  // Every scope shown is read: "done" is each ticket's board's done-KIND column.
  useActionColumnScopes(actions.map(itemScope));
  // The checkbox carries the row's displayed intent. "Done" is resolved
  // against the ticket's loaded board BEFORE anything happens; with no
  // done-kind column the check refuses (the row stays as it was). The write
  // goes through the one dispatch (board feature successor, Bravo 2026-11-24).
  // Why the last check was refused (no done-kind column, or the store's
  // refusal), said in the widget, only while that check's intent is current.
  const [refusal, setRefusal] = useState<string | null>(null);
  const completeAction = (item: PersistedActionItem, intent: BoardIntent) => {
    setRefusal(null);
    const doneTo = doneColumnOf(itemScope(item));
    if (!doneTo) {
      setRefusal(NO_DONE_COLUMN);
      return;
    }
    const mark = markOf(intent.visit, item.id);
    const restore = () => setCompletedIds((current) => {
      const next = new Set(current);
      next.delete(mark);
      return next;
    });
    setCompletedIds((current) => new Set(current).add(mark));
    // The store binds the write to the visit it is sent on (inside the
    // dispatch: the check's own visit), so an A1 reply never caches into A2;
    // a reply that settles after Lens moved on clears the mark too.
    const pending = dispatchBoardGesture(intent, () => updateActionBoardItem(item.id, { status: doneTo }, undefined, {
      expectedProjectId: itemScope(item), expectedUpdatedAt: item.updatedAt,
    }));
    pending.then(() => { if (!boardIntentCurrent(intent)) restore(); }, restore);
    reportBoardGesture(intent, pending, setRefusal, refusalWords);
  };
  const openExtensionSurface = useOpenExtensionSurface();
  const navigation = useNavigation();
  // "Open in Action Board" means exactly that: the board takes main and
  // reveals its detail companion itself (detail=1). The detail panel never
  // appears over the dashboard.
  const openDetail = (item: PersistedActionItem) => {
    writeSelectedActionId(item.id);
    openExtensionSurface("lens.action-board", "action-board", { detail: "1" }, {
      navProvenance: markNavDriven("record"),
    });
    // record-only: self-realizes above. "detail" is a transient command param
    // (not in restorableParams), so params is {} after filtering.
    navigation.record({
      kind: "extension-surface",
      extensionId: "lens.action-board",
      extensionSurfaceId: "action-board",
      params: {},
    });
  };
  const open = countedActionItems(actions)
    .filter((item) => isOpen(item))
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, MAX_VISIBLE_ACTIONS);
  if (!open.length) {
    return <div className="lens-projects-empty">No open actions in this scope.</div>;
  }
  const actionRow = (item: PersistedActionItem) => (
    <ActionRow
      key={item.id}
      completed={completedIds.has(markOf(shownVisit, item.id))}
      item={item}
      onComplete={completeAction}
      onOpen={openDetail}
    />
  );
  return (
    <TaskDiscussionSummaries tasks={open}>
      {refusal ? <p className="lens-board-columns-error" role="alert">{refusal}</p> : null}
      <div className="lens-projects-list">
        {scope.kind === "project" ? (
          <ProjectReferenceScope projectId={scope.projectId}>{open.map(actionRow)}</ProjectReferenceScope>
        ) : groupActionsByProject(open, projects).map((group) => (
          <div key={group.id} className="lens-projects-action-group">
            <button
              type="button"
              className="lens-projects-action-group-head"
              disabled={!group.projectId}
              onClick={() => group.projectId && onOpenProject(group.projectId)}
            >
              <span className="lens-projects-group-dot" style={{ background: group.color }} />
              <span>{group.label}</span>
              <span className="lens-projects-muted">{group.items.length}</span>
            </button>
            <ProjectReferenceScope projectId={group.projectId}>{group.items.map(actionRow)}</ProjectReferenceScope>
          </div>
        ))}
      </div>
    </TaskDiscussionSummaries>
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
  onComplete: (item: PersistedActionItem, intent: BoardIntent) => void;
  onOpen: (item: PersistedActionItem) => void;
}) {
  const status = completed ? (doneColumnOf(itemScope(item)) ?? item.status) : item.status;
  // The row as DISPLAYED: its checkbox carries this visit, scope and ticket.
  const intent = captureBoardIntent(itemScope(item), item.id);
  const title = actionDisplayTitle(item);
  const ownerDisplay = useTicketOwnerDisplay();
  const rawAgent = actionAgent(item);
  const resolved = rawAgent ? ownerDisplay(item.egregoreProjectId, rawAgent) : null;
  const agent = resolved ? resolved.name : humanActionOwnerLabel(item.owner) || null;
  const agentTitle = resolved?.title || agent || undefined;
  return (
    <div className="lens-projects-action-row" data-done={completed ? "true" : "false"}>
      <input
        type="checkbox"
        className="lens-projects-checkbox"
        checked={completed}
        disabled={completed}
        title="Mark done"
        aria-label={`Mark "${title}" done`}
        onChange={() => onComplete(item, intent)}
      />
      <button
        type="button"
        className="lens-projects-action-open"
        title="Open in Action Board"
        onClick={() => onOpen(item)}
      >
        <span className="lens-projects-row-title">{title}</span>
      </button>
      <TaskDiscussionMark taskId={item.id} />
      <span
        className="lens-projects-stage-chip"
        data-stage={stageTone(status, item)}
        title={item.metadata?.waiting_on === "user" ? "Waiting on you" : undefined}
      >
        {statusLabel(status, item)}
      </span>
      <PeekFor openOnClick person={agent && agent !== "Unassigned" ? { name: agent, role: "Owner of this task", projectId: item.egregoreProjectId || null } : undefined}>
        <span className="lens-projects-action-col" title={agentTitle}>{agent || "—"}</span>
      </PeekFor>
      <span className="lens-projects-act-when">
        {formatRelativeTime(item.updatedAt)}
      </span>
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
      label: project?.name ?? (projectId ? (item.project && item.project !== projectId ? item.project : "Unknown project") : "Unassigned"),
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

function stageTone(status: PersistedActionItem["status"], item: PersistedActionItem) {
  if (isDone(item)) return "plain";
  // Waiting is a KIND (C37): the waiting column of its board, never the literal id "blocked".
  if (item.metadata?.waiting_on === "user" || itemKind({ status, egregoreProjectId: item.egregoreProjectId }) === "waiting") return "waiting";
  return itemKind(item) === "active" ? "active" : "plain";
}

function actionAgent(item: PersistedActionItem): string | null {
  if (item.assignee?.id) {
    return item.assignee.id;
  }
  return null;
}

export function ActionsWidgetDisabled() {
  return (
    <div className="lens-projects-empty">
      Enable the Action Board extension to show tickets in this dashboard.
    </div>
  );
}
