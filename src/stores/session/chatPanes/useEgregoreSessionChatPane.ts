import { useCallback, useEffect, useMemo, useState } from "react";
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
import { addAguiComponent } from "@/stores/session/sessions/runtime/aguiComponentStore";
import { RUNTIME_AGENT_TURN_REFRESH_EVENT } from "@/stores/session/sessions/runtime/turnStatusEvents";
import { chatRowsToState } from "@/stores/session/sessions/displayShape/chatRowCache";
import { loadPactStreamChatRows } from "@/stores/session/sessions/displayShape/pactStreamRows";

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
  const transcriptDurability = transcriptDurabilityFromBinding(options.binding);
  const hydrateAgentFromPact = Boolean(agentId && transcriptDurability === "durable");
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [toolCalls, setToolCalls] = useState<ToolCallChip[]>([]);
  const [inFlight, setInFlight] = useState(false);
  const [bootError, setBootError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (!sessionId || !runtime) return null;
    if (agentId) {
      if (!hydrateAgentFromPact) {
        setBootError(null);
        return null;
      }
      try {
        const { rows } = await loadPactStreamChatRows(
          sessionId,
          runtime,
          "activity_surface",
          agentId,
        );
        const hydrated = chatRowsToState(rows);
        setMessages(hydrated.messages);
        setToolCalls(hydrated.toolCalls);
        setBootError(null);
        return null;
      } catch (error) {
        setBootError(error instanceof Error ? error.message : String(error));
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
  }, [agentId, hydrateAgentFromPact, runtime, sessionId]);

  useEffect(() => {
    setMessages([]);
    setToolCalls([]);
    setBootError(null);
    setInFlight(false);
    void refresh();
  }, [refresh]);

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
        if (agentId && !hydrateAgentFromPact) return false;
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
  }, [agentId, hydrateAgentFromPact, refresh, sessionId]);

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
            hydrationStatus: "idle",
            projectionMode: "current_surface",
            viewport: null,
            messages,
            rows: messages.map((message) => ({
              ...message,
              kind: "message" as const,
            })),
            toolCalls,
            snapshot: null,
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
      options.binding,
      options.paneId,
      refresh,
      runtime,
      sessionId,
      stop,
      submit,
    ],
  );
}
