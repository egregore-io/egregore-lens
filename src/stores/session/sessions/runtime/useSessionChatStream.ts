import {
  useMemo,
  type MutableRefObject,
} from "react";
import type {
  AuxiliaryChatBubble,
  ChatMessage,
  ChatStreamRow,
  ToolCallChip,
} from "@/lib/types";
import {
  buildChatStream,
  pendingMessageToChatMessage,
  pruneResolvedOptimisticMessages,
} from "./chat";
import { internalThoughtXml } from "./stream";
import type {
  ChatMessageItem,
  OptimisticUserMessage,
  PendingMessage,
} from "./types";
import type { SessionMeta } from "@/transport/bridge/sessionRuntimeBridge";

export function useSessionChatStream({
  activeSessionMeta,
  auxiliaryBubbles,
  messages,
  optimisticUserMessages,
  pending,
  sessionId,
  streaming,
  streamingOpaqueReasoning,
  streamingOpaqueReasoningStartedAtRef,
  streamingReasoning,
  streamingReasoningStartedAtRef,
  streamingThought,
  streamingThoughtStartedAtRef,
  taskIdRef,
  toolCalls,
}: {
  activeSessionMeta: SessionMeta | null;
  auxiliaryBubbles: AuxiliaryChatBubble[];
  messages: ChatMessage[];
  optimisticUserMessages: OptimisticUserMessage[];
  pending: PendingMessage[];
  sessionId: string | null;
  streaming: string;
  streamingOpaqueReasoning: boolean;
  streamingOpaqueReasoningStartedAtRef: MutableRefObject<number | null>;
  streamingReasoning: string;
  streamingReasoningStartedAtRef: MutableRefObject<number | null>;
  streamingThought: string;
  streamingThoughtStartedAtRef: MutableRefObject<number | null>;
  taskIdRef: MutableRefObject<string | null>;
  toolCalls: ToolCallChip[];
}) {
  const streamingRowId = useMemo(() => {
    if (!streaming) return null;
    const sid = sessionId ?? "unbound-session";
    const task = taskIdRef.current ?? activeSessionMeta?.active_task_id ?? "turn";
    return `streaming:${sid}:${task}:content`;
  }, [activeSessionMeta?.active_task_id, sessionId, streaming, taskIdRef]);

  const stream = useMemo<ChatStreamRow[]>(() => {
    const liveRowPrefix = streamingRowId ?? `streaming:${sessionId ?? "unbound-session"}:turn`;
    const visibleOptimisticMessages = pruneResolvedOptimisticMessages(
      messages,
      optimisticUserMessages,
    );
    const committedOrOptimisticIds = new Set(
      [...messages, ...visibleOptimisticMessages].map((message) =>
        message.id,
      ),
    );
    const pendingMessages = pending
      .map(pendingMessageToChatMessage)
      .filter((message) => !committedOrOptimisticIds.has(message.id));
    const liveReasoningMessages: ChatMessage[] = streamingReasoning.trim()
      ? [
          {
            id: `${liveRowPrefix}:reasoning`,
            role: "assistant",
            content: streamingReasoning,
            timestamp: streamingReasoningStartedAtRef.current ?? Date.now(),
            renderKind: "provider_reasoning",
            xmlKind: "none",
            metadata: {
              ephemeral: "live_provider_reasoning",
              channel: "reasoning",
              visibility: "displayable",
            },
          },
        ]
      : [];
    const liveOpaqueReasoningMessages: ChatMessage[] =
      streamingOpaqueReasoning && !streamingReasoning.trim()
        ? [
            {
              id: `${liveRowPrefix}:reasoning:opaque`,
              role: "assistant",
              content: "opaque",
              timestamp: streamingOpaqueReasoningStartedAtRef.current ?? Date.now(),
              renderKind: "provider_reasoning_opaque",
              xmlKind: "none",
              metadata: {
                ephemeral: "live_provider_reasoning_opaque",
                channel: "reasoning",
                visibility: "opaque",
              },
            },
          ]
        : [];
    const liveThoughtMessages: ChatMessage[] = streamingThought.trim()
      ? [
          {
            id: `${liveRowPrefix}:internal-thought`,
            role: "assistant",
            content: internalThoughtXml(streamingThought),
            timestamp: streamingThoughtStartedAtRef.current ?? Date.now(),
            renderKind: "internal_thought",
            xmlKind: "internal_thoughts",
            metadata: {
              ephemeral: "live_internal_thought",
            },
          },
        ]
      : [];
    const messageItems: ChatMessageItem[] = [
      ...messages,
      ...visibleOptimisticMessages,
      ...pendingMessages,
      ...liveReasoningMessages,
      ...liveOpaqueReasoningMessages,
      ...liveThoughtMessages,
    ].map((message) => ({
      ...message,
      kind: "message",
    }));
    return buildChatStream(messageItems, toolCalls, auxiliaryBubbles);
  }, [
    auxiliaryBubbles,
    messages,
    optimisticUserMessages,
    pending,
    sessionId,
    streamingOpaqueReasoning,
    streamingOpaqueReasoningStartedAtRef,
    streamingReasoning,
    streamingReasoningStartedAtRef,
    streamingRowId,
    streamingThought,
    streamingThoughtStartedAtRef,
    toolCalls,
  ]);

  return {
    stream,
    streamingRowId,
  };
}
