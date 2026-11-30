import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";
import { useLensRuntimeOptional } from "@/runtime";
import type { ChatInput } from "@/ports";
import type { ChatMessage, ToolCallChip } from "@/lib/types";
import {
  buildChatContract,
  createUnavailableChatAddOns,
  type ChatContract,
} from "@/ui/workbench/contracts";
import type { ChatPaneBinding } from "@/ui/workbench/protocol";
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

export function useEgregoreSessionChatPane(options: {
  binding: ChatPaneBinding | null | undefined;
  paneId: string;
  title: string;
}): ChatContract {
  const runtime = useLensRuntimeOptional();
  const sessionId = sessionIdFromEgregoreBinding(options.binding);
  const agentId = agentIdFromEgregoreBinding(options.binding);
  useEffect(() => pinAguiSession(sessionId), [sessionId]);
  const transcriptDurability = transcriptDurabilityFromBinding(options.binding);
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
  const initialHydration = chatRowsToState(viewport.rows);
  const [messages, setMessages] = useState<ChatMessage[]>(
    () => initialHydration.messages,
  );
  const [toolCalls, setToolCalls] = useState<ToolCallChip[]>(
    () => initialHydration.toolCalls,
  );
  const [inFlight, setInFlight] = useState(false);
  const [bootError, setBootError] = useState<string | null>(null);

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
    const cached = readViewport();
    const hydrated = chatRowsToState(cached.rows);
    setMessages(hydrated.messages);
    setToolCalls(hydrated.toolCalls);
    setBootError(null);
    setInFlight(false);
    void refresh();
  }, [readViewport, refresh]);

  useEffect(() => {
    if (!sessionId) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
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
        setInFlight(false);
      },
    });
    const sink = {
      ...baseSink,
      onRunStart(runId: string) {
        setInFlight(true);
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
  }, [agentId, hydrateFromPact, refresh, sessionId]);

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
      setInFlight(true);
      await runtime.chat.sendMessage(
        text,
        input.mode ?? "stream",
        sessionId,
        undefined,
        undefined,
        attachments,
      );
    },
    [runtime, sessionId],
  );

  const stop = useCallback(async () => {
    if (!sessionId || !runtime) return;
    await runtime.chat.stopSend(sessionId);
  }, [runtime, sessionId]);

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
            activeSessionMeta: null,
            refresh,
          },
        },
        addOns: {
          ...createUnavailableChatAddOns(
            "secondary session pane has no singleton chat add-ons",
          ),
          attachments: {
            available: true,
            kinds: ["image"],
          },
        },
      }),
    [
      bootError,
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
