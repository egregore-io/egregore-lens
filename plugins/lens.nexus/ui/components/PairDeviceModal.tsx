import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, Copy, ExternalLink, Info, RefreshCw, Shield } from "lucide-react";
import { ModalDialog } from "@/ui/design/patterns/frames";
import {
  formatAuthKindLabel,
  formatCountdownMmSs,
  formatDeviceError,
  type DeviceEnrollment,
  type DevicesOverview,
  type IssuedEnrollment,
} from "../devicesApi";
import { buildQrSvgGeometry } from "../qrSvg";

const POLL_INTERVAL_MS = 1_500;

function resolvePairingBaseUrl(
  issued: IssuedEnrollment | null,
  publicUrl?: string | null,
  relayUrl?: string | null,
): { baseUrl: string | null; hasPublicUrl: boolean } {
  const qrPublic = issued?.qrPayload.publicUrl?.trim() || "";
  const policyPublic = publicUrl?.trim() || "";
  const directPublic = qrPublic || policyPublic;
  if (directPublic) {
    return { baseUrl: directPublic, hasPublicUrl: true };
  }
  const policyRelay = relayUrl?.trim() || "";
  if (policyRelay) {
    const normalizedRelay = policyRelay
      .replace(/^wss:/i, "https:")
      .replace(/^ws:/i, "http:");
    return { baseUrl: normalizedRelay, hasPublicUrl: false };
  }
  return { baseUrl: null, hasPublicUrl: false };
}

export type PairDeviceModalProps = {
  open: boolean;
  nodeId: string;
  signingFingerprint: string;
  remoteAccessState: "on" | "off" | "unknown";
  publicUrl?: string | null;
  relayUrl?: string | null;
  overviewError?: string | null;
  enrollments: readonly DeviceEnrollment[];
  returnFocusTo?: HTMLElement | null;
  onClose: () => void;
  onEnableRemoteAccess: () => Promise<boolean | void>;
  onIssueEnrollment: () => Promise<IssuedEnrollment>;
  onRefreshOverview: () => Promise<DevicesOverview | null | void>;
  onApproveEnrollment: (
    enrollmentId: string,
    confirmationCode: string,
  ) => Promise<void>;
  onRefuseEnrollment: (enrollmentId: string) => Promise<void>;
};

export function PairDeviceModal({
  open,
  nodeId,
  signingFingerprint,
  remoteAccessState,
  publicUrl,
  relayUrl,
  overviewError,
  enrollments,
  returnFocusTo,
  onClose,
  onEnableRemoteAccess,
  onIssueEnrollment,
  onRefreshOverview,
  onApproveEnrollment,
  onRefuseEnrollment,
}: PairDeviceModalProps) {
  const [issued, setIssued] = useState<IssuedEnrollment | null>(null);
  const [hadTrackedEnrollment, setHadTrackedEnrollment] = useState(false);
  const [issuing, setIssuing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedTarget, setCopiedTarget] = useState<"code" | "url" | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const sessionIdRef = useRef(0);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const fallbackReturnFocusRef = useRef<HTMLElement | null>(null);

  const startIssuingEnrollment = async (sessionId: number) => {
    setIssuing(true);
    setError(null);
    setHadTrackedEnrollment(false);
    setCopiedTarget(null);
    try {
      const next = await onIssueEnrollment();
      if (sessionIdRef.current !== sessionId) return;
      setHadTrackedEnrollment(false);
      setIssued(next);
      setNow(Date.now());
    } catch (err) {
      if (sessionIdRef.current !== sessionId) return;
      setError(formatDeviceError(err));
    } finally {
      if (sessionIdRef.current === sessionId) {
        setIssuing(false);
      }
    }
  };

  useEffect(() => {
    const sessionId = ++sessionIdRef.current;
    if (!open) {
      fallbackReturnFocusRef.current = null;
      setIssued(null);
      setHadTrackedEnrollment(false);
      setIssuing(false);
      setBusy(false);
      setError(null);
      setCopiedTarget(null);
      return;
    }
    if (
      returnFocusTo === undefined &&
      document.activeElement instanceof HTMLElement &&
      document.activeElement !== document.body
    ) {
      fallbackReturnFocusRef.current = document.activeElement;
    }
    setIssued(null);
    setHadTrackedEnrollment(false);
    setBusy(false);
    setError(null);
    setCopiedTarget(null);
    setNow(Date.now());
    if (remoteAccessState === "on" && !overviewError) {
      void startIssuingEnrollment(sessionId);
    }
    return () => {
      sessionIdRef.current += 1;
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
    // Only re-initialize enrollment lifecycle when the modal opens/closes;
    // enabling Remote access from the guard issues explicitly in handleTurnOnRemoteAccess.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  const trackedEnrollment = useMemo(() => {
    if (!issued) return null;
    return (
      enrollments.find((item) => item.enrollmentId === issued.enrollmentId) ?? null
    );
  }, [enrollments, issued]);

  useEffect(() => {
    if (trackedEnrollment) {
      setHadTrackedEnrollment(true);
    }
  }, [trackedEnrollment]);

  const trackedStatus = trackedEnrollment?.status ?? null;
  const isClaimed = trackedStatus === "claimed";
  const enrollmentDisappeared = Boolean(
    issued && hadTrackedEnrollment && !trackedEnrollment,
  );
  const isResolvedExternally =
    trackedStatus === "approved" ||
    trackedStatus === "refused" ||
    trackedStatus === "expired" ||
    enrollmentDisappeared;
  const shouldPoll = Boolean(
    open &&
      issued &&
      !isResolvedExternally &&
      (trackedStatus === null ||
        trackedStatus === "issued" ||
        trackedStatus === "claimed"),
  );

  // Live countdown while Step 1 is waiting for a claim.
  useEffect(() => {
    if (!open || !issued || isClaimed || isResolvedExternally) return;
    const id = setInterval(() => {
      setNow(Date.now());
    }, 1_000);
    return () => clearInterval(id);
  }, [open, issued, isClaimed, isResolvedExternally]);

  // Poll overview while the active enrollment is unresolved ("issued" or "claimed").
  useEffect(() => {
    if (!shouldPoll) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      if (cancelled) return;
      try {
        await onRefreshOverview();
      } catch {
        // Overview errors surface via the parent banner; keep polling while open.
      }
      if (cancelled) return;
      timer = setTimeout(() => void tick(), POLL_INTERVAL_MS);
    };
    timer = setTimeout(() => void tick(), POLL_INTERVAL_MS);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [shouldPoll, onRefreshOverview]);

  const { baseUrl, hasPublicUrl } = useMemo(
    () => resolvePairingBaseUrl(issued, publicUrl, relayUrl),
    [issued, publicUrl, relayUrl],
  );

  const pairingUrl = useMemo(() => {
    if (!issued || !baseUrl) return null;
    return `${baseUrl.replace(/\/+$/, "")}/login?mode=device&pair=${encodeURIComponent(issued.pairingCode)}`;
  }, [issued, baseUrl]);

  const qrGeometry = useMemo(() => {
    if (!pairingUrl) return null;
    try {
      return buildQrSvgGeometry(pairingUrl);
    } catch {
      return null;
    }
  }, [pairingUrl]);

  if (!open) return null;

  const showRefreshRetry = Boolean(
    !issued &&
      !issuing &&
      remoteAccessState !== "off" &&
      (overviewError || remoteAccessState === "unknown"),
  );
  const showGuard = !issued && !showRefreshRetry && remoteAccessState === "off";

  const title = showGuard
    ? "Remote access required"
    : showRefreshRetry
      ? "Could not refresh device status"
      : isResolvedExternally
        ? trackedStatus === "approved"
          ? "Device approved"
          : trackedStatus === "refused"
            ? "Pairing refused"
            : "Pairing code expired"
        : isClaimed
          ? "Confirm device match"
          : `Pair a device to ${nodeId}`;

  const totalTtlMs = issued
    ? Math.max(1_000, issued.expiresAt - issued.createdAt)
    : 1_000;
  const remainingMs = issued ? Math.max(0, issued.expiresAt - now) : 0;
  const remainingPct = Math.max(
    0,
    Math.min(100, Math.round((remainingMs / totalTtlMs) * 100)),
  );
  const expiredLocally = Boolean(issued && remainingMs <= 0);

  const handleTurnOnRemoteAccess = async () => {
    const sessionId = sessionIdRef.current;
    setBusy(true);
    setError(null);
    try {
      const refreshedOk = await onEnableRemoteAccess();
      if (sessionIdRef.current !== sessionId) return;
      if (refreshedOk !== false) {
        await startIssuingEnrollment(sessionId);
      }
    } catch (err) {
      if (sessionIdRef.current !== sessionId) return;
      setError(formatDeviceError(err));
    } finally {
      if (sessionIdRef.current === sessionId) {
        setBusy(false);
      }
    }
  };

  const handleRetryRefresh = async () => {
    const sessionId = sessionIdRef.current;
    setBusy(true);
    setError(null);
    try {
      const refreshed = await onRefreshOverview();
      if (sessionIdRef.current !== sessionId) return;
      if (
        refreshed &&
        typeof refreshed === "object" &&
        refreshed.remoteAccess.enabled
      ) {
        await startIssuingEnrollment(sessionId);
      }
    } catch (err) {
      if (sessionIdRef.current !== sessionId) return;
      setError(formatDeviceError(err));
    } finally {
      if (sessionIdRef.current === sessionId) {
        setBusy(false);
      }
    }
  };

  const copyValue = async (
    text: string,
    target: "code" | "url",
    errorMessage: string,
  ) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedTarget(target);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopiedTarget(null), 1_800);
    } catch {
      setError(errorMessage);
    }
  };

  const handleApprove = async () => {
    if (!issued) return;
    const code =
      trackedEnrollment?.confirmationCode ?? issued.confirmationCode;
    const sessionId = sessionIdRef.current;
    setBusy(true);
    setError(null);
    try {
      await onApproveEnrollment(issued.enrollmentId, code);
      if (sessionIdRef.current !== sessionId) return;
      onClose();
    } catch (err) {
      if (sessionIdRef.current !== sessionId) return;
      setError(formatDeviceError(err));
      try {
        await onRefreshOverview();
      } catch {
        // Overview errors surface via parent banner; keep approval error visible.
      }
    } finally {
      if (sessionIdRef.current === sessionId) {
        setBusy(false);
      }
    }
  };

  const handleRefuse = async () => {
    if (!issued) return;
    const sessionId = sessionIdRef.current;
    setBusy(true);
    setError(null);
    try {
      await onRefuseEnrollment(issued.enrollmentId);
      if (sessionIdRef.current !== sessionId) return;
      onClose();
    } catch (err) {
      if (sessionIdRef.current !== sessionId) return;
      setError(formatDeviceError(err));
      try {
        await onRefreshOverview();
      } catch {
        // Overview errors surface via parent banner; keep refusal error visible.
      }
    } finally {
      if (sessionIdRef.current === sessionId) {
        setBusy(false);
      }
    }
  };

  const resolvedReturnFocusTo =
    returnFocusTo !== undefined
      ? returnFocusTo
      : fallbackReturnFocusRef.current;

  const modalNode = (
    <ModalDialog
      open
      title={title}
      onClose={onClose}
      returnFocusTo={resolvedReturnFocusTo}
      panelClassName="nx-modal-panel nx-dev-modal-panel"
      panelProps={{ "data-testid": "pair-device-modal" }}
      footer={
        showGuard ? (
          <div className="nx-modal-actions">
            <button
              type="button"
              className="nx-btn nx-btn-ghost"
              disabled={busy}
              onClick={onClose}
            >
              Back to Devices
            </button>
            <button
              type="button"
              className="nx-btn nx-btn-primary"
              disabled={busy}
              data-testid="pair-modal-enable-remote-access"
              onClick={() => void handleTurnOnRemoteAccess()}
            >
              {busy ? "Turning on…" : "Turn Remote access On"}
            </button>
          </div>
        ) : showRefreshRetry ? (
          <div className="nx-modal-actions">
            <button
              type="button"
              className="nx-btn nx-btn-ghost"
              disabled={busy || issuing}
              onClick={onClose}
            >
              Close
            </button>
            <button
              type="button"
              className="nx-btn nx-btn-primary"
              disabled={busy || issuing}
              data-testid="pair-modal-retry-refresh"
              onClick={() => void handleRetryRefresh()}
            >
              <RefreshCw size={13} aria-hidden="true" />
              <span>{busy || issuing ? "Retrying…" : "Retry"}</span>
            </button>
          </div>
        ) : isResolvedExternally ? (
          <div className="nx-modal-actions">
            <button
              type="button"
              className="nx-btn nx-btn-ghost"
              onClick={onClose}
            >
              {trackedStatus === "approved" ? "Done" : "Close"}
            </button>
            {trackedStatus !== "approved" ? (
              <button
                type="button"
                className="nx-btn nx-btn-primary"
                disabled={issuing}
                onClick={() => void startIssuingEnrollment(sessionIdRef.current)}
              >
                {issuing ? "Generating…" : "Generate new code"}
              </button>
            ) : null}
          </div>
        ) : isClaimed && trackedEnrollment ? (
          <div className="nx-modal-actions">
            <button
              type="button"
              className="nx-btn nx-btn-ghost"
              disabled={busy}
              data-testid="pair-modal-refuse"
              onClick={() => void handleRefuse()}
            >
              Refuse
            </button>
            <button
              type="button"
              className="nx-btn nx-btn-primary"
              disabled={busy}
              data-testid="pair-modal-approve"
              onClick={() => void handleApprove()}
            >
              {busy ? "Approving…" : "Approve device"}
            </button>
          </div>
        ) : (
          <div className="nx-modal-actions">
            <button
              type="button"
              className="nx-btn nx-btn-ghost"
              onClick={onClose}
            >
              Cancel
            </button>
            {expiredLocally || error ? (
              <button
                type="button"
                className="nx-btn nx-btn-primary"
                disabled={issuing}
                onClick={() => void startIssuingEnrollment(sessionIdRef.current)}
              >
                {issuing ? "Generating…" : "Generate new code"}
              </button>
            ) : null}
          </div>
        )
      }
    >
      <div className="nx-dev-modal-stack">
        {showGuard ? (
          <div className="nx-dev-guard-card" data-testid="pair-modal-guard">
            <div className="nx-dev-guard-badges">
              <span className="nx-dev-pill nx-dev-pill-warn">
                Remote access is Off
              </span>
              <span className="nx-dev-meta-inline">
                on <code>{nodeId}</code>
              </span>
            </div>
            <h3>Turn Remote access On before pairing a device</h3>
            <p>
              Owner-device pairing issues an enrollment URL and key bound to{" "}
              <code>{nodeId}</code>&apos;s remote endpoint. Keep Remote access Off
              if you only use node-to-node agent peer links.
            </p>
          </div>
        ) : showRefreshRetry ? (
          <div
            className="nx-dev-modal-stack"
            data-testid="pair-modal-refresh-error"
          >
            <div className="nx-links-note nx-links-note--bad" role="alert">
              <span>
                Could not refresh device status
                {overviewError ? `: ${overviewError}` : "."}
              </span>
            </div>
            <div className="nx-links-note">
              <Info size={14} aria-hidden="true" />
              <span>
                {remoteAccessState === "on"
                  ? "Remote access is On. Retry refreshing device status before issuing a pairing code."
                  : "Retry refreshing device status from the gateway before pairing."}
              </span>
            </div>
          </div>
        ) : issued && isResolvedExternally ? (
          <div
            className="nx-dev-confirm-box"
            role="status"
            data-testid="pair-modal-terminal"
          >
            <span
              className={`nx-dev-pill ${
                trackedStatus === "approved"
                  ? "nx-dev-pill-good"
                  : trackedStatus === "refused"
                    ? "nx-dev-pill-bad"
                    : "nx-dev-pill-warn"
              }`}
            >
              {trackedStatus === "approved"
                ? "Approved"
                : trackedStatus === "refused"
                  ? "Refused"
                  : enrollmentDisappeared
                    ? "Unavailable"
                    : "Expired"}
            </span>
            {trackedEnrollment?.label ? (
              <div className="nx-dev-confirm-device-row">
                <strong>{trackedEnrollment.label}</strong>
              </div>
            ) : null}
            <p className="nx-dev-confirm-prompt">
              {trackedStatus === "approved"
                ? `Enrollment ${issued.enrollmentId} was approved.`
                : trackedStatus === "refused"
                  ? `Enrollment ${issued.enrollmentId} was refused. This pairing code is no longer valid.`
                  : enrollmentDisappeared
                    ? `Enrollment ${issued.enrollmentId} is no longer active.`
                    : `Enrollment ${issued.enrollmentId} expired before approval.`}
            </p>
          </div>
        ) : isClaimed && trackedEnrollment ? (
          <div className="nx-dev-modal-stack" data-testid="pair-modal-step2">
            <div className="nx-dev-confirm-box">
              <div className="nx-dev-confirm-device-row">
                <strong>{trackedEnrollment.label ?? "Remote device"}</strong>
                <span>·</span>
                <span>
                  Key: <code>{formatAuthKindLabel(trackedEnrollment.authKind)}</code>
                </span>
              </div>
              <p className="nx-dev-confirm-prompt">
                Confirm this code matches the code shown on your phone before
                approving:
              </p>
              <div
                className="nx-dev-confirm-code-lg"
                data-testid="pair-modal-confirmation-code"
              >
                {trackedEnrollment.confirmationCode}
              </div>
              <div className="nx-dev-confirm-scope-row">
                <span className="nx-dev-pill nx-dev-pill-accent">
                  Default scope: Read-only
                </span>
                <span className="nx-dev-meta-inline">
                  Can upgrade to Message / Operate after pairing
                </span>
              </div>
            </div>

            <div className="nx-links-note">
              <Info size={14} aria-hidden="true" />
              <span>
                Local confirmation prevents another device from claiming this
                pairing code in transit.
              </span>
            </div>
          </div>
        ) : issuing && !issued ? (
          <div className="nx-links-note" role="status">
            <span>Issuing single-use pairing code…</span>
          </div>
        ) : issued ? (
          <div className="nx-dev-modal-stack" data-testid="pair-modal-step1">
            <div className="nx-dev-qr-wrap">
              {pairingUrl && qrGeometry ? (
                <div
                  className="nx-dev-qr-frame"
                  aria-label="Single-use pairing QR code"
                >
                  <svg
                    width="128"
                    height="128"
                    viewBox={`0 0 ${qrGeometry.total} ${qrGeometry.total}`}
                    shapeRendering="crispEdges"
                    role="img"
                    aria-label={`QR code for ${pairingUrl}`}
                    data-testid="pair-modal-qr-svg"
                    data-qr-value={pairingUrl}
                  >
                    <rect
                      width={qrGeometry.total}
                      height={qrGeometry.total}
                      fill="transparent"
                    />
                    <path d={qrGeometry.pathData} fill="currentColor" />
                  </svg>
                </div>
              ) : null}

              <div className="nx-dev-qr-meta">
                {pairingUrl ? (
                  <div>
                    <div className="nx-dev-field-label">
                      Browser pairing link
                    </div>
                    <div
                      className="nx-dev-pair-link-box"
                      data-testid="pair-modal-pairing-url-box"
                    >
                      <a
                        href={pairingUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="nx-dev-pair-link"
                        data-testid="pair-modal-pairing-url"
                      >
                        <span>{pairingUrl}</span>
                        <ExternalLink size={12} aria-hidden="true" />
                      </a>
                      <button
                        type="button"
                        className="nx-btn nx-btn-ghost nx-btn-sm"
                        data-testid="pair-modal-copy-url"
                        onClick={() =>
                          void copyValue(
                            pairingUrl,
                            "url",
                            "Could not copy browser pairing link to clipboard.",
                          )
                        }
                      >
                        {copiedTarget === "url" ? (
                          <Check size={12} aria-hidden="true" />
                        ) : (
                          <Copy size={12} aria-hidden="true" />
                        )}
                        <span>
                          {copiedTarget === "url" ? "Copied link" : "Copy link"}
                        </span>
                      </button>
                    </div>
                  </div>
                ) : null}

                <div>
                  <div className="nx-dev-field-label">One-time pairing code</div>
                  <div className="nx-dev-pair-code-box">
                    <span data-testid="pair-modal-pairing-code">
                      {issued.pairingCode}
                    </span>
                    <button
                      type="button"
                      className="nx-btn nx-btn-ghost nx-btn-sm"
                      data-testid="pair-modal-copy-code"
                      onClick={() =>
                        void copyValue(
                          issued.pairingCode,
                          "code",
                          "Could not copy pairing code to clipboard.",
                        )
                      }
                    >
                      {copiedTarget === "code" ? (
                        <Check size={12} aria-hidden="true" />
                      ) : (
                        <Copy size={12} aria-hidden="true" />
                      )}
                      <span>{copiedTarget === "code" ? "Copied" : "Copy"}</span>
                    </button>
                  </div>
                </div>

                <div className="nx-dev-ttl-block">
                  <div className="nx-dev-ttl-row">
                    <span>Expires in</span>
                    <strong data-testid="pair-modal-countdown">
                      {expiredLocally
                        ? "Expired"
                        : formatCountdownMmSs(issued.expiresAt, now)}
                    </strong>
                  </div>
                  <div
                    className="nx-dev-ttl-track"
                    role="progressbar"
                    aria-valuenow={remainingPct}
                    aria-valuemin={0}
                    aria-valuemax={100}
                  >
                    <div
                      className="nx-dev-ttl-fill"
                      style={{ width: `${remainingPct}%` }}
                    />
                  </div>
                </div>

                <div className="nx-dev-fp-line">
                  Node key: <code>{signingFingerprint}</code>
                </div>
              </div>
            </div>

            {!hasPublicUrl ? (
              <div
                className="nx-links-note nx-links-note--warn"
                role="status"
                data-testid="pair-modal-no-public-url"
              >
                <Info size={14} aria-hidden="true" />
                <span>
                  Public HTTPS URL is not yet configured. Set a public HTTPS URL
                  under Remote access settings for direct QR scanning, or copy
                  the manual pairing code above on your browser&apos;s Gateway{" "}
                  <code>/login</code> page.
                </span>
              </div>
            ) : null}

            <div className="nx-links-note">
              <Shield size={14} aria-hidden="true" />
              <span>
                Single-use code. Access-only device key (no password, no node
                PSK).
              </span>
            </div>

            <div
              className="nx-dev-cli-hint"
              data-testid="pair-modal-cli-hint"
            >
              <div className="nx-dev-field-label">CLI pairing &amp; approval</div>
              <code>
                nexus device pair · nexus device approve {issued.enrollmentId} --code{" "}
                {issued.confirmationCode}
              </code>
            </div>
          </div>
        ) : null}

        {error ? (
          <div className="nx-links-note nx-links-note--bad" role="alert">
            <span>{error}</span>
          </div>
        ) : null}
      </div>
    </ModalDialog>
  );

  return createPortal(modalNode, document.body);
}
