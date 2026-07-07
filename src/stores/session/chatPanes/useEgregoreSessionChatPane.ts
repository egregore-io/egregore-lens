import { useCallback, useEffect, useMemo, useState } from "react";
import { applyAguiEvent, type RowSink } from "@/runtime/agui/aguiReader";
import { listenSessionAguiChannel } from "@/runtime/agui/channels";
import { decodeAguiFrame } from "@/runtime/agui/types";
import { useLensRuntimeOptional } from "@/runtime";
import type { ChatInput } from "@/ports";
import type { ChatMessage } from "@/lib/types";
import {
  buildChatContract,
  createUnavailableChatAddOns,
  type ChatContract,
} from "@/ui/workbench/contracts";
import type { ChatPaneBinding } from "@/ui/workbench/protocol";
import { loadSessionEventChatMessages } from "@/stores/session/sessions/runtime/stream";

export function sessionIdFromEgregoreBinding(
  binding: ChatPaneBinding | null | undefined,
): string | null {
  if (!binding || binding.resolverId !== "egregore.session") return null;
  const value = binding.target.sessionId;
  return typeof value === "string" && value ? value : null;
}

export function useEgregoreSessionChatPane(options: {
  binding: ChatPaneBinding | null | undefined;
  paneId: string;
  title: string;
}): ChatContract {
  const runtime = useLensRuntimeOptional();
  const sessionId = sessionIdFromEgregoreBinding(options.binding);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [inFlight, setInFlight] = useState(false);
  const [bootError, setBootError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (!sessionId || !runtime) return null;
    try {
      const next = await loadSessionEventChatMessages(sessionId, runtime);
      setMessages(next);
      setBootError(null);
      return null;
    } catch (error) {
      setBootError(error instanceof Error ? error.message : String(error));
      return null;
    }
  }, [runtime, sessionId]);

  useEffect(() => {
    setMessages([]);
    setBootError(null);
    setInFlight(false);
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (!sessionId) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    const sink: RowSink = {
      onRunStart() {
        setInFlight(true);
      },
      onRunFinish() {
        setInFlight(false);
        void refresh();
      },
      onTextStart() {},
      onTextDelta() {},
      onTextEnd() {},
      onToolStart() {},
      onToolArgs() {},
      onToolEnd() {},
      onToolResult() {},
      onComponent() {},
    };
    void listenSessionAguiChannel(sessionId, (payload) => {
      for (const event of decodeAguiFrame(payload)) {
        applyAguiEvent(event, sink);
      }
    }).then((dispose) => {
      if (disposed) dispose();
      else unlisten = dispose;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [refresh, sessionId]);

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
            toolCalls: [],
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
      messages,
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
