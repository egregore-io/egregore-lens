// Pair a device (pair + pair-confirm): a centred step page. Issues a
// pairing code once remote access can reach this machine, waits for the
// device, then compares codes and approves it with the chosen access.
import { useEffect, useMemo, useRef, useState } from "react";
import { Check, Copy, Keyboard, Link2, Monitor, ScanLine, Smartphone } from "lucide-react";
import { Button } from "@/ui/design/primitives/controls";
import {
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
import {
  CenteredStepPanel,
  ChoiceLine,
  InsetBox,
  QrTile,
} from "./access/AccessKit";

const POLL_INTERVAL_MS = 1_500;
/** After asking for the relay, how long to wait for the tunnel to give an address. */
const RELAY_WAIT_MS = 10_000;
const RELAY_POLL_MS = 2_000;
const SCOPE_ORDER: DeviceScope[] = ["read", "message", "operate"];

/** Access offered when approving a device. Operate is not offered yet. */
export const DEVICE_SCOPE_CHOICES: ReadonlyArray<{
  scope: DeviceScope;
  label: string;
  description: string;
}> = [
  { scope: "read", label: "See", description: "Read conversations and activity." },
  { scope: "message", label: "Message", description: "Send messages as you." },
];

export function pairingUrlFor(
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

/** "04:52" for the pairing countdown. */
export function formatCountdownPadded(expiresAt: number, now = Date.now()): string {
  const remainingSec = Math.max(0, Math.ceil((expiresAt - now) / 1000));
  const mins = Math.floor(remainingSec / 60);
  const secs = remainingSec % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

/** Approve a claimed device, then give it exactly the picked access. */
export async function approveWithAccess(
  approve: (enrollmentId: string, confirmationCode: string) => Promise<ApproveEnrollmentResult>,
  updateGrants: (deviceId: string, scopes: DeviceScope[]) => Promise<void>,
  enrollment: Pick<DeviceEnrollment, "enrollmentId" | "confirmationCode" | "label">,
  picked: readonly DeviceScope[],
): Promise<{ deviceId: string; label: string; scopes: DeviceScope[]; grantsError: string | null }> {
  const wanted = SCOPE_ORDER.filter((scope) => picked.includes(scope));
  const result = await approve(enrollment.enrollmentId, enrollment.confirmationCode);
  const granted = result.grants?.length ? result.grants : result.device.scopes;
  let scopes: DeviceScope[] = granted;
  let grantsError: string | null = null;
  if (!sameScopes(wanted, granted)) {
    try {
      await updateGrants(result.device.deviceId, wanted);
      scopes = wanted;
    } catch (err) {
      const added = DEVICE_SCOPE_CHOICES.filter(
        ({ scope }) => wanted.includes(scope) && !granted.includes(scope),
      ).map(({ label }) => label);
      grantsError = `${
        added.length
          ? `Couldn't give it ${added.join(" and ")} access.`
          : "Couldn't change what it can do."
      } ${formatDeviceError(err)}`;
    }
  }
  return {
    deviceId: result.device.deviceId,
    label: result.device.label || enrollment.label || "Your device",
    scopes,
    grantsError,
  };
}

/** Step 2 of pairing (pair-confirm): compare the number, pick access, approve. */
export function CompareCodeStep({
  enrollment,
  busy,
  error,
  onApprove,
  onCodesDiffer,
  onCancel,
}: {
  enrollment: DeviceEnrollment;
  busy: boolean;
  error: string | null;
  onApprove: (scopes: DeviceScope[]) => void;
  onCodesDiffer: () => void;
  onCancel: () => void;
}) {
  const [picked, setPicked] = useState<DeviceScope[]>(["read"]);
  const deviceName = enrollment.label?.trim() || "device";
  return (
    <CenteredStepPanel
      testId="pair-device-modal"
        step="compare"
      icon={<Smartphone size={25} />}
      title="Does the code match?"
      note={`Check the number shown on your ${deviceName} before approving this device.`}
      footer={
        <>
          <Button variant="default" disabled={busy} onClick={onCancel}>
            Cancel
          </Button>
          <Button
            variant="primary"
            disabled={busy || picked.length === 0}
            data-testid="pair-modal-approve"
            onClick={() => onApprove(picked)}
          >
            {busy ? "Approving…" : "Approve device"}
          </Button>
        </>
      }
    >
      <div data-testid="pair-modal-step2" className="nx-ax-step-body">
        <span className="nx-ax-code" data-testid="pair-modal-confirmation-code">
          {enrollment.confirmationCode}
        </span>
        <div role="group" aria-label="What it can do">
          {DEVICE_SCOPE_CHOICES.map(({ scope, label, description }) => (
            <ChoiceLine
              key={scope}
              type="checkbox"
              title={label}
              description={description}
              checked={picked.includes(scope)}
              disabled={busy}
              testId={`pair-scope-${scope}`}
              onChange={(on) =>
                setPicked((prev) =>
                  on ? [...prev.filter((s) => s !== scope), scope] : prev.filter((s) => s !== scope),
                )
              }
            />
          ))}
        </div>
      </div>
      <Button
        variant="default"
        disabled={busy}
        data-testid="pair-modal-refuse"
        onClick={onCodesDiffer}
      >
        Codes differ
      </Button>
      {error ? (
        <p className="nx-ax-err" role="alert" data-testid="pair-modal-error">
          {error}
        </p>
      ) : null}
    </CenteredStepPanel>
  );
}

export type PairDevicePageProps = {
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
  /** Leave pairing (Cancel, Done without a device). */
  onClose: () => void;
  /** Pairing finished: open the new device's page. */
  onPaired?: (deviceId: string) => void;
  /** Turn remote access on through the relay (or the configured address), then refresh. */
  onEnableRemoteAccess: () => Promise<{
    policy: RemoteAccessSettingsResult;
    overview: DevicesOverview | null;
  }>;
  /** Open Remote access to choose how phones reach this machine. */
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

/** One pairing session per visit to the page. */
export function PairDevicePage({
  machineName,
  throughHost,
  reachState,
  pairingSupported,
  publicUrl,
  overviewError,
  enrollments,
  onClose,
  onPaired,
  onEnableRemoteAccess,
  onChooseAnotherWay,
  onIssueEnrollment,
  onRefreshOverview,
  onApproveEnrollment,
  onRefuseEnrollment,
  onUpdateGrants,
}: PairDevicePageProps) {
  const [issued, setIssued] = useState<IssuedEnrollment | null>(null);
  const [hadTracked, setHadTracked] = useState(false);
  const [issuing, setIssuing] = useState(false);
  const [issueFailed, setIssueFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [turningOn, setTurningOn] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pollFailed, setPollFailed] = useState(false);
  const [reviewing, setReviewing] = useState(false);
  const [manualOpen, setManualOpen] = useState(false);
  const [done, setDone] = useState<{ label: string; scopes: DeviceScope[] | null; deviceId: string | null } | null>(null);
  const [copied, setCopied] = useState<"code" | "url" | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const sessionIdRef = useRef(0);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const startIssuing = async (sessionId: number) => {
    setIssuing(true);
    setIssueFailed(false);
    setError(null);
    setHadTracked(false);
    setCopied(null);
    setIssued(null);
    setDone(null);
    setReviewing(false);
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
    ? { label: tracked?.label ?? "Your device", scopes: null, deviceId: tracked?.approvedDeviceId ?? null }
    : null);
  const claimed = !finished && !ended && status === "claimed" && tracked ? tracked : null;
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

  const relayUnavailable = (overview: DevicesOverview | null | void): string => {
    const lastError = overview ? overview.remoteAccess.tunnelStatus?.lastError : null;
    return `The relay isn't available yet. Try again later.${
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

  const handleApprove = async (picked: DeviceScope[]) => {
    if (!issued || !claimed) return;
    const sessionId = sessionIdRef.current;
    setBusy(true);
    setError(null);
    let outcome: Awaited<ReturnType<typeof approveWithAccess>> | null = null;
    try {
      outcome = await approveWithAccess(onApproveEnrollment, onUpdateGrants, claimed, picked);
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
    if (sessionIdRef.current !== sessionId) return;
    setBusy(false);
    if (!outcome.grantsError && onPaired) {
      onPaired(outcome.deviceId);
      return;
    }
    setDone({ label: outcome.label, scopes: outcome.scopes, deviceId: outcome.deviceId });
    setError(outcome.grantsError);
  };

  const handleCodesDiffer = async () => {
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

  const shownError =
    error ??
    (pollFailed && overviewError && issued && !finished && !ended
      ? `Couldn't check for your device. ${overviewError}`
      : null);
  const errorLine = shownError ? (
    <p className="nx-ax-err" role="alert" data-testid="pair-modal-error">
      {shownError}
    </p>
  ) : null;

  if (claimed && reviewing) {
    return (
      <CompareCodeStep
        enrollment={claimed}
        busy={busy}
        error={shownError}
        onApprove={(picked) => void handleApprove(picked)}
        onCodesDiffer={() => void handleCodesDiffer()}
        onCancel={onClose}
      />
    );
  }

  const cancel = (disabled = false) => (
    <Button variant="default" disabled={disabled} onClick={onClose}>
      Cancel
    </Button>
  );
  const pairTitle = "Pair a device";
  const stamp = <ScanLine size={25} />;

  if (unsupported) {
    return (
      <CenteredStepPanel
        testId="pair-device-modal"
        step="unsupported"
        icon={<Smartphone size={25} />}
        title={pairTitle}
        note="This Gateway can't yet pair phones through the shared sign-in domain and the private relay."
        footer={
          <Button variant="primary" onClick={onClose}>
            Close
          </Button>
        }
      >
        <InsetBox testId="pair-modal-unsupported">
          <strong>Pairing your phone is available after the next update.</strong>
        </InsetBox>
      </CenteredStepPanel>
    );
  }

  if (showGuard) {
    return (
      <CenteredStepPanel
        testId="pair-device-modal"
        step="guard"
        icon={<Monitor size={25} />}
        title={
          reachState === "off"
            ? `Remote access is off on ${machineName}`
            : `Phones can't reach ${machineName} yet`
        }
        note={
          reachState === "off"
            ? throughHost
              ? `Your phone needs it on to reach this machine, through ${throughHost}.`
              : "Your phone needs remote access on to reach this machine."
            : throughHost
              ? `It has no address phones can use. Connect it through ${throughHost}.`
              : "It has no address phones can use. Choose how phones reach this machine."
        }
        footer={
          <>
            {reachState === "unreachable" && onChooseAnotherWay ? (
              <Button variant="default" disabled={turningOn} onClick={onChooseAnotherWay}>
                Choose another way
              </Button>
            ) : (
              cancel(turningOn)
            )}
            <Button
              variant="primary"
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
          </>
        }
      >
        {errorLine}
      </CenteredStepPanel>
    );
  }

  if (showRefreshRetry) {
    return (
      <CenteredStepPanel
        testId="pair-device-modal"
        step="refresh-error"
        icon={stamp}
        title={pairTitle}
        note={`Couldn't refresh after turning remote access on. ${overviewError ?? "The Gateway didn't answer."}`}
        footer={
          <>
            {cancel(busy)}
            <Button
              variant="primary"
              disabled={busy}
              data-testid="pair-modal-retry-refresh"
              onClick={() => void handleRetryRefresh()}
            >
              {busy ? "Trying…" : "Try again"}
            </Button>
          </>
        }
      >
        {errorLine}
      </CenteredStepPanel>
    );
  }

  if (finished) {
    return (
      <CenteredStepPanel
        testId="pair-device-modal"
        step="done"
        icon={<Check size={25} />}
        title={`${finished.label} is one of your devices`}
        note={accessSentence(finished.scopes)}
        footer={
          <Button
            variant="primary"
            onClick={() =>
              finished.deviceId && onPaired ? onPaired(finished.deviceId) : onClose()
            }
          >
            Done
          </Button>
        }
      >
        {errorLine}
      </CenteredStepPanel>
    );
  }

  if (ended || (issueFailed && !issued)) {
    return (
      <CenteredStepPanel
        testId="pair-device-modal"
        step={ended ? "terminal" : "failed"}
        icon={stamp}
        title={pairTitle}
        note={
          ended === "expired"
            ? "The code expired. Start again for a new code."
            : ended === "refused"
              ? "Pairing was refused. That code no longer works. Start again for a new code."
              : ended === "gone"
                ? "This pairing request is gone. Start again for a new code."
                : undefined
        }
        footer={
          <>
            {cancel()}
            <Button variant="primary" disabled={issuing} onClick={restart}>
              {issuing ? "Starting…" : ended ? "Start again" : "Try again"}
            </Button>
          </>
        }
      >
        {errorLine}
      </CenteredStepPanel>
    );
  }

  if (issued) {
    const countdown = formatCountdownPadded(issued.expiresAt, now);
    const manualShown = manualOpen || !pairingUrl;
    return (
      <CenteredStepPanel
        testId="pair-device-modal"
        step="waiting"
        icon={stamp}
        title={pairTitle}
        note={`Scan the code on ${machineName} with your phone’s camera. Then compare the number on both devices.`}
        footer={
          <>
            {cancel()}
            <Button
              variant="primary"
              disabled={!claimed}
              data-testid="pair-modal-preview-request"
              onClick={() => setReviewing(true)}
            >
              Preview request
            </Button>
          </>
        }
      >
        <div data-testid="pair-modal-step1" className="nx-ax-step-body">
          {pairingUrl ? (
            <QrTile value={pairingUrl} label="Pairing QR code" testId="pair-modal-qr-svg" />
          ) : (
            <p className="nx-ax-note" data-testid="pair-modal-no-public-url">
              No address for phones yet. On your device, open the Nexus sign-in page and
              enter this code.
            </p>
          )}
        </div>
        <p className="nx-ax-note" role="status">
          {claimed ? (
            `${claimed.label?.trim() || "A device"} is asking to pair · Preview the request to compare codes`
          ) : (
            <>
              Waiting for your device ·{" "}
              <span data-testid="pair-modal-countdown">{countdown}</span> remaining
            </>
          )}
        </p>
        {pairingUrl ? (
          <Button
            variant="default"
            aria-expanded={manualOpen}
            onClick={() => setManualOpen((open) => !open)}
          >
            <Keyboard size={16} aria-hidden="true" />
            Use a pairing code
          </Button>
        ) : null}
        {manualShown ? (
          <InsetBox testId="pair-modal-manual">
            <span className="nx-dev-mono" data-testid="pair-modal-pairing-code">
              {issued.pairingCode}
            </span>
            <Button
              variant="ghost"
              size="sm"
              aria-label="Copy code"
              onClick={() => void copyValue(issued.pairingCode, "code")}
            >
              {copied === "code" ? (
                <Check size={14} aria-hidden="true" />
              ) : (
                <Copy size={14} aria-hidden="true" />
              )}
              {copied === "code" ? "Copied" : "Copy code"}
            </Button>
            {pairingUrl ? (
              <Button
                variant="ghost"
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
          </InsetBox>
        ) : null}
        {errorLine}
      </CenteredStepPanel>
    );
  }

  return (
    <CenteredStepPanel
      testId="pair-device-modal"
        step="issuing"
      icon={stamp}
      title={pairTitle}
      note={issuing ? "Getting a pairing code…" : undefined}
      footer={cancel()}
    >
      {errorLine}
    </CenteredStepPanel>
  );
}
