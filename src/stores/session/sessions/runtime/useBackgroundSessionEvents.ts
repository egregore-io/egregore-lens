import {
  useCallback,
  useRef,
  type MutableRefObject,
} from "react";
import type { SessionEvent } from "@/lib/sessionEvents";
import type { ToolCallChip } from "@/lib/types";
import {
  normalizeLiveChannel,
  type LiveResponseSegmentInput,
} from "./stream";
import type { LiveResponseChannel } from "./stream/liveResponseSegments";
import {
  mergeToolEvent,
  resolveToolEventAnchor,
  toolEventFromSessionEvent,
} from "./tools";
import { traceWorkspace } from "./trace";
import type { HiddenToolStart, ToolCallAnchor } from "./types";

type BackgroundSessionEventStats = {
  lastKind: string;
  lastSeq: number | null;
  streamEvents: number;
  updatedAt: number;
};

type UpdateToolCallsForSession = (
  targetSessionId: string | null | undefined,
  nextOrUpdater:
    | ToolCallChip[]
    | ((previous: ToolCallChip[]) => ToolCallChip[]),
) => void;

export function useBackgroundSessionEvents({
  clearStreamingDisplay,
  hiddenToolStartsRef,
  markStreamingOpaqueReasoning,
  sessionIdRef,
  toolCallAnchorsRef,
  updateToolCallsForSession,
  upsertLiveResponseSegment,
}: {
  clearStreamingDisplay: (sessionId?: string | null) => void;
  hiddenToolStartsRef: MutableRefObject<Map<string, HiddenToolStart>>;
  markStreamingOpaqueReasoning: (sessionId?: string | null) => void;
  sessionIdRef: MutableRefObject<string | null>;
  toolCallAnchorsRef: MutableRefObject<Map<string, ToolCallAnchor>>;
  updateToolCallsForSession: UpdateToolCallsForSession;
  upsertLiveResponseSegment: (input: LiveResponseSegmentInput) => void;
}) {
  const backgroundSessionEventsRef = useRef(
    new Map<string, BackgroundSessionEventStats>(),
  );

  const recordBackgroundSessionEvent = useCallback(
    (event: SessionEvent) => {
      const existing = backgroundSessionEventsRef.current.get(event.session_id);
      const streamEvents = existing?.streamEvents ?? 0;
      const isStreamEvent =
        event.kind === "assistant_delta" ||
        event.kind === "runtime_state" ||
        event.kind === "tool_event";
      if (event.kind === "assistant_delta") {
        // Wire shape = typed StreamChunk batches; component_id keys rows
        // (same ingestion contract as the active-session handler).
        const payload = event.payload as { chunks?: unknown };
        const turnRef = event.turn_id ?? event.cycle_id ?? event.session_id;
        if (Array.isArray(payload.chunks)) {
          for (const raw of payload.chunks as Array<{
            component_id?: unknown;
            delta?: unknown;
            channel?: unknown;
          }>) {
            const text = typeof raw.delta === "string" ? raw.delta : "";
            if (!text) continue;
            const wireChannel =
              typeof raw.channel === "string" ? raw.channel : "";
            if (wireChannel !== "text" && wireChannel !== "reasoning") continue;
            const channel = normalizeLiveChannel(wireChannel);
            const displayRef =
              typeof raw.component_id === "string" && raw.component_id
                ? raw.component_id
                : `assistant-delta:${event.session_id}:${turnRef}:${channel}`;
            upsertBackgroundLiveResponseSegment({
              event,
              text,
              channel,
              turnRef,
              displayRef,
              upsertLiveResponseSegment,
            });
          }
        }
      } else if (event.kind === "runtime_state") {
        const payload = event.payload as { running?: unknown; reason?: unknown };
        if (payload.running === false && payload.reason !== "turn_complete") {
          clearStreamingDisplay(event.session_id);
        }
      } else {
        const toolEvent = toolEventFromSessionEvent(event);
        if (toolEvent) {
          const anchor = resolveToolEventAnchor(
            toolCallAnchorsRef.current,
            event.session_id,
            toolEvent.task_id,
            toolEvent.phase,
            sessionIdRef.current,
            [],
            [],
          );
          updateToolCallsForSession(event.session_id, (prev) =>
            mergeToolEvent(
              prev,
              toolEvent,
              anchor,
              hiddenToolStartsRef.current,
            ),
          );
        }
      }
      const next = {
        lastKind: event.kind,
        lastSeq: typeof event.seq === "number" ? event.seq : null,
        streamEvents: streamEvents + (isStreamEvent ? 1 : 0),
        updatedAt: Date.now(),
      };
      backgroundSessionEventsRef.current.set(event.session_id, next);
      traceWorkspace("session-event:background-observed", {
        sessionId: event.session_id,
        activeSessionId: sessionIdRef.current,
        kind: event.kind,
        seq: event.seq ?? null,
        streamEvents: next.streamEvents,
      });
    },
    [
          clearStreamingDisplay,
      hiddenToolStartsRef,
      markStreamingOpaqueReasoning,
      sessionIdRef,
      toolCallAnchorsRef,
      updateToolCallsForSession,
      upsertLiveResponseSegment,
    ],
  );

  return {
    backgroundSessionEventsRef,
    recordBackgroundSessionEvent,
  };
}

function upsertBackgroundLiveResponseSegment({
  channel,
  displayRef,
  event,
  text,
  turnRef,
  upsertLiveResponseSegment,
}: {
  channel: LiveResponseChannel;
  displayRef: string;
  event: SessionEvent;
  text: string;
  turnRef: string;
  upsertLiveResponseSegment: (input: LiveResponseSegmentInput) => void;
}) {
  upsertLiveResponseSegment({
    sessionId: event.session_id,
    text,
    channel,
    visibility: undefined,
    timestamp: event.timestamp_ms || Date.now(),
    responseId: String(turnRef || "response"),
    segmentId: displayRef,
    sequence: event.seq ?? null,
    displayRef,
    pendingRef: displayRef,
    source: "assistant_delta",
  });
}
