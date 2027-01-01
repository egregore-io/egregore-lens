// Gateway-down / unconfigured banner — the fail-loud first-class state every
// nexus surface renders instead of a silent empty. Carries the manual
// gateway affordance (operator request): auto-detect stays the default, but
// a user can point the plugin at a gateway URL directly — required once
// gateways run peer-to-peer on other machines where home-dir discovery is
// impossible. The URL is health-probed by the backend BEFORE it persists.
import { useState } from "react";
import type { NexusSnapshot } from "../store";
import { getMobileConnectionStatus, hasMobileBridge, PHONE_GATEWAY_OFF } from "@/runtime/mobile";
import { isLocalGatewayAuthority } from "../bridgeAgents";

export function phoneGatewayOffline(snapshot: NexusSnapshot): boolean {
  const status = snapshot.status;
  return Boolean((snapshot.gatewayOffline || status?.connected === false) &&
    hasMobileBridge() && getMobileConnectionStatus() === "connected" &&
    isLocalGatewayAuthority(status?.offlineGatewayUrl || status?.gatewayUrl) &&
    (snapshot.gatewayOffline || !status?.configured || status.offlineGatewayUrl));
}

export function GatewayForm({
  onSetGateway,
}: {
  onSetGateway: (url: string | null) => Promise<void>;
}) {
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (url: string | null) => {
    setBusy(true);
    setError(null);
    try {
      await onSetGateway(url);
      setDraft("");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      className="nx-banner-gateway"
      onSubmit={(e) => {
        e.preventDefault();
        const url = draft.trim();
        if (url) void submit(url);
      }}
    >
      <input
        type="text"
        aria-label="Gateway URL"
        placeholder="http://gateway-host:4100"
        value={draft}
        disabled={busy}
        onChange={(e) => setDraft(e.target.value)}
      />
      <button type="submit" className="nx-ghostbtn" disabled={busy || !draft.trim()}>
        Connect
      </button>
      <button
        type="button"
        className="nx-ghostbtn"
        disabled={busy}
        title="Clear the manual URL and return to auto-detect"
        onClick={() => void submit(null)}
      >
        Auto-detect
      </button>
      {error && <span className="nx-banner-error" role="status">{error}</span>}
    </form>
  );
}

export function GatewayOfflineMark({ onRetry, here = false, phone = false }: {
  onRetry: () => void;
  /** It is the Nexus of this computer: said without a word about how Lens reaches it. */
  here?: boolean;
  phone?: boolean;
}) {
  if (here) return <div className="nx-offline-mark" role="status">
    <span title="Lens shows the saved messages and connects by itself.">Nexus is restarting, one moment</span>
    <button type="button" className="nx-ghostbtn" onClick={onRetry} title="Try to connect now">Retry</button>
  </div>;
  return (
    <div className="nx-offline-mark" role="status">
      <span title="Showing cached messages. Lens retries the connection automatically.">{phone ? PHONE_GATEWAY_OFF : "Gateway offline"}</span>
      <button type="button" className="nx-ghostbtn" onClick={onRetry} title="Retry Gateway connection">Retry</button>
    </div>
  );
}

export function CachedHistoryMark({ reconnecting = false }: { reconnecting?: boolean }) {
  return (
    <div
      className="nx-cached-mark"
      role="status"
      data-testid="nexus-cached-history-banner"
    >
      <span className="nx-cached-badge">Cached</span>
      <span>
        {reconnecting
          ? "Showing saved messages until Nexus is back"
          : "Showing cached messages until live history loads"}
      </span>
    </div>
  );
}

/** Gateway saved history failed; these rows were read from the session's
 * PACT recording on the desktop. Same quiet mark as CachedHistoryMark. */
export function RecordingHistoryMark() {
  return (
    <div
      className="nx-cached-mark"
      role="status"
      data-testid="nexus-recording-history-mark"
      title="Gateway history is unavailable. Lens read these messages from this session's saved recording."
    >
      <span className="nx-cached-badge">From recording</span>
    </div>
  );
}

export function GatewayPushUnsupportedBanner() {
  return (
    <div className="nx-banner" role="status" data-testid="gateway-push-unsupported-banner">
      <span className="nx-banner-body">
        <span>Gateway too old for live updates</span>
        <span>Upgrade Nexus Gateway for live session, model, and lifecycle push events.</span>
      </span>
    </div>
  );
}

export function StatusBanner({
  snapshot,
  onRetry,
  onSetGateway,
}: {
  snapshot: NexusSnapshot;
  onRetry: () => void;
  onSetGateway?: (url: string | null) => Promise<void>;
}) {
  const status = snapshot.status;
  if (phoneGatewayOffline(snapshot)) return <GatewayOfflineMark phone onRetry={onRetry} />;
  if (!status) return null;
  if (status.connected) {
    if (!snapshot.gatewayOffline && snapshot.gatewayPushUnsupported) {
      return <GatewayPushUnsupportedBanner />;
    }
    return null;
  }
  if (snapshot.gatewayOffline) return <GatewayOfflineMark onRetry={onRetry} />;
  const message = !status.configured
    ? "Nexus gateway is not configured — enter a gateway URL below, or start the nexus daemon for auto-detect."
    : `Nexus gateway unreachable${status.gatewayUrl ? ` at ${status.gatewayUrl}` : ""}: ${status.error ?? "unknown error"}`;
  return (
    <div className="nx-banner" role="alert">
      <span className="nx-banner-body">
        <span>{message}</span>
      </span>
      <span className="nx-banner-actions">
        <button type="button" className="nx-ghostbtn" onClick={onRetry}>
          Retry connection
        </button>
      </span>
      {onSetGateway && <GatewayForm onSetGateway={onSetGateway} />}
    </div>
  );
}
