// v5 "Restart Timber?": every Restart agent entry asks first. Review opens the
// exact live session; Restart now runs the real lifecycle restart.
import { useCallback, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { RefreshCw, Terminal, X } from "lucide-react";
import type { NexusMember } from "../model";
import { ActionSheet, ListRow } from "./kit";

export function RestartAgentSheet({
  name,
  onReview,
  onRestart,
  onClose,
}: {
  name: string;
  onReview: () => void;
  onRestart: () => Promise<void>;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const restart = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await onRestart();
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setBusy(false);
    }
  };
  return (
    <ActionSheet
      title={`Restart ${name}?`}
      subtitle="The agent restarts and continues the same session. It keeps its identity."
      onClose={() => {
        if (!busy) onClose();
      }}
      testId="nexus-restart-agent"
    >
      <ListRow
        chevron
        leading={<Terminal size={17} aria-hidden="true" />}
        title="Review active session"
        disabled={busy}
        onClick={() => {
          onClose();
          onReview();
        }}
      />
      <ListRow
        chevron
        leading={<RefreshCw size={17} aria-hidden="true" />}
        title={busy ? "Restarting…" : "Restart now"}
        disabled={busy}
        onClick={() => void restart()}
      />
      <ListRow
        chevron
        leading={<X size={17} aria-hidden="true" />}
        title="Cancel"
        disabled={busy}
        onClick={onClose}
      />
      {error ? (
        <div className="nx-sheet-inline">
          <p role="alert">Nexus could not restart {name}: {error}</p>
        </div>
      ) : null}
    </ActionSheet>
  );
}

/** One restart confirmation for a call site: `request(member)` opens it.
 * The sheet gets its own root so it outlives the rail that asked for it:
 * on a phone, or a narrow window, the rail closes as the menu item is chosen.
 * `review` opens the member's exact session. */
export function useRestartConfirm(
  restart: (member: NexusMember) => Promise<unknown>,
  review: (member: NexusMember) => void,
): { request: (member: NexusMember) => void } {
  const latest = useRef({ restart, review });
  latest.current = { restart, review };
  const request = useCallback((member: NexusMember) => {
    if (typeof document === "undefined") return;
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    const close = () => {
      queueMicrotask(() => {
        root.unmount();
        host.remove();
      });
    };
    const { restart: run, review: open } = latest.current;
    root.render(
      <RestartAgentSheet
        name={member.name}
        onReview={() => open(member)}
        onRestart={async () => {
          await run(member);
        }}
        onClose={close}
      />,
    );
  }, []);
  return { request };
}
