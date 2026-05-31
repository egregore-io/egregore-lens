import type { MutableRefObject } from "react";
import type { SessionMeta } from "@/transport/bridge/sessionRuntimeBridge";
import type { ToolCallChip } from "@/lib/types";
import { finalizeRunningToolCalls, forgetToolCallAnchor } from "../tools";
import type { ToolCallAnchor } from "../types";

export type ActiveTurnFinalStatus = "stopped" | null;

export type ActiveTurnStateRefs = {
  acceptActiveTurnEventsRef: MutableRefObject<boolean>;
  lastTurnActivityAtRef: MutableRefObject<number>;
  seenTokenEventKeysRef?: MutableRefObject<Set<string>>;
  sessionEventDeltasActiveRef?: MutableRefObject<boolean>;
  staleTurnNotRunningCountRef: MutableRefObject<number>;
  taskIdRef: MutableRefObject<string | null>;
};

export type ActiveTurnStateActions = {
  clearStreaming?: () => void;
  setInFlight: (next: boolean) => void;
  updateToolCalls?: (
    nextOrUpdater:
      | ToolCallChip[]
      | ((previous: ToolCallChip[]) => ToolCallChip[]),
  ) => void;
};

export type ActiveTurnAnchorDeps = {
  toolCallAnchorsRef?: MutableRefObject<Map<string, ToolCallAnchor>>;
};

export type ActiveTurnStateDeps = ActiveTurnStateRefs &
  ActiveTurnStateActions &
  ActiveTurnAnchorDeps;

export function armActiveTurn(
  deps: ActiveTurnStateDeps,
  options: {
    taskId?: string | null;
    markActivity?: boolean;
    acceptSessionDeltas?: boolean;
  } = {},
) {
  if (options.taskId !== undefined) {
    deps.taskIdRef.current = options.taskId ?? deps.taskIdRef.current;
  }
  deps.acceptActiveTurnEventsRef.current = true;
  if (options.acceptSessionDeltas !== false) {
    markSessionEventDeltasActive(deps, true);
  }
  deps.staleTurnNotRunningCountRef.current = 0;
  if (options.markActivity ?? true) {
    deps.lastTurnActivityAtRef.current = Date.now();
  }
  deps.setInFlight(true);
}

export function clearActiveTurnState(
  deps: ActiveTurnStateDeps,
  options: {
    sessionId: string | null;
    taskId?: string | null | undefined;
    finalStatus?: ActiveTurnFinalStatus;
    clearStreaming?: boolean;
    markActivity?: boolean;
  },
) {
  const taskId = options.taskId ?? deps.taskIdRef.current;
  deps.taskIdRef.current = null;
  deps.acceptActiveTurnEventsRef.current = false;
  markSessionEventDeltasActive(deps, false);
  if (options.markActivity ?? true) {
    deps.lastTurnActivityAtRef.current = Date.now();
  }
  deps.staleTurnNotRunningCountRef.current = 0;
  deps.setInFlight(false);
  if (options.clearStreaming ?? true) {
    deps.clearStreaming?.();
  }
  deps.seenTokenEventKeysRef?.current.clear();
  if (options.sessionId && deps.toolCallAnchorsRef) {
    forgetToolCallAnchor(
      deps.toolCallAnchorsRef.current,
      options.sessionId,
      taskId,
    );
    forgetToolCallAnchor(deps.toolCallAnchorsRef.current, options.sessionId, null);
  }
  const finalStatus = options.finalStatus;
  if (finalStatus && deps.updateToolCalls) {
    deps.updateToolCalls((prev) => {
      return finalizeRunningToolCalls(prev, taskId, finalStatus);
    });
  }
}

export function syncActiveTurnFromSession(
  deps: ActiveTurnStateDeps,
  session: SessionMeta,
  options: {
    currentSessionId: string | null;
    isTurnActive: () => boolean;
    shouldClearFinishedTurn: (session: SessionMeta) => boolean;
  },
) {
  if (session.id !== options.currentSessionId) return;
  if (session.is_running) {
    armActiveTurn(deps, {
      taskId: session.active_task_id ?? deps.taskIdRef.current,
      markActivity: false,
    });
    return;
  }
  if (
    options.isTurnActive() &&
    options.shouldClearFinishedTurn(session)
  ) {
    clearActiveTurnState(deps, {
      sessionId: session.id,
      taskId: session.active_task_id ?? deps.taskIdRef.current,
      finalStatus: null,
    });
  }
}

export function taskIdsMatch(
  incomingTaskId: string | null | undefined,
  activeTaskId: string | null | undefined,
) {
  return !incomingTaskId || !activeTaskId || incomingTaskId === activeTaskId;
}

export function markSessionEventDeltasActive(
  deps: Pick<ActiveTurnStateDeps, "sessionEventDeltasActiveRef">,
  active: boolean,
) {
  if (deps.sessionEventDeltasActiveRef) {
    deps.sessionEventDeltasActiveRef.current = active;
  }
}
