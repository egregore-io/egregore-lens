import { toast } from "@/stores/toasts/toasts";
import { setTurnStalled } from "./turnStallStore";

// Consume the turn-lifecycle telemetry the Python turn-stall monitor emits on the
// per-session `agui:<id>` channel as CUSTOM events. These are NOT chat rows, so
// they're handled here (status-bar pill + toast) rather than in the pure AG-UI row
// reader. Cheap + side-effect-only; returns early for every non-matching event.

type AguiEventLike = { type?: string; name?: string; value?: unknown };

export function applyTurnStatusEvent(
  event: AguiEventLike,
  sessionId: string | null,
): void {
  if (event.type !== "CUSTOM" || typeof event.name !== "string") return;
  if (!event.name.startsWith("session.turn.") || !sessionId) return;

  switch (event.name) {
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
      break;
  }
}
