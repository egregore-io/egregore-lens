import { useEffect, useRef } from "react";
import type { LensRuntimeContract } from "@/runtime";
import type { ProfileMeta } from "@/runtime/types/profiles";
import type { SessionEvent } from "@/lib/sessionEvents";
import type { AuxLaneState } from "./types";
import { useSubscribe } from "@/lib/useSubscribe";
import {
  auxiliaryBubbleFromOverseerEvent,
  overseerStatusFromEvent,
  upsertAuxiliaryBubble,
} from "./overseer";
import {
  ensureActiveProfileMeta,
  ensureProvider,
  runtimeEventMatchesActiveSession,
} from "./session";
import {
  persistSnapshotCache,
  snapshotWithInternalNotesToolProjection,
} from "./scaffolds";
import {
  enrichShellToolCallsFromSnapshot,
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
  type AuxLaneEntry,
} from "./stream";
import { clearActiveTurnState, type ActiveTurnStateDeps } from "./lifecycle/turnState";
import { buildAguiRowSink } from "./aguiRowSink";
import { addAguiComponent } from "./aguiComponentStore";
import {
  applyTurnStatusEvent,
  RUNTIME_TURN_REFRESH_EVENT,
  shouldRefreshFromRuntimeTurnFact,
} from "./turnStatusEvents";
import { setTurnStalled } from "./turnStallStore";
import { subscribeAguiChannelReader } from "./aguiChannelReader";
import { logInteraction } from "@/lib/interactionLog";
import { logData } from "@/lib/dataLog";

type Deps = Record<string, any>;

type RuntimeTurnKind =
  | "session.turn.queued"
  | "session.turn.started"
  | "session.turn.completed"
  | "session.turn.errored"
  | "session.turn.cancelled";

function isRuntimeTurnKind(value: string): value is RuntimeTurnKind {
  return (
    value === "session.turn.queued" ||
    value === "session.turn.started" ||
    value === "session.turn.completed" ||
    value === "session.turn.errored" ||
    value === "session.turn.cancelled"
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function useSessionRuntimeEventSubscriptions(deps: Deps) {
  const {
    acceptActiveTurnEventsRef,
    activeSessionMetaRef,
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
    markStreamingOpaqueReasoning,
    markLiveRowsErrored,
    appendRunErrorMessage,
    messagesRef,
    mountedRef,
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
    setInFlight,
    setOverseerStatus,
    setProfiles,
    setReady,
    setReconciledMessages,
    setSnapshot,
    stripLiveResponseRows,
    staleTurnNotRunningCountRef,
    taskIdRef,
    toolCallAnchorsRef,
    updateToolCalls,
    updateToolCallsForSession,
    upsertLiveResponseSegment,
  } = deps;
  const runtime = depsRuntime as LensRuntimeContract;

  // --- Native AG-UI reader (live transcript + completion) --------------------
  // Egregore streams the turn as AG-UI events on the per-session `agui:<id>` channel:
  // text/reasoning deltas, tool calls, and RUN_STARTED/FINISHED/ERROR. The reader streams
  // live segments during the turn and, on a terminal run, unsticks the composer and commits
  // the real turn from PACT. Channel == session, so no task-id guard is needed (the backend
  // refuses a second turn while one runs).
  useEffect(() => {
    if (!sessionId) return;
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    const lifecycleDeps: ActiveTurnStateDeps = {
      acceptActiveTurnEventsRef,
      lastTurnActivityAtRef,
      staleTurnNotRunningCountRef,
      taskIdRef,
      clearStreaming,
      setInFlight,
      updateToolCalls,
      toolCallAnchorsRef,
    };
    const sink = buildAguiRowSink({
      sessionId,
      upsertLiveResponseSegment,
      liveResponseSegmentRef,
      updateToolCalls: (updater) => updateToolCallsForSession(sessionId, updater),
      addComponent: addAguiComponent,
      refreshFromPact: (source) => refreshChatFromPactStream(sessionId, source),
      refreshSessionMeta: async (source) => {
        try {
          const res = await runtime.sessions.list({ fallback: false });
          if (cancelled) return;
          if (sessionIdRef.current !== sessionId) return;
          const current =
            res.sessions.find((session) => session.id === sessionId) ?? null;
          if (!current) return;
          setActiveSessionMeta(current);
          traceWorkspace("session-meta:refresh-after-agui-terminal", {
            sessionId,
            source,
            totalTokens: current.total_tokens ?? null,
            inputTokens: current.total_input_tokens ?? null,
            outputTokens: current.total_output_tokens ?? null,
          });
        } catch (error) {
          traceWorkspace("session-meta:refresh-after-agui-terminal:error", {
            sessionId,
            source,
            error: String(error),
          });
        }
      },
      clearStreaming,
      stripLiveRows: stripLiveResponseRows,
      markLiveRowsErrored,
      appendRunErrorMessage,
      finalizeTurn: (terminal) => {
        logInteraction("chat", "agui:run-terminal", { sessionId, terminal });
        setTurnStalled(sessionId, false); // a finished turn is no longer stalled
        // Unstick the composer now; keep live rows until the PACT commit lands.
        clearActiveTurnState(lifecycleDeps, {
          sessionId,
          finalStatus: null,
          clearStreaming: false,
        });
      },
    });
    void subscribeAguiChannelReader({
      sessionId,
      sink,
      onPayload: (payload) => {
      if (cancelled) return false;
      // RECV boundary: log the raw frame as it lands (timestamp + full payload),
      // correlated by session, before it's decoded/applied — the ground truth of
      // "what arrived and when" for diagnosing data loss / out-of-order hydration.
      logData("agui", "recv", payload, { corr: sessionId });
      },
      onEvent: (event) => {
        if (cancelled) return false;
        // …and each decoded event on a type-tagged channel, so the console
        // stream reads as the turn unfolds (TEXT_MESSAGE_CONTENT deltas,
        // TOOL_CALL_*, RUN_*) and a single type is greppable end-to-end.
        const eventType =
          typeof (event as { type?: unknown }).type === "string"
            ? (event as { type: string }).type
            : "UNKNOWN";
        logData(`agui:${eventType}`, "recv", event, { corr: sessionId });
        // Capture the backend's RUN_ERROR reason. Egregore puts it in the event
        // (AG-UI `RUN_ERROR {message}`) but logs nothing server-side, and the reader
        // otherwise drops it — so a turn that "just stops" leaves no trace of why.
        if ((event as { type?: string }).type === "RUN_ERROR") {
          logInteraction("chat", "agui:run-error", {
            sessionId,
            message: (event as { message?: unknown }).message ?? null,
          });
        }
        applyTurnStatusEvent(event, sessionId); // stall pill + toast (turn telemetry)
      },
    }).then((dispose) => {
      if (cancelled) dispose();
      else unlisten = dispose;
    });
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [
    sessionId,
    runtime,
    upsertLiveResponseSegment,
    liveResponseSegmentRef,
    refreshChatFromPactStream,
    setActiveSessionMeta,
    acceptActiveTurnEventsRef,
    lastTurnActivityAtRef,
    staleTurnNotRunningCountRef,
    taskIdRef,
    clearStreaming,
    stripLiveResponseRows,
    markLiveRowsErrored,
    appendRunErrorMessage,
    setInFlight,
    updateToolCalls,
    updateToolCallsForSession,
    toolCallAnchorsRef,
  ]);

  useEffect(() => {
    if (!sessionId) return;
    const onRuntimeTurnRefresh = (event: Event) => {
      const detail = (event as CustomEvent).detail as
        | { sessionId?: unknown; kind?: unknown; payload?: unknown }
        | undefined;
      const eventSessionId =
        typeof detail?.sessionId === "string" && detail.sessionId
          ? detail.sessionId
          : null;
      if (!eventSessionId || eventSessionId !== sessionIdRef.current) return;
      if (
        typeof detail?.kind === "string" &&
        isRuntimeTurnKind(detail.kind) &&
        isRecord(detail.payload) &&
        !shouldRefreshFromRuntimeTurnFact(
          { kind: detail.kind, payload: detail.payload },
          activeSessionMetaRef.current?.agent_id ?? null,
        )
      ) {
        return;
      }
      const source =
        typeof detail?.kind === "string" ? detail.kind : "runtime-turn-terminal";
      refreshChatFromPactStream(eventSessionId, source);
    };
    window.addEventListener(RUNTIME_TURN_REFRESH_EVENT, onRuntimeTurnRefresh);
    return () => {
      window.removeEventListener(RUNTIME_TURN_REFRESH_EVENT, onRuntimeTurnRefresh);
    };
  }, [refreshChatFromPactStream, sessionId, sessionIdRef]);

  // The boot profile resolution is a one-shot. `applyMountedInit`'s identity churns
  // during boot (its dep `applySnapshotToolCalls` is recreated as tool-call state
  // settles); if it were in this effect's deps, each churn re-runs the effect and the
  // cleanup `cancelled` guard kills the in-flight getActive()/ensureProvider() BEFORE
  // setActiveProfile — so on a slow/churny boot `activeProfile` is never set and the
  // chip shows "◆ —" (FE-PROF-STATUS-1). Read it through a latest-ref instead, keeping
  // this effect's deps stable so it runs once and completes.
  const applyMountedInitRef = useRef(applyMountedInit);
  applyMountedInitRef.current = applyMountedInit;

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
          applyMountedInitRef.current(init, {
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
    // NOTE: `applyMountedInit` is deliberately NOT a dep — it's read via
    // applyMountedInitRef so boot-time identity churn can't re-run + cancel this
    // one-shot resolution (FE-PROF-STATUS-1). All deps below are stable.
    activeProfileRef,
    apiModeRef,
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

  // NOTE: the legacy `onTurnComplete` listener (Tauri `turn_complete` event keyed by task_id)
  // was removed — egregore no longer emits it. Turn completion + the final commit now ride the
  // AG-UI reader above (RUN_FINISHED/ERROR → clearActiveTurnState + refreshChatFromPactStream).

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
    sessionIdRef,
    setInFlight,
    setReconciledMessages,
    setAuxLaneState,
    staleTurnNotRunningCountRef,
    taskIdRef,
    toolCallAnchorsRef,
    updateToolCalls,
    upsertLiveResponseSegment,
  ]);

  useSubscribe("profiles_changed", refreshActiveProfile);
  useSubscribe("agent_settings_changed", refreshActiveProfile);

  // Boot opens a NEW CHAT — a draft with NO session id (the draft pattern). We do
  // NOT restore a previous / `is_current` / `sessions[0]` session on boot: that
  // auto-selected an old (usually empty) session, made boot indistinguishable from a
  // fresh chat, and accreted empty sessions. The full session list lives in the rail;
  // a session is minted on the FIRST send. The boot profile effect above seeds the
  // draft's profile, so the chip still shows the active model. A session that was
  // running at quit is not auto-opened — it stays reachable via the rail.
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
