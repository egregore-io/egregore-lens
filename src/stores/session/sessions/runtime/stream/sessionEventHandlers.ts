import type { MutableRefObject } from "react";
import type { SessionEvent } from "@/lib/sessionEvents";
import {
  ASSISTANT_DELTA,
  ASSISTANT_MESSAGE,
  PACT_PROJECTION_UPDATED,
  RUNTIME_STATE,
  USER_MESSAGE,
} from "@/lib/protocol";
import type { ChatMessage, ToolCallChip } from "@/lib/types";
import type { LensRuntimeContract } from "@/runtime";
import {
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

  if (event.kind === PACT_PROJECTION_UPDATED) {
    handlePactProjectionUpdated(event);
    return;
  }
  if (event.kind === RUNTIME_STATE) {
    handleRuntimeState(event, deps);
    return;
  }
  if (event.kind === ASSISTANT_DELTA) {
    handleAssistantDelta(event, deps);
    return;
  }
  if (event.kind === ASSISTANT_MESSAGE || event.kind === USER_MESSAGE) {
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
  runtime: LensRuntimeContract,
): Promise<ChatMessage[]> {
  const events: SessionEvent[] = [];
  const pageSize = 500;
  let afterSeq = 0;
  for (let guard = 0; guard < 40; guard += 1) {
    const page = await runtime.sessions.listEvents(sessionId, {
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
    .filter((event) => event.kind === USER_MESSAGE || event.kind === ASSISTANT_MESSAGE)
    .map((event) => chatMessageFromEventPayload(event.payload))
    .filter((message): message is ChatMessage => message !== null);
}

function handlePactProjectionUpdated(
  event: SessionEvent,
) {
  traceWorkspace("pact-stream:skip-hot-ui-refresh", {
    sessionId: event.session_id,
    seq: event.seq ?? null,
    eventId: event.event_id,
    reason: "ui-rows-are-live-truth",
  });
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
  deps.staleTurnNotRunningCountRef.current = 0;
  deps.setInFlight(false);
  if (reason !== "turn_complete") {
    deps.clearStreaming();
  }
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

// THE single chunk ingestion point (streamchunk-cutover directive): the
// payload carries typed StreamChunk views in their wire shape; egregore's
// channel names ("text"/"reasoning") are normalized to the UI vocabulary
// HERE and nowhere else. component_id keys the live row — the same id the
// committed message's component carries, so commit replacement is exact.
type WireChunk = {
  component_id?: unknown;
  delta?: unknown;
  channel?: unknown;
  done?: unknown;
};

function handleAssistantDelta(
  event: SessionEvent,
  deps: SessionEventHandlerDeps,
) {
  const payload = event.payload as { chunks?: unknown };
  if (!Array.isArray(payload.chunks)) return;

  const turnRef =
    event.turn_id ??
    event.cycle_id ??
    deps.taskIdRef.current ??
    event.session_id;

  for (const raw of payload.chunks as WireChunk[]) {
    const delta = typeof raw.delta === "string" ? raw.delta : "";
    if (!delta) continue; // done markers and empty chunks don't paint
    const wireChannel = typeof raw.channel === "string" ? raw.channel : "";
    if (wireChannel !== "text" && wireChannel !== "reasoning") continue;
    const channel = normalizeLiveChannel(wireChannel);
    deps.activeTurnOutputStartedRef.current = true;
    const componentId = stringValue(raw.component_id);
    const rowKey =
      componentId ??
      `assistant-delta:${event.session_id}:${turnRef}:${channel}`;
    const rowDisplayRef = deps.liveResponseSegmentRef(rowKey);
    deps.upsertLiveResponseSegment({
      sessionId: event.session_id,
      text: delta,
      channel,
      visibility: undefined,
      timestamp: event.timestamp_ms || Date.now(),
      responseId: String(turnRef || "response"),
      segmentId: rowDisplayRef,
      sequence: event.seq ?? null,
      displayRef: rowDisplayRef,
      pendingRef: rowDisplayRef,
      source: "assistant_delta",
    });
  }
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}
