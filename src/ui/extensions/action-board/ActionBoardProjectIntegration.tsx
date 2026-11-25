import {
  BoardGestureRefused,
  boardIntentCurrent,
  countedActionItems,
  dispatchBoardGesture,
  isDone,
  isDropped,
  useActionColumns,
  useActionColumnsRevision,
  type BoardIntent,
} from "./actionBoardColumns";
import { BoardColumnsViewport, statusColumns } from "./BoardColumnsViewport";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type Dispatch,
  type SetStateAction,
} from "react";
import { ArrowUpRight, CalendarDays, ChevronRight } from "lucide-react";
import {
  TaskDiscussionSummaries,
  surfaceUserActionError,
  type ProjectIntegrationContribution,
  type ProjectIntegrationRenderProps,
} from "@/ui/extensions/host";
import type { ProjectIntegrationHeaderControlsProps } from "@/ports";
import {
  actionDisplayTitle,
  statusLabel,
  taskChildren,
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
} from "./actionBoardStore";
import {
  ActionBoardDetailPanel,
  ActionBoardProjectView,
  ActionBoardViewToggles,
  VIEW_TOGGLES,
} from "./ActionBoardSurface";
import { useActionCardDrag } from "./useActionCardDrag";
import { CopyAlias } from "./ActionBoardShared";
import { ActionCardFace, ActionItemMeta } from "./ActionBoardCard";
import { EXPAND_MS, ExpandInPlace, revealExpanded, useExpandMotion } from "./ActionBoardExpand";

export function projectActionRows(
  actions: readonly ActionItem[],
  projectId: string,
): ActionItem[] {
  // Stories and standalone tickets: a story's subtasks are not rows of their own.
  return countedActionItems(actions.filter((item) => item.egregoreProjectId === projectId))
    .filter((item) => item.egregoreProjectId === projectId)
    .filter((item) => !isDropped(item))
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

export function createActionBoardProjectIntegration(): ProjectIntegrationContribution {
  return {
    id: "action-board",
    contract: "lens.project-action-board",
    version: 1,
    title: "Action Board",
    goToLabel: "Go to Action Board",
    taskDiscussionSurfaceId: "action-board-task",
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
      key={props.projectId}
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
    ReadonlyMap<string, ActionStatus>
  >(() => new Map());
  const rows = useMemo(
    () =>
      projectActionRows(items, projectId).map((row) => ({
        ...row,
        status: optimisticStages.get(row.id) ?? row.status,
      })),
    [items, optimisticStages, projectId],
  );

  // A card's status menu or a drag carries the intent taken when it OPENED
  // or STARTED (its visit, project and ticket), held through rerenders; the
  // move goes through the one dispatch, which resolves the ticket's project
  // NOW against it. Its refusal is said only while that intent is current.
  // The panel's tickets as they are now: what an opened menu or drag resolves its ticket against.
  const itemsNow = useRef(items);
  itemsNow.current = items;
  const move = (row: ActionItem, stage: ActionStatus, intent: BoardIntent) => {
    if (!boardIntentCurrent(intent)) return;
    setOptimisticStages((current) => new Map(current).set(row.id, stage));
    void dispatchBoardGesture(intent, () => updateActionBoardItem(row.id, { status: stage }), {
      currentScope: () => {
        const now = itemsNow.current.find((candidate) => candidate.id === row.id);
        return now ? now.egregoreProjectId || "" : null;
      },
    }).then(
      async () => {
        try {
          await onRefresh?.();
        } finally {
          clearOptimisticStage(setOptimisticStages, row.id);
        }
      },
      (error) => {
        clearOptimisticStage(setOptimisticStages, row.id);
        if (!boardIntentCurrent(intent) || (error instanceof BoardGestureRefused && error.silent)) return;
        surfaceUserActionError(error, {
          area: "projects.action-board",
          action: "move",
          message: "Could not move the action.",
          details: { actionId: row.id, projectId, stage },
        });
      },
    );
  };

  const drag = useActionCardDrag(rows, move);
  const animate = useExpandMotion();
  const task = usePanelTask(projectId, selectedId, onSelect, animate);
  // One code path for every card form: its title is a real disclosure
  // button for the task's detail, expanded in place right under it.
  const cardToggle = (row: ActionItem) => {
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

  const { view, widthProbe } = usePanelView();
  const [expandedGroup, setExpandedGroup] = useState<ActionStatus | null>(null);
  const baseId = useId();
  const stageLabelId = (stage: ActionStatus) => `${baseId}-stage-${stage}`;
  const ownerId = (row: ActionItem) => `${baseId}-owner-${row.id}`;
  const ageId = (row: ActionItem) => `${baseId}-age-${row.id}`;
  // A row or card's description: its stage (a heading or chip already on
  // screen), its assignee (avatar: named in a visually hidden label) and age.
  const describedBy = (row: ActionItem, stageId: string) =>
    [stageId, row.assignee.id && ownerId(row), ageId(row)].filter(Boolean).join(" ");
  // The row's title names its expanded task (the region is labelled by the row).
  const titleId = (row: ActionItem) => `${baseId}-title-${row.id}`;
  // The task, expanded in place right after its row (or card head), as part
  // of that row's own item: never after the list, never in an overlay.
  const expansion = (row: ActionItem, placement: "overview-row" | "card") => (
    <ExpandInPlace
      open={task.openId === row.id}
      animate={animate}
      id={task.detailId(row.id)}
      labelledBy={titleId(row)}
      className="lens-project-action-detail"
    >
      <RowTaskDetail placement={placement} selection={task.selection} taskId={row.id} onClose={task.close} />
    </ExpandInPlace>
  );
  const listRow = (row: ActionItem, grouped: boolean) => {
    const stageId = grouped ? stageLabelId(row.status) : `${baseId}-row-stage-${row.id}`;
    return (
      <div key={row.id} className="lens-project-action-item" data-open={task.openId === row.id ? "true" : undefined}>
        <div className="lens-project-action-row">
          <ChevronRight aria-hidden="true" className="lens-board-outline-chevron lens-project-action-caret" />
          <span className="lens-board-ref-column">
            {row.ref && <CopyAlias alias={row.ref} what="task" />}
          </span>
          <button {...cardToggle(row)} className="lens-project-action-row-toggle"
            title={actionDisplayTitle(row)} aria-describedby={describedBy(row, stageId)}>
            <span id={titleId(row)} className="lens-project-action-title">{actionDisplayTitle(row)}</span>
            {!grouped && <ActionTracker row={row} />}
            {!grouped && (
              <span id={stageId} className="lens-project-action-stage" data-stage={row.status}>
                {statusLabel(row.status)}
              </span>
            )}
            <ActionItemMeta item={row} ownerLabelId={ownerId(row)} ageLabelId={ageId(row)} subtasks={taskChildren(items, row.id)} />
          </button>
        </div>
        {expansion(row, "overview-row")}
      </div>
    );
  };

  // The project's own columns (C37 "Columns").
  useActionColumns(projectId);
  const columnsRevision = useActionColumnsRevision();
  // Dropped tickets are not rows here, so dropped columns are not shown either.
  const columns = useMemo(
    () => statusColumns(rows, projectId).filter((column) => column.column?.kind !== "dropped"),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rows, projectId, columnsRevision],
  );
  const groups = columns.map(column => {
    const expanded = expandedGroup === column.status;
    const preview = column.items.slice(0, PREVIEW_LIMIT);
    // A moved or restored selection must keep its editor and unsaved work.
    const selected = column.items.find(item => item.id === task.openId);
    if (selected && !preview.includes(selected)) preview[preview.length - 1] = selected;
    return { ...column, shown: expanded ? column.items : preview, expanded };
  });
  const more = (group: typeof groups[number]) => {
    const remaining = group.items.length - PREVIEW_LIMIT;
    if (remaining <= 0) return null;
    const label = group.expanded ? "Show fewer" : `+${remaining} more`;
    return (
      <button type="button" className="lens-project-action-more" aria-label={`${label} · ${statusLabel(group.status)}`}
        aria-expanded={group.expanded} onClick={() => setExpandedGroup(group.expanded ? null : group.status)}>
        {label}
      </button>
    );
  };
  const visibleRows = mode === "summary"
    ? rows.filter(row => !isDone(row)).slice(0, 5)
    : groups.flatMap(group => group.shown);
  let cards;
  if (rows.length === 0) {
    cards = <div className="lens-project-integration-empty">No actions in this project.</div>;
  } else if (mode === "summary") {
    cards = (
      <div className="lens-project-action-summary">
        <div className="lens-project-action-counts">
          {columns.map(({ status, items }) => (
            <span key={status}>
              {statusLabel(status)} {items.length}
            </span>
          ))}
        </div>
        <div className="lens-project-action-rows">
          {visibleRows.map((row) => listRow(row, false))}
        </div>
      </div>
    );
  } else if (view === "list") {
    cards = (
      <div className="lens-project-action-rows lens-project-action-list">
        {groups.map((group) => {
          const { status: stage, items: staged } = group;
          if (staged.length === 0) return null;
          return (
            <div key={stage} role="group" aria-labelledby={stageLabelId(stage)} className="lens-project-action-group">
              <div className="lens-project-action-group-head">
                <StageDot stage={stage} />
                <span id={stageLabelId(stage)}>{statusLabel(stage, { egregoreProjectId: projectId })}</span>
                <span className="lens-project-action-count">{staged.length}</span>
              </div>
              {group.shown.map((row) => listRow(row, true))}
              {more(group)}
            </div>
          );
        })}
      </div>
    );
  } else {
    cards = (
      <BoardColumnsViewport className="lens-project-action-board" columnClassName="lens-project-action-column"
        columns={groups} columnProps={drag.columnProps} openId={task.openId} landed={drag.landed}>
        {(group) => {
          const { status: stage, items: staged } = group;
          return (
            <>
              <header className="lens-project-action-column-head">
                <StageDot stage={stage} />
                <h4 id={stageLabelId(stage)}>{statusLabel(stage, { egregoreProjectId: projectId })}</h4>
                <span className="lens-project-action-count">{staged.length}</span>
              </header>
              <div className="lens-project-action-column-cards">
                {group.shown.map((row) => (
                  <article key={row.id} data-selected={task.openId === row.id ? "true" : undefined} data-open={task.openId === row.id ? "true" : undefined}>
                    <ActionCardFace
                      dragProps={drag.cardProps(row.id)}
                      item={row}
                      onMove={(next, opened) => move(row, next, opened)}
                      titleId={titleId(row)}
                      ownerLabelId={ownerId(row)}
                      ageLabelId={ageId(row)}
                      subtasks={taskChildren(items, row.id)}
                      toggleProps={{
                        ...cardToggle(row),
                        "aria-describedby": describedBy(row, stageLabelId(stage)),
                      }}
                    />
                    {expansion(row, "card")}
                  </article>
                ))}
                {more(group)}
              </div>
            </>
          );
        }}
      </BoardColumnsViewport>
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
        <div className="lens-project-action-cards" data-expanded-group={expandedGroup ?? undefined}>
          {widthProbe}
          {cards}
        </div>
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
  placement,
  selection,
  taskId,
  onClose,
}: {
  placement: "overview-row" | "card";
  selection: ActionBoardSelection;
  taskId: string;
  onClose(): void;
}) {
  const pinned = useMemo(() => rowSelection(selection, taskId), [selection, taskId]);
  return <ActionBoardDetailPanel placement={placement} selection={pinned} onClose={onClose} />;
}

function clearOptimisticStage(
  setStages: Dispatch<
    SetStateAction<ReadonlyMap<string, ActionStatus>>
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

function ActionTracker({ row }: { row: ActionItem }) {
  const key = row.linearKey || row.linkedIssue || row.externalId;
  return key ? <span className="lens-project-action-tracker" title={key}>{key}</span> : null;
}

/** A stage's status dot: only Blocked has colour. Decorative; the stage is named beside it. */
function StageDot({ stage }: { stage: ActionStatus }) {
  return <span className="lens-project-action-dot" data-stage={stage} aria-hidden="true" />;
}

const PANEL_VIEW_TOGGLES = VIEW_TOGGLES.filter((toggle) => toggle.id === "list" || toggle.id === "kanban");

const PREVIEW_LIMIT = 3;

function usePanelView() {
  const saved = useSyncExternalStore(subscribeOverviewPanelView, readOverviewPanelView, readOverviewPanelView);
  const probe = useRef<HTMLSpanElement>(null);
  const [narrow, setNarrow] = useState(false);
  // CSS measures the widget. Observing the query result lets the header and
  // body agree on the active view without writing a transient preference.
  useLayoutEffect(() => {
    const node = probe.current;
    if (!node) return;
    const update = () => setNarrow(node.getBoundingClientRect().width > 0);
    update();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    observer?.observe(node);
    return () => observer?.disconnect();
  }, []);
  return {
    view: narrow ? "list" as const : saved,
    narrow,
    widthProbe: <span ref={probe} aria-hidden="true" className="lens-board-width-probe" />,
  };
}

const CALENDAR_LINK_NAME = "Open Calendar on the Action Board tab";

/**
 * The panel header's views (C35 "Panel views"), the expanded panel only:
 * List and Board switch the panel; Calendar, when the page has the Action
 * Board tab, is a link: it opens the tab in its Calendar view (the tab's
 * own in-memory route), never the panel's stored view.
 */
function ActionBoardPanelHeaderControls({ mode, projectId, openProjectView }: ProjectIntegrationHeaderControlsProps) {
  if (mode !== "expanded") return null;
  return <ExpandedPanelHeader projectId={projectId} openProjectView={openProjectView} />;
}

function ExpandedPanelHeader({ projectId, openProjectView }: Pick<ProjectIntegrationHeaderControlsProps, "projectId" | "openProjectView">) {
  const { view, narrow, widthProbe } = usePanelView();
  return (
    <div className="lens-project-action-view-switch u-row">
      {widthProbe}
      <ActionBoardViewToggles
        compact
        toggles={PANEL_VIEW_TOGGLES}
        disabledReasons={narrow ? { kanban: "Board view needs a wider widget (28rem)." } : undefined}
        view={view}
        onChoose={(id) => {
          if (!narrow) writeOverviewPanelView(overviewPanelView(id));
        }}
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
