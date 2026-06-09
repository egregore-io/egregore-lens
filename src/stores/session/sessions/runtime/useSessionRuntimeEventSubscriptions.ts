import { useEffect } from "react";
import type { LensRuntimeContract } from "@/runtime";
import type { InitResult, SessionMeta } from "@/runtime/types/sessions";
import type { ProfileMeta } from "@/runtime/types/profiles";
import type { SessionEvent } from "@/lib/sessionEvents";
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
  runtimeTokenEventKey,
} from "./session";
import { initialWritableSession } from "./lifecycle";
import {
  persistSnapshotCache,
  snapshotWithInternalNotesToolProjection,
} from "./scaffolds";
import {
  finalizeRunningToolCalls,
  forgetToolCallAnchor,
  mergeToolEvent,
  normalizeProjectedToolCall,
  resolveToolEventAnchor,
  upsertProjectedToolCall,
} from "./tools";
import { traceToolEvent, traceWorkspace } from "./trace";
import {
  handleSessionRuntimeEvent,
  isInternalThoughtChannel,
  isOpaqueReasoningVisibility,
  isProviderReasoningChannel,
  normalizeLiveChannel,
  withoutLiveResponseSegments,
} from "./stream";

type Deps = Record<string, any>;

export function useSessionRuntimeEventSubscriptions(deps: Deps) {
  const {
    acceptActiveTurnEventsRef,
    activeProfileRef,
    activeTurnOutputStartedRef,
    advanceLiveResponseSegmentAfterTool,
    apiModeRef,
    appendStreamingDelta,
    appendStreamingReasoningDelta,
    appendStreamingThoughtDelta,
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
    sessionDeltaEchoesRef,
    sessionEventDeltasActiveRef,
    sessionId,
    sessionIdRef,
    setActiveProfile,
    setActiveSessionMeta,
    setApiMode,
    setAuxiliaryBubbles,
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
    let unlisten: (() => void) | undefined;
    runtime.events.onSnapshot((snap, meta) => {
      const eventSessionId = meta?.session_id ?? sessionIdRef.current;
      if (eventSessionId && eventSessionId !== sessionIdRef.current) {
        persistSnapshotCache(eventSessionId, snap);
        return;
      }
      if (!runtimeEventMatchesActiveSession(meta, sessionIdRef.current)) return;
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
      unlisten = dispose;
    });
    return () => unlisten?.();
  }, [
    acceptActiveTurnEventsRef,
    lastTurnActivityAtRef,
    runtime,
    sessionIdRef,
    setSnapshot,
  ]);

  useEffect(() => {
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
        deps.seenTokenEventKeysRef.current.clear();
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
        updateToolCalls((prev: any[]) => {
          return finalizeRunningToolCalls(prev, payload.task_id, "ok");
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
      unlisten = dispose;
    });
    return () => unlisten?.();
  }, [
    acceptActiveTurnEventsRef,
    activeTurnOutputStartedRef,
    clearStreaming,
    deps.seenTokenEventKeysRef,
    lastTurnActivityAtRef,
    messagesRef,
    optimisticUserMessagesRef,
    runtime,
    sessionIdRef,
    setActiveSessionMeta,
    setBootError,
    setInFlight,
    setReconciledMessages,
    setSnapshot,
    taskIdRef,
    toolCallAnchorsRef,
    updateToolCalls,
  ]);

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    runtime.events.onToken((delta, meta) => {
      if (!runtimeEventMatchesActiveSession(meta, sessionIdRef.current)) return;
      if (!acceptActiveTurnEventsRef.current) return;
      if (sessionEventDeltasActiveRef.current) return;
      activeTurnOutputStartedRef.current = true;
      const eventKey = runtimeTokenEventKey(meta);
      if (eventKey) {
        if (deps.seenTokenEventKeysRef.current.has(eventKey)) return;
        deps.seenTokenEventKeysRef.current.add(eventKey);
      }
      const channel = normalizeLiveChannel(meta?.channel);
      const echoChannel = channel === "content" ? null : channel;
      const echoedIndex = sessionDeltaEchoesRef.current.findIndex(
        (item: { delta: string; channel: string | null }) =>
          item.delta === delta && item.channel === echoChannel,
      );
      if (echoedIndex >= 0) {
        sessionDeltaEchoesRef.current.splice(echoedIndex, 1);
        return;
      }
      lastTurnActivityAtRef.current = Date.now();
      if (isProviderReasoningChannel(channel)) {
        if (isOpaqueReasoningVisibility((meta as Record<string, unknown> | undefined)?.visibility)) {
          markStreamingOpaqueReasoning();
        } else {
          appendStreamingReasoningDelta(delta);
        }
      } else if (isInternalThoughtChannel(channel)) {
        appendStreamingThoughtDelta(delta);
      } else {
        appendStreamingDelta(delta);
      }
    }).then((dispose) => {
      unlisten = dispose;
    });
    return () => unlisten?.();
  }, [
    acceptActiveTurnEventsRef,
    activeTurnOutputStartedRef,
    appendStreamingDelta,
    appendStreamingReasoningDelta,
    appendStreamingThoughtDelta,
    deps.seenTokenEventKeysRef,
    runtime,
    lastTurnActivityAtRef,
    markStreamingOpaqueReasoning,
    sessionDeltaEchoesRef,
    sessionEventDeltasActiveRef,
    sessionIdRef,
  ]);

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    runtime.events.onOverseerEvent((event) => {
      if (!runtimeEventMatchesActiveSession(event, sessionIdRef.current)) return;
      setOverseerStatus(overseerStatusFromEvent(event));
      if (!showAuxiliaryDebugSurfaces()) return;
      setAuxiliaryBubbles((prev: any[]) =>
        upsertAuxiliaryBubble(prev, auxiliaryBubbleFromOverseerEvent(event)),
      );
    }).then((dispose) => {
      unlisten = dispose;
    });
    return () => unlisten?.();
  }, [runtime, sessionIdRef, setAuxiliaryBubbles, setOverseerStatus]);

  useEffect(() => {
    setOverseerStatus(null);
    setAuxiliaryBubbles([]);
  }, [sessionId, setAuxiliaryBubbles, setOverseerStatus]);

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

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    runtime.events.onSessionEvent((event: SessionEvent) => {
      handleSessionRuntimeEvent(event, {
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
        seenTokenEventKeysRef: deps.seenTokenEventKeysRef,
        sessionDeltaEchoesRef,
        sessionEventDeltasActiveRef,
        sessionIdRef,
        setInFlight,
        setReconciledMessages,
        staleTurnNotRunningCountRef,
        taskIdRef,
        toolCallAnchorsRef,
        updateToolCalls,
        upsertLiveResponseSegment,
      });
    }).then((dispose) => {
      unlisten = dispose;
    });
    return () => unlisten?.();
  }, [
    acceptActiveTurnEventsRef,
    activeTurnOutputStartedRef,
    clearStreaming,
    deps.seenTokenEventKeysRef,
    hiddenToolStartsRef,
    runtime,
    lastTurnActivityAtRef,
    liveResponseSegmentEpochRef,
    liveResponseSegmentHasTextRef,
    liveResponseSegmentRef,
    markStreamingOpaqueReasoning,
    messagesRef,
    optimisticUserMessagesRef,
    recordBackgroundSessionEvent,
    sessionDeltaEchoesRef,
    sessionEventDeltasActiveRef,
    sessionIdRef,
    setInFlight,
    setReconciledMessages,
    staleTurnNotRunningCountRef,
    taskIdRef,
    toolCallAnchorsRef,
    updateToolCalls,
    upsertLiveResponseSegment,
  ]);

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
        sessionEventDeltasActiveRef.current = Boolean(cur.is_running);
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
    sessionEventDeltasActiveRef,
    sessionIdRef,
    setActiveSessionMeta,
    setChatHydrationStatus,
    setInFlight,
    setSessionId,
    taskIdRef,
    updateToolCalls,
  ]);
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
