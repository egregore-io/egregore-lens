import { useEffect, useMemo, useRef, useState } from "react";
import {
  Info,
  Laptop,
  Lock,
  Monitor,
  Plus,
  RefreshCw,
  Smartphone,
} from "lucide-react";
import { useNexusSnapshot } from "../hooks";
import type { NexusUi } from "../runtime";
import {
  formatAuthKindLabel,
  formatDeviceError,
  formatDeviceKindLabel,
  formatRelativeTimestamp,
  useDevicesOverview,
  type DeviceKind,
  type DeviceScope,
  type OwnerDevice,
  type RemoteAccessCarrierMode,
  type RemoteAccessSettingsResult,
} from "../devicesApi";
import { usePeerLinks } from "../linksApi";
import { PairDeviceModal } from "./PairDeviceModal";
import { GatewayOfflineMark } from "./StatusBanner";

const CARRIER_OPTIONS: ReadonlyArray<{
  value: RemoteAccessCarrierMode;
  label: string;
}> = [
  { value: "none", label: "None (disabled)" },
  { value: "direct", label: "Direct HTTPS / Reverse proxy" },
  { value: "proxy", label: "Tunnel / Proxy (Tailscale, Cloudflare)" },
  { value: "relay", label: "Self-hosted relay" },
];

const DEVICE_SCOPES: ReadonlyArray<{ scope: DeviceScope; label: string }> = [
  { scope: "read", label: "Read" },
  { scope: "message", label: "Message" },
  { scope: "operate", label: "Operate" },
];

function DeviceIcon({ kind }: { kind: DeviceKind | null | undefined }) {
  if (kind === "phone") return <Smartphone size={15} aria-hidden="true" />;
  if (kind === "browser") return <Monitor size={15} aria-hidden="true" />;
  return <Laptop size={15} aria-hidden="true" />;
}

export type DevicesRemoteAccessViewProps = {
  ui: NexusUi;
  embedded?: boolean;
  onBack: () => void;
  onOpenPeerLinks?: () => void;
};

export function DevicesRemoteAccessView({
  ui,
  embedded = false,
  onBack,
  onOpenPeerLinks,
}: DevicesRemoteAccessViewProps) {
  const snapshot = useNexusSnapshot(ui.store);
  const gatewayUrl = snapshot.status?.connected
    ? snapshot.status.gatewayUrl ?? null
    : null;
  const scopeKey = [
    gatewayUrl ?? "",
    snapshot.sourceEpoch ?? 0,
    snapshot.status?.sourceGeneration?.trim() ?? "",
    snapshot.status?.writeAuthenticated === true ? "1" : "0",
    snapshot.status?.localOperatorName?.trim() ?? "",
    ui.store.cacheAuthority ?? "",
  ].join("\0");

  const { scopeId, overview, loading, error, ready, api, refresh } =
    useDevicesOverview(ui.ctx.backend, gatewayUrl, scopeKey);
  const peerState = usePeerLinks(ui.ctx.backend, gatewayUrl, scopeKey);

  const expectedScopeId = `${gatewayUrl ?? ""}\x1f${scopeKey}`;
  const scopeReady = Boolean(gatewayUrl) && ready && scopeId === expectedScopeId;

  const [pairModalOpen, setPairModalOpen] = useState(false);
  const [pairReturnFocusTo, setPairReturnFocusTo] = useState<HTMLElement | null>(null);
  const pairBtnRef = useRef<HTMLButtonElement | null>(null);
  const [confirmedRemoteAccess, setConfirmedRemoteAccess] = useState<{
    scopeId: string;
    policy: RemoteAccessSettingsResult;
  } | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [carrierMode, setCarrierMode] =
    useState<RemoteAccessCarrierMode>("none");
  const [publicUrl, setPublicUrl] = useState("");
  const [relayUrl, setRelayUrl] = useState("");
  const [policyDirty, setPolicyDirty] = useState(false);

  const mountedScopeRef = useRef(expectedScopeId);
  const latestScopeRef = useRef(expectedScopeId);
  latestScopeRef.current = expectedScopeId;

  const showToast = (message: string) => {
    setToast(message);
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => {
      setToast(null);
    }, 3_200);
  };

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (mountedScopeRef.current === expectedScopeId) return;
    mountedScopeRef.current = expectedScopeId;
    setPairModalOpen(false);
    setPairReturnFocusTo(null);
    setConfirmedRemoteAccess(null);
    setBusyKey(null);
    setActionError(null);
    setToast(null);
    setPolicyDirty(false);
    setCarrierMode("none");
    setPublicUrl("");
    setRelayUrl("");
  }, [expectedScopeId]);

  useEffect(() => {
    if (!scopeReady || !overview) return;
    setConfirmedRemoteAccess((prev) =>
      prev?.scopeId === expectedScopeId ? null : prev,
    );
    if (!policyDirty) {
      setCarrierMode(overview.remoteAccess.carrierMode);
      setPublicUrl(overview.remoteAccess.publicUrl ?? "");
      setRelayUrl(overview.remoteAccess.relayUrl ?? "");
    }
  }, [scopeReady, overview, policyDirty, expectedScopeId]);

  const activeDevices = useMemo(
    () =>
      scopeReady && overview
        ? overview.devices.filter((device) => device.status === "active")
        : [],
    [scopeReady, overview],
  );
  const revokedDevices = useMemo(
    () =>
      scopeReady && overview
        ? overview.devices.filter((device) => device.status === "revoked")
        : [],
    [scopeReady, overview],
  );
  const claimedEnrollments = useMemo(
    () =>
      scopeReady && overview
        ? overview.enrollments.filter((item) => item.status === "claimed")
        : [],
    [scopeReady, overview],
  );

  const confirmedPolicy =
    confirmedRemoteAccess?.scopeId === expectedScopeId
      ? confirmedRemoteAccess.policy
      : null;
  const remoteAccess =
    scopeReady && overview ? overview.remoteAccess : confirmedPolicy;
  const remoteAccessState: "on" | "off" | "unknown" = remoteAccess
    ? remoteAccess.enabled
      ? "on"
      : "off"
    : "unknown";
  const nodeId =
    scopeReady && overview
      ? overview.nodeId
      : confirmedPolicy
        ? confirmedPolicy.nodeId
        : "local-node";
  const signingFingerprint =
    scopeReady && overview
      ? overview.signingFingerprint
      : confirmedPolicy
        ? confirmedPolicy.signingFingerprint
        : "";

  const connectedPeerCount = useMemo(
    () =>
      peerState.ready
        ? peerState.links.filter((link) => link.status === "connected").length
        : 0,
    [peerState.ready, peerState.links],
  );

  const runAction = async (
    key: string,
    fn: () => Promise<void>,
  ): Promise<void> => {
    if (!scopeReady) return;
    const capturedScope = expectedScopeId;
    setBusyKey(key);
    setActionError(null);
    try {
      await fn();
    } catch (err) {
      if (latestScopeRef.current === capturedScope) {
        setActionError(formatDeviceError(err));
      }
      throw err;
    } finally {
      if (latestScopeRef.current === capturedScope) {
        setBusyKey(null);
      }
    }
  };

  const handleToggleRemoteAccess = async () => {
    if (!remoteAccess) return;
    const nextEnabled = !remoteAccess.enabled;
    const capturedScope = expectedScopeId;
    try {
      await runAction("toggle-ra", async () => {
        const updated = await api.updateRemoteAccess({ enabled: nextEnabled });
        if (latestScopeRef.current === capturedScope) {
          setConfirmedRemoteAccess({ scopeId: capturedScope, policy: updated });
        }
        await refresh();
        showToast(
          updated.enabled
            ? `Remote access turned On for ${updated.nodeId} (rev ${updated.policyRevision}).`
            : `Remote access Off on ${updated.nodeId} — device streams closed (4403); peer links stay up.`,
        );
      });
    } catch {
      // Action error banner already populated.
    }
  };

  const handleSavePolicy = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!remoteAccess) return;
    const capturedScope = expectedScopeId;
    try {
      await runAction("save-ra", async () => {
        const updated = await api.updateRemoteAccess({
          enabled: remoteAccess.enabled,
          carrierMode,
          publicUrl: publicUrl.trim() ? publicUrl.trim() : null,
          relayUrl: relayUrl.trim() ? relayUrl.trim() : null,
        });
        if (latestScopeRef.current === capturedScope) {
          setConfirmedRemoteAccess({ scopeId: capturedScope, policy: updated });
        }
        setPolicyDirty(false);
        await refresh();
        showToast(
          `Saved remote access policy on ${updated.nodeId} (rev ${updated.policyRevision}).`,
        );
      });
    } catch {
      // Action error banner already populated.
    }
  };

  const handleApproveEnrollment = async (
    enrollmentId: string,
    confirmationCode: string,
  ) => {
    await runAction(`approve:${enrollmentId}`, async () => {
      const result = await api.approveEnrollment(
        enrollmentId,
        confirmationCode,
      );
      await refresh();
      showToast(
        `Approved ${result.device.label} with Read-only default.`,
      );
    });
  };

  const handleRefuseEnrollment = async (enrollmentId: string) => {
    await runAction(`refuse:${enrollmentId}`, async () => {
      await api.refuseEnrollment(enrollmentId);
      await refresh();
      showToast("Enrollment claim refused. Single-use pairing token invalidated.");
    });
  };

  const handleToggleScope = async (
    device: OwnerDevice,
    targetScope: DeviceScope,
  ) => {
    const nextSet = new Set<DeviceScope>(device.scopes);
    if (nextSet.has(targetScope)) {
      nextSet.delete(targetScope);
    } else {
      nextSet.add(targetScope);
    }
    const knownOrder: DeviceScope[] = ["read", "message", "operate"];
    const ordered: DeviceScope[] = [
      ...knownOrder.filter((scope) => nextSet.has(scope)),
      ...[...nextSet].filter((scope) => !knownOrder.includes(scope)),
    ];

    try {
      await runAction(`grants:${device.deviceId}`, async () => {
        await api.updateDeviceGrants(device.deviceId, ordered);
        await refresh();
        showToast(`Updated capabilities for ${device.label}.`);
      });
    } catch {
      // Action error banner already populated.
    }
  };

  const handleRevokeDevice = async (device: OwnerDevice) => {
    try {
      await runAction(`revoke:${device.deviceId}`, async () => {
        await api.revokeDevice(device.deviceId);
        await refresh();
        showToast(
          `Revoked ${device.label} — active WS/SSE stream closed immediately (4403).`,
        );
      });
    } catch {
      // Action error banner already populated.
    }
  };

  const handleEnableRemoteAccessFromModal = async (): Promise<boolean> => {
    const capturedScope = expectedScopeId;
    const updated = await api.updateRemoteAccess({ enabled: true });
    if (latestScopeRef.current === capturedScope) {
      setConfirmedRemoteAccess({ scopeId: capturedScope, policy: updated });
    }
    const refreshed = await refresh();
    return Boolean(refreshed);
  };

  const handleIssueEnrollmentFromModal = async () => {
    const issued = await api.issueEnrollment();
    await refresh();
    return issued;
  };

  return (
    <div
      className={embedded ? "nx-dev-embedded" : "nx-dash nx-links-page"}
      data-testid="nexus-devices-view"
    >
      {snapshot.gatewayOffline ? (
        <GatewayOfflineMark onRetry={() => void ui.store.refresh()} />
      ) : null}

      <div className="nx-dash-sect">
        {!embedded ? (
          <div className="nx-crumb">
            <button type="button" className="nx-ghostbtn" onClick={onBack}>
              Nexus
            </button>
            <span>/</span>
            <span>Machines &amp; Devices</span>
          </div>
        ) : null}

        <div className="nx-links-header">
          <div>
            <h3>Devices &amp; Remote access</h3>
            <p className="nx-links-lede">
              Manage human owner devices and per-node remote access policy.
            </p>
          </div>
          <div className="nx-links-header-actions">
            {onOpenPeerLinks ? (
              <button
                type="button"
                className="nx-btn nx-btn-ghost"
                data-testid="devices-open-peer-links"
                onClick={onOpenPeerLinks}
              >
                <span>Peer links</span>
              </button>
            ) : null}
            <button
              type="button"
              className="nx-btn nx-btn-ghost"
              onClick={() => void refresh()}
              disabled={loading || busyKey !== null || !gatewayUrl}
            >
              <RefreshCw size={13} aria-hidden="true" />
              <span>Refresh</span>
            </button>
            <button
              ref={pairBtnRef}
              type="button"
              className="nx-btn nx-btn-primary"
              data-testid="devices-pair-btn"
              disabled={!scopeReady || busyKey !== null}
              onClick={() => {
                setPairReturnFocusTo(
                  pairBtnRef.current ??
                    (document.activeElement instanceof HTMLElement &&
                    document.activeElement !== document.body
                      ? document.activeElement
                      : null),
                );
                setPairModalOpen(true);
              }}
            >
              <Plus size={13} aria-hidden="true" />
              <span>Pair a device</span>
            </button>
          </div>
        </div>

        {error ? (
          <div
            className="nx-links-note nx-links-note--bad"
            role="alert"
            data-testid="devices-error"
          >
            <span>{error}</span>
          </div>
        ) : null}

        {actionError ? (
          <div
            className="nx-links-note nx-links-note--bad"
            role="alert"
            data-testid="devices-action-error"
          >
            <span>{actionError}</span>
          </div>
        ) : null}

        {/* 1. Remote Access Policy (T-957) */}
        <section aria-labelledby="devices-ra-heading">
          <div className="nx-dev-sec-head">
            <span className="nx-sec-label" id="devices-ra-heading">
              Remote access policy (T-957)
            </span>
          </div>

          <div className="nx-dev-panel" data-testid="devices-remote-access-card">
            {loading && !remoteAccess ? (
              <div className="nx-dev-empty">Loading remote access policy…</div>
            ) : remoteAccess ? (
              <>
                <div className="nx-dev-panel-head">
                  <div className="nx-dev-panel-copy">
                    <div className="nx-dev-title-line">
                      <span>
                        Remote access on <code>{nodeId}</code>
                      </span>
                      <span
                        className={`nx-dev-pill${remoteAccess.enabled ? " nx-dev-pill-good" : ""}`}
                        data-testid="ra-status-pill"
                      >
                        <span
                          className={`nx-dev-dot${remoteAccess.enabled ? " is-on" : ""}`}
                          aria-hidden="true"
                        />
                        <span>
                          {remoteAccess.enabled
                            ? "On — owner devices allowed"
                            : "Off (default)"}
                        </span>
                      </span>
                    </div>
                    <div className="nx-dev-meta">
                      <span>
                        Policy <code>rev {remoteAccess.policyRevision}</code>
                      </span>
                      <span>·</span>
                      <span>
                        Node key <code>{signingFingerprint}</code>
                      </span>
                    </div>
                  </div>
                  <div className="nx-dev-toggle-box">
                    <span className="nx-dev-toggle-state">
                      {remoteAccess.enabled ? "On" : "Off"}
                    </span>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={remoteAccess.enabled}
                      aria-label="Toggle Remote access"
                      data-testid="ra-switch"
                      data-on={remoteAccess.enabled ? "true" : undefined}
                      className="nx-switch"
                      disabled={busyKey !== null}
                      onClick={() => void handleToggleRemoteAccess()}
                    />
                  </div>
                </div>

                <form
                  className="nx-dev-field-grid"
                  onSubmit={(event) => void handleSavePolicy(event)}
                >
                  <label className="nx-links-field">
                    <span>Carrier (relay-agnostic)</span>
                    <select
                      aria-label="Carrier"
                      value={carrierMode}
                      disabled={busyKey !== null}
                      onChange={(event) => {
                        setCarrierMode(
                          event.target.value as RemoteAccessCarrierMode,
                        );
                        setPolicyDirty(true);
                      }}
                    >
                      {CARRIER_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  </label>

                  <label className="nx-links-field">
                    <span>Public endpoint URL</span>
                    <input
                      type="text"
                      aria-label="Public endpoint URL"
                      className="nx-dev-mono-input"
                      value={publicUrl}
                      placeholder="https://nexus.example.ts.net"
                      disabled={busyKey !== null}
                      onChange={(event) => {
                        setPublicUrl(event.target.value);
                        setPolicyDirty(true);
                      }}
                    />
                  </label>

                  <label className="nx-links-field">
                    <span>Relay URL</span>
                    <input
                      type="text"
                      aria-label="Relay URL"
                      className="nx-dev-mono-input"
                      value={relayUrl}
                      placeholder="wss://relay.example.com"
                      disabled={busyKey !== null}
                      onChange={(event) => {
                        setRelayUrl(event.target.value);
                        setPolicyDirty(true);
                      }}
                    />
                  </label>

                  <div className="nx-dev-save-cell">
                    <button
                      type="submit"
                      className="nx-btn nx-btn-primary"
                      data-testid="ra-save-btn"
                      disabled={busyKey !== null}
                    >
                      {busyKey === "save-ra" ? "Saving…" : "Save"}
                    </button>
                  </div>
                </form>

                <div className="nx-dev-panel-foot">
                  <div className="nx-links-note">
                    <Info size={14} aria-hidden="true" />
                    <span>
                      <strong>Controls owner-device (human) access only.</strong>{" "}
                      Node-to-node agent peer links stay connected when Off.
                      Turning Remote access Off closes active device WS/SSE
                      streams immediately with code <code>4403</code>.
                    </span>
                  </div>
                </div>
              </>
            ) : error ? (
              <div className="nx-dev-row" data-testid="devices-ra-retry-row">
                <span className="nx-dev-meta-inline">
                  Could not load remote access status.
                </span>
                <button
                  type="button"
                  className="nx-btn nx-btn-ghost nx-btn-sm"
                  onClick={() => void refresh()}
                >
                  Retry
                </button>
              </div>
            ) : null}
          </div>
        </section>

        {/* 2. Pending Device Approvals (T-956) */}
        <section aria-labelledby="devices-pending-heading">
          <div className="nx-dev-sec-head">
            <span className="nx-sec-label" id="devices-pending-heading">
              Pending device approvals (T-956)
            </span>
            <span
              className={`nx-dev-pill${claimedEnrollments.length > 0 ? " nx-dev-pill-accent" : ""}`}
              data-testid="pending-count-pill"
            >
              {claimedEnrollments.length} waiting
            </span>
          </div>

          {claimedEnrollments.length === 0 ? (
            <div className="nx-links-note" data-testid="pending-empty">
              <span>No pending enrollment claims.</span>
            </div>
          ) : (
            <div className="nx-dev-stack" data-testid="pending-list">
              {claimedEnrollments.map((claim) => {
                const claimedRel = formatRelativeTimestamp(claim.claimedAt);
                const busy =
                  busyKey === `approve:${claim.enrollmentId}` ||
                  busyKey === `refuse:${claim.enrollmentId}`;
                return (
                  <div
                    key={claim.enrollmentId}
                    className="nx-dev-pending-card"
                    data-testid={`pending-claim-${claim.enrollmentId}`}
                  >
                    <div className="nx-dev-ident">
                      <span className="nx-dev-icon" aria-hidden="true">
                        <DeviceIcon kind={claim.deviceKind} />
                      </span>
                      <div className="nx-dev-ident-copy">
                        <div className="nx-dev-title-line">
                          <span>{claim.label ?? "Pending device"}</span>
                          <span className="nx-dev-pending-code">
                            {claim.confirmationCode}
                          </span>
                          <span className="nx-dev-pill">Read-only default</span>
                        </div>
                        <div className="nx-dev-meta">
                          {claimedRel ? <span>Claimed {claimedRel}</span> : null}
                          {claimedRel ? <span>·</span> : null}
                          <span>
                            Key: <code>{formatAuthKindLabel(claim.authKind)}</code>
                          </span>
                          <span>·</span>
                          <span>
                            Match <code>{claim.confirmationCode}</code> on device
                            screen
                          </span>
                        </div>
                      </div>
                    </div>
                    <div className="nx-dev-actions">
                      <button
                        type="button"
                        className="nx-btn nx-btn-ghost"
                        disabled={busy || busyKey !== null}
                        onClick={() =>
                          void handleRefuseEnrollment(claim.enrollmentId)
                        }
                      >
                        Refuse
                      </button>
                      <button
                        type="button"
                        className="nx-btn nx-btn-primary"
                        disabled={busy || busyKey !== null}
                        onClick={() =>
                          void handleApproveEnrollment(
                            claim.enrollmentId,
                            claim.confirmationCode,
                          )
                        }
                      >
                        Approve (Read-only)
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* 3. Paired Owner Devices (T-956) */}
        <section aria-labelledby="devices-paired-heading">
          <div className="nx-dev-sec-head">
            <span className="nx-sec-label" id="devices-paired-heading">
              Paired owner devices (T-956)
            </span>
            <span className="nx-dev-pill" data-testid="paired-count-pill">
              {activeDevices.length} paired
            </span>
          </div>

          <div className="nx-dev-panel nx-dev-divide" data-testid="paired-list">
            {activeDevices.length === 0 ? (
              <div className="nx-dev-empty">No paired owner devices yet.</div>
            ) : (
              activeDevices.map((device) => {
                const seenRel = formatRelativeTimestamp(device.lastSeenAt);
                const approvedRel = formatRelativeTimestamp(device.approvedAt);
                const policyAllowed = remoteAccessState === "on";
                const policyLabel =
                  remoteAccessState === "on"
                    ? "Allowed (Remote access On)"
                    : remoteAccessState === "off"
                      ? "Blocked (Remote access Off)"
                      : "Status unknown";
                const deviceBusy =
                  busyKey === `grants:${device.deviceId}` ||
                  busyKey === `revoke:${device.deviceId}`;

                return (
                  <div
                    key={device.deviceId}
                    className="nx-dev-card"
                    data-testid={`paired-device-${device.deviceId}`}
                  >
                    <div className="nx-dev-top">
                      <div className="nx-dev-ident">
                        <span className="nx-dev-icon" aria-hidden="true">
                          <DeviceIcon kind={device.deviceKind} />
                        </span>
                        <div className="nx-dev-ident-copy">
                          <div className="nx-dev-title-line">
                            <span>{device.label}</span>
                            <span
                              className={`nx-dev-pill${policyAllowed ? " nx-dev-pill-good" : ""}`}
                              data-testid={`device-stream-pill-${device.deviceId}`}
                            >
                              <span
                                className={`nx-dev-dot${policyAllowed ? " is-on" : ""}`}
                                aria-hidden="true"
                              />
                              <span>{policyLabel}</span>
                            </span>
                          </div>
                          <div className="nx-dev-meta">
                            <span>{formatDeviceKindLabel(device.deviceKind)}</span>
                            <span>·</span>
                            <span>
                              Key: <code>{formatAuthKindLabel(device.authKind)}</code>
                            </span>
                            <span>·</span>
                            <span>
                              {seenRel
                                ? `Last seen ${seenRel}`
                                : approvedRel
                                  ? `Paired ${approvedRel}`
                                  : "Paired"}
                            </span>
                          </div>
                        </div>
                      </div>

                      <div className="nx-dev-actions">
                        <button
                          type="button"
                          className="nx-btn nx-btn-danger nx-btn-sm"
                          disabled={deviceBusy || busyKey !== null}
                          onClick={() => void handleRevokeDevice(device)}
                        >
                          Revoke
                        </button>
                      </div>
                    </div>

                    <div className="nx-dev-caps-bar">
                      <div className="nx-dev-caps-list">
                        {DEVICE_SCOPES.map(({ scope, label }) => {
                          const enabled = device.scopes.includes(scope);
                          return (
                            <label key={scope} className="nx-dev-cap-toggle">
                              <button
                                type="button"
                                role="switch"
                                aria-checked={enabled}
                                className="nx-switch"
                                data-on={enabled ? "true" : undefined}
                                disabled={deviceBusy || busyKey !== null}
                                aria-label={`Toggle ${label} capability for ${device.label}`}
                                onClick={() =>
                                  void handleToggleScope(device, scope)
                                }
                              />
                              <span>{label}</span>
                            </label>
                          );
                        })}
                      </div>

                      <span className="nx-dev-approval-lock">
                        <Lock size={12} aria-hidden="true" />
                        <span>
                          Permission approvals disabled until T-976 review
                          contract
                        </span>
                      </span>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </section>

        {/* 4. Revoked Devices */}
        <section aria-labelledby="devices-revoked-heading">
          <div className="nx-dev-sec-head">
            <span className="nx-sec-label" id="devices-revoked-heading">
              Revoked devices
            </span>
            <span className="nx-dev-pill" data-testid="revoked-count-pill">
              {revokedDevices.length} revoked
            </span>
          </div>

          <div className="nx-dev-panel nx-dev-divide" data-testid="revoked-list">
            {revokedDevices.length === 0 ? (
              <div className="nx-dev-empty">No revoked devices.</div>
            ) : (
              revokedDevices.map((device) => {
                const revokedRel = formatRelativeTimestamp(device.revokedAt);
                return (
                  <div
                    key={device.deviceId}
                    className="nx-dev-row nx-dev-revoked-row"
                    data-testid={`revoked-device-${device.deviceId}`}
                  >
                    <div className="nx-dev-ident-copy">
                      <div className="nx-dev-title-line">
                        <span>{device.label}</span>
                        <span className="nx-dev-pill nx-dev-pill-bad">
                          Revoked · WS 4403 closed
                        </span>
                      </div>
                      <div className="nx-dev-meta">
                        <span>
                          Key: <code>{formatAuthKindLabel(device.authKind)}</code>
                        </span>
                        {revokedRel ? (
                          <>
                            <span>·</span>
                            <span>Revoked {revokedRel}</span>
                          </>
                        ) : null}
                        <span>·</span>
                        <span>
                          {device.revokedReason ||
                            "Immediate session termination enforced"}
                        </span>
                      </div>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </section>

        {/* 5. Node-to-Node Agent Peer Links (Compact Reference) */}
        <details className="nx-dev-peer-details" data-testid="devices-peer-details">
          <summary>
            <span>
              Node-to-node agent peer links ({peerState.links.length}{" "}
              {peerState.links.length === 1 ? "machine" : "machines"})
            </span>
            <span
              className={`nx-dev-pill${connectedPeerCount > 0 ? " nx-dev-pill-good" : ""}`}
            >
              <span
                className={`nx-dev-dot${connectedPeerCount > 0 ? " is-on" : ""}`}
                aria-hidden="true"
              />
              <span>
                {connectedPeerCount > 0
                  ? `${connectedPeerCount} connected · unaffected by Remote access Off`
                  : "Connected · unaffected by Remote access Off"}
              </span>
            </span>
          </summary>

          <div className="nx-dev-peer-body nx-dev-divide">
            {peerState.localNode ? (
              <div className="nx-dev-row">
                <div className="nx-dev-ident-copy">
                  <div className="nx-dev-title-line">
                    <span>{peerState.localNode}</span>
                    <span className="nx-dev-pill">This machine</span>
                  </div>
                </div>
              </div>
            ) : null}
            {peerState.links.map((link) => (
              <div key={link.node} className="nx-dev-row">
                <div className="nx-dev-ident-copy">
                  <div className="nx-dev-title-line">
                    <span>{link.node}</span>
                    <span className="nx-dev-pill">
                      {link.mode === "talk" ? "Talk only" : "Owner link"}
                    </span>
                  </div>
                  <div className="nx-dev-meta">
                    <span>
                      Node-to-node peer bus remains connected even when owner
                      Remote access is Off
                    </span>
                  </div>
                </div>
                <span
                  className={`nx-dev-pill${link.status === "connected" ? " nx-dev-pill-good" : ""}`}
                >
                  <span
                    className={`nx-dev-dot${link.status === "connected" ? " is-on" : ""}`}
                    aria-hidden="true"
                  />
                  <span>
                    {link.status === "connected" ? "Connected" : link.status}
                  </span>
                </span>
              </div>
            ))}
            {onOpenPeerLinks ? (
              <div className="nx-dev-row">
                <button
                  type="button"
                  className="nx-btn nx-btn-ghost nx-btn-sm"
                  onClick={onOpenPeerLinks}
                >
                  Open Peer Links
                </button>
              </div>
            ) : null}
          </div>
        </details>
      </div>

      <PairDeviceModal
        open={pairModalOpen}
        nodeId={nodeId}
        signingFingerprint={signingFingerprint}
        remoteAccessState={remoteAccessState}
        publicUrl={remoteAccess?.publicUrl ?? null}
        relayUrl={remoteAccess?.relayUrl ?? null}
        overviewError={error}
        enrollments={overview?.enrollments ?? []}
        returnFocusTo={pairReturnFocusTo ?? pairBtnRef.current}
        onClose={() => setPairModalOpen(false)}
        onEnableRemoteAccess={handleEnableRemoteAccessFromModal}
        onIssueEnrollment={handleIssueEnrollmentFromModal}
        onRefreshOverview={refresh}
        onApproveEnrollment={handleApproveEnrollment}
        onRefuseEnrollment={handleRefuseEnrollment}
      />

      {toast ? (
        <div
          className="nx-dev-toast"
          role="status"
          aria-live="polite"
          data-testid="devices-toast"
        >
          <span>{toast}</span>
        </div>
      ) : null}
    </div>
  );
}
