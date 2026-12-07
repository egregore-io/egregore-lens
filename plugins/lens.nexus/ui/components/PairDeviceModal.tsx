import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, Copy, Info, Shield } from "lucide-react";
import { ModalDialog } from "@/ui/design/patterns/frames";
import {
  formatAuthKindLabel,
  formatCountdownMmSs,
  formatDeviceError,
  type DeviceEnrollment,
  type IssuedEnrollment,
} from "../devicesApi";
import { buildQrSvgGeometry } from "../qrSvg";

const POLL_INTERVAL_MS = 1_500;

export type PairDeviceModalProps = {
  open: boolean;
  nodeId: string;
  signingFingerprint: string;
  remoteAccessEnabled: boolean;
  enrollments: readonly DeviceEnrollment[];
  onClose: () => void;
  onEnableRemoteAccess: () => Promise<void>;
  onIssueEnrollment: () => Promise<IssuedEnrollment>;
  onRefreshOverview: () => Promise<void>;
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
  remoteAccessEnabled,
  enrollments,
  onClose,
  onEnableRemoteAccess,
  onIssueEnrollment,
  onRefreshOverview,
  onApproveEnrollment,
  onRefuseEnrollment,
}: PairDeviceModalProps) {
  const [issued, setIssued] = useState<IssuedEnrollment | null>(null);
  const [issuing, setIssuing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const sessionIdRef = useRef(0);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const startIssuingEnrollment = async (sessionId: number) => {
    setIssuing(true);
    setError(null);
    try {
      const next = await onIssueEnrollment();
      if (sessionIdRef.current !== sessionId) return;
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
      setIssued(null);
      setIssuing(false);
      setBusy(false);
      setError(null);
      setCopied(false);
      return;
    }
    setIssued(null);
    setBusy(false);
    setError(null);
    setCopied(false);
    setNow(Date.now());
    if (remoteAccessEnabled) {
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

  const isClaimed = trackedEnrollment?.status === "claimed";
  const isResolvedExternally =
    trackedEnrollment?.status === "approved" ||
    trackedEnrollment?.status === "refused" ||
    trackedEnrollment?.status === "expired";

  // Live countdown while Step 1 is waiting for a claim.
  useEffect(() => {
    if (!open || !issued || isClaimed || isResolvedExternally) return;
    const id = setInterval(() => {
      setNow(Date.now());
    }, 1_000);
    return () => clearInterval(id);
  }, [open, issued, isClaimed, isResolvedExternally]);

  // Poll overview while waiting for the remote device to claim the pairing code.
  useEffect(() => {
    if (!open || !issued || isClaimed || isResolvedExternally) return;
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
  }, [open, issued, isClaimed, isResolvedExternally, onRefreshOverview]);

  const qrGeometry = useMemo(() => {
    if (!issued) return null;
    try {
      return buildQrSvgGeometry(JSON.stringify(issued.qrPayload));
    } catch {
      return null;
    }
  }, [issued]);

  if (!open) return null;

  const showGuard = !remoteAccessEnabled && !issued;
  const title = showGuard
    ? "Remote access required"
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
      await onEnableRemoteAccess();
      if (sessionIdRef.current !== sessionId) return;
      await startIssuingEnrollment(sessionId);
    } catch (err) {
      if (sessionIdRef.current !== sessionId) return;
      setError(formatDeviceError(err));
    } finally {
      if (sessionIdRef.current === sessionId) {
        setBusy(false);
      }
    }
  };

  const handleCopyCode = async () => {
    if (!issued) return;
    try {
      await navigator.clipboard.writeText(issued.pairingCode);
      setCopied(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopied(false), 1_800);
    } catch {
      setError("Could not copy pairing code to clipboard.");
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
    } finally {
      if (sessionIdRef.current === sessionId) {
        setBusy(false);
      }
    }
  };

  const modalNode = (
    <ModalDialog
      open
      title={title}
      onClose={onClose}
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
            {expiredLocally || isResolvedExternally || error ? (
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
              <div
                className="nx-dev-qr-frame"
                aria-label="Single-use pairing QR code"
              >
                {qrGeometry ? (
                  <svg
                    width="128"
                    height="128"
                    viewBox={`0 0 ${qrGeometry.total} ${qrGeometry.total}`}
                    shapeRendering="crispEdges"
                    role="img"
                    aria-label={`QR code for ${issued.pairingCode}`}
                    data-testid="pair-modal-qr-svg"
                  >
                    <rect
                      width={qrGeometry.total}
                      height={qrGeometry.total}
                      fill="transparent"
                    />
                    <path d={qrGeometry.pathData} fill="currentColor" />
                  </svg>
                ) : null}
              </div>

              <div className="nx-dev-qr-meta">
                <div>
                  <div className="nx-dev-field-label">One-time pairing code</div>
                  <div className="nx-dev-pair-code-box">
                    <span data-testid="pair-modal-pairing-code">
                      {issued.pairingCode}
                    </span>
                    <button
                      type="button"
                      className="nx-btn nx-btn-ghost nx-btn-sm"
                      onClick={() => void handleCopyCode()}
                    >
                      {copied ? (
                        <Check size={12} aria-hidden="true" />
                      ) : (
                        <Copy size={12} aria-hidden="true" />
                      )}
                      <span>{copied ? "Copied" : "Copy"}</span>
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

            {isResolvedExternally ? (
              <div className="nx-links-note nx-links-note--warn" role="status">
                <span>
                  Enrollment {issued.enrollmentId} is {trackedEnrollment?.status}.
                </span>
              </div>
            ) : null}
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
