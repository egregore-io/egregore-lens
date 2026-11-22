import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type Dispatch,
  type SetStateAction,
} from "react";
import {
  surfaceUserActionError,
  type ProjectIntegrationContribution,
  type ProjectIntegrationRenderProps,
} from "@/ui/extensions/host";
import type { ProjectIntegrationHeaderControlsProps } from "@/ports";
import {
  actionDisplayTitle,
  assigneeLabel,
  type ActionItem,
  type ActionStatus,
} from "./actionBoardModel";
import {
  overviewPanelView,
  projectPanelSelection,
  readActionBoardItems,
  readActionBoardReadStatus,
  readDashboardDecisions,
  readOverviewPanelView,
  refreshActionBoardItems,
  refreshDashboardDecisions,
  subscribeActionBoardItems,
  subscribeDashboardDecisions,
  subscribeOverviewPanelView,
  updateActionBoardItem,
  writeOverviewPanelView,
  type OverviewPanelView,
} from "./actionBoardStore";
import { formatRelativeTime } from "@/ui/design/utils/relativeTime";
import {
  ActionBoardDetailPanel,
  ActionBoardProjectView,
  ActionBoardViewToggles,
  VIEW_TOGGLES,
} from "./ActionBoardSurface";

export type ProjectActionStage = "staged" | "doing" | "blocked" | "done";

export type ProjectActionRow = ActionItem & { stage: ProjectActionStage };

const STAGE_ORDER: readonly ProjectActionStage[] = [
  "staged",
  "doing",
  "blocked",
  "done",
];

const STAGE_LABEL: Record<ProjectActionStage, string> = {
  staged: "Staged",
  doing: "Doing",
  blocked: "Blocked",
  done: "Done",
};

export function projectActionRows(
  actions: readonly ActionItem[],
  projectId: string,
): ProjectActionRow[] {
  return actions
    .filter((item) => item.egregoreProjectId === projectId)
    .filter((item) => item.status !== "cancelled")
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .map((item) => ({ ...item, stage: projectActionStage(item.status) }));
}

export function createActionBoardProjectIntegration(): ProjectIntegrationContribution {
  return {
    id: "action-board",
    contract: "lens.project-action-board",
    version: 1,
    title: "Action Board",
    goToLabel: "Go to Action Board",
    actionItems: {
      getSnapshot: readActionBoardItems,
      subscribe: subscribeActionBoardItems,
      refresh: refreshActionBoardItems,
      readStatus: readActionBoardReadStatus,
    },
    // Host-only (C35): open decisions for the Projects dashboard, read
    // through each host-made owner under the store's one listener (C38).
    decisions: {
      subscribe: subscribeDashboardDecisions,
      getSnapshot: readDashboardDecisions,
      refresh: refreshDashboardDecisions,
    },
    // Host-only (C35): the full board of one project for the project page's
    // tab, with its own per-instance state (C37/C38).
    ProjectView: ActionBoardProjectView,
    // Host-only (C35 "Panel views"): the panel's view switch in its header.
    HeaderControls: ActionBoardPanelHeaderControls,
    Render: ActionBoardProjectIntegration,
    open: ({ projectId, selectedId }) => ({
      extensionId: "lens.action-board",
      surfaceId: "action-board",
      params: {
        projectId,
        ...(selectedId ? { detail: selectedId } : {}),
      },
    }),
  };
}

function ActionBoardProjectIntegration(props: ProjectIntegrationRenderProps) {
  const [items, setItems] = useState<ActionItem[]>(readActionBoardItems);
  const refresh = useCallback(async () => {
    const loaded = await refreshActionBoardItems();
    setItems(loaded);
    return loaded;
  }, []);

  useEffect(() => {
    const unsubscribe = subscribeActionBoardItems(() =>
      setItems(readActionBoardItems()),
    );
    void refresh();
    return unsubscribe;
  }, [refresh]);

  return (
    <ActionBoardProjectIntegrationView
      {...props}
      items={items}
      onRefresh={refresh}
    />
  );
}

export function ActionBoardProjectIntegrationView({
  items,
  mode,
  projectId,
  selectedId,
  onSelect,
  onRefresh,
}: ProjectIntegrationRenderProps & {
  items: readonly ActionItem[];
  onRefresh?: () => Promise<readonly ActionItem[]>;
}) {
  const [optimisticStages, setOptimisticStages] = useState<
    ReadonlyMap<string, ProjectActionStage>
  >(() => new Map());
  const rows = useMemo(
    () =>
      projectActionRows(items, projectId).map((row) => ({
        ...row,
        stage: optimisticStages.get(row.id) ?? row.stage,
      })),
    [items, optimisticStages, projectId],
  );

  const move = (row: ProjectActionRow, stage: ProjectActionStage) => {
    setOptimisticStages((current) => new Map(current).set(row.id, stage));
    void updateActionBoardItem(row.id, { status: statusForStage(stage) }).then(
      async () => {
        try {
          await onRefresh?.();
        } finally {
          clearOptimisticStage(setOptimisticStages, row.id);
        }
      },
      (error) => {
        clearOptimisticStage(setOptimisticStages, row.id);
        surfaceUserActionError(error, {
          area: "projects.action-board",
          action: "move",
          message: "Could not move the action.",
          details: { actionId: row.id, projectId, stage },
        });
      },
    );
  };

  const task = usePanelTask(projectId, selectedId, onSelect);
  // One code path for every card form: its title is a real disclosure
  // button for the task's detail, expanded in place below the cards.
  const cardToggle = (row: ProjectActionRow) => {
    const open = task.openId === row.id;
    const title = actionDisplayTitle(row);
    return {
      id: task.cardId(row.id),
      type: "button" as const,
      "aria-label": `${open ? "Close" : "Open"} ${title}`,
      "aria-expanded": open,
      ...(open ? { "aria-controls": task.detailId } : {}),
      "data-selected": open ? ("true" as const) : undefined,
      onClick: () => task.toggle(row.id),
    };
  };

  const view = usePanelView();
  const listRow = (row: ProjectActionRow) => (
    <button key={row.id} {...cardToggle(row)}>
      <span className="lens-project-action-title">
        {actionDisplayTitle(row)}
      </span>
      <span>{actionOwnerLabel(row)}</span>
      <span>{actionTrackerLabel(row)}</span>
      <span>{formatRelativeTime(row.updatedAt)}</span>
      <span>{STAGE_LABEL[row.stage]}</span>
    </button>
  );

  let cards;
  if (rows.length === 0) {
    cards = <div className="lens-project-integration-empty">No actions in this project.</div>;
  } else if (mode === "summary") {
    const open = rows.filter((row) => row.stage !== "done");
    cards = (
      <div className="lens-project-action-summary">
        <div className="lens-project-action-counts">
          {STAGE_ORDER.map((stage) => (
            <span key={stage}>
              {STAGE_LABEL[stage]} {rows.filter((row) => row.stage === stage).length}
            </span>
          ))}
        </div>
        <div className="lens-project-action-rows">
          {open.slice(0, 5).map(listRow)}
        </div>
      </div>
    );
  } else if (view === "list") {
    // Every task of the panel in the same compact rows, scrolling inside the panel.
    cards = <div className="lens-project-action-rows lens-project-action-list">{rows.map(listRow)}</div>;
  } else {
    cards = (
      <div className="lens-project-action-board">
        {STAGE_ORDER.map((stage) => (
          <section key={stage} className="lens-project-action-column">
            <h4>{STAGE_LABEL[stage]}</h4>
            {rows
              .filter((row) => row.stage === stage)
              .map((row) => (
                <article key={row.id} data-selected={task.openId === row.id ? "true" : undefined}>
                  <button {...cardToggle(row)} data-selected={undefined}>
                    {actionDisplayTitle(row)}
                  </button>
                  <select
                    aria-label={`Move ${actionDisplayTitle(row)}`}
                    value={row.stage}
                    onChange={(event) => move(row, event.target.value as ProjectActionStage)}
                  >
                    {STAGE_ORDER.map((target) => (
                      <option key={target} value={target}>
                        {STAGE_LABEL[target]}
                      </option>
                    ))}
                  </select>
                </article>
              ))}
          </section>
        ))}
      </div>
    );
  }

  return (
    <div
      className={
        task.openId === null
          ? "lens-project-action-panel"
          : "lens-project-action-panel lens-project-action-panel-open"
      }
      onKeyDown={(event) => {
        // Escape closes the open task first (unless a picker or popover in
        // the detail consumed it); with none open it reaches the bento.
        if (event.key !== "Escape" || event.defaultPrevented || task.openId === null) return;
        event.preventDefault();
        task.close();
      }}
    >
      <div className="lens-project-action-cards">{cards}</div>
      {task.openId !== null ? (
        <section
          ref={task.detailRef}
          id={task.detailId}
          aria-label="Task detail"
          className="lens-project-action-detail"
          tabIndex={-1}
        >
          <ActionBoardDetailPanel selection={task.selection} onClose={task.close} />
        </section>
      ) : null}
    </div>
  );
}

/**
 * The task expanded in the Overview panel: the panel's own in-memory
 * selection for the project (`projectPanelSelection`), never the project
 * tab's scope nor the global `selected` key. One task at a time. While a
 * task is open it is also the panel's selection for the host, so "Go to
 * Action Board" opens the same task in the tab. Focus moves into the detail
 * when the user opens it and back to its card when they close it.
 */
function usePanelTask(projectId: string, selectedId: string | null, onSelect: (id: string) => void) {
  const selection = useMemo(() => projectPanelSelection(projectId), [projectId]);
  const openId = useSyncExternalStore(selection.subscribe, selection.read, selection.read);
  const baseId = useId();
  const detailId = `${baseId}-task-detail`;
  const cardId = useCallback((id: string) => `${baseId}-card-${id}`, [baseId]);
  const detailRef = useRef<HTMLElement | null>(null);
  const pendingFocus = useRef<{ to: "detail" } | { to: "card"; id: string } | null>(null);
  const reportRef = useRef(onSelect);
  reportRef.current = onSelect;

  useEffect(() => {
    if (openId !== null && openId !== selectedId) reportRef.current(openId);
  }, [openId, selectedId]);

  useEffect(() => {
    const focus = pendingFocus.current;
    pendingFocus.current = null;
    if (!focus) return;
    if (focus.to === "detail") detailRef.current?.focus();
    else document.getElementById(cardId(focus.id))?.focus();
  }, [cardId, openId]);

  const close = useCallback(() => {
    const id = selection.read();
    if (id === null) return;
    pendingFocus.current = { to: "card", id };
    selection.clear();
  }, [selection]);

  const toggle = useCallback(
    (id: string) => {
      if (selection.read() === id) {
        close();
        return;
      }
      pendingFocus.current = { to: "detail" };
      selection.write(id);
    },
    [close, selection],
  );

  return { selection, openId, detailId, detailRef, cardId, close, toggle };
}

function clearOptimisticStage(
  setStages: Dispatch<
    SetStateAction<ReadonlyMap<string, ProjectActionStage>>
  >,
  actionId: string,
) {
  setStages((current) => {
    if (!current.has(actionId)) return current;
    const next = new Map(current);
    next.delete(actionId);
    return next;
  });
}

function actionOwnerLabel(row: ActionItem): string {
  return assigneeLabel(row.assignee) || row.owner || "Unassigned";
}

function actionTrackerLabel(row: ActionItem): string {
  return row.linearKey || row.linkedIssue || row.externalId || "—";
}

function projectActionStage(status: ActionStatus): ProjectActionStage {
  if (status === "done") return "done";
  if (status === "blocked") return "blocked";
  if (status === "in_progress" || status === "in_review") return "doing";
  return "staged";
}

function statusForStage(stage: ProjectActionStage): ActionStatus {
  if (stage === "doing") return "in_progress";
  if (stage === "blocked") return "blocked";
  if (stage === "done") return "done";
  return "todo";
}

const PANEL_VIEW_TOGGLES = VIEW_TOGGLES.filter((toggle) => toggle.id === "list" || toggle.id === "kanban");

/**
 * The Overview panel's own view (List or Board), stored by the store for
 * every project's panel: never the project tab's or the surface's view.
 * Calendar stays on the Action Board tab (Go to Action Board).
 */
function usePanelView(): OverviewPanelView {
  return useSyncExternalStore(subscribeOverviewPanelView, readOverviewPanelView, readOverviewPanelView);
}

/** The panel header's view switch (C35 "Panel views"); the expanded panel only. */
function ActionBoardPanelHeaderControls({ mode }: ProjectIntegrationHeaderControlsProps) {
  const view = usePanelView();
  if (mode !== "expanded") return null;
  return (
    <ActionBoardViewToggles
      compact
      className="lens-project-action-view-switch"
      toggles={PANEL_VIEW_TOGGLES}
      view={view}
      onChoose={(id) => writeOverviewPanelView(overviewPanelView(id))}
    />
  );
}
