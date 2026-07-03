import { Spinner } from "@/ui/design/primitives";

// The bottom status-bar pill: a dot (or spinner) + a one-word status. Pure and
// presentational so it renders without the chat port — `computeChatStatus` is the
// single source of the status/tone mapping (incl. the "Stalled" state the turn-stall
// monitor drives), and both this pill and the bar's tooltip read it.

export type ChatStatusTone = "danger" | "warn" | "busy" | "ready" | "idle";

export type ChatStatusInputs = {
  bootError: string | null;
  stalled: boolean;
  inFlight: boolean;
  ready: boolean;
};

export function computeChatStatus({
  bootError,
  stalled,
  inFlight,
  ready,
}: ChatStatusInputs): { status: string; tone: ChatStatusTone } {
  if (bootError) return { status: "Error", tone: "danger" };
  if (stalled) return { status: "Stalled", tone: "warn" };
  if (inFlight) return { status: "Processing", tone: "busy" };
  if (ready) return { status: "Ready", tone: "ready" };
  return { status: "Booting…", tone: "idle" };
}

export function ChatStatusPill({
  status,
  tone,
  inFlight,
  stalled,
}: {
  status: string;
  tone: ChatStatusTone;
  inFlight: boolean;
  stalled: boolean;
}) {
  return (
    <span className="lens-chat-shell-status-cluster u-row">
      {inFlight && !stalled ? (
        <Spinner className="lens-running-indicator lens-chat-shell-status-spinner" />
      ) : (
        <span className="lens-chat-shell-status-dot" data-tone={tone} />
      )}
      <span>{status}</span>
    </span>
  );
}
