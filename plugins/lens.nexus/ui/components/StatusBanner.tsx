// Gateway-down / unconfigured banner — the fail-loud first-class state every
// nexus surface renders instead of a silent empty.
import type { NexusSnapshot } from "../store";

export function StatusBanner({
  snapshot,
  onRetry,
}: {
  snapshot: NexusSnapshot;
  onRetry: () => void;
}) {
  const status = snapshot.status;
  if (!status || status.connected) return null;
  const message = !status.configured
    ? "Nexus gateway is not configured — set the gateway URL in plugin settings."
    : `Nexus gateway unreachable${status.gatewayUrl ? ` at ${status.gatewayUrl}` : ""}: ${status.error ?? "unknown error"}`;
  return (
    <div className="nx-banner" role="alert">
      <span>{message}</span>
      <button type="button" className="nx-ghostbtn" onClick={onRetry}>
        Retry connection
      </button>
    </div>
  );
}
