import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useLensRuntimeOptional } from "@/runtime";
import { useNativeSessionShellFolder } from "@/ui/terminal/useNativeSessionShellFolder";
import { LENS_PROJECTS_REFRESH_EVENT } from "@/lib/protocol";
import type { ChatInput, SessionMeta } from "@/ports";
import type { ChatMessage, ToolCallChip } from "@/lib/types";
import {
  buildChatContract,
  createUnavailableChatAddOns,
  type ChatContract,
  type ControlRequestContract,
} from "@/ui/workbench/contracts";
import type { ChatPaneBinding } from "@/ui/workbench/protocol";
import {
  respondToControlRequest,
  useControlRequests,
} from "@/stores/controlRequests/controlRequests";
import { buildSessionSettledNotice } from "@/ui/features/chat/controlRequestFormat";
import {
  buildLiveResponseSegmentMessage,
  loadSessionEventChatMessages,
  withoutLiveResponseSegments,
} from "@/stores/session/sessions/runtime/stream";
import { subscribeAguiChannelReader } from "@/stores/session/sessions/runtime/aguiChannelReader";
import { buildAguiRowSink } from "@/stores/session/sessions/runtime/aguiRowSink";
import {
  addAguiComponent,
  pinAguiSession,
} from "@/stores/session/sessions/runtime/aguiComponentStore";
import { useNativeSessionOwnership } from "./nativeSessionOwnership";
import { RUNTIME_AGENT_TURN_REFRESH_EVENT } from "@/stores/session/sessions/runtime/turnStatusEvents";
import { chatRowsToState } from "@/stores/session/sessions/displayShape/chatRowCache";
import {
  EMPTY_PACT_VIEWPORT_SNAPSHOT,
  pactViewportStoreFor,
  type PactViewportIdentity,
} from "@/stores/session/sessions/displayShape/pactViewportStore";

export function sessionIdFromEgregoreBinding(
  binding: ChatPaneBinding | null | undefined,
): string | null {
  if (!binding || binding.resolverId !== "egregore.session") return null;
  const value = binding.target.sessionId;
  return typeof value === "string" && value ? value : null;
}

export function agentIdFromEgregoreBinding(
  binding: ChatPaneBinding | null | undefined,
): string | null {
  if (!binding || binding.resolverId !== "egregore.session") return null;
  const value = binding.target.agentId;
  return typeof value === "string" && value ? value : null;
}

function transcriptDurabilityFromBinding(
  binding: ChatPaneBinding | null | undefined,
): "durable" | "ephemeral" {
  const value = binding?.metadata?.transcriptDurability;
  return value === "durable" ? "durable" : "ephemeral";
}

type SessionRefreshPayload = {
  id?: string | null;
  running?: boolean;
  turn_changed?: boolean;
  task_id?: string | null;
  deleted?: boolean;
};

type SessionProjectPayload = {
  session_id?: string | null;
  session_project_set?: boolean;
};

type OperatorProjectWitness = Readonly<{
  runtime: ReturnType<typeof useLensRuntimeOptional>;
  visitEpoch: number;
  projectEpoch: number;
  projectId: string | null;
}>;

const LENS_SESSIONS_REFRESH_EVENT = "lens:sessions-refresh";

export function useEgregoreSessionChatPane(options: {
  binding: ChatPaneBinding | null | undefined;
  paneId: string;
  title: string;
  initialRunning?: boolean;
}): ChatContract {
  const runtime = useLensRuntimeOptional();
  const sessionId = sessionIdFromEgregoreBinding(options.binding);
  const agentId = agentIdFromEgregoreBinding(options.binding);
  useEffect(() => pinAguiSession(sessionId), [sessionId]);
  const transcriptDurability = transcriptDurabilityFromBinding(options.binding);
  const initialRunning = Boolean(sessionId && !agentId && options.initialRunning);
  const initialRunningRef = useRef(initialRunning);
  initialRunningRef.current = initialRunning;
  const hydrateFromPact = Boolean(
    sessionId && (!agentId || transcriptDurability === "durable"),
  );
  const viewportStore = useMemo(
    () => (runtime ? pactViewportStoreFor(runtime) : null),
    [runtime],
  );
  const viewportIdentity = useMemo<PactViewportIdentity | null>(
    () =>
      sessionId && hydrateFromPact
        ? {
            sessionId,
            agentId,
            mode: "activity_surface",
          }
        : null,
    [agentId, hydrateFromPact, sessionId],
  );
  const subscribeViewport = useCallback(
    (listener: () => void) => viewportStore?.subscribe(listener) ?? (() => {}),
    [viewportStore],
  );
  const readViewport = useCallback(
    () =>
      viewportStore && viewportIdentity
        ? viewportStore.getSnapshot(viewportIdentity)
        : EMPTY_PACT_VIEWPORT_SNAPSHOT,
    [viewportIdentity, viewportStore],
  );
  const viewport = useSyncExternalStore(
    subscribeViewport,
    readViewport,
    readViewport,
  );
  // T-969: the pane's visit, known at render. A new token whenever the pane
  // starts showing a session (A→B→A is three visits) or the runtime behind it
  // is replaced (same session id, new runtime), so nothing published for an
  // earlier visit can render under a later one, not even for one frame.
  const visitKey = `${sessionId ?? ""}\u0000${agentId ?? ""}`;
  const renderVisitRef = useRef({ key: visitKey, runtime, token: 0 });
  if (
    renderVisitRef.current.key !== visitKey ||
    renderVisitRef.current.runtime !== runtime
  ) {
    renderVisitRef.current = {
      key: visitKey,
      runtime,
      token: renderVisitRef.current.token + 1,
    };
  }
  const visitToken = renderVisitRef.current.token;
  // T-969: every piece of rendered transcript state is owned by a visit.
  // The pane renders what was written for THIS visit, or, until something
  // is, the current visit's own keyed source (the PACT viewport for this
  // session, agent and runtime) — never the previous visit's rows, tool
  // calls or error, not even on the first render after a switch.
  const viewportHydration = useMemo(() => chatRowsToState(viewport.rows), [viewport.rows]);
  type PaneTranscript = {
    visit: number;
    messages: ChatMessage[];
    toolCalls: ToolCallChip[];
    bootError: string | null;
  };
  const [paneTranscript, setPaneTranscript] = useState<PaneTranscript>(() => ({
    visit: visitToken,
    messages: viewportHydration.messages,
    toolCalls: viewportHydration.toolCalls,
    bootError: null,
  }));
  const ownTranscript = paneTranscript.visit === visitToken ? paneTranscript : null;
  const messages = ownTranscript ? ownTranscript.messages : viewportHydration.messages;
  const toolCalls = ownTranscript ? ownTranscript.toolCalls : viewportHydration.toolCalls;
  const bootError = ownTranscript ? ownTranscript.bootError : null;
  const viewportBaseRef = useRef({ visit: visitToken, hydration: viewportHydration });
  viewportBaseRef.current = { visit: visitToken, hydration: viewportHydration };
  /** Write the transcript of `visit` (the visit its caller captured when it
   *  began). Refused unless that visit is still the pane's. */
  const writeTranscript = useCallback(
    (
      visit: number,
      update: (prev: Omit<PaneTranscript, "visit">) => Partial<Omit<PaneTranscript, "visit">>,
    ) => {
      if (renderVisitRef.current.token !== visit) return;
      setPaneTranscript((prev) => {
        let base: PaneTranscript;
        if (prev.visit === visit) base = prev;
        else if (viewportBaseRef.current.visit === visit) {
          base = {
            visit,
            messages: viewportBaseRef.current.hydration.messages,
            toolCalls: viewportBaseRef.current.hydration.toolCalls,
            bootError: null,
          };
        } else return prev;
        return { ...base, ...update(base), visit };
      });
    },
    [],
  );
  const setMessagesFor = useCallback(
    (visit: number, next: ChatMessage[] | ((prev: ChatMessage[]) => ChatMessage[])) =>
      writeTranscript(visit, (prev) => ({
        messages: typeof next === "function" ? next(prev.messages) : next,
      })),
    [writeTranscript],
  );
  const setToolCallsFor = useCallback(
    (visit: number, next: ToolCallChip[] | ((prev: ToolCallChip[]) => ToolCallChip[])) =>
      writeTranscript(visit, (prev) => ({
        toolCalls: typeof next === "function" ? next(prev.toolCalls) : next,
      })),
    [writeTranscript],
  );
  const setBootErrorFor = useCallback(
    (visit: number, bootError: string | null) => writeTranscript(visit, () => ({ bootError })),
    [writeTranscript],
  );
  // Running state, owned by a visit the same way: until this visit writes
  // it, the pane shows this visit's own initial running hint.
  const [inFlightState, setInFlightTagged] = useState(() => ({
    visit: visitToken,
    value: initialRunning,
  }));
  const inFlight = inFlightState.visit === visitToken ? inFlightState.value : initialRunning;
  const inFlightRef = useRef(initialRunning);
  /** Set running state for `visit` (default: the visit current right now,
   *  for callers already fenced to it). Refused for a retired visit. */
  const setInFlightState = useCallback((next: boolean, visit?: number) => {
    const owner = visit ?? renderVisitRef.current.token;
    if (renderVisitRef.current.token !== owner) return;
    inFlightRef.current = next;
    setInFlightTagged({ visit: owner, value: next });
  }, []);
  const [rosterRead, setRosterRead] = useState<{
    visit: number;
    meta: SessionMeta;
    operatorProject: OperatorProjectWitness;
  } | null>(null);
  /** Publish a roster read under the visit that STARTED the read (captured by
   *  the caller when it began), never the visit current when it lands. */
  const publishRosterRead = useCallback(
    (read: { meta: SessionMeta; operatorProject: OperatorProjectWitness } | null, visit: number) => {
      setRosterRead(read ? { ...read, visit } : null);
    },
    [],
  );
  // T-969: the one current-session metadata view: meta only when it is this
  // session's AND was published during this visit (the visit carries the
  // runtime, so retargeting the pane or replacing the runtime never shows the
  // previous tenant's project, not even for one frame). Project, the context
  // ring and the lifecycle contract all read this, never the raw state.
  const exactRosterRead =
    rosterRead && rosterRead.visit === visitToken && rosterRead.meta.id === sessionId
      ? rosterRead
      : null;
  const exactSessionMeta = exactRosterRead?.meta ?? null;
  const { folder: localSessionFolder, retry: retryLocalSessionFolder } = useNativeSessionShellFolder(exactSessionMeta?.id);
  const operatorProject = exactRosterRead?.operatorProject;
  const activeSessionMeta = agentId ? null : exactSessionMeta;
  const activeSessionIdRef = useRef<string | null>(sessionId);
  activeSessionIdRef.current = sessionId;
  const activeAgentIdRef = useRef<string | null>(agentId);
  activeAgentIdRef.current = agentId;
  const activeRuntimeRef = useRef(runtime);
  activeRuntimeRef.current = runtime;
  const visitEpochRef = useRef(0);
  const liveEpochRef = useRef(0);
  const rosterSeqRef = useRef(0);
  const latestPublishedRosterSeqRef = useRef(0);
  const projectEpochRef = useRef(0);
  const operatorProjectRef = useRef<OperatorProjectWitness | null>(null);
  const lastPublishedRunningRosterSeqRef = useRef(0);
  const hasAuthoritativeRunningRef = useRef(false);
  const allControlRequests = useControlRequests();
  const ownsVisit = useCallback((epoch: number) =>
    epoch === visitEpochRef.current &&
    activeSessionIdRef.current === sessionId &&
    activeAgentIdRef.current === agentId &&
    activeRuntimeRef.current === runtime,
  [agentId, runtime, sessionId]);
  const operatorProjectIsCurrent = useMemo(() => operatorProject
    ? () => operatorProjectRef.current === operatorProject && ownsVisit(operatorProject.visitEpoch)
    : undefined, [operatorProject, ownsVisit]);

  // T-969: a transcript refresh belongs to the visit whose render created it
  // (its session, agent and runtime). Called late by an old listener, it
  // publishes nothing, rows or error, into a later visit.
  const refresh = useCallback(async () => {
    if (!sessionId || !runtime) return null;
    const refreshVisit = visitToken;
    const own = () => renderVisitRef.current.token === refreshVisit;
    if (!own()) return null;
    if (hydrateFromPact && viewportStore && viewportIdentity) {
      try {
        const loaded = await viewportStore.refresh(viewportIdentity);
        if (!own()) return null;
        const hydrated = chatRowsToState(loaded.snapshot.rows);
        writeTranscript(refreshVisit, () => ({
          messages: hydrated.messages,
          toolCalls: hydrated.toolCalls,
          bootError: null,
        }));
        return null;
      } catch (error) {
        if (own()) setBootErrorFor(refreshVisit, error instanceof Error ? error.message : String(error));
        return null;
      }
    }
    if (agentId) {
      if (!hydrateFromPact) {
        setBootErrorFor(refreshVisit, null);
        return null;
      }
    }
    try {
      const next = await loadSessionEventChatMessages(sessionId, runtime);
      if (!own()) return null;
      writeTranscript(refreshVisit, () => ({ messages: next, bootError: null }));
      return null;
    } catch (error) {
      if (own()) setBootErrorFor(refreshVisit, error instanceof Error ? error.message : String(error));
      return null;
    }
  }, [agentId, hydrateFromPact, runtime, sessionId, setBootErrorFor, viewportIdentity, viewportStore, visitToken, writeTranscript]);

  // T-969: an earlier-page read belongs to the visit whose render created it:
  // checked before it is requested and again before its rows or its error
  // are published. A reply for a visit the pane has left publishes nothing.
  const loadBefore = useCallback(async () => {
    if (!viewportStore || !viewportIdentity) return;
    const loadVisit = visitToken;
    const own = () => renderVisitRef.current.token === loadVisit;
    if (!own()) return;
    try {
      const loaded = await viewportStore.loadBefore(viewportIdentity);
      if (!own()) return;
      const hydrated = chatRowsToState(loaded.snapshot.rows);
      writeTranscript(loadVisit, () => ({
        messages: hydrated.messages,
        toolCalls: hydrated.toolCalls,
        bootError: null,
      }));
    } catch (error) {
      if (own()) setBootErrorFor(loadVisit, error instanceof Error ? error.message : String(error));
    }
  }, [setBootErrorFor, viewportIdentity, viewportStore, visitToken, writeTranscript]);

  useEffect(() => {
    visitEpochRef.current += 1;
    liveEpochRef.current += 1;
    latestPublishedRosterSeqRef.current = rosterSeqRef.current;
    lastPublishedRunningRosterSeqRef.current = 0;
    hasAuthoritativeRunningRef.current = false;
    operatorProjectRef.current = null;
    publishRosterRead(null, renderVisitRef.current.token);
    setInFlightState(initialRunningRef.current, renderVisitRef.current.token);
    return () => {
      visitEpochRef.current += 1;
    };
  }, [agentId, publishRosterRead, runtime, sessionId, setInFlightState]);

  useEffect(() => {
    if (hasAuthoritativeRunningRef.current) return;
    setInFlightState(initialRunning);
  }, [initialRunning, setInFlightState]);

  useEffect(() => {
    const effectVisit = renderVisitRef.current.token;
    const cached = readViewport();
    const hydrated = chatRowsToState(cached.rows);
    writeTranscript(effectVisit, () => ({
      messages: hydrated.messages,
      toolCalls: hydrated.toolCalls,
      bootError: null,
    }));
    void refresh();
  }, [readViewport, refresh, writeTranscript]);

  useEffect(() => {
    if (!sessionId || !runtime) return;
    let disposed = false;
    const subscriptions: (() => void)[] = [];
    const capturedVisitEpoch = visitEpochRef.current;
    // T-969: the render visit this subscription was made under (session,
    // agent AND runtime). An old runtime's callback still firing while the
    // new runtime takes over carries this token and is refused: it never
    // handles an event, starts a read, or settles one under the new visit.
    const subscriptionVisit = renderVisitRef.current.token;
    const ownsSubscriptionVisit = () => renderVisitRef.current.token === subscriptionVisit;

    const syncFromSessionList = () => {
      const listSessions = runtime.sessions?.list;
      if (typeof listSessions !== "function") return;
      if (!ownsSubscriptionVisit()) return;
      const requestSeq = ++rosterSeqRef.current;
      const capturedLiveEpoch = liveEpochRef.current;
      const projectEpoch = projectEpochRef.current;
      void Promise.resolve(listSessions({ fallback: false }))
        .then((result) => {
          if (
            disposed ||
            !ownsSubscriptionVisit() ||
            !ownsVisit(capturedVisitEpoch) ||
            projectEpoch !== projectEpochRef.current
          ) {
            return;
          }
          if (requestSeq <= latestPublishedRosterSeqRef.current) {
            return;
          }
          const matched =
            result?.sessions?.find((session) => session.id === sessionId) ??
            null;
          latestPublishedRosterSeqRef.current = requestSeq;
          if (matched) {
            const projectId = matched.project_id ?? null;
            const previous = operatorProjectRef.current;
            const operatorProject = previous && previous.runtime === runtime &&
              previous.visitEpoch === capturedVisitEpoch && previous.projectEpoch === projectEpoch &&
              previous.projectId === projectId
              ? previous
              : { runtime, visitEpoch: capturedVisitEpoch, projectEpoch, projectId };
            operatorProjectRef.current = operatorProject;
            publishRosterRead({ meta: matched, operatorProject }, subscriptionVisit);
          } else {
            operatorProjectRef.current = null;
            publishRosterRead(null, subscriptionVisit);
          }
          if (
            !agentId &&
            liveEpochRef.current === capturedLiveEpoch &&
            typeof matched?.is_running === "boolean"
          ) {
            hasAuthoritativeRunningRef.current = true;
            setInFlightState(matched.is_running, subscriptionVisit);
            if (matched.is_running) {
              lastPublishedRunningRosterSeqRef.current = requestSeq;
            }
          }
        })
        .catch(() => {});
    };

    const handleSessionRefresh = (
      payload: SessionRefreshPayload | null | undefined,
    ) => {
      if (
        disposed ||
        !ownsSubscriptionVisit() ||
        !ownsVisit(capturedVisitEpoch)
      ) {
        return;
      }
      const eventSessionId =
        typeof payload?.id === "string" && payload.id ? payload.id : null;
      if (eventSessionId && eventSessionId !== sessionId) return;
      if (!agentId && eventSessionId === sessionId && typeof payload?.running === "boolean") {
        liveEpochRef.current += 1;
        hasAuthoritativeRunningRef.current = true;
        setInFlightState(payload.running, subscriptionVisit);
      }
      syncFromSessionList();
    };

    syncFromSessionList();

    const onWindowSessionsRefresh = (event: Event) => {
      const detail = (
        event as CustomEvent<SessionRefreshPayload | null | undefined>
      ).detail;
      handleSessionRefresh(
        detail && typeof detail === "object" ? detail : undefined,
      );
    };
    window.addEventListener(
      LENS_SESSIONS_REFRESH_EVENT,
      onWindowSessionsRefresh,
    );

    // The app forwards the global AG-UI change as this window event. There
    // is no raw projects_changed transport channel to subscribe to.
    const onWindowProjectsRefresh = (event: Event) => {
      const payload = (event as CustomEvent<SessionProjectPayload | null | undefined>).detail;
      if (disposed || !ownsSubscriptionVisit() || !ownsVisit(capturedVisitEpoch) ||
          payload?.session_project_set !== true || payload.session_id !== sessionId) return;
      // A pre-event request can settle before this repaint or the new read.
      // Retire its generation and any already rendered Run proof now.
      projectEpochRef.current += 1;
      operatorProjectRef.current = null;
      publishRosterRead(null, subscriptionVisit);
      syncFromSessionList();
    };
    window.addEventListener(LENS_PROJECTS_REFRESH_EVENT, onWindowProjectsRefresh);

    const subscribe = runtime.events?.subscribe;
    if (typeof subscribe === "function") {
      const keepSubscription = (subscription: Promise<() => void>) => {
        void subscription.then((dispose) => {
          if (disposed) dispose();
          else subscriptions.push(dispose);
        }).catch(() => {});
      };
      keepSubscription(subscribe<SessionRefreshPayload>("sessions_changed", handleSessionRefresh));
    }

    return () => {
      disposed = true;
      window.removeEventListener(
        LENS_SESSIONS_REFRESH_EVENT,
        onWindowSessionsRefresh,
      );
      window.removeEventListener(LENS_PROJECTS_REFRESH_EVENT, onWindowProjectsRefresh);
      subscriptions.forEach((unsubscribe) => unsubscribe());
    };
  }, [agentId, ownsVisit, publishRosterRead, runtime, sessionId, setInFlightState]);

  useEffect(() => {
    if (!sessionId) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    const capturedVisitEpoch = visitEpochRef.current;
    // T-969: live rows belong to the render visit this reader was made under.
    const readerVisit = renderVisitRef.current.token;
    const live = () =>
      !disposed &&
      renderVisitRef.current.token === readerVisit &&
      visitEpochRef.current === capturedVisitEpoch;
    const baseSink = buildAguiRowSink({
      sessionId,
      upsertLiveResponseSegment: (input) => {
        if (!live()) return;
        setMessagesFor(readerVisit, (prev) => {
          const nextMessage = buildLiveResponseSegmentMessage(
            input,
            prev.find((message) => message.id === `response-segment:${input.displayRef}`),
          );
          const existingIndex = prev.findIndex(
            (message) => message.id === nextMessage.id,
          );
          if (existingIndex < 0) return [...prev, nextMessage];
          const next = [...prev];
          next[existingIndex] = nextMessage;
          return next;
        });
      },
      liveResponseSegmentRef: (baseDisplayRef) => baseDisplayRef,
      updateToolCalls: (updater) => {
        if (live()) setToolCallsFor(readerVisit, (prev) => updater(prev));
      },
      addComponent: addAguiComponent,
      refreshFromPact: async () => {
        if (!live()) return false;
        if (agentId && !hydrateFromPact) return false;
        await refresh();
        return true;
      },
      clearStreaming: () => {
        if (live()) setMessagesFor(readerVisit, (prev) => withoutLiveResponseSegments(prev));
      },
      stripLiveRows: () => {
        if (live()) setMessagesFor(readerVisit, (prev) => withoutLiveResponseSegments(prev));
      },
      markLiveRowsErrored: () => false,
      appendRunErrorMessage: (message, runId) => {
        if (!live()) return;
        setMessagesFor(readerVisit, (prev) => [
          ...prev,
          {
            id: `run-error:${runId ?? Date.now()}`,
            role: "assistant",
            content: message ?? "Turn failed before the assistant response committed.",
            timestamp: Date.now(),
            renderKind: "notification",
          },
        ]);
      },
      finalizeTurn() {
        if (!live()) return;
        liveEpochRef.current += 1;
        hasAuthoritativeRunningRef.current = true;
        setInFlightState(false, readerVisit);
      },
    });
    const sink = {
      ...baseSink,
      onRunStart(runId: string) {
        if (!live()) return;
        liveEpochRef.current += 1;
        hasAuthoritativeRunningRef.current = true;
        setInFlightState(true, readerVisit);
        baseSink.onRunStart(runId);
      },
    };
    void subscribeAguiChannelReader({
      sessionId,
      agentId,
      sink,
    }).then((dispose) => {
      if (disposed) dispose();
      else unlisten = dispose;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [agentId, hydrateFromPact, refresh, sessionId, setInFlightState, setMessagesFor, setToolCallsFor]);

  useEffect(() => {
    if (!sessionId || !agentId) return;
    const onRuntimeAgentRefresh = (event: Event) => {
      const detail = (event as CustomEvent).detail as
        | { sessionId?: unknown; agentId?: unknown }
        | undefined;
      if (detail?.sessionId !== sessionId || detail.agentId !== agentId) return;
      void refresh();
    };
    window.addEventListener(
      RUNTIME_AGENT_TURN_REFRESH_EVENT,
      onRuntimeAgentRefresh,
    );
    return () => {
      window.removeEventListener(
        RUNTIME_AGENT_TURN_REFRESH_EVENT,
        onRuntimeAgentRefresh,
      );
    };
  }, [agentId, refresh, sessionId]);

  const submit = useCallback(
    async (input: ChatInput) => {
      if (!sessionId || !runtime) return;
      const text = input.text.trim();
      const attachments = input.attachments ?? [];
      if (!text && attachments.length === 0) return;
      const originSessionId = sessionId;
      const originAgentId = agentId;
      const originVisitEpoch = visitEpochRef.current;
      // T-969: the render visit this send started in; its error path may
      // only undo running state in that same visit.
      const originVisit = renderVisitRef.current.token;
      const originRosterSeq = rosterSeqRef.current;
      const wasAlreadyRunning = inFlightRef.current;
      let originSubmitEpoch: number | null = null;
      if (!wasAlreadyRunning) {
        originSubmitEpoch = ++liveEpochRef.current;
        hasAuthoritativeRunningRef.current = true;
        setInFlightState(true, originVisit);
      }
      try {
        await runtime.chat.sendMessage(
          text,
          input.mode ?? "stream",
          originSessionId,
          undefined,
          undefined,
          attachments,
        );
      } catch (error) {
        if (
          !wasAlreadyRunning &&
          originSubmitEpoch !== null &&
          activeSessionIdRef.current === originSessionId &&
          activeAgentIdRef.current === originAgentId &&
          visitEpochRef.current === originVisitEpoch &&
          renderVisitRef.current.token === originVisit &&
          liveEpochRef.current === originSubmitEpoch &&
          lastPublishedRunningRosterSeqRef.current <= originRosterSeq
        ) {
          liveEpochRef.current += 1;
          setInFlightState(false, originVisit);
        }
        throw error;
      }
    },
    [agentId, runtime, sessionId, setInFlightState],
  );

  const stop = useCallback(async () => {
    if (!sessionId || !runtime) return;
    await runtime.chat.stopSend(sessionId);
  }, [runtime, sessionId]);

  const exactSessionControlRequests = useMemo(() => {
    if (!sessionId || agentId || !runtime) return null;
    const requests: ControlRequestContract[] = allControlRequests
      .filter((entry) => entry.sessionId === sessionId && !entry.resolution)
      .map((entry) => ({
        id: entry.requestId,
        key: entry.key,
        purpose: entry.purpose,
        targetId: entry.targetId,
        sessionId: entry.sessionId,
        audience: entry.audience,
        instructions: entry.instructions,
        allowedActions: entry.allowedActions,
        metadata: entry.metadata,
        placement: "dock" as const,
        resolution: entry.resolution,
        answering: entry.answering,
        respond: (action) => respondToControlRequest(runtime, entry, action),
      }));
    const settledNotice = buildSessionSettledNotice(
      allControlRequests,
      sessionId,
    );
    return {
      available: true as const,
      requests,
      settledNotice,
    };
  }, [agentId, allControlRequests, runtime, sessionId]);

  // T-969: this pane owns its bound session: its Brief and project actions
  // act on that session id only, fenced to this visit.
  const ownership = useNativeSessionOwnership({
    sessionId,
    projectId: activeSessionMeta?.project_id ?? null,
    projectKnown: activeSessionMeta !== null,
    visit: visitToken,
  });
  // T-969: the full composer's session controls, from THIS session only: its
  // context ring reports only what this session's meta proves (no window
  // size, so no remaining percent). Nothing is borrowed from the main chat's
  // telemetry. (A Lens session's shell stays on the pane's Shell button
  // until terminal tabs land, T-910 story 3; no stand-in door is shown.)
  const lastInputTokens = activeSessionMeta?.last_input_tokens;
  const boundTelemetry = useMemo(
    () => ({
      context: {
        state: "Not reported",
        note: "This session does not report its context window",
        ...(typeof lastInputTokens === "number" && lastInputTokens > 0
          ? { summary: `Last turn sent ${lastInputTokens.toLocaleString()} input tokens` }
          : {}),
      },
      usage: { state: "Not reported", windows: [] },
    }),
    [lastInputTokens],
  );

  return useMemo(
    () =>
      buildChatContract({
        core: {
          identity: {
            chatId: `egregore.session:${sessionId ?? options.paneId}`,
            scope: "secondary",
            sessionId,
            agentId,
            surfaceId: options.paneId,
            ...(sessionId ? {
              operatorSession: {
                kind: "native",
                sessionId,
                ...(operatorProjectIsCurrent ? { projectIsCurrent: operatorProjectIsCurrent } : {}),
                ...(localSessionFolder ? { localSessionFolder } : {}),
                ...(retryLocalSessionFolder ? { retryLocalSessionFolder } : {}),
              } as const,
              // Omit while the exact session is unread. A confirmed null
              // means use its own folder, not an unrelated active project.
              ...(exactSessionMeta ? { projectId: exactSessionMeta.project_id ?? null } : {}),
            } : {}),
            ...(options.binding !== undefined && options.binding !== null
              ? { chatBinding: options.binding }
              : {}),
          },
          transcript: {
            hydrationStatus: viewport.loadingInitial ? "pact" : "idle",
            projectionMode: "activity_surface",
            viewport: viewportIdentity
              ? {
                  beforeCursor: viewport.beforeCursor,
                  afterCursor: viewport.afterCursor,
                  pactRevision: viewport.pactRevision,
                }
              : null,
            messages,
            rows: messages.map((message) => ({
              ...message,
              kind: "message" as const,
            })),
            toolCalls,
            snapshot: null,
            ...(viewportIdentity
              ? {
                  pagination: {
                    hasBefore: viewport.hasBefore,
                    loadingBefore: viewport.loadingBefore,
                    loadBefore,
                  },
                }
              : {}),
          },
          composer: {
            mode: "stream",
            readonly: !sessionId || !runtime,
            disabledReason: !sessionId
              ? "unresolved chat binding"
              : !runtime
              ? "runtime unavailable"
              : null,
            submit,
            stop,
            ...ownership,
          },
          lifecycle: {
            status:
              bootError || (sessionId && !runtime)
                ? "error"
                : inFlight
                ? "running"
                : "ready",
            ready: Boolean(sessionId) && Boolean(runtime) && !bootError,
            inFlight,
            bootError:
              bootError ?? (sessionId && !runtime ? "Lens runtime unavailable" : null),
            activeSessionMeta,
            refresh,
          },
        },
        addOns: {
          ...createUnavailableChatAddOns(
            "secondary session pane has no singleton chat add-ons",
          ),
          ...(exactSessionControlRequests
            ? { controlRequests: exactSessionControlRequests }
            : {}),
          attachments: {
            available: true,
            kinds: ["image", "file"],
          },
          ...(sessionId ? { telemetry: boundTelemetry } : {}),
        },
      }),
    [
      activeSessionMeta,
      boundTelemetry,
      bootError,
      exactSessionMeta,
      exactSessionControlRequests,
      localSessionFolder,
      retryLocalSessionFolder,
      operatorProjectIsCurrent,
      inFlight,
      agentId,
      messages,
      toolCalls,
      loadBefore,
      options.binding,
      options.paneId,
      ownership,
      refresh,
      runtime,
      sessionId,
      stop,
      submit,
      viewport,
      viewportIdentity,
    ],
  );
}
