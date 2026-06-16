import { useCallback, useEffect } from "react";
import type { LensRuntimeContract } from "@/runtime";
import type { InitResult, SessionMeta } from "@/runtime/types/sessions";
import type { ProfileMeta } from "@/runtime/types/profiles";
import type { SessionEvent } from "@/lib/sessionEvents";
import type { AuxLaneState } from "./types";
import { useSubscribe } from "@/lib/useSubscribe";
import {
  appendTurnCompleteMessage,
} from "./chat";
import {
  auxiliaryBubbleFromOverseerEvent,
  overseerStatusFromEvent,
  upsertAuxiliaryBubble,
} from "./overseer";
import {
  ensureActiveProfileMeta,
  ensureProvider,
  readRememberedActiveSessionId,
  rememberActiveSessionId,
  runtimeEventMatchesActiveSession,
} from "./session";
import { initialWritableSession } from "./lifecycle";
import {
  persistSnapshotCache,
  snapshotWithInternalNotesToolProjection,
} from "./scaffolds";
import {
  enrichShellToolCallsFromSnapshot,
  finalizeRunningToolCalls,
  forgetToolCallAnchor,
  mergeToolEvent,
  normalizeProjectedToolCall,
  resolveToolEventAnchor,
  upsertProjectedToolCall,
} from "./tools";
import { traceToolEvent, traceWorkspace } from "./trace";
import {
  auxLaneEntryFromSessionEvent,
  auxLaneWakeBubble,
  handleSessionRuntimeEvent,
  mergeAuxLaneEntry,
  sessionEventsFromAguiEvent,
  withoutLiveResponseSegments,
  type AuxLaneEntry,
} from "./stream";
import { aguiChannel, decodeAguiFrame } from "@/runtime/agui/types";

type Deps = Record<string, any>;

export function useSessionRuntimeEventSubscriptions(deps: Deps) {
  const {
    acceptActiveTurnEventsRef,
    activeProfileRef,
    activeTurnOutputStartedRef,
    advanceLiveResponseSegmentAfterTool,
    apiModeRef,
    applyMountedInit,
    clearStreaming,
    hiddenToolStartsRef,
    lastTurnActivityAtRef,
    liveResponseSegmentEpochRef,
    liveResponseSegmentHasTextRef,
    liveResponseSegmentRef,
    loadMountedSession,
    markStreamingOpaqueReasoning,
    messagesRef,
    mountedRef,
    navigationEpochRef,
    optimisticUserMessagesRef,
    recordBackgroundSessionEvent,
    refreshActiveProfile,
    refreshChatFromPactStream,
    runtime: depsRuntime,
    sessionId,
    sessionIdRef,
    setActiveProfile,
    setActiveSessionMeta,
    setApiMode,
    setAuxiliaryBubbles,
    setAuxLaneState,
    setBootError,
    setChatHydrationStatus,
    setInFlight,
    setOverseerStatus,
    setProfiles,
    setReady,
    setReconciledMessages,
    setSessionId,
    setSnapshot,
    staleTurnNotRunningCountRef,
    taskIdRef,
    toolCallAnchorsRef,
    updateToolCalls,
    updateToolCallsForSession,
    upsertLiveResponseSegment,
  } = deps;
  const runtime = depsRuntime as LensRuntimeContract;

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        let active = await runtime.profiles.getActive();
        if (cancelled) return;
        if (!active.bundle.provider) {
          const fixed = await ensureProvider(active, runtime);
          if (cancelled) return;
          if (fixed) active = fixed;
        }

        if (active.is_saved_match && active.matched_profile_id) {
          const init = await runtime.profiles.apply(active.matched_profile_id);
          if (cancelled) return;
          applyMountedInit(init, {
            reconcile: { preserveExistingOnEmpty: true },
            toolCalls: { source: "apply-profile" },
            adoptProfile: false,
          });
        } else {
          mountedRef.current = false;
        }

        setActiveProfile(active);
        activeProfileRef.current = active;
        const nextMode = normalizeSendMode(active.bundle.call_mode);
        setApiMode(nextMode);
        apiModeRef.current = nextMode;
        setProfiles((prev: ProfileMeta[]) => ensureActiveProfileMeta(prev, active));
        setReady(true);
      } catch (error) {
        if (!cancelled) setBootError(String(error));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [
    activeProfileRef,
    apiModeRef,
    applyMountedInit,
    mountedRef,
    runtime,
    setActiveProfile,
    setApiMode,
    setBootError,
    setProfiles,
    setReady,
  ]);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    runtime.events.onSnapshot((snap, meta) => {
      const eventSessionId = meta?.session_id ?? sessionIdRef.current;
      if (eventSessionId && eventSessionId !== sessionIdRef.current) {
        persistSnapshotCache(eventSessionId, snap);
        return;
      }
      if (!runtimeEventMatchesActiveSession(meta, sessionIdRef.current)) return;
      // Shell tool_ends can ship reference-only when the bridge loses the
      // result_id dereference race; the snapshot's scaffold command_history
      // is the durable copy — back-fill ended chips that have no payload.
      updateToolCalls((prev: any[]) =>
        enrichShellToolCallsFromSnapshot(prev, snap, { runningChips: false }),
      );
      if (!acceptActiveTurnEventsRef.current) {
        setSnapshot(snap);
        if (eventSessionId) persistSnapshotCache(eventSessionId, snap);
        return;
      }
      lastTurnActivityAtRef.current = Date.now();
      setSnapshot(snap);
      if (eventSessionId) persistSnapshotCache(eventSessionId, snap);
      traceWorkspace("snapshot:event-preserve-chat-rows", {
        sessionId: eventSessionId,
        messageCount: snap.messages?.length ?? 0,
        toolCount: snap.tool_calls?.length ?? 0,
      });
    }).then((dispose) => {
      // Race-safe: if the effect was cleaned up before the async subscribe
      // resolved (StrictMode remount, dep change), dispose IMMEDIATELY —
      // otherwise the orphaned subscription doubles every event handler.
      if (disposed) dispose();
      else unlisten = dispose;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [
    acceptActiveTurnEventsRef,
    lastTurnActivityAtRef,
    runtime,
    sessionIdRef,
    setSnapshot,
    updateToolCalls,
  ]);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    runtime.events.onTurnComplete((payload) => {
      const eventSessionId = payload.session_id ?? sessionIdRef.current;
      if (eventSessionId) {
        forgetToolCallAnchor(
          toolCallAnchorsRef.current,
          eventSessionId,
          payload.task_id,
        );
        if (payload.snapshot) {
          persistSnapshotCache(eventSessionId, payload.snapshot);
        }
      }
      if (!runtimeEventMatchesActiveSession(payload, sessionIdRef.current)) return;
      const activeTaskId = taskIdRef.current;
      if (activeTaskId && payload.task_id !== activeTaskId) return;
      if (!activeTaskId && !acceptActiveTurnEventsRef.current) return;
      const assistantCompleted =
        payload.status === "ok" &&
        payload.message != null &&
        payload.message.role === "assistant";
      const explicitlyStopped = payload.status === "stopped";
      if (assistantCompleted) {
        activeTurnOutputStartedRef.current = true;
      }
      if (assistantCompleted || explicitlyStopped) {
        taskIdRef.current = null;
        acceptActiveTurnEventsRef.current = false;
      }
      lastTurnActivityAtRef.current = Date.now();
      if (assistantCompleted || explicitlyStopped) {
        setInFlight(false);
      }
      if (
        eventSessionId &&
        (payload.provider_request_count_total != null ||
          payload.outbound_ai_request_count_total != null)
      ) {
        setActiveSessionMeta((prev: SessionMeta | null) => {
          if (!prev || prev.id !== eventSessionId) return prev;
          const next: SessionMeta = { ...prev };
          if (payload.provider_request_count_total != null) {
            next.provider_request_count = payload.provider_request_count_total;
          }
          if (payload.provider_request_count != null && payload.task_id) {
            next.provider_request_counts_by_turn = {
              ...(next.provider_request_counts_by_turn ?? {}),
              [payload.task_id]: payload.provider_request_count,
            };
          }
          if (payload.outbound_ai_request_count_total != null) {
            next.outbound_ai_request_count = payload.outbound_ai_request_count_total;
          }
          if (payload.outbound_ai_request_count != null && payload.task_id) {
            next.outbound_ai_request_counts_by_turn = {
              ...(next.outbound_ai_request_counts_by_turn ?? {}),
              [payload.task_id]: payload.outbound_ai_request_count,
            };
          }
          return next;
        });
      }
      if (assistantCompleted || explicitlyStopped) {
        clearStreaming();
      }
      if (payload.status === "error") {
        setBootError(payload.error ?? "Turn failed.");
      }
      if (explicitlyStopped || payload.status === "error") {
        updateToolCalls((prev: any[]) => {
          return finalizeRunningToolCalls(
            prev,
            payload.task_id,
            explicitlyStopped ? "stopped" : payload.status,
            payload.error,
          );
        });
      } else if (assistantCompleted) {
        // Finalize then back-fill: chips whose tool_end shipped without a
        // result payload (result_id dereference race) get their output from
        // the final snapshot's shell command_history.
        updateToolCalls((prev: any[]) => {
          return enrichShellToolCallsFromSnapshot(
            finalizeRunningToolCalls(prev, payload.task_id, "ok"),
            payload.snapshot,
            { runningChips: false },
          );
        });
      }
      if (payload.snapshot) {
        setSnapshot(payload.snapshot);
      }
      if (assistantCompleted && payload.message) {
        setReconciledMessages(
          appendTurnCompleteMessage(
            withoutLiveResponseSegments(messagesRef.current),
            optimisticUserMessagesRef.current,
            payload.message,
          ),
          { preserveExistingOnEmpty: true },
        );
      }
    }).then((dispose) => {
      // Race-safe: if the effect was cleaned up before the async subscribe
      // resolved (StrictMode remount, dep change), dispose IMMEDIATELY —
      // otherwise the orphaned subscription doubles every event handler.
      if (disposed) dispose();
      else unlisten = dispose;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [
    acceptActiveTurnEventsRef,
    activeTurnOutputStartedRef,
    clearStreaming,
    lastTurnActivityAtRef,
    messagesRef,
    optimisticUserMessagesRef,
    runtime,
    sessionIdRef,
    setActiveSessionMeta,
    setBootError,
    setInFlight,
    setReconciledMessages,
    setAuxLaneState,
    setSnapshot,
    taskIdRef,
    toolCallAnchorsRef,
    updateToolCalls,
  ]);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    runtime.events.onOverseerEvent((event) => {
      if (!runtimeEventMatchesActiveSession(event, sessionIdRef.current)) return;
      setOverseerStatus(overseerStatusFromEvent(event));
      if (!showAuxiliaryDebugSurfaces()) return;
      setAuxiliaryBubbles((prev: any[]) =>
        upsertAuxiliaryBubble(prev, auxiliaryBubbleFromOverseerEvent(event)),
      );
    }).then((dispose) => {
      // Race-safe: if the effect was cleaned up before the async subscribe
      // resolved (StrictMode remount, dep change), dispose IMMEDIATELY —
      // otherwise the orphaned subscription doubles every event handler.
      if (disposed) dispose();
      else unlisten = dispose;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [runtime, sessionIdRef, setAuxiliaryBubbles, setOverseerStatus]);

  useEffect(() => {
    setOverseerStatus(null);
    setAuxiliaryBubbles([]);
    setAuxLaneState({});
  }, [sessionId, setAuxiliaryBubbles, setAuxLaneState, setOverseerStatus]);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    runtime.events.onToolEvent((event) => {
      if (event.item?.kind === "tool_call") {
        const eventSessionId =
          event.session_id ?? event.item.sessionId ?? sessionIdRef.current;
        const projected = normalizeProjectedToolCall(event.item, eventSessionId);
        traceToolEvent("received-projected-fact", {
          phase: event.phase,
          event: event.event ?? event.event_class ?? null,
          name: event.name,
          itemId: event.item.id,
          status: projected.status,
          sessionId: eventSessionId,
          activeSessionId: sessionIdRef.current,
          eventId: event.event_id ?? null,
          seq: event.seq ?? null,
        });
        if (eventSessionId && eventSessionId !== sessionIdRef.current) {
          updateToolCallsForSession(eventSessionId, (prev: any[]) =>
            upsertProjectedToolCall(prev, projected),
          );
          return;
        }
        advanceLiveResponseSegmentAfterTool();
        activeTurnOutputStartedRef.current = true;
        lastTurnActivityAtRef.current = Date.now();
        updateToolCalls((prev: any[]) => upsertProjectedToolCall(prev, projected));
        if (projected.status === "done") {
          setSnapshot((previous: any) =>
            snapshotWithInternalNotesToolProjection(previous, projected),
          );
        }
        return;
      }

      const eventSessionId = event.session_id ?? sessionIdRef.current;
      traceToolEvent("received", {
        phase: event.phase,
        event: event.event ?? event.event_class ?? null,
        name: event.name,
        signature: event.signature ?? null,
        sessionId: eventSessionId,
        activeSessionId: sessionIdRef.current,
        taskId: event.task_id ?? null,
        sequence: event.sequence ?? null,
      });
      const anchor = resolveToolEventAnchor(
        toolCallAnchorsRef.current,
        eventSessionId,
        event.task_id,
        event.phase,
        sessionIdRef.current,
        messagesRef.current,
        optimisticUserMessagesRef.current,
      );
      if (eventSessionId && eventSessionId !== sessionIdRef.current) {
        updateToolCallsForSession(eventSessionId, (prev: any[]) =>
          mergeToolEvent(prev, event, anchor, hiddenToolStartsRef.current),
        );
        return;
      }
      advanceLiveResponseSegmentAfterTool();
      activeTurnOutputStartedRef.current = true;
      lastTurnActivityAtRef.current = Date.now();
      updateToolCalls((prev: any[]) =>
        mergeToolEvent(prev, event, anchor, hiddenToolStartsRef.current),
      );
      if (event.phase === "end") {
        const eventParams =
          "params" in event && event.params && typeof event.params === "object"
            ? event.params
            : {};
        setSnapshot((previous: any) =>
          snapshotWithInternalNotesToolProjection(previous, {
            kind: "tool_call",
            id: event.tool_call_id ?? event.signature ?? crypto.randomUUID(),
            name: event.name,
            params: eventParams,
            status: event.ok ? "done" : "error",
            result: event.result,
            durationMs: event.duration_ms,
            timestamp:
              typeof event.timestamp_ms === "number" && Number.isFinite(event.timestamp_ms)
                ? event.timestamp_ms
                : Date.now(),
            eventClass: event.event ?? event.event_class ?? null,
            signature: event.signature ?? null,
            toolCallId: event.tool_call_id ?? null,
            sessionId: event.session_id ?? eventSessionId ?? null,
            taskId: event.task_id ?? null,
          }),
        );
      }
    }).then((dispose) => {
      if (disposed) dispose();
      else unlisten = dispose;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [
    activeTurnOutputStartedRef,
    advanceLiveResponseSegmentAfterTool,
    hiddenToolStartsRef,
    lastTurnActivityAtRef,
    messagesRef,
    optimisticUserMessagesRef,
    runtime,
    sessionIdRef,
    setSnapshot,
    toolCallAnchorsRef,
    updateToolCalls,
    updateToolCallsForSession,
  ]);

  // The shared dep bundle every runtime event — whether it arrives on the
  // `session_event` channel or is adapted from an AG-UI turn frame — folds into
  // `handleSessionRuntimeEvent` with. Memoized so both subscriptions below stay
  // stable across renders.
  const makeHandlerDeps = useCallback(
    () => ({
      acceptActiveTurnEventsRef,
      activeTurnOutputStartedRef,
      clearStreaming,
      lastTurnActivityAtRef,
      liveResponseSegmentEpochRef,
      liveResponseSegmentHasTextRef,
      liveResponseSegmentRef,
      markStreamingOpaqueReasoning,
      messagesRef,
      optimisticUserMessagesRef,
      hiddenToolStartsRef,
      onBackgroundSessionEvent: recordBackgroundSessionEvent,
      sessionIdRef,
      setInFlight,
      setReconciledMessages,
      staleTurnNotRunningCountRef,
      taskIdRef,
      toolCallAnchorsRef,
      updateToolCalls,
      upsertLiveResponseSegment,
    }),
    [
      acceptActiveTurnEventsRef,
      activeTurnOutputStartedRef,
      clearStreaming,
      hiddenToolStartsRef,
      lastTurnActivityAtRef,
      liveResponseSegmentEpochRef,
      liveResponseSegmentHasTextRef,
      liveResponseSegmentRef,
      markStreamingOpaqueReasoning,
      messagesRef,
      optimisticUserMessagesRef,
      recordBackgroundSessionEvent,
      sessionIdRef,
      setInFlight,
      setReconciledMessages,
      staleTurnNotRunningCountRef,
      taskIdRef,
      toolCallAnchorsRef,
      updateToolCalls,
      upsertLiveResponseSegment,
    ],
  );

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    runtime.events.onSessionEvent((event: SessionEvent) => {
      const auxLaneEntry = recordAuxLaneEvent(
        event,
        sessionIdRef.current,
        setAuxLaneState,
      );
      if (auxLaneEntry) {
        // Leave a durable mark in the worker transcript for the wake.
        setAuxiliaryBubbles((prev: any[]) =>
          upsertAuxiliaryBubble(prev, auxLaneWakeBubble(auxLaneEntry)),
        );
        return;
      }
      handleSessionRuntimeEvent(event, makeHandlerDeps());
    }).then((dispose) => {
      // Race-safe: if the effect was cleaned up before the async subscribe
      // resolved (StrictMode remount, dep change), dispose IMMEDIATELY —
      // otherwise the orphaned subscription doubles every event handler.
      if (disposed) dispose();
      else unlisten = dispose;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [
    makeHandlerDeps,
    runtime,
    sessionIdRef,
    setAuxLaneState,
    setAuxiliaryBubbles,
  ]);

  // LIVE TURN TRANSPORT — the backend streams every turn as AG-UI events on the
  // per-session channel `agui:<sessionId>` (python `runtime/events/emitter.py`),
  // NOT on `session_event`. Subscribe to that channel, decode the SSE frames, and
  // adapt each AG-UI event into the canonical SessionEvent pipeline the rest of
  // the chat already consumes (see `sessionEventsFromAguiEvent`). The channel is
  // per-session, so this re-binds whenever the active session changes.
  useEffect(() => {
    if (!sessionId) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    let seq = 0;
    runtime.events
      .subscribe<string>(aguiChannel(sessionId), (frame) => {
        for (const aguiEvent of decodeAguiFrame(frame)) {
          for (const sessionEvent of sessionEventsFromAguiEvent(
            aguiEvent,
            sessionId,
            (seq += 1),
          )) {
            handleSessionRuntimeEvent(sessionEvent, makeHandlerDeps());
          }
        }
      })
      .then((dispose) => {
        if (disposed) dispose();
        else unlisten = dispose;
      });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [sessionId, runtime, makeHandlerDeps]);

  useSubscribe("profiles_changed", refreshActiveProfile);
  useSubscribe("agent_settings_changed", refreshActiveProfile);

  useEffect(() => {
    let cancelled = false;
    runtime.sessions.list()
      .then((res) => {
        if (cancelled) return;
        const cur = initialWritableSession(
          res.sessions,
          readRememberedActiveSessionId(),
        );
        if (!cur) return;

        sessionIdRef.current = cur.id;
        setSessionId(cur.id);
        setActiveSessionMeta(cur);
        rememberActiveSessionId(cur.id);
        setInFlight(Boolean(cur.is_running));
        acceptActiveTurnEventsRef.current = Boolean(cur.is_running);
        taskIdRef.current = cur.active_task_id ?? null;
        updateToolCalls([]);
        setChatHydrationStatus("pact");
        void (async () => {
          await refreshChatFromPactStream(cur.id, "boot").catch(() => false);
          if (cancelled || sessionIdRef.current !== cur.id) return;
        })();

        void loadMountedSession(cur.id, navigationEpochRef.current)
          .then((init: InitResult) => {
            if (cancelled || sessionIdRef.current !== cur.id) return;
            if (deps.inFlightRef.current && acceptActiveTurnEventsRef.current) {
              return;
            }
            applyMountedInit(init, {
              reconcile: false,
              toolCalls: false,
              runningState: true,
            });
          })
          .catch((error: unknown) => {
            if (!cancelled && sessionIdRef.current === cur.id) {
              console.error("background boot load_session failed", error);
              setChatHydrationStatus("idle");
            }
          });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [
    acceptActiveTurnEventsRef,
    applyMountedInit,
    deps.inFlightRef,
    loadMountedSession,
    navigationEpochRef,
    runtime,
    refreshChatFromPactStream,
    sessionIdRef,
    setActiveSessionMeta,
    setChatHydrationStatus,
    setInFlight,
    setSessionId,
    taskIdRef,
    updateToolCalls,
  ]);
}


function recordAuxLaneEvent(
  event: SessionEvent,
  activeSessionId: string | null,
  setAuxLaneState: (next: Record<string, AuxLaneState> | ((previous: Record<string, AuxLaneState>) => Record<string, AuxLaneState>)) => void,
): AuxLaneEntry | null {
  if (event.session_id !== activeSessionId) return null;
  const entry = auxLaneEntryFromSessionEvent(event);
  if (!entry) return null;
  setAuxLaneState((previous) => mergeAuxLaneEntry(previous, entry));
  return entry;
}

function normalizeSendMode(value: unknown) {
  return value === "stream" || value === "astream" ? "stream" : "call";
}

function showAuxiliaryDebugSurfaces() {
  return (
    typeof window !== "undefined" &&
    window.localStorage.getItem("egregore.showAuxiliaryDebugSurfaces") === "true"
  );
}
