import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AlertCircle, Check, Copy, Eye, Link2, MessageSquare, Monitor, Smartphone } from "lucide-react";
import { ModalDialog } from "@/ui/design/patterns/frames";
import { Button, IconButton } from "@/ui/design/primitives/controls";
import { Tooltip, TooltipProvider } from "@/ui/design/primitives/overlays";
import {
  formatCountdownMmSs,
  formatDeviceError,
  formatTunnelError,
  reachableAddress,
  type ApproveEnrollmentResult,
  type DeviceEnrollment,
  type DeviceScope,
  type DevicesOverview,
  type IssuedEnrollment,
  type RemoteAccessSettingsResult,
} from "../devicesApi";
import { buildQrSvgGeometry } from "../qrSvg";
import { DeviceIcon } from "./DeviceIcon";

const POLL_INTERVAL_MS = 1_500;
/** After asking for the relay, how long to wait for the tunnel to give an address. */
const RELAY_WAIT_MS = 10_000;
const RELAY_POLL_MS = 2_000;
const SCOPE_ORDER: DeviceScope[] = ["read", "message", "operate"];
/** Access offered while pairing. Operate is not offered yet. */
const PICKABLE: ReadonlyArray<{ scope: DeviceScope; label: string; Icon: typeof Eye }> = [
  { scope: "read", label: "See", Icon: Eye },
  { scope: "message", label: "Message", Icon: MessageSquare },
];

function pairingUrlFor(
  issued: IssuedEnrollment | null,
  publicUrl: string | null | undefined,
  supported: boolean,
): string | null {
  // Never hand out a link (or a passkey origin) unless the Gateway pairs safely.
  if (!issued || !supported) return null;
  const base = issued.qrPayload.publicUrl?.trim() || publicUrl?.trim() || "";
  if (!base) return null;
  return `${base.replace(/\/+$/, "")}/login?mode=device&pair=${encodeURIComponent(issued.pairingCode)}`;
}

function accessSentence(scopes: readonly DeviceScope[] | null): string {
  if (!scopes) return "Change what it can do any time in Your devices.";
  const see = scopes.includes("read");
  const message = scopes.includes("message");
  const what = see && message
    ? "It can see and message your agents."
    : message
      ? "It can message your agents."
      : see
        ? "It can see your agents."
        : "It can't do anything yet.";
  return `${what} Change that any time in Your devices.`;
}

function sameScopes(a: readonly DeviceScope[], b: readonly DeviceScope[]): boolean {
  return a.length === b.length && a.every((scope) => b.includes(scope));
}

export type PairDeviceModalProps = {
  open: boolean;
  /** Hostname of this machine, as the page shows it. */
  machineName: string;
  /** Host phones will reach this machine through, or null when local-only / unset. */
  throughHost: string | null;
  /**
   * off: remote access off. unreachable: on, but no address phones can use.
   * reachable: on with an address. unknown: not loaded.
   */
  reachState: "off" | "unreachable" | "reachable" | "unknown";
  /** The Gateway can pair phones safely (pairingSupported). Without it nothing is issued. */
  pairingSupported: boolean;
  /** Reachable address (effectivePublicUrl or publicUrl); used when the QR payload has none. */
  publicUrl?: string | null;
  overviewError?: string | null;
  enrollments: readonly DeviceEnrollment[];
  returnFocusTo?: HTMLElement | null;
  onClose: () => void;
  /** Turn remote access on through the relay (or the configured address), then refresh. */
  onEnableRemoteAccess: () => Promise<{
    policy: RemoteAccessSettingsResult;
    overview: DevicesOverview | null;
  }>;
  /** Close this window and open the "how phones reach this machine" panel. */
  onChooseAnotherWay?: () => void;
  onIssueEnrollment: () => Promise<IssuedEnrollment>;
  onRefreshOverview: () => Promise<DevicesOverview | null | void>;
  onApproveEnrollment: (
    enrollmentId: string,
    confirmationCode: string,
  ) => Promise<ApproveEnrollmentResult>;
  onRefuseEnrollment: (enrollmentId: string) => Promise<void>;
  onUpdateGrants: (deviceId: string, scopes: DeviceScope[]) => Promise<void>;
};

export function PairDeviceModal(props: PairDeviceModalProps) {
  if (!props.open) return null;
  return <PairDeviceModalOpen {...props} />;
}

function PairDeviceModalOpen({
  machineName,
  throughHost,
  reachState,
  pairingSupported,
  publicUrl,
  overviewError,
  enrollments,
  returnFocusTo,
  onClose,
  onEnableRemoteAccess,
  onChooseAnotherWay,
  onIssueEnrollment,
  onRefreshOverview,
  onApproveEnrollment,
  onRefuseEnrollment,
  onUpdateGrants,
}: PairDeviceModalProps) {
  const [issued, setIssued] = useState<IssuedEnrollment | null>(null);
  const [hadTracked, setHadTracked] = useState(false);
  const [issuing, setIssuing] = useState(false);
  const [issueFailed, setIssueFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [turningOn, setTurningOn] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pollFailed, setPollFailed] = useState(false);
  const [picked, setPicked] = useState<DeviceScope[]>(["read"]);
  const [done, setDone] = useState<{ label: string; scopes: DeviceScope[] | null } | null>(null);
  const [copied, setCopied] = useState<"code" | "url" | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const sessionIdRef = useRef(0);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const fallbackReturnFocusRef = useRef<HTMLElement | null>(
    returnFocusTo === undefined &&
      typeof document !== "undefined" &&
      document.activeElement instanceof HTMLElement &&
      document.activeElement !== document.body
      ? document.activeElement
      : null,
  );

  const startIssuing = async (sessionId: number) => {
    setIssuing(true);
    setIssueFailed(false);
    setError(null);
    setHadTracked(false);
    setCopied(null);
    setIssued(null);
    setDone(null);
    setPicked(["read"]);
    try {
      const next = await onIssueEnrollment();
      if (sessionIdRef.current !== sessionId) return;
      setIssued(next);
      setNow(Date.now());
    } catch (err) {
      if (sessionIdRef.current !== sessionId) return;
      setIssueFailed(true);
      setError(`Couldn't get a pairing code. ${formatDeviceError(err)}`);
    } finally {
      if (sessionIdRef.current === sessionId) setIssuing(false);
    }
  };

  // One pairing session per opening of the window.
  useEffect(() => {
    const sessionId = ++sessionIdRef.current;
    if (pairingSupported && reachState === "reachable" && !overviewError) {
      void startIssuing(sessionId);
    }
    return () => {
      sessionIdRef.current += 1;
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const tracked = useMemo(
    () =>
      issued
        ? enrollments.find((item) => item.enrollmentId === issued.enrollmentId) ?? null
        : null,
    [enrollments, issued],
  );
  useEffect(() => {
    if (tracked) setHadTracked(true);
  }, [tracked]);

  const status = tracked?.status ?? null;
  const gone = Boolean(issued && hadTracked && !tracked && !overviewError);
  const expiredLocally = Boolean(
    issued && status !== "claimed" && status !== "approved" && issued.expiresAt <= now,
  );
  const ended: "expired" | "refused" | "gone" | null =
    done || status === "approved"
      ? null
      : status === "expired" || expiredLocally
        ? "expired"
        : status === "refused"
          ? "refused"
          : gone
            ? "gone"
            : null;
  const approvedElsewhere = !done && status === "approved";
  const finished = done ?? (approvedElsewhere
    ? { label: tracked?.label ?? "Your device", scopes: null }
    : null);
  const claimed = !finished && !ended && status === "claimed" && tracked;
  const shouldPoll = Boolean(issued && !finished && !ended);

  // Countdown while waiting for the device.
  useEffect(() => {
    if (!issued || claimed || finished || ended) return;
    const id = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(id);
  }, [issued, claimed, finished, ended]);

  // Poll the overview while the request is open; a failed poll is shown, not hidden.
  useEffect(() => {
    if (!shouldPoll) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      if (cancelled) return;
      let result: DevicesOverview | null | void = null;
      try {
        result = await onRefreshOverview();
      } catch {
        result = null;
      }
      if (cancelled) return;
      setPollFailed(!result);
      timer = setTimeout(() => void tick(), POLL_INTERVAL_MS);
    };
    timer = setTimeout(() => void tick(), POLL_INTERVAL_MS);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [shouldPoll, onRefreshOverview]);

  const pairingUrl = useMemo(
    () => pairingUrlFor(issued, publicUrl, pairingSupported),
    [issued, publicUrl, pairingSupported],
  );
  const qrGeometry = useMemo(() => {
    if (!pairingUrl) return null;
    try {
      return buildQrSvgGeometry(pairingUrl);
    } catch {
      return null;
    }
  }, [pairingUrl]);

  const unsupported = !pairingSupported;
  const showRefreshRetry = Boolean(
    !unsupported &&
      !issued &&
      !issuing &&
      !issueFailed &&
      !turningOn &&
      (reachState === "reachable" || reachState === "unknown") &&
      (overviewError || reachState === "unknown"),
  );
  const showGuard =
    !unsupported &&
    !issued &&
    !issuing &&
    !issueFailed &&
    !showRefreshRetry &&
    (reachState === "off" || reachState === "unreachable" || turningOn);
  const relayName = "The relay";

  const relayUnavailable = (overview: DevicesOverview | null | void): string => {
    const lastError = overview ? overview.remoteAccess.tunnelStatus?.lastError : null;
    return `${relayName} isn't available yet. Try again later.${
      lastError ? ` ${formatTunnelError(lastError)}` : ""
    }`;
  };

  /** Issue a code only once the Gateway reports an address phones can use. */
  const issueWhenReachable = async (
    sessionId: number,
    first: DevicesOverview | null | void,
  ) => {
    let latest = first;
    const deadline = Date.now() + RELAY_WAIT_MS;
    while (
      latest &&
      !reachableAddress(latest.remoteAccess) &&
      latest.remoteAccess.tunnelStatus?.state === "connecting" &&
      Date.now() < deadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, RELAY_POLL_MS));
      if (sessionIdRef.current !== sessionId) return;
      const next = await onRefreshOverview();
      if (sessionIdRef.current !== sessionId) return;
      if (next) latest = next;
    }
    if (latest && reachableAddress(latest.remoteAccess)) {
      setTurningOn(false);
      await startIssuing(sessionId);
      return;
    }
    setTurningOn(false);
    setError(relayUnavailable(latest));
  };

  const handleTurnOn = async () => {
    if (unsupported) return;
    const sessionId = sessionIdRef.current;
    setTurningOn(true);
    setError(null);
    let result: Awaited<ReturnType<typeof onEnableRemoteAccess>> | null = null;
    try {
      result = await onEnableRemoteAccess();
    } catch (err) {
      if (sessionIdRef.current === sessionId) {
        setError(`Couldn't turn on remote access. ${formatDeviceError(err)}`);
        setTurningOn(false);
      }
      return;
    }
    if (sessionIdRef.current !== sessionId || !result) return;
    if (!result.overview) {
      setTurningOn(false);
      // Refresh failed. With an address the refresh-retry view takes over; without one, say so here.
      if (!reachableAddress(result.policy)) {
        setError("Couldn't check whether this machine has an address yet. Try again.");
      }
      return;
    }
    await issueWhenReachable(sessionId, result.overview);
  };

  const handleRetryRefresh = async () => {
    const sessionId = sessionIdRef.current;
    setBusy(true);
    setError(null);
    try {
      const refreshed = await onRefreshOverview();
      if (sessionIdRef.current !== sessionId) return;
      if (refreshed && typeof refreshed === "object") {
        if (reachableAddress(refreshed.remoteAccess)) await startIssuing(sessionId);
        else setError(relayUnavailable(refreshed));
      }
    } catch (err) {
      if (sessionIdRef.current === sessionId) setError(formatDeviceError(err));
    } finally {
      if (sessionIdRef.current === sessionId) setBusy(false);
    }
  };

  const copyValue = async (text: string, target: "code" | "url") => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(target);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopied(null), 1_800);
    } catch {
      setError(target === "url" ? "Couldn't copy the link." : "Couldn't copy the code.");
    }
  };

  const handleApprove = async () => {
    if (!issued || !tracked) return;
    const sessionId = sessionIdRef.current;
    const wanted = SCOPE_ORDER.filter((scope) => picked.includes(scope));
    setBusy(true);
    setError(null);
    let result: ApproveEnrollmentResult | null = null;
    try {
      result = await onApproveEnrollment(issued.enrollmentId, tracked.confirmationCode);
    } catch (err) {
      if (sessionIdRef.current !== sessionId) return;
      setError(formatDeviceError(err));
      setBusy(false);
      try {
        await onRefreshOverview();
      } catch {
        // The approval error above stays visible.
      }
      return;
    }
    if (sessionIdRef.current !== sessionId || !result) return;
    const granted = result.grants?.length ? result.grants : result.device.scopes;
    let finalScopes: DeviceScope[] = granted;
    let grantsError: string | null = null;
    if (!sameScopes(wanted, granted)) {
      try {
        await onUpdateGrants(result.device.deviceId, wanted);
        finalScopes = wanted;
      } catch (err) {
        const added = PICKABLE.filter(
          ({ scope }) => wanted.includes(scope) && !granted.includes(scope),
        ).map(({ label }) => label);
        grantsError = `${
          added.length
            ? `Couldn't give it ${added.join(" and ")} access.`
            : "Couldn't change what it can do."
        } ${formatDeviceError(err)}`;
      }
    }
    if (sessionIdRef.current !== sessionId) return;
    setDone({ label: result.device.label || tracked.label || "Your device", scopes: finalScopes });
    setError(grantsError);
    setBusy(false);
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
        // The refusal error above stays visible.
      }
    } finally {
      if (sessionIdRef.current === sessionId) setBusy(false);
    }
  };

  const restart = () => void startIssuing(sessionIdRef.current);

  const step = finished ? 3 : claimed ? 2 : issued && !ended ? 1 : 0;
  const shownError =
    error ??
    (pollFailed && overviewError && issued && !finished && !ended
      ? `Couldn't check for your device. ${overviewError}`
      : null);

  const totalTtlMs = issued ? Math.max(1_000, issued.expiresAt - issued.createdAt) : 1_000;
  const remainingMs = issued ? Math.max(0, issued.expiresAt - now) : 0;
  const remainingFraction = Math.max(0, Math.min(1, remainingMs / totalTtlMs));

  const footer = unsupported ? (
    <div className="nx-modal-actions">
      <Button variant="primary" size="sm" onClick={onClose}>
        Close
      </Button>
    </div>
  ) : showGuard ? (
    <div className="nx-modal-actions">
      {reachState === "unreachable" && onChooseAnotherWay ? (
        <Button variant="ghost" size="sm" disabled={turningOn} onClick={onChooseAnotherWay}>
          Choose another way
        </Button>
      ) : (
        <Button variant="ghost" size="sm" disabled={turningOn} onClick={onClose}>
          Cancel
        </Button>
      )}
      <Button
        variant="primary"
        size="sm"
        disabled={turningOn}
        data-testid="pair-modal-enable-remote-access"
        onClick={() => void handleTurnOn()}
      >
        {turningOn
          ? reachState === "off"
            ? "Turning on…"
            : "Waiting for the relay…"
          : error
            ? "Try again"
            : reachState === "unreachable"
              ? "Use the relay"
              : "Turn on and continue"}
      </Button>
    </div>
  ) : showRefreshRetry ? (
    <div className="nx-modal-actions">
      <Button variant="ghost" size="sm" disabled={busy} onClick={onClose}>
        Cancel
      </Button>
      <Button
        variant="primary"
        size="sm"
        disabled={busy}
        data-testid="pair-modal-retry-refresh"
        onClick={() => void handleRetryRefresh()}
      >
        {busy ? "Trying…" : "Try again"}
      </Button>
    </div>
  ) : finished ? (
    <div className="nx-modal-actions">
      <Button variant="primary" size="sm" onClick={onClose}>
        Done
      </Button>
    </div>
  ) : ended || (issueFailed && !issued) ? (
    <div className="nx-modal-actions">
      <Button variant="ghost" size="sm" onClick={onClose}>
        Cancel
      </Button>
      <Button variant="primary" size="sm" disabled={issuing} onClick={restart}>
        {issuing ? "Starting…" : ended ? "Start again" : "Try again"}
      </Button>
    </div>
  ) : claimed ? (
    <div className="nx-modal-actions">
      <Button
        variant="ghost"
        size="sm"
        disabled={busy}
        data-testid="pair-modal-refuse"
        onClick={() => void handleRefuse()}
      >
        Codes differ
      </Button>
      <Button
        variant="primary"
        size="sm"
        disabled={busy || picked.length === 0}
        data-testid="pair-modal-approve"
        onClick={() => void handleApprove()}
      >
        <Check size={14} aria-hidden="true" />
        {busy ? "Approving…" : "Approve"}
      </Button>
    </div>
  ) : (
    <div className="nx-modal-actions">
      {issued ? (
        <span className="nx-dev-modal-wait">Waiting for your device…</span>
      ) : null}
      <Button variant="ghost" size="sm" onClick={onClose}>
        Cancel
      </Button>
    </div>
  );

  const modalNode = (
    <TooltipProvider>
      <ModalDialog
        open
        title={
          <span className="nx-dev-modal-title">
            Pair a device
            {step > 0 ? (
              <span className="nx-dev-steps" aria-hidden="true">
                {[1, 2, 3].map((n) => (
                  <i key={n} data-state={n < step || step === 3 ? "done" : n === step ? "on" : undefined} />
                ))}
              </span>
            ) : null}
          </span>
        }
        onClose={onClose}
        returnFocusTo={returnFocusTo !== undefined ? returnFocusTo : fallbackReturnFocusRef.current}
        overlayClassName="nx-modal-overlay"
        panelClassName="nx-modal-panel nx-dev-modal-panel"
        panelProps={{ "data-testid": "pair-device-modal" }}
        footer={footer}
      >
        <div className="nx-dev-modal-body">
          {unsupported ? (
            <div className="nx-dev-modal-center" data-testid="pair-modal-unsupported">
              <Tooltip
                className="nx-dev-tip"
                side="bottom"
                label="This Gateway can't yet pair phones through the shared sign-in domain and the private relay."
              >
                <span className="nx-dev-avatar nx-dev-avatar-xl nx-dev-unsupported">
                  <Smartphone size={22} aria-hidden="true" />
                </span>
              </Tooltip>
              <strong>Pairing your phone is available after the next update.</strong>
            </div>
          ) : showGuard ? (
            <div className="nx-dev-modal-center" data-testid="pair-modal-guard">
              <span className="nx-dev-avatar nx-dev-avatar-xl" aria-hidden="true">
                <Monitor size={22} />
                <span className="nx-dev-dot" data-state="off" />
              </span>
              {reachState === "off" ? (
                <>
                  <strong>Remote access is off on {machineName}</strong>
                  <span className="nx-dev-muted">
                    {throughHost ? (
                      <>
                        Your phone needs it on to reach this machine, through{" "}
                        <span className="nx-dev-mono">{throughHost}</span>.
                      </>
                    ) : (
                      "Your phone needs remote access on to reach this machine."
                    )}
                  </span>
                </>
              ) : (
                <>
                  <strong>Phones can't reach {machineName} yet</strong>
                  <span className="nx-dev-muted">
                    {throughHost ? (
                      <>
                        It has no address phones can use. Connect it through{" "}
                        <span className="nx-dev-mono">{throughHost}</span>.
                      </>
                    ) : (
                      "It has no address phones can use. Choose how phones reach this machine."
                    )}
                  </span>
                </>
              )}
            </div>
          ) : showRefreshRetry ? (
            <div className="nx-dev-modal-center" data-testid="pair-modal-refresh-error">
              <strong>Couldn't refresh after turning remote access on.</strong>
              <span className="nx-dev-muted">{overviewError ?? "The Gateway didn't answer."}</span>
            </div>
          ) : finished ? (
            <div className="nx-dev-modal-center" data-testid="pair-modal-done">
              <span className="nx-dev-success" aria-hidden="true">
                <Check size={22} />
              </span>
              <strong>{finished.label} is one of your devices</strong>
              <span className="nx-dev-muted">{accessSentence(finished.scopes)}</span>
            </div>
          ) : ended ? (
            <div className="nx-dev-modal-center" role="status" data-testid="pair-modal-terminal">
              <strong>
                {ended === "expired"
                  ? "The code expired."
                  : ended === "refused"
                    ? "Pairing was refused."
                    : "This pairing request is gone."}
              </strong>
              <span className="nx-dev-muted">
                {ended === "refused" ? "That code no longer works. " : ""}
                Start again for a new code.
              </span>
            </div>
          ) : claimed ? (
            <div className="nx-dev-modal-center" data-testid="pair-modal-step2">
              <div className="nx-dev-modal-device">
                <span className="nx-dev-avatar" aria-hidden="true">
                  <DeviceIcon kind={claimed.deviceKind} />
                  <span className="nx-dev-dot" data-state="wait" />
                </span>
                <span className="nx-dev-name nx-dev-ellipsis">
                  {claimed.label ?? "New device"}
                </span>
              </div>
              <span className="nx-dev-muted">Does your device show this code?</span>
              <span className="nx-dev-bigcode" data-testid="pair-modal-confirmation-code">
                {claimed.confirmationCode}
              </span>
              <span className="nx-dev-muted nx-dev-small">What it can do</span>
              <div className="nx-dev-pick" role="group" aria-label="What it can do">
                {PICKABLE.map(({ scope, label, Icon }) => {
                  const on = picked.includes(scope);
                  return (
                    <button
                      key={scope}
                      type="button"
                      className="nx-dev-pick-opt"
                      aria-pressed={on}
                      data-on={on ? "true" : undefined}
                      disabled={busy}
                      onClick={() =>
                        setPicked((prev) =>
                          prev.includes(scope)
                            ? prev.filter((s) => s !== scope)
                            : [...prev, scope],
                        )
                      }
                    >
                      <Icon size={15} aria-hidden="true" />
                      {label}
                    </button>
                  );
                })}
              </div>
            </div>
          ) : issued ? (
            <div className="nx-dev-modal-center" data-testid="pair-modal-step1">
              {pairingUrl && qrGeometry ? (
                <>
                  <span className="nx-dev-muted">Scan with your phone's camera</span>
                  <div className="nx-dev-qr">
                    <svg
                      width="152"
                      height="152"
                      viewBox={`0 0 ${qrGeometry.total} ${qrGeometry.total}`}
                      shapeRendering="crispEdges"
                      role="img"
                      aria-label="Pairing QR code"
                      data-testid="pair-modal-qr-svg"
                      data-qr-value={pairingUrl}
                    >
                      <path d={qrGeometry.pathData} fill="currentColor" />
                    </svg>
                  </div>
                </>
              ) : (
                <p className="nx-dev-muted" data-testid="pair-modal-no-public-url">
                  No address for phones yet. On your device, open the Nexus
                  sign-in page and enter this code.
                </p>
              )}
              <div className="nx-dev-pill-code">
                <span className="nx-dev-mono" data-testid="pair-modal-pairing-code">
                  {issued.pairingCode}
                </span>
                <Tooltip label={copied === "code" ? "Copied" : "Copy code"}>
                  <IconButton
                    variant="ghost"
                    size="icon-xs"
                    aria-label="Copy code"
                    onClick={() => void copyValue(issued.pairingCode, "code")}
                  >
                    {copied === "code" ? (
                      <Check size={12} aria-hidden="true" />
                    ) : (
                      <Copy size={12} aria-hidden="true" />
                    )}
                  </IconButton>
                </Tooltip>
              </div>
              <div className="nx-dev-modal-row">
                {pairingUrl ? (
                  <Button
                    variant="default"
                    size="sm"
                    data-testid="pair-modal-copy-url"
                    onClick={() => void copyValue(pairingUrl, "url")}
                  >
                    {copied === "url" ? (
                      <Check size={14} aria-hidden="true" />
                    ) : (
                      <Link2 size={14} aria-hidden="true" />
                    )}
                    {copied === "url" ? "Link copied" : "Copy link for a browser"}
                  </Button>
                ) : null}
                <Tooltip label="The code works once and expires">
                  <span className="nx-dev-ring">
                    <svg viewBox="0 0 20 20" aria-hidden="true">
                      <circle cx="10" cy="10" r="8" className="nx-dev-ring-track" />
                      <circle
                        cx="10"
                        cy="10"
                        r="8"
                        className="nx-dev-ring-fill"
                        strokeDasharray="50.27"
                        strokeDashoffset={50.27 * (1 - remainingFraction)}
                      />
                    </svg>
                    <span data-testid="pair-modal-countdown">
                      {formatCountdownMmSs(issued.expiresAt, now)}
                    </span>
                  </span>
                </Tooltip>
              </div>
            </div>
          ) : issuing ? (
            <div className="nx-dev-modal-center" role="status">
              <span className="nx-dev-muted">Getting a pairing code…</span>
            </div>
          ) : null}

          {shownError ? (
            <p className="nx-dev-err" role="alert" data-testid="pair-modal-error">
              <AlertCircle size={14} aria-hidden="true" />
              <span>{shownError}</span>
            </p>
          ) : null}
        </div>
      </ModalDialog>
    </TooltipProvider>
  );

  return createPortal(modalNode, document.body);
}
