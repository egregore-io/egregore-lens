import type { BaseEvent } from "@ag-ui/client";
import { decodeRuntimeEvent } from "@/runtime/agui/runtimeEvents";
import { toast } from "@/stores/toasts/toasts";
import { setTurnStalled } from "./turnStallStore";

// Consume the turn-lifecycle telemetry the Python turn-stall monitor emits on the
// per-session `agui:<id>` channel. These are NOT chat rows, so they're handled
// here (status-bar pill + toast) rather than in the AG-UI row reader. The raw
// CUSTOM shape is decoded once by `decodeRuntimeEvent`; we match on `kind`.
// Cheap + side-effect-only; returns early for every non-turn event.

export function applyTurnStatusEvent(
  event: BaseEvent,
  sessionId: string | null,
): void {
  const runtime = decodeRuntimeEvent(event);
  if (runtime === null || !sessionId) return;

  switch (runtime.kind) {
    case "session.turn.stalled":
      setTurnStalled(sessionId, true);
      toast({
        kind: "error",
        message: "Turn stalled — no response for a while.",
        durationMs: 8000,
      });
      break;
    case "session.turn.killed":
      setTurnStalled(sessionId, false);
      toast({
        kind: "success",
        message: "Recovered a stuck turn.",
        durationMs: 6000,
      });
      break;
    case "session.turn.resumed":
      setTurnStalled(sessionId, false);
      break;
    default:
      // control.*, sessions.changed arrive on the global channel, not here.
      break;
  }
}
