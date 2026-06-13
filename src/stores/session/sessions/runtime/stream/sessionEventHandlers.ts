import type { MutableRefObject } from "react";
import type { SessionEvent } from "@/lib/sessionEvents";
import {
  ASSISTANT_DELTA,
  ASSISTANT_MESSAGE,
  AUX_LANE_TURN,
  PACT_PROJECTION_UPDATED,
  RUNTIME_STATE,
  USER_MESSAGE,
} from "@/lib/protocol";
import type { AuxiliaryChatBubble, ChatMessage, ToolCallChip } from "@/lib/types";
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
  AuxLaneState,
  AuxLaneTurn,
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
  const events = await loadPersistedSessionEvents(sessionId, runtime);
  return events
    .filter((event) => event.kind === USER_MESSAGE || event.kind === ASSISTANT_MESSAGE)
    .map((event) => chatMessageFromEventPayload(event.payload))
    .filter((message): message is ChatMessage => (
      message !== null &&
      !isAuxLaneChatMessage(message)
    ));
}

export async function loadAuxLaneStateFromSessionEvents(
  sessionId: string,
  runtime: LensRuntimeContract,
): Promise<Record<string, AuxLaneState>> {
  const { lanes } = await loadAuxLaneHydration(sessionId, runtime);
  return lanes;
}

/** Cold hydration for auxiliary lanes: lane state plus the durable wake
 * marks that interleave into the worker transcript. Both derive from the
 * same persisted events so reload matches what live streaming produced. */
export async function loadAuxLaneHydration(
  sessionId: string,
  runtime: LensRuntimeContract,
): Promise<{
  lanes: Record<string, AuxLaneState>;
  wakeMarks: AuxiliaryChatBubble[];
}> {
  const events = await loadPersistedSessionEvents(sessionId, runtime);
  const lanes: Record<string, AuxLaneState> = {};
  const marksById = new Map<string, AuxiliaryChatBubble>();
  let folded = lanes;
  for (const event of events) {
    const entry = auxLaneEntryFromSessionEvent(event);
    if (!entry) continue;
    folded = mergeAuxLaneEntry(folded, entry);
    const mark = auxLaneWakeBubble(entry);
    const existing = marksById.get(mark.id);
    marksById.set(
      mark.id,
      existing
        ? { ...existing, ...mark, timestamp: Math.min(existing.timestamp, mark.timestamp) }
        : mark,
    );
  }
  return { lanes: folded, wakeMarks: [...marksById.values()] };
}

/** The durable "an auxiliary woke here" mark for the worker transcript.
 * Identity is per wake (lane + turn key), so queued/started/completed phases
 * collapse into one bubble that tracks the wake's lifecycle. */
export function auxLaneWakeBubble(entry: AuxLaneEntry): AuxiliaryChatBubble {
  const { laneId, turn } = entry;
  const name = laneId
    ? laneId.charAt(0).toUpperCase() + laneId.slice(1)
    : "Auxiliary";
  const status: AuxiliaryChatBubble["status"] =
    turn.phase === "completed"
      ? "done"
      : turn.phase === "errored" || turn.phase === "cancelled"
        ? "error"
        : "running";
  const source = stringValue(turn.metadata?.source);
  return {
    id: `aux-lane-${laneId}-${turn.turnId ?? turn.id}`,
    kind: "auxiliary",
    auxKind: laneId,
    name,
    phase: turn.phase,
    status,
    summary:
      status === "done"
        ? `${name} woke and finished a lane turn.`
        : status === "error"
          ? `${name} lane turn failed.`
          : `${name} woke on its lane.`,
    reason: source ? `source: ${source}` : null,
    detail: turn.agentId ? `agent ${turn.agentId}` : null,
    timestamp: turn.timestamp,
    // Routes the bubble's Inspect affordance to the lane surface (the
    // handler opens the aux lane pane; the id is a lane marker, not a
    // branch session).
    branchSessionId: `aux-lane:${laneId}`,
  };
}

export type AuxLaneEntry = {
  laneId: string;
  turn: AuxLaneTurn;
  message: ChatMessage | null;
};

// Shared by the cold loader above and the live onSessionEvent interceptor
// (useSessionRuntimeEventSubscriptions) — both paths must fold events into
// lane state identically or live and reloaded transcripts drift.
export function mergeAuxLaneEntry(
  state: Record<string, AuxLaneState>,
  entry: AuxLaneEntry,
): Record<string, AuxLaneState> {
  const { laneId, turn, message } = entry;
  const current = state[laneId] ?? {
    laneId,
    agentId: turn.agentId,
    status: "idle" as const,
    turns: [],
    messages: [],
    updatedAt: turn.timestamp,
  };
  return {
    ...state,
    [laneId]: {
      ...current,
      agentId: turn.agentId ?? current.agentId,
      status: auxLaneStatus(turn.phase),
      turns: upsertById(current.turns, turn),
      messages: message ? upsertById(current.messages, message) : current.messages,
      updatedAt: Math.max(current.updatedAt, turn.timestamp),
    },
  };
}

async function loadPersistedSessionEvents(
  sessionId: string,
  runtime: LensRuntimeContract,
): Promise<SessionEvent[]> {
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
  return events;
}

export function auxLaneEntryFromSessionEvent(
  event: SessionEvent,
): AuxLaneEntry | null {
  if (event.kind !== AUX_LANE_TURN && event.kind !== ASSISTANT_MESSAGE) return null;
  const payload = isRecord(event.payload) ? event.payload : {};
  const rawMessage = isRecord(payload.message) ? payload.message : null;
  const metadata = event.kind === ASSISTANT_MESSAGE && isRecord(rawMessage?.metadata)
    ? rawMessage.metadata
    : payload;
  const laneId = stringValue(metadata.lane_id);
  const agentId = stringValue(metadata.agent_id);
  if (!laneId || !agentId) return null;
  const phase = stringValue(metadata.phase) ?? (event.kind === ASSISTANT_MESSAGE ? "completed" : "activity");
  const turnKey = stringValue(metadata.turn_id)
    ?? event.turn_id
    ?? stringValue(metadata.queue_item_id)
    ?? String(event.seq ?? event.timestamp_ms);
  const content = stringValue(rawMessage?.content) ?? stringValue(metadata.content);
  const turn: AuxLaneTurn = {
    id: `${laneId}:${turnKey}:${phase}`,
    sessionId: event.session_id,
    laneId,
    agentId,
    phase,
    kind: String(metadata.kind ?? event.kind),
    turnId: turnKey,
    timestamp: event.timestamp_ms || Date.now(),
    content,
    metadata: { ...metadata, ...payload },
  };
  const message = rawMessage
    ? ({
        id: stringValue(rawMessage.id) ?? turn.id,
        role:
          rawMessage.role === "user" || rawMessage.role === "system" || rawMessage.role === "tool"
            ? rawMessage.role
            : "assistant",
        content: content ?? "",
        timestamp: typeof rawMessage.timestamp === "number" ? rawMessage.timestamp : turn.timestamp,
        metadata: isRecord(rawMessage.metadata) ? rawMessage.metadata : turn.metadata,
        auxiliarySurface: laneId,
        chatKind: "auxiliary_chat",
      } as ChatMessage)
    : null;
  return { laneId, turn, message };
}

function auxLaneStatus(phase: string): AuxLaneState["status"] {
  if (phase === "queued") return "queued";
  if (phase === "started") return "running";
  if (phase === "completed") return "done";
  if (phase === "errored" || phase === "cancelled") return "error";
  return "idle";
}

function isAuxLaneChatMessage(message: ChatMessage): boolean {
  return (
    message.chatKind === "auxiliary_chat" ||
    Boolean(message.auxiliarySurface) ||
    (isRecord(message.metadata) && stringValue(message.metadata.lane_id) !== null)
  );
}

function upsertById<T extends { id: string; timestamp: number }>(items: T[], next: T): T[] {
  const index = items.findIndex((item) => item.id === next.id);
  if (index < 0) return [...items, next].sort(sortByTimestamp);
  const copy = items.slice();
  copy[index] = { ...copy[index], ...next };
  return copy.sort(sortByTimestamp);
}

function sortByTimestamp(left: { timestamp: number }, right: { timestamp: number }) {
  return left.timestamp - right.timestamp;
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}
