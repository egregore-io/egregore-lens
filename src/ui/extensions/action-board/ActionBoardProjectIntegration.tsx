import { Button } from "@/ui/design/primitives";
import { checkMove } from "./manualMove";
import { Plus } from "lucide-react";
import {
  BoardGestureRefused,
  boardIntentCurrent,
  countedActionItems,
  dispatchBoardGesture,
  isDropped,
  type BoardIntent,
} from "./actionBoardColumns";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";
import {
  TaskDiscussionSummaries,
  useOpenTiledExtensionSurface,
  surfaceUserActionError,
  type ProjectIntegrationContribution,
  type ProjectIntegrationRenderProps,
} from "@/ui/extensions/host";
import type { ActionItem, ActionStatus } from "./actionBoardModel";
import {
  gestureVisit,
  useActionBoardTracks,
  readActionBoardItems,
  readActionBoardItemReadWitness,
  readActionBoardReadStatus,
  readDashboardDecisions,
  refreshActionBoardItems,
  refreshDashboardDecisions,
  subscribeActionBoardItems,
  subscribeActionBoardItemReadWitness,
  subscribeDashboardDecisions,
  updateActionBoardItem,
} from "./actionBoardStore";
import { TaskDescription } from "./ActionBoardTaskOpen";
import { ActionBoardProjectView } from "./ActionBoardSurface";
import { ActionBoardList } from "./ActionBoardList";
import { useTicketOpenCue } from "./actionBoardTicketCue";
import { useOpenTicket } from "./actionBoardTicketOpen";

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
    // The mock-ups' words for the link (screen 17); the long label stays its name and hover.
    goToShortLabel: "Open board",
    taskDiscussionSurfaceId: "action-board-task",
    TrackData: function ProjectTrackData({ children }) {
      const { tracks, status } = useActionBoardTracks();
      return <>{children({ tracks, status })}</>;
    },
    actionItems: {
      getSnapshot: readActionBoardItems,
      subscribe: subscribeActionBoardItems,
      refresh: refreshActionBoardItems,
      readStatus: readActionBoardReadStatus,
      pushedNeedsBadge: true,
    },
    ticketReview: {
      Description: TaskDescription,
      authoritativeItems: { getSnapshot: readActionBoardItemReadWitness, subscribe: subscribeActionBoardItemReadWitness },
      save: (id, patch, options, visit) => updateActionBoardItem(id, patch, gestureVisit({visit}), options),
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

export function ActionBoardPanelHeaderControls({ projectId, projectName }: { projectId: string; projectName?: string }) {
  const openSurface = useOpenTiledExtensionSurface();
  return (
    <Button variant="quiet" size="xs" type="button" title="New ticket" aria-label="New ticket"
      disabled={!openSurface}
      onClick={() => openSurface?.("lens.action-board", "action-board-new", { projectId, project: projectName ?? "" })}>
      <Plus aria-hidden="true" className="lens-board-rail-heading-glyph" />
      <span>New</span>
    </Button>
  );
}

export function ActionBoardProjectIntegration(props: ProjectIntegrationRenderProps) {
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
  // The project's tickets, subtasks too (the list draws a story's subtasks under it).
  const projectItems = useMemo(
    () =>
      items
        .filter((item) => item.egregoreProjectId === projectId && !item.idea)
        .map((row) => ({ ...row, status: optimisticStages.get(row.id) ?? row.status })),
    [items, optimisticStages, projectId],
  );
  const rows = useMemo(() => projectActionRows(projectItems, projectId), [projectItems, projectId]);

  // A ring's Mark done carries the intent taken when the row was drawn; the
  // move goes through the one dispatch, which resolves the ticket's project
  // NOW against it. Its refusal is said only while that intent is current.
  const itemsNow = useRef(items);
  itemsNow.current = items;
  const move = (id: string, stage: ActionStatus, intent: BoardIntent) => {
    if (!boardIntentCurrent(intent)) return;
    setOptimisticStages((current) => new Map(current).set(id, stage));
    void dispatchBoardGesture(intent, () => {
      const current = itemsNow.current.find(candidate => candidate.id === id);
      if (!current) throw new Error("This ticket is no longer available.");
      checkMove(current, stage, itemsNow.current);
      return updateActionBoardItem(id, { status: stage });
    }, {
      currentScope: () => {
        const now = itemsNow.current.find((candidate) => candidate.id === id);
        return now ? now.egregoreProjectId || "" : null;
      },
    }).then(
      async () => {
        try {
          await onRefresh?.();
        } finally {
          clearOptimisticStage(setOptimisticStages, id);
        }
      },
      (error) => {
        clearOptimisticStage(setOptimisticStages, id);
        if (!boardIntentCurrent(intent) || (error instanceof BoardGestureRefused && error.silent)) return;
        surfaceUserActionError(error, {
          area: "projects.action-board",
          action: "move",
          message: "Could not move the action.",
          details: { actionId: id, projectId, stage },
        });
      },
    );
  };

  // The widget is a list only (revision 4 screen 17): no Board or
  // Calendar switch (the tab has them, one click away). A click opens the
  // ticket in the right rail (Ctrl or middle click: the pop-up), and the
  // ticket is the panel's selection for the host, so "Go to Action Board"
  // opens the same one.
  const [openId, setOpenId] = useState<string | null>(selectedId);
  const reportRef = useRef(onSelect);
  reportRef.current = onSelect;
  const openTicket = useOpenTicket({
    items: projectItems,
    onOpened: (id) => {
      setOpenId(id);
      reportRef.current(id);
    },
  });

  let body;
  if (rows.length === 0) {
    body = <div className="lens-project-integration-empty">No actions in this project.</div>;
  } else {
    body = (
      <ActionBoardList
        variant="widget"
        items={projectItems.filter((item) => !isDropped(item) || item.parent_id)}
        allItems={projectItems}
        scope={projectId}
        openId={openId}
        rowCap={mode === "summary" ? 5 : undefined}
        onOpen={(id, target, from) => void openTicket(id, target, from)}
        onMove={move}
        onRefreshAfterWrite={onRefresh}
      />
    );
  }

  useTicketOpenCue();

  return (
    <div className="lens-project-action-panel lens-project-action-panel-list">
      <TaskDiscussionSummaries tasks={projectItems}>
        <div className="lens-project-action-cards">{body}</div>
      </TaskDiscussionSummaries>
    </div>
  );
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

