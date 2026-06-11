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
import type {
  ChatMessageItem,
  OptimisticUserMessage,
  PendingMessage,
} from "./types";

// Live text/reasoning/thought rows all arrive as live response segments in
// `messages` (one pipeline, component-id keyed). The only synthesized live
// row left is opaque reasoning: providers that hide their thinking emit no
// text, just the fact that hidden reasoning is happening.
export function useSessionChatStream({
  auxiliaryBubbles,
  messages,
  optimisticUserMessages,
  pending,
  sessionId,
  streamingOpaqueReasoning,
  streamingOpaqueReasoningStartedAtRef,
  taskIdRef,
  toolCalls,
}: {
  auxiliaryBubbles: AuxiliaryChatBubble[];
  messages: ChatMessage[];
  optimisticUserMessages: OptimisticUserMessage[];
  pending: PendingMessage[];
  sessionId: string | null;
  streamingOpaqueReasoning: boolean;
  streamingOpaqueReasoningStartedAtRef: MutableRefObject<number | null>;
  taskIdRef: MutableRefObject<string | null>;
  toolCalls: ToolCallChip[];
}) {
  const stream = useMemo<ChatStreamRow[]>(() => {
    const liveRowPrefix = `streaming:${sessionId ?? "unbound-session"}:${
      taskIdRef.current ?? "turn"
    }`;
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
    const liveOpaqueReasoningMessages: ChatMessage[] = streamingOpaqueReasoning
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
    const messageItems: ChatMessageItem[] = [
      ...messages,
      ...visibleOptimisticMessages,
      ...pendingMessages,
      ...liveOpaqueReasoningMessages,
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
    taskIdRef,
    toolCalls,
  ]);

  return { stream };
}
