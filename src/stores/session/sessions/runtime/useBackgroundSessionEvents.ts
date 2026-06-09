import {
  useCallback,
  useRef,
  type MutableRefObject,
} from "react";
import type { SessionEvent } from "@/lib/sessionEvents";
import type { ToolCallChip } from "@/lib/types";
import {
  isInternalThoughtChannel,
  isOpaqueReasoningVisibility,
  isProviderReasoningChannel,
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
  appendStreamingDelta,
  clearStreamingDisplay,
  hiddenToolStartsRef,
  markStreamingOpaqueReasoning,
  sessionIdRef,
  toolCallAnchorsRef,
  updateToolCallsForSession,
  upsertLiveResponseSegment,
}: {
  appendStreamingDelta: (delta: string, sessionId?: string | null) => void;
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
        const payload = event.payload as {
          delta?: unknown;
          content?: unknown;
          text?: unknown;
          channel?: unknown;
          visibility?: unknown;
          display_ref?: unknown;
          pending_ref?: unknown;
        };
        const rawText = payload.delta ?? payload.content ?? payload.text;
        const text = typeof rawText === "string" ? rawText : "";
        const channel = normalizeLiveChannel(payload.channel);
        if (text) {
          const turnRef = event.turn_id ?? event.cycle_id ?? event.session_id;
          const displayRef =
            typeof payload.display_ref === "string"
              ? payload.display_ref
              : typeof payload.pending_ref === "string"
                ? payload.pending_ref
                : `assistant-delta:${event.session_id}:${turnRef}:${channel}`;
          if (isProviderReasoningChannel(channel)) {
            if (isOpaqueReasoningVisibility(payload.visibility)) {
              markStreamingOpaqueReasoning(event.session_id);
            } else {
              upsertBackgroundLiveResponseSegment({
                event,
                payload,
                text,
                channel,
                turnRef,
                displayRef,
                upsertLiveResponseSegment,
              });
            }
          } else if (isInternalThoughtChannel(channel)) {
            upsertBackgroundLiveResponseSegment({
              event,
              payload,
              text,
              channel,
              turnRef,
              displayRef,
              upsertLiveResponseSegment,
            });
          } else {
            appendStreamingDelta(text, event.session_id);
            upsertBackgroundLiveResponseSegment({
              event,
              payload,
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
      appendStreamingDelta,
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
  payload,
  text,
  turnRef,
  upsertLiveResponseSegment,
}: {
  channel: LiveResponseChannel;
  displayRef: string;
  event: SessionEvent;
  payload: {
    pending_ref?: unknown;
    visibility?: unknown;
  };
  text: string;
  turnRef: string;
  upsertLiveResponseSegment: (input: LiveResponseSegmentInput) => void;
}) {
  upsertLiveResponseSegment({
    sessionId: event.session_id,
    text,
    channel,
    visibility: payload.visibility,
    timestamp: event.timestamp_ms || Date.now(),
    responseId: String(turnRef || "response"),
    segmentId: displayRef,
    sequence: event.seq ?? null,
    displayRef,
    pendingRef: typeof payload.pending_ref === "string"
      ? payload.pending_ref
      : displayRef,
    source: "assistant_delta",
  });
}
