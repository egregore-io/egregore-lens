import { useCallback, useEffect } from "react";
import type { LensRuntimeContract } from "@/runtime";
import type { SessionMeta } from "@/runtime/types/sessions";
import { useSubscribe } from "@/lib/useSubscribe";
import { reportRendererFailure } from "@/lib/rendererLog";
import {
  forgetRememberedActiveSessionId,
  rememberActiveSessionId,
  removeLocalSessionCaches,
} from "./session";
import {
  armActiveTurn,
  clearActiveTurnState,
  currentBackendSession,
  resetLocalSessionState,
  shouldIgnoreBackendCurrentSession,
  syncActiveTurnFromSession,
  taskIdsMatch,
} from "./lifecycle";
import { forgetToolCallAnchor } from "./tools";
import { traceWorkspace } from "./trace";

const STALE_TURN_IDLE_MS = 10_000;
const STALE_TURN_POLL_MS = 5_000;
const STALE_TURN_CONFIRMATIONS = 2;

type Deps = Record<string, any>;

export function useActiveSessionSync(deps: Deps) {
  const {
    acceptActiveTurnEventsRef,
    activeSessionMetaRef,
    activeTurnStateDeps,
    backendSaysSessionEndedWithAssistant,
    clearBackgroundHydrationTimer,
    coldSessionIdsRef,
    currentTranscriptEndsWithAssistant,
    hydrationPromiseRef,
    inFlight,
    inFlightRef,
    lastTurnActivityAtRef,
    localSessionResetDeps,
    messagesRef,
    navigationEpochRef,
    optimisticUserMessagesRef,
    partialChatHydrationSessionRef,
    refreshChatFromPactStream,
    runtime: depsRuntime,
    sessionIdRef,
    sessionQueues,
    setActiveSessionMeta,
    setSessionId,
    setSessionUiState,
    staleTurnNotRunningCountRef,
    taskIdRef,
    toolCallAnchorsRef,
    updateToolCalls,
  } = deps;
  const runtime = depsRuntime as LensRuntimeContract;

  const clearActiveTurnFromSessionState = useCallback(
    (
      activeSessionId: string | null,
      activeTaskId: string | null | undefined,
      finalStatus: "stopped" | null = "stopped",
    ) => {
      clearActiveTurnState(activeTurnStateDeps, {
        sessionId: activeSessionId,
        taskId: activeTaskId,
        finalStatus,
      });
    },
    [activeTurnStateDeps],
  );

  const syncActiveRunningStateFromSession = useCallback(
    (session: SessionMeta) => {
      syncActiveTurnFromSession(activeTurnStateDeps, session, {
        currentSessionId: sessionIdRef.current,
        isTurnActive: () =>
          inFlightRef.current || acceptActiveTurnEventsRef.current,
        shouldClearFinishedTurn: (nextSession) =>
          currentTranscriptEndsWithAssistant() ||
          backendSaysSessionEndedWithAssistant(nextSession),
      });
    },
    [
      acceptActiveTurnEventsRef,
      activeTurnStateDeps,
      backendSaysSessionEndedWithAssistant,
      currentTranscriptEndsWithAssistant,
      inFlightRef,
      sessionIdRef,
    ],
  );

  const clearDeletedCurrentSessionState = useCallback((deletedSessionId: string | null) => {
    clearBackgroundHydrationTimer();
    navigationEpochRef.current += 1;
    hydrationPromiseRef.current = null;
    partialChatHydrationSessionRef.current = null;
    if (deletedSessionId) {
      forgetRememberedActiveSessionId(deletedSessionId);
      removeLocalSessionCaches(deletedSessionId);
      coldSessionIdsRef.current.delete(deletedSessionId);
      forgetToolCallAnchor(
        toolCallAnchorsRef.current,
        deletedSessionId,
        taskIdRef.current,
      );
      forgetToolCallAnchor(toolCallAnchorsRef.current, deletedSessionId, null);
    }
    resetLocalSessionState(localSessionResetDeps, {
      sessionId: null,
      clearSnapshot: true,
      clearMessages: true,
      clearOptimisticUserMessages: true,
      clearToolCalls: true,
      chatHydrationStatus: "idle",
      clearViewport: true,
      clearSessionUiState: true,
      clearOverseerStatus: true,
      clearStreaming: true,
      clearActiveTurn: true,
      inFlight: false,
      mounted: false,
      clearBootError: true,
    });
  }, [
    clearBackgroundHydrationTimer,
    coldSessionIdsRef,
    hydrationPromiseRef,
    localSessionResetDeps,
    navigationEpochRef,
    partialChatHydrationSessionRef,
    taskIdRef,
    toolCallAnchorsRef,
  ]);

  useSubscribe<{
    id?: string | null;
    running?: boolean;
    task_id?: string | null;
    deleted?: boolean;
    was_current?: boolean;
  }>("sessions_changed", (payload) => {
    const eventSessionId = payload?.id ?? null;
    if (eventSessionId && payload?.deleted) {
      forgetRememberedActiveSessionId(eventSessionId);
      removeLocalSessionCaches(eventSessionId);
      coldSessionIdsRef.current.delete(eventSessionId);
      // T-969: a queue is that session's state; it goes only with the session.
      sessionQueues?.drop(eventSessionId);
    }
    if (payload?.deleted && payload.was_current) {
      clearDeletedCurrentSessionState(eventSessionId);
    }
    if (
      eventSessionId &&
      eventSessionId === sessionIdRef.current &&
      payload?.running === true
    ) {
      armActiveTurn(activeTurnStateDeps, {
        taskId: payload.task_id ?? taskIdRef.current,
        acceptSessionDeltas: false,
        markActivity: false,
      });
    }
    if (
      eventSessionId &&
      eventSessionId === sessionIdRef.current &&
      payload?.running === false
    ) {
      const activeTaskId = taskIdRef.current;
      const taskMatches = taskIdsMatch(payload.task_id, activeTaskId);
      if (
        taskMatches &&
        (acceptActiveTurnEventsRef.current || inFlightRef.current) &&
        (currentTranscriptEndsWithAssistant() ||
          backendSaysSessionEndedWithAssistant(activeSessionMetaRef.current))
      ) {
        clearActiveTurnFromSessionState(
          eventSessionId,
          payload.task_id ?? activeTaskId,
          null,
        );
      }
    }

    runtime.sessions
      .list()
      .then((res) => {
        const cur = currentBackendSession(res.sessions);
        if (!cur) {
          if (payload?.deleted && payload.was_current) {
            clearDeletedCurrentSessionState(eventSessionId);
          }
          return;
        }
        if (shouldIgnoreBackendCurrentSession(sessionIdRef.current, cur.id)) {
          traceWorkspace("sessions-changed:ignore-backend-current", {
            frontendSessionId: sessionIdRef.current,
            backendCurrentSessionId: cur.id,
            eventSessionId,
          });
          return;
        }
        if (cur.id === sessionIdRef.current) {
          setSessionId(cur.id);
          setActiveSessionMeta(cur);
          rememberActiveSessionId(cur.id);
          syncActiveRunningStateFromSession(cur);
          return;
        }
        sessionIdRef.current = cur.id;
        setSessionId(cur.id);
        setActiveSessionMeta(cur);
        rememberActiveSessionId(cur.id);
        syncActiveRunningStateFromSession(cur);
        setSessionUiState(null);
        updateToolCalls([]);
        void refreshChatFromPactStream(
          cur.id,
          "sessions-changed-current",
        ).catch((error: unknown) => {
          reportRendererFailure(
            "session.sync.list_failed",
            "lens.session.sync",
            "sessions_changed PACT stream refresh failed",
            { error, session_id: cur.id },
          );
          return false;
        });
      })
      .catch((error: unknown) => {
        reportRendererFailure(
          "session.sync.list_failed",
          "lens.session.sync",
          "sessions_changed list reload failed",
          { error },
        );
      });
  });

  useEffect(() => {
    if (!inFlight) return;
    let cancelled = false;

    const reconcileActiveTurn = async () => {
      const activeSessionId = sessionIdRef.current;
      if (!activeSessionId) return;
      if (!inFlightRef.current) return;
      const idleMs = Date.now() - lastTurnActivityAtRef.current;
      if (idleMs < STALE_TURN_IDLE_MS) {
        staleTurnNotRunningCountRef.current = 0;
        return;
      }

      try {
        const res = await runtime.sessions.list({ fallback: false });
        if (cancelled) return;
        if (!inFlightRef.current || sessionIdRef.current !== activeSessionId) {
          return;
        }
        const activeSession = res.sessions.find((session) => session.id === activeSessionId);
        if (!activeSession) {
          staleTurnNotRunningCountRef.current = 0;
          return;
        }
        const activeTaskId = taskIdRef.current ?? activeSession.active_task_id ?? null;

        if (activeSession.is_running) {
          armActiveTurn(activeTurnStateDeps, {
            taskId: activeTaskId,
            acceptSessionDeltas: false,
            markActivity: false,
          });
          return;
        }

        staleTurnNotRunningCountRef.current += 1;
        if (staleTurnNotRunningCountRef.current < STALE_TURN_CONFIRMATIONS) {
          return;
        }

        if (
          !currentTranscriptEndsWithAssistant() &&
          !backendSaysSessionEndedWithAssistant(activeSession)
        ) {
          traceWorkspace("stale-turn:not-running-but-no-assistant", {
            sessionId: activeSessionId,
            activeTaskId,
            messageCount: messagesRef.current.length,
            optimisticCount: optimisticUserMessagesRef.current.length,
          });
          return;
        }

        clearActiveTurnFromSessionState(activeSessionId, activeTaskId);
      } catch (error) {
        reportRendererFailure(
          "session.turn.reconcile_failed",
          "lens.session.sync",
          "stale-turn reconcile loop failed",
          { error, session_id: activeSessionId },
        );
        staleTurnNotRunningCountRef.current = 0;
      }
    };

    void reconcileActiveTurn();
    const intervalId = window.setInterval(
      reconcileActiveTurn,
      STALE_TURN_POLL_MS,
    );
    return () => {
      cancelled = true;
      window.clearInterval(intervalId);
    };
  }, [
    activeTurnStateDeps,
    backendSaysSessionEndedWithAssistant,
    clearActiveTurnFromSessionState,
    currentTranscriptEndsWithAssistant,
    inFlight,
    inFlightRef,
    lastTurnActivityAtRef,
    messagesRef,
    optimisticUserMessagesRef,
    runtime,
    sessionIdRef,
    staleTurnNotRunningCountRef,
    taskIdRef,
  ]);
}
