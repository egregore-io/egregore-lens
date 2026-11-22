import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";
import {
  surfaceUserActionError,
  type ProjectIntegrationContribution,
  type ProjectIntegrationRenderProps,
} from "@/ui/extensions/host";
import {
  actionDisplayTitle,
  assigneeLabel,
  type ActionItem,
  type ActionStatus,
} from "./actionBoardModel";
import {
  readActionBoardItems,
  readActionBoardReadStatus,
  readDashboardDecisions,
  refreshActionBoardItems,
  refreshDashboardDecisions,
  subscribeActionBoardItems,
  subscribeDashboardDecisions,
  updateActionBoardItem,
} from "./actionBoardStore";
import { formatRelativeTime } from "@/ui/design/utils/relativeTime";
import { ActionBoardProjectView } from "./ActionBoardSurface";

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

  if (rows.length === 0) {
    return <div className="lens-project-integration-empty">No actions in this project.</div>;
  }

  if (mode === "summary") {
    const open = rows.filter((row) => row.stage !== "done");
    return (
      <div className="lens-project-action-summary">
        <div className="lens-project-action-counts">
          {STAGE_ORDER.map((stage) => (
            <span key={stage}>
              {STAGE_LABEL[stage]} {rows.filter((row) => row.stage === stage).length}
            </span>
          ))}
        </div>
        <div className="lens-project-action-rows">
          {open.slice(0, 5).map((row) => (
            <button
              key={row.id}
              type="button"
              aria-pressed={selectedId === row.id}
              onClick={() => onSelect(row.id)}
            >
              <span className="lens-project-action-title">
                {actionDisplayTitle(row)}
              </span>
              <span>{actionOwnerLabel(row)}</span>
              <span>{actionTrackerLabel(row)}</span>
              <span>{formatRelativeTime(row.updatedAt)}</span>
              <span>{STAGE_LABEL[row.stage]}</span>
            </button>
          ))}
        </div>
      </div>
    );
  }

  return (
    <div className="lens-project-action-board">
      {STAGE_ORDER.map((stage) => (
        <section key={stage} className="lens-project-action-column">
          <h4>{STAGE_LABEL[stage]}</h4>
          {rows
            .filter((row) => row.stage === stage)
            .map((row) => (
              <article key={row.id} data-selected={selectedId === row.id || undefined}>
                <button type="button" onClick={() => onSelect(row.id)}>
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
