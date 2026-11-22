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
import { ArrowUpRight, CalendarDays, ChevronRight, Clock, UserRound } from "lucide-react";
import { Identicon } from "@/ui/design/primitives";
import {
  TaskDiscussionMark,
  TaskDiscussionSummaries,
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
  projectTabBoardScope,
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
  type ActionBoardSelection,
  type OverviewPanelView,
} from "./actionBoardStore";
import { formatRelativeTime } from "@/ui/design/utils/relativeTime";
import {
  ActionBoardDetailPanel,
  ActionBoardProjectView,
  ActionBoardViewToggles,
  VIEW_TOGGLES,
} from "./ActionBoardSurface";
import { EXPAND_MS, ExpandInPlace, revealExpanded, useExpandMotion } from "./ActionBoardExpand";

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

  const animate = useExpandMotion();
  const task = usePanelTask(projectId, selectedId, onSelect, animate);
  // One code path for every card form: its title is a real disclosure
  // button for the task's detail, expanded in place right under it.
  const cardToggle = (row: ProjectActionRow) => {
    const open = task.openId === row.id;
    const title = actionDisplayTitle(row);
    return {
      id: task.cardId(row.id),
      type: "button" as const,
      "aria-label": `${open ? "Close" : "Open"} ${title}`,
      "aria-expanded": open,
      ...(open ? { "aria-controls": task.detailId(row.id) } : {}),
      "data-selected": open ? ("true" as const) : undefined,
      onClick: () => task.toggle(row.id),
    };
  };

  const view = usePanelView();
  const baseId = useId();
  const stageLabelId = (stage: ProjectActionStage) => `${baseId}-stage-${stage}`;
  const ownerId = (row: ProjectActionRow) => `${baseId}-owner-${row.id}`;
  const ageId = (row: ProjectActionRow) => `${baseId}-age-${row.id}`;
  // A row or card's description: its stage (a heading or chip already on
  // screen), its assignee (avatar: named in a visually hidden label) and age.
  const describedBy = (row: ProjectActionRow, stageId: string) => `${stageId} ${ownerId(row)} ${ageId(row)}`;
  // The row's title names its expanded task (the region is labelled by the row).
  const titleId = (row: ProjectActionRow) => `${baseId}-title-${row.id}`;
  // The task, expanded in place right after its row (or card head), as part
  // of that row's own item: never after the list, never in an overlay.
  const expansion = (row: ProjectActionRow) => (
    <ExpandInPlace
      open={task.openId === row.id}
      animate={animate}
      id={task.detailId(row.id)}
      labelledBy={titleId(row)}
      className="lens-project-action-detail"
    >
      <RowTaskDetail selection={task.selection} taskId={row.id} onClose={task.close} />
    </ExpandInPlace>
  );
  const listRow = (row: ProjectActionRow, grouped: boolean) => {
    const stageId = grouped ? stageLabelId(row.stage) : `${baseId}-row-stage-${row.id}`;
    return (
      <div key={row.id} className="lens-project-action-item" data-open={task.openId === row.id ? "true" : undefined}>
        <button {...cardToggle(row)} className="lens-project-action-row" aria-describedby={describedBy(row, stageId)}>
          <ChevronRight aria-hidden="true" className="lens-board-outline-chevron lens-project-action-caret" />
          <AssigneeMark row={row} labelId={ownerId(row)} />
          <span id={titleId(row)} className="lens-project-action-title" title={actionDisplayTitle(row)}>
            {actionDisplayTitle(row)}
          </span>
          <TaskDiscussionMark taskId={row.id} />
          <ActionTracker row={row} />
          <ActionAge row={row} id={ageId(row)} />
          {grouped ? null : (
            <span id={stageId} className="lens-project-action-stage" data-stage={row.stage}>
              {STAGE_LABEL[row.stage]}
            </span>
          )}
        </button>
        {expansion(row)}
      </div>
    );
  };

  const visibleRows = mode === "summary" ? rows.filter((row) => row.stage !== "done").slice(0, 5) : rows;
  let cards;
  if (rows.length === 0) {
    cards = <div className="lens-project-integration-empty">No actions in this project.</div>;
  } else if (mode === "summary") {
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
          {visibleRows.map((row) => listRow(row, false))}
        </div>
      </div>
    );
  } else if (view === "list") {
    // Every task of the panel, grouped by stage in the board's order, the
    // same row anatomy as the cards, scrolling inside the panel.
    cards = (
      <div className="lens-project-action-rows lens-project-action-list">
        {STAGE_ORDER.map((stage) => {
          const staged = rows.filter((row) => row.stage === stage);
          if (staged.length === 0) return null;
          return (
            <div key={stage} role="group" aria-labelledby={stageLabelId(stage)} className="lens-project-action-group">
              <div className="lens-project-action-group-head">
                <StageDot stage={stage} />
                <span id={stageLabelId(stage)}>{STAGE_LABEL[stage]}</span>
                <span className="lens-project-action-count">{staged.length}</span>
              </div>
              {staged.map((row) => listRow(row, true))}
            </div>
          );
        })}
      </div>
    );
  } else {
    cards = (
      <div className="lens-project-action-board">
        {STAGE_ORDER.map((stage) => {
          const staged = rows.filter((row) => row.stage === stage);
          return (
            <section
              key={stage}
              className="lens-project-action-column"
              data-stage={stage}
              data-open={staged.some((row) => row.id === task.openId) ? "true" : undefined}
            >
              <header className="lens-project-action-column-head">
                <StageDot stage={stage} />
                <h4 id={stageLabelId(stage)}>{STAGE_LABEL[stage]}</h4>
                <span className="lens-project-action-count">{staged.length}</span>
              </header>
              <div className="lens-project-action-column-cards">
                {staged.map((row) => (
                  <article key={row.id} data-selected={task.openId === row.id ? "true" : undefined}>
                    <div className="lens-project-action-card-head">
                      <AssigneeMark row={row} labelId={ownerId(row)} />
                      <div className="lens-project-action-card-main">
                        <button
                          {...cardToggle(row)}
                          data-selected={undefined}
                          aria-describedby={describedBy(row, stageLabelId(stage))}
                        >
                          <ChevronRight aria-hidden="true" className="lens-board-outline-chevron lens-project-action-caret" />
                          {row.stage === "blocked" ? <StageDot stage="blocked" /> : null}
                          <span id={titleId(row)}>{actionDisplayTitle(row)}</span>
                        </button>
                        <div className="lens-project-action-card-meta">
                          <ActionAge row={row} id={ageId(row)} />
                          <TaskDiscussionMark taskId={row.id} />
                          <ActionTracker row={row} />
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
                        </div>
                      </div>
                    </div>
                    {expansion(row)}
                  </article>
                ))}
              </div>
            </section>
          );
        })}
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
      <TaskDiscussionSummaries tasks={visibleRows}>
        <div className="lens-project-action-cards">{cards}</div>
      </TaskDiscussionSummaries>
    </div>
  );
}

/**
 * The task expanded in the Overview panel: the panel's own in-memory
 * selection for the project (`projectPanelSelection`), never the project
 * tab's scope nor the global `selected` key. One task at a time. While a
 * task is open it is also the panel's selection for the host, so "Go to
 * Action Board" opens the same task in the tab. Focus moves into the task
 * when the user opens it (the row then scrolled into view, the least it
 * needs, once the block has expanded) and back to its row when they close
 * it. When the open task's row moves (its stage changed: another group or
 * column), its block moves with it and is kept in view.
 */
function usePanelTask(
  projectId: string,
  selectedId: string | null,
  onSelect: (id: string) => void,
  animate: boolean,
) {
  const selection = useMemo(() => projectPanelSelection(projectId), [projectId]);
  const openId = useSyncExternalStore(selection.subscribe, selection.read, selection.read);
  const baseId = useId();
  const detailId = useCallback((id: string) => `${baseId}-task-detail-${id}`, [baseId]);
  const cardId = useCallback((id: string) => `${baseId}-card-${id}`, [baseId]);
  const pendingFocus = useRef<{ to: "detail" } | { to: "card"; id: string } | null>(null);
  const shown = useRef<{ id: string; region: HTMLElement } | null>(null);
  const revealTimer = useRef<number | undefined>(undefined);
  const reportRef = useRef(onSelect);
  reportRef.current = onSelect;

  useEffect(() => {
    if (openId !== null && openId !== selectedId) reportRef.current(openId);
  }, [openId, selectedId]);

  useEffect(() => () => window.clearTimeout(revealTimer.current), []);

  // After every commit: the open task's region, as mounted now.
  useEffect(() => {
    const region = openId === null ? null : document.getElementById(detailId(openId));
    const last = shown.current;
    shown.current = openId !== null && region ? { id: openId, region } : null;
    const focus = pendingFocus.current;
    pendingFocus.current = null;
    if (focus?.to === "card") {
      document.getElementById(cardId(focus.id))?.focus();
      return;
    }
    if (openId === null || !region) return;
    const moved = last !== null && last.id === openId && last.region !== region;
    if (focus?.to !== "detail" && !moved) return;
    const lost = !document.activeElement || document.activeElement === document.body;
    if (focus?.to === "detail" || lost) region.focus({ preventScroll: true });
    const id = openId;
    const reveal = () => {
      const current = document.getElementById(detailId(id));
      if (current && selection.read() === id) revealExpanded(current, animate);
    };
    window.clearTimeout(revealTimer.current);
    if (animate) revealTimer.current = window.setTimeout(reveal, EXPAND_MS + 20);
    else reveal();
  });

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

  return { selection, openId, detailId, cardId, close, toggle };
}

/**
 * The selection a row's expanded task reads: the panel's, pinned to that
 * row's task. A collapsing block keeps showing its own task while the next
 * row opens (the panel's selection has already moved on); its writes are the
 * panel's. One per panel selection and task, so a task's unsaved draft is
 * kept across visits as before.
 */
const rowSelections = new WeakMap<ActionBoardSelection, Map<string, ActionBoardSelection>>();

function rowSelection(panel: ActionBoardSelection, taskId: string): ActionBoardSelection {
  let rows = rowSelections.get(panel);
  if (!rows) {
    rows = new Map();
    rowSelections.set(panel, rows);
  }
  let row = rows.get(taskId);
  if (!row) {
    row = Object.freeze({
      read: () => taskId,
      write: (id: string) => panel.write(id),
      clear: () => {
        if (panel.read() === taskId) panel.clear();
      },
      subscribe: (listener: () => void) => panel.subscribe(listener),
    });
    rows.set(taskId, row);
  }
  return row;
}

/** The board's own task detail (read-only view, thread, Edit), for one row's task. */
function RowTaskDetail({
  selection,
  taskId,
  onClose,
}: {
  selection: ActionBoardSelection;
  taskId: string;
  onClose(): void;
}) {
  const pinned = useMemo(() => rowSelection(selection, taskId), [selection, taskId]);
  return <ActionBoardDetailPanel selection={pinned} onClose={onClose} />;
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

/** Who the task is assigned to, or "" when no one is (the owner field's "unassigned" default included). */
function actionAssignee(row: ActionItem): string {
  const assignee = assigneeLabel(row.assignee);
  if (assignee) return assignee;
  const owner = (row.owner || "").trim();
  return owner && owner.toLowerCase() !== "unassigned" ? owner : "";
}

function ActionTracker({ row }: { row: ActionItem }) {
  const key = row.linearKey || row.linkedIssue || row.externalId;
  return key ? <span className="lens-project-action-tracker" title={key}>{key}</span> : null;
}

/**
 * The assignee as an avatar (the kernel identicon of their name, the name in
 * its tooltip and a visually hidden label), or a neutral person glyph when
 * no one is assigned. Never focusable.
 */
function AssigneeMark({ row, labelId }: { row: ActionItem; labelId: string }) {
  const who = actionAssignee(row);
  return (
    <span className="lens-project-action-avatar" data-empty={who ? undefined : "true"} title={who || undefined}>
      {who ? (
        <Identicon seed={who} className="lens-project-action-avatar-mark" />
      ) : (
        <UserRound aria-hidden="true" className="lens-project-action-avatar-glyph" />
      )}
      <span id={labelId} className="lens-project-action-sr">
        {who || "Unassigned"}
      </span>
    </span>
  );
}

/** How long ago the task last changed, with a small clock; hard right in a row. */
function ActionAge({ row, id }: { row: ActionItem; id: string }) {
  return (
    <span className="lens-project-action-age">
      <Clock aria-hidden="true" className="lens-project-action-glyph" />
      <span id={id}>{formatRelativeTime(row.updatedAt)}</span>
    </span>
  );
}

/** A stage's status dot: only Blocked has colour. Decorative; the stage is named beside it. */
function StageDot({ stage }: { stage: ProjectActionStage }) {
  return <span className="lens-project-action-dot" data-stage={stage} aria-hidden="true" />;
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

const CALENDAR_LINK_NAME = "Open Calendar on the Action Board tab";

/**
 * The panel header's views (C35 "Panel views"), the expanded panel only:
 * List and Board switch the panel; Calendar, when the page has the Action
 * Board tab, is a link: it opens the tab in its Calendar view (the tab's
 * own in-memory route), never the panel's stored view.
 */
function ActionBoardPanelHeaderControls({ mode, projectId, openProjectView }: ProjectIntegrationHeaderControlsProps) {
  const view = usePanelView();
  if (mode !== "expanded") return null;
  return (
    <div className="lens-project-action-view-switch u-row">
      <ActionBoardViewToggles
        compact
        toggles={PANEL_VIEW_TOGGLES}
        view={view}
        onChoose={(id) => writeOverviewPanelView(overviewPanelView(id))}
      />
      {openProjectView ? (
        <button
          type="button"
          className="lens-board-view-btn lens-project-action-calendar"
          data-active="false"
          aria-label={CALENDAR_LINK_NAME}
          title={CALENDAR_LINK_NAME}
          onClick={() => {
            projectTabBoardScope(projectId).writeParams({ view: "calendar" });
            openProjectView();
          }}
        >
          <CalendarDays aria-hidden="true" className="lens-board-rail-heading-glyph" />
          <ArrowUpRight aria-hidden="true" className="lens-project-action-glyph" />
        </button>
      ) : null}
    </div>
  );
}
