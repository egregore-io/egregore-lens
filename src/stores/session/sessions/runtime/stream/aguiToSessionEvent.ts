import type { BaseEvent } from "@ag-ui/client";
import type { SessionEvent } from "@/lib/sessionEvents";
import { ASSISTANT_DELTA, RUNTIME_STATE } from "@/lib/protocol";

// Frontend adapter: AG-UI turn frame -> canonical SessionEvent(s).
//
// The backend speaks AG-UI on the wire — a live turn streams as AG-UI events on
// the per-session channel `agui:<session_id>` (see python
// `runtime/events/emitter.py`). The Lens display pipeline
// (`handleSessionRuntimeEvent`) consumes `SessionEvent`s. This is the ONE place
// that maps between the two, so the rest of the stream code stays AG-UI-agnostic
// (mirrors how `handleAssistantDelta` is the single chunk-ingestion point).
//
// Only the event types that drive the LIVE transcript are mapped here:
//   - TEXT_MESSAGE_CONTENT      -> assistant_delta (channel "text")
//   - REASONING_MESSAGE_CONTENT -> assistant_delta (channel "reasoning")
//   - RUN_STARTED / RUN_FINISHED / RUN_ERROR -> runtime_state (running on/off)
// START/END markers, TOOL_CALL_*, and CUSTOM (lens.component) frames return [];
// tool chips + typed components hydrate from the committed PACT turn.
//
// `seq` is a monotonic counter supplied by the reader so ordering + event ids are
// stable. `timestamp_ms` is left 0 on purpose: the delta handler falls back to
// `Date.now()`, which keeps this function pure (and unit-testable).

interface AguiTurnEvent {
  type?: string;
  messageId?: string;
  delta?: string;
}

function liveDelta(
  event: AguiTurnEvent,
  sessionId: string,
  seq: number,
  channel: "text" | "reasoning",
): SessionEvent[] {
  const delta = typeof event.delta === "string" ? event.delta : "";
  if (!delta) return [];
  return [
    {
      event_id: `agui:${sessionId}:${seq}`,
      session_id: sessionId,
      seq,
      kind: ASSISTANT_DELTA,
      timestamp_ms: 0,
      payload: {
        chunks: [
          {
            channel,
            delta,
            component_id: typeof event.messageId === "string" ? event.messageId : null,
          },
        ],
      },
    },
  ];
}

function runtimeState(
  sessionId: string,
  seq: number,
  running: boolean,
  reason: string | null,
): SessionEvent[] {
  return [
    {
      event_id: `agui:${sessionId}:${seq}`,
      session_id: sessionId,
      seq,
      kind: RUNTIME_STATE,
      timestamp_ms: 0,
      // No task_id: the AG-UI runId is not the Lens task id, and
      // `handleRuntimeState` only finalizes when the event task id is absent or
      // matches the active one. Omitting it lets RUN_FINISHED finalize cleanly.
      payload: reason ? { running, reason } : { running },
    },
  ];
}

export function sessionEventsFromAguiEvent(
  event: BaseEvent,
  sessionId: string,
  seq: number,
): SessionEvent[] {
  const turn = event as AguiTurnEvent;
  switch (turn.type) {
    case "TEXT_MESSAGE_CONTENT":
      return liveDelta(turn, sessionId, seq, "text");
    case "REASONING_MESSAGE_CONTENT":
      return liveDelta(turn, sessionId, seq, "reasoning");
    case "RUN_STARTED":
      return runtimeState(sessionId, seq, true, null);
    case "RUN_FINISHED":
      return runtimeState(sessionId, seq, false, "turn_complete");
    case "RUN_ERROR":
      return runtimeState(sessionId, seq, false, "error");
    default:
      return [];
  }
}
