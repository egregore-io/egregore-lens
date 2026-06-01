import type { MutableRefObject } from "react";
import type { SessionEvent } from "@/lib/sessionEvents";
import type { ChatMessage, ToolCallChip } from "@/lib/types";
import { listSessionEvents } from "@/transport/bridge/sessionRuntimeBridge";
import {
  isOpaqueReasoningVisibility,
  isProviderReasoningChannel,
  normalizeLiveChannel,
  type LiveResponseSegmentInput,
} from "./liveResponseSegments";
import { chatMessageFromEventPayload, upsertChatMessage } from "../chat";
import { traceToolEvent, traceWorkspace } from "../trace";
import {
  finalizeRunningToolCalls,
  forgetToolCallAnchor,
  mergeToolEvent,
  resolveToolEventAnchor,
  toolEventFromSessionEvent,
} from "../tools";
import type {
  HiddenToolStart,
  OptimisticUserMessage,
  ToolCallAnchor,
} from "../types";

type UpdateToolCalls = (
  nextOrUpdater:
    | ToolCallChip[]
    | ((previous: ToolCallChip[]) => ToolCallChip[]),
) => void;

export type SessionEventHandlerDeps = {
  acceptActiveTurnEventsRef: MutableRefObject<boolean>;
  activeTurnOutputStartedRef: MutableRefObject<boolean>;
  clearStreaming: () => void;
  lastTurnActivityAtRef: MutableRefObject<number>;
  liveResponseSegmentEpochRef: MutableRefObject<number>;
  liveResponseSegmentHasTextRef: MutableRefObject<boolean>;
  liveResponseSegmentRef: (baseDisplayRef: string) => string;
  markStreamingOpaqueReasoning: () => void;
  messagesRef: MutableRefObject<ChatMessage[]>;
  optimisticUserMessagesRef: MutableRefObject<OptimisticUserMessage[]>;
  hiddenToolStartsRef: MutableRefObject<Map<string, HiddenToolStart>>;
  onBackgroundSessionEvent?: (event: SessionEvent) => void;
  scheduleScaffoldSnapshotRefresh: (sessionId: string, source: string) => void;
  seenTokenEventKeysRef: MutableRefObject<Set<string>>;
  sessionDeltaEchoesRef: MutableRefObject<
    Array<{ delta: string; channel: string | null }>
  >;
  sessionEventDeltasActiveRef: MutableRefObject<boolean>;
  sessionIdRef: MutableRefObject<string | null>;
  setInFlight: (next: boolean) => void;
  setReconciledMessages: (
    nextMessages: ChatMessage[] | null | undefined,
    options?: { preserveExistingOnEmpty?: boolean },
  ) => void;
  staleTurnNotRunningCountRef: MutableRefObject<number>;
  taskIdRef: MutableRefObject<string | null>;
  toolCallAnchorsRef: MutableRefObject<Map<string, ToolCallAnchor>>;
  updateToolCalls: UpdateToolCalls;
  upsertLiveResponseSegment: (input: LiveResponseSegmentInput) => void;
};

export function handleSessionRuntimeEvent(
  event: SessionEvent,
  deps: SessionEventHandlerDeps,
) {
  if (event.session_id !== deps.sessionIdRef.current) {
    deps.onBackgroundSessionEvent?.(event);
    return;
  }
  deps.lastTurnActivityAtRef.current = Date.now();
  traceWorkspace("session-event", {
    sessionId: event.session_id,
    seq: event.seq ?? null,
    kind: event.kind,
  });

  if (event.kind === "pact_projection_updated") {
    handlePactProjectionUpdated(event, deps);
    return;
  }
  if (event.kind === "runtime_state") {
    handleRuntimeState(event, deps);
    return;
  }
  if (event.kind === "assistant_delta") {
    handleAssistantDelta(event, deps);
    return;
  }
  if (event.kind === "response_segment") {
    handleResponseSegment(event, deps);
    return;
  }
  if (event.kind === "assistant_message" || event.kind === "user_message") {
    const message = chatMessageFromEventPayload(event.payload);
    if (message) {
      deps.setReconciledMessages(
        upsertChatMessage(deps.messagesRef.current, message),
        { preserveExistingOnEmpty: true },
      );
    }
    return;
  }
  const toolEvent = toolEventFromSessionEvent(event);
  if (toolEvent) {
    deps.scheduleScaffoldSnapshotRefresh(
      event.session_id,
      `tool-event:${event.kind}:${event.seq ?? event.event_id}`,
    );
    const anchor = resolveToolEventAnchor(
      deps.toolCallAnchorsRef.current,
      event.session_id,
      toolEvent.task_id,
      toolEvent.phase,
      deps.sessionIdRef.current,
      deps.messagesRef.current,
      deps.optimisticUserMessagesRef.current,
    );
    deps.activeTurnOutputStartedRef.current = true;
    deps.updateToolCalls((prev) =>
      mergeToolEvent(
        prev,
        toolEvent,
        anchor,
        deps.hiddenToolStartsRef.current,
      ),
    );
    traceToolEvent("session-event-tool-visible-mutation", {
      sessionId: event.session_id,
      kind: event.kind,
      seq: event.seq ?? null,
      eventId: event.event_id,
      toolCallId: toolEvent.tool_call_id ?? null,
      signature: toolEvent.signature ?? null,
    });
  }
}

export async function loadSessionEventChatMessages(
  sessionId: string,
): Promise<ChatMessage[]> {
  const events: SessionEvent[] = [];
  const pageSize = 500;
  let afterSeq = 0;
  for (let guard = 0; guard < 40; guard += 1) {
    const page = await listSessionEvents(sessionId, {
      after_seq: afterSeq,
      limit: pageSize,
    });
    const pageEvents = page.events ?? [];
    if (pageEvents.length === 0) break;
    events.push(...pageEvents);
    const lastSeq = pageEvents[pageEvents.length - 1]?.seq;
    if (typeof lastSeq !== "number" || lastSeq <= afterSeq) break;
    afterSeq = lastSeq;
    if (pageEvents.length < pageSize) break;
  }
  return events
    .filter((event) => event.kind === "user_message" || event.kind === "assistant_message")
    .map((event) => chatMessageFromEventPayload(event.payload))
    .filter((message): message is ChatMessage => message !== null);
}

function handlePactProjectionUpdated(
  event: SessionEvent,
  deps: SessionEventHandlerDeps,
) {
  traceWorkspace("pact-stream:skip-hot-ui-refresh", {
    sessionId: event.session_id,
    seq: event.seq ?? null,
    eventId: event.event_id,
    reason: "ui-rows-are-live-truth",
  });
  deps.scheduleScaffoldSnapshotRefresh(
    event.session_id,
    `pact-projection:${event.seq ?? event.event_id}`,
  );
}

function handleRuntimeState(
  event: SessionEvent,
  deps: SessionEventHandlerDeps,
) {
  const payload = event.payload as {
    running?: unknown;
    task_id?: unknown;
    active_task_id?: unknown;
    reason?: unknown;
  };
  const running = payload.running === true;
  const eventTaskId =
    stringValue(payload.task_id) ?? stringValue(payload.active_task_id);
  const reason = stringValue(payload.reason);
  if (running) {
    deps.taskIdRef.current = eventTaskId ?? deps.taskIdRef.current;
    deps.acceptActiveTurnEventsRef.current = true;
    deps.sessionEventDeltasActiveRef.current = true;
    deps.liveResponseSegmentEpochRef.current = 0;
    deps.liveResponseSegmentHasTextRef.current = false;
    deps.staleTurnNotRunningCountRef.current = 0;
    deps.setInFlight(true);
    return;
  }

  const activeTaskId = deps.taskIdRef.current;
  const taskMatches =
    !eventTaskId || !activeTaskId || eventTaskId === activeTaskId;
  if (!taskMatches) return;
  deps.taskIdRef.current = null;
  deps.acceptActiveTurnEventsRef.current = false;
  deps.sessionEventDeltasActiveRef.current = false;
  deps.staleTurnNotRunningCountRef.current = 0;
  deps.setInFlight(false);
  if (reason !== "turn_complete") {
    deps.clearStreaming();
  }
  deps.seenTokenEventKeysRef.current.clear();
  forgetToolCallAnchor(
    deps.toolCallAnchorsRef.current,
    event.session_id,
    eventTaskId,
  );
  forgetToolCallAnchor(deps.toolCallAnchorsRef.current, event.session_id, null);
  deps.updateToolCalls((prev) => {
    return finalizeRunningToolCalls(
      prev,
      eventTaskId,
      reason === "turn_complete" ? "ok" : "stopped",
    );
  });
}

function handleAssistantDelta(
  event: SessionEvent,
  deps: SessionEventHandlerDeps,
) {
  deps.sessionEventDeltasActiveRef.current = true;
  const payload = event.payload as {
    delta?: unknown;
    content?: unknown;
    text?: unknown;
    channel?: unknown;
    visibility?: unknown;
    display_ref?: unknown;
    pending_ref?: unknown;
  };
  const rawDelta = payload.delta ?? payload.content ?? payload.text;
  const delta = typeof rawDelta === "string" ? rawDelta : "";
  if (!delta) return;

  deps.activeTurnOutputStartedRef.current = true;
  const channel = normalizeLiveChannel(payload.channel);
  const echoChannel = channel === "content" ? null : channel;
  deps.sessionDeltaEchoesRef.current.push({ delta, channel: echoChannel });
  if (deps.sessionDeltaEchoesRef.current.length > 32) {
    deps.sessionDeltaEchoesRef.current.splice(
      0,
      deps.sessionDeltaEchoesRef.current.length - 32,
    );
  }
  const turnRef =
    event.turn_id ??
    event.cycle_id ??
    deps.taskIdRef.current ??
    event.session_id;
  const displayRef =
    stringValue(payload.display_ref) ??
    stringValue(payload.pending_ref) ??
    `assistant-delta:${event.session_id}:${turnRef}:${channel}`;
  const rowDisplayRef = deps.liveResponseSegmentRef(displayRef);
  if (
    isProviderReasoningChannel(channel) &&
    isOpaqueReasoningVisibility(payload.visibility)
  ) {
    deps.markStreamingOpaqueReasoning();
    return;
  }
  deps.upsertLiveResponseSegment({
    sessionId: event.session_id,
    text: delta,
    channel,
    visibility: payload.visibility,
    timestamp: event.timestamp_ms || Date.now(),
    responseId: String(turnRef || "response"),
    segmentId: rowDisplayRef,
    sequence: event.seq ?? null,
    displayRef: rowDisplayRef,
    pendingRef: stringValue(payload.pending_ref) ?? displayRef,
    source: "assistant_delta",
  });
}

function handleResponseSegment(
  event: SessionEvent,
  deps: SessionEventHandlerDeps,
) {
  const payload = event.payload as {
    text?: unknown;
    delta?: unknown;
    content?: unknown;
    role?: unknown;
    channel?: unknown;
    response_id?: unknown;
    segment_id?: unknown;
    segment_index?: unknown;
    sequence?: unknown;
    visibility?: unknown;
    display_ref?: unknown;
    pending_ref?: unknown;
  };
  const rawText = payload.text ?? payload.delta ?? payload.content;
  const text = typeof rawText === "string" ? rawText : "";
  if (!text) return;

  const channel = normalizeLiveChannel(payload.channel);
  deps.activeTurnOutputStartedRef.current = true;
  const responseId = stringValue(payload.response_id) ?? "response";
  const segmentId = stringValue(payload.segment_id) ?? `${responseId}:${channel}`;
  const displayRef =
    stringValue(payload.display_ref) ??
    stringValue(payload.pending_ref) ??
    `response-segment:${segmentId}`;
  const rowDisplayRef = deps.liveResponseSegmentRef(displayRef);
  const role = payload.role === "user" ? "user" : "assistant";
  deps.upsertLiveResponseSegment({
    sessionId: event.session_id,
    text,
    role,
    channel,
    visibility: payload.visibility,
    timestamp: event.timestamp_ms || Date.now(),
    responseId,
    segmentId: rowDisplayRef,
    segmentIndex: payload.segment_index ?? null,
    sequence: payload.sequence ?? event.seq ?? null,
    displayRef: rowDisplayRef,
    pendingRef: stringValue(payload.pending_ref) ?? displayRef,
    source: "response_segment",
  });
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}
