import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useLensRuntimeOptional } from "@/runtime";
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
            ...(sessionId ? { operatorSession: { kind: "native", sessionId } as const } : {}),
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
  const initialHydration = chatRowsToState(viewport.rows);
  const [messages, setMessages] = useState<ChatMessage[]>(
    () => initialHydration.messages,
  );
  const [toolCalls, setToolCalls] = useState<ToolCallChip[]>(
    () => initialHydration.toolCalls,
  );
  const [inFlight, setInFlight] = useState(() => initialRunning);
  const inFlightRef = useRef(initialRunning);
  const setInFlightState = useCallback((next: boolean) => {
    inFlightRef.current = next;
    setInFlight(next);
  }, []);
  const [activeSessionMeta, setActiveSessionMeta] = useState<SessionMeta | null>(
    null,
  );
  const [bootError, setBootError] = useState<string | null>(null);
  const activeSessionIdRef = useRef<string | null>(sessionId);
  activeSessionIdRef.current = sessionId;
  const activeAgentIdRef = useRef<string | null>(agentId);
  activeAgentIdRef.current = agentId;
  const visitEpochRef = useRef(0);
  const liveEpochRef = useRef(0);
  const rosterSeqRef = useRef(0);
  const latestPublishedRosterSeqRef = useRef(0);
  const lastPublishedRunningRosterSeqRef = useRef(0);
  const hasAuthoritativeRunningRef = useRef(false);
  const allControlRequests = useControlRequests();

  const refresh = useCallback(async () => {
    if (!sessionId || !runtime) return null;
    if (hydrateFromPact && viewportStore && viewportIdentity) {
      try {
        const loaded = await viewportStore.refresh(viewportIdentity);
        const hydrated = chatRowsToState(loaded.snapshot.rows);
        setMessages(hydrated.messages);
        setToolCalls(hydrated.toolCalls);
        setBootError(null);
        return null;
      } catch (error) {
        setBootError(error instanceof Error ? error.message : String(error));
        return null;
      }
    }
    if (agentId) {
      if (!hydrateFromPact) {
        setBootError(null);
        return null;
      }
    }
    try {
      const next = await loadSessionEventChatMessages(sessionId, runtime);
      setMessages(next);
      setBootError(null);
      return null;
    } catch (error) {
      setBootError(error instanceof Error ? error.message : String(error));
      return null;
    }
  }, [agentId, hydrateFromPact, runtime, sessionId, viewportIdentity, viewportStore]);

  const loadBefore = useCallback(async () => {
    if (!viewportStore || !viewportIdentity) return;
    try {
      const loaded = await viewportStore.loadBefore(viewportIdentity);
      const hydrated = chatRowsToState(loaded.snapshot.rows);
      setMessages(hydrated.messages);
      setToolCalls(hydrated.toolCalls);
      setBootError(null);
    } catch (error) {
      setBootError(error instanceof Error ? error.message : String(error));
    }
  }, [viewportIdentity, viewportStore]);

  useEffect(() => {
    visitEpochRef.current += 1;
    liveEpochRef.current += 1;
    latestPublishedRosterSeqRef.current = rosterSeqRef.current;
    lastPublishedRunningRosterSeqRef.current = 0;
    hasAuthoritativeRunningRef.current = false;
    setActiveSessionMeta(null);
    setInFlightState(initialRunningRef.current);
    return () => {
      visitEpochRef.current += 1;
    };
  }, [agentId, sessionId, setInFlightState]);

  useEffect(() => {
    if (hasAuthoritativeRunningRef.current) return;
    setInFlightState(initialRunning);
  }, [initialRunning, setInFlightState]);

  useEffect(() => {
    const cached = readViewport();
    const hydrated = chatRowsToState(cached.rows);
    setMessages(hydrated.messages);
    setToolCalls(hydrated.toolCalls);
    setBootError(null);
    void refresh();
  }, [readViewport, refresh]);

  useEffect(() => {
    if (!sessionId || agentId || !runtime) return;
    let disposed = false;
    let unsubscribe: (() => void) | null = null;
    const capturedVisitEpoch = visitEpochRef.current;

    const syncFromSessionList = () => {
      const listSessions = runtime.sessions?.list;
      if (typeof listSessions !== "function") return;
      const requestSeq = ++rosterSeqRef.current;
      const capturedLiveEpoch = liveEpochRef.current;
      void Promise.resolve(listSessions({ fallback: false }))
        .then((result) => {
          if (
            disposed ||
            visitEpochRef.current !== capturedVisitEpoch ||
            activeSessionIdRef.current !== sessionId ||
            activeAgentIdRef.current !== agentId
          ) {
            return;
          }
          if (requestSeq <= latestPublishedRosterSeqRef.current) {
            return;
          }
          const matched =
            result?.sessions?.find((session) => session.id === sessionId) ??
            null;
          if (!matched) return;
          latestPublishedRosterSeqRef.current = requestSeq;
          setActiveSessionMeta(matched);
          if (
            liveEpochRef.current === capturedLiveEpoch &&
            typeof matched.is_running === "boolean"
          ) {
            hasAuthoritativeRunningRef.current = true;
            setInFlightState(matched.is_running);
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
        visitEpochRef.current !== capturedVisitEpoch ||
        activeSessionIdRef.current !== sessionId ||
        activeAgentIdRef.current !== agentId
      ) {
        return;
      }
      const eventSessionId =
        typeof payload?.id === "string" && payload.id ? payload.id : null;
      if (eventSessionId && eventSessionId !== sessionId) return;
      if (eventSessionId === sessionId && typeof payload?.running === "boolean") {
        liveEpochRef.current += 1;
        hasAuthoritativeRunningRef.current = true;
        setInFlightState(payload.running);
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

    const subscribe = runtime.events?.subscribe;
    if (typeof subscribe === "function") {
      void Promise.resolve(
        subscribe<SessionRefreshPayload>("sessions_changed", (payload) => {
          handleSessionRefresh(payload);
        }),
      )
        .then((dispose) => {
          if (disposed) dispose();
          else unsubscribe = dispose;
        })
        .catch(() => {});
    }

    return () => {
      disposed = true;
      window.removeEventListener(
        LENS_SESSIONS_REFRESH_EVENT,
        onWindowSessionsRefresh,
      );
      unsubscribe?.();
    };
  }, [agentId, runtime, sessionId, setInFlightState]);

  useEffect(() => {
    if (!sessionId) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    const capturedVisitEpoch = visitEpochRef.current;
    const baseSink = buildAguiRowSink({
      sessionId,
      upsertLiveResponseSegment: (input) => {
        setMessages((prev) => {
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
      updateToolCalls: (updater) => setToolCalls((prev) => updater(prev)),
      addComponent: addAguiComponent,
      refreshFromPact: async () => {
        if (agentId && !hydrateFromPact) return false;
        await refresh();
        return true;
      },
      clearStreaming: () => {
        setMessages((prev) => withoutLiveResponseSegments(prev));
      },
      stripLiveRows: () => {
        setMessages((prev) => withoutLiveResponseSegments(prev));
      },
      markLiveRowsErrored: () => false,
      appendRunErrorMessage: (message, runId) => {
        setMessages((prev) => [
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
        if (disposed || visitEpochRef.current !== capturedVisitEpoch) return;
        liveEpochRef.current += 1;
        hasAuthoritativeRunningRef.current = true;
        setInFlightState(false);
      },
    });
    const sink = {
      ...baseSink,
      onRunStart(runId: string) {
        if (disposed || visitEpochRef.current !== capturedVisitEpoch) return;
        liveEpochRef.current += 1;
        hasAuthoritativeRunningRef.current = true;
        setInFlightState(true);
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
  }, [agentId, hydrateFromPact, refresh, sessionId, setInFlightState]);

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
      const originRosterSeq = rosterSeqRef.current;
      const wasAlreadyRunning = inFlightRef.current;
      let originSubmitEpoch: number | null = null;
      if (!wasAlreadyRunning) {
        originSubmitEpoch = ++liveEpochRef.current;
        hasAuthoritativeRunningRef.current = true;
        setInFlightState(true);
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
          liveEpochRef.current === originSubmitEpoch &&
          lastPublishedRunningRosterSeqRef.current <= originRosterSeq
        ) {
          liveEpochRef.current += 1;
          setInFlightState(false);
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
            kinds: ["image"],
          },
        },
      }),
    [
      activeSessionMeta,
      bootError,
      exactSessionControlRequests,
      inFlight,
      agentId,
      messages,
      toolCalls,
      loadBefore,
      options.binding,
      options.paneId,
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
