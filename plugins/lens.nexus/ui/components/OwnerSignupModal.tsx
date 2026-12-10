import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  AlertCircle,
  Check,
  ExternalLink,
  Globe,
  Info,
  KeyRound,
  Laptop,
  Loader2,
  RefreshCw,
  Shield,
  Smartphone,
} from "lucide-react";
import { ModalDialog } from "@/ui/design/patterns/frames";
import { Button } from "@/ui/design/primitives/controls";
import { Tooltip, TooltipProvider } from "@/ui/design/primitives/overlays";
import { formatCountdownMmSs } from "../devicesApi";
import {
  FIRST_PASSKEY_DEFAULT,
  SIGNUP_LOCAL_ONLY_DETAIL,
  SIGNUP_LOCAL_ONLY_LINE,
} from "../ownerAuthPolicy";
import { buildQrSvgGeometry } from "../qrSvg";

export type PasskeyStepState =
  | { kind: "intro"; fromPairing?: boolean }
  | {
      kind: "waiting-qr";
      enrollmentId?: string;
      confirmationCode?: string;
      qrUrl?: string;
      expiresAt?: number;
      webUrl?: string;
    }
  | { kind: "qr-unreachable" }
  | { kind: "waiting-machine" }
  | { kind: "success"; label: string }
  | { kind: "error"; message: string }
  | { kind: "cancelled" };

export type OwnerSignupModalProps = {
  open: boolean;
  ownerName: string;
  machineName: string;
  initialStep?: PasskeyStepState;
  step?: PasskeyStepState;
  returnFocusTo?: HTMLElement | null;
  onClose: () => void;
  onDone?: () => void;
  onStartMachinePasskey: () => Promise<void> | void;
  onStartPhoneQr: () => Promise<void> | void;
  onOpenReachSettings?: () => void;
};

function ownerInitials(name: string): string {
  const clean = name.trim();
  return clean ? clean.charAt(0).toUpperCase() : "O";
}

function LocalOnlyShieldLine() {
  return (
    <div className="nx-su-line is-good">
      <Shield size={14} aria-hidden="true" />
      <span>{SIGNUP_LOCAL_ONLY_LINE}</span>
      <Tooltip className="nx-dev-tip" side="bottom" label={SIGNUP_LOCAL_ONLY_DETAIL}>
        <button type="button" className="nx-dev-info" aria-label="Where passkeys live">
          <Info size={13} aria-hidden="true" />
        </button>
      </Tooltip>
    </div>
  );
}

function OwnerIdentityBadge({
  ownerName,
  subtitle,
  activeReach = false,
}: {
  ownerName: string;
  subtitle: string;
  activeReach?: boolean;
}) {
  return (
    <div className="nx-su-id">
      <span className="nx-su-av" aria-hidden="true">
        {ownerInitials(ownerName)}
      </span>
      <span className="nx-dev-grow">
        <span className="nx-dev-name nx-dev-ellipsis">{ownerName}</span>
        <span className="nx-dev-sub">{subtitle}</span>
      </span>
      <span
        className={`nx-su-reach${activeReach ? " is-on" : ""}`}
        title="Phone · Web console · Your other machines"
      >
        <Smartphone size={13} aria-hidden="true" />
        <Globe size={13} aria-hidden="true" />
        <Laptop size={13} aria-hidden="true" />
      </span>
    </div>
  );
}

export function OwnerSignupModal({
  open,
  ownerName,
  machineName,
  initialStep,
  step: controlledStep,
  returnFocusTo,
  onClose,
  onDone,
  onStartMachinePasskey,
  onStartPhoneQr,
  onOpenReachSettings,
}: OwnerSignupModalProps) {
  const fallbackReturnFocusRef = useRef<HTMLElement | null>(null);
  const [internalStep, setInternalStep] = useState<PasskeyStepState>(
    () => controlledStep ?? initialStep ?? { kind: "intro" },
  );
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!open) return;
    if (document.activeElement instanceof HTMLElement && document.activeElement !== document.body) {
      fallbackReturnFocusRef.current = document.activeElement;
    }
    setInternalStep(controlledStep ?? initialStep ?? { kind: "intro" });
  }, [open, initialStep, controlledStep]);

  const activeStep = controlledStep ?? internalStep;

  useEffect(() => {
    if (!open || activeStep.kind !== "waiting-qr" || !activeStep.expiresAt) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(id);
  }, [open, activeStep]);

  const qrGeometry = useMemo(() => {
    if (activeStep.kind !== "waiting-qr" || !activeStep.qrUrl) return null;
    try {
      return buildQrSvgGeometry(activeStep.qrUrl);
    } catch {
      return null;
    }
  }, [activeStep]);

  if (!open) return null;

  const title =
    activeStep.kind === "intro" && activeStep.fromPairing ? "Pair a device" : "Sign up";

  const triggerPrimarySignup = () => {
    if (FIRST_PASSKEY_DEFAULT === "qr") {
      void onStartPhoneQr();
    } else {
      void onStartMachinePasskey();
    }
  };

  let footer: React.ReactNode = null;
  if (activeStep.kind === "intro") {
    footer = (
      <div className="nx-dev-modal-row">
        <Button variant="ghost" size="sm" onClick={onClose}>
          Cancel
        </Button>
        <Button variant="primary" size="sm" onClick={triggerPrimarySignup}>
          <KeyRound size={14} aria-hidden="true" />
          Create passkey
        </Button>
      </div>
    );
  } else if (activeStep.kind === "waiting-qr") {
    const countdown = activeStep.expiresAt ? formatCountdownMmSs(activeStep.expiresAt, now) : "";
    footer = (
      <div className="nx-su-footer-wait">
        <span className="nx-su-wait">
          <Loader2 size={13} aria-hidden="true" className="nx-su-spin" />
          <span>Waiting for your phone…{countdown ? ` ${countdown}` : ""}</span>
        </span>
        <Button variant="ghost" size="sm" onClick={onClose}>
          Cancel
        </Button>
      </div>
    );
  } else if (activeStep.kind === "qr-unreachable") {
    footer = (
      <div className="nx-dev-modal-row">
        <Button variant="ghost" size="sm" onClick={onClose}>
          Cancel
        </Button>
      </div>
    );
  } else if (activeStep.kind === "waiting-machine") {
    footer = (
      <div className="nx-dev-modal-row">
        <Button variant="ghost" size="sm" onClick={onClose}>
          Cancel
        </Button>
      </div>
    );
  } else if (activeStep.kind === "success") {
    footer = (
      <div className="nx-dev-modal-row">
        <Button
          variant="primary"
          size="sm"
          onClick={() => {
            onDone?.();
            onClose();
          }}
        >
          Done
        </Button>
      </div>
    );
  } else if (activeStep.kind === "error") {
    footer = (
      <div className="nx-dev-modal-row">
        <Button variant="ghost" size="sm" onClick={onClose}>
          Cancel
        </Button>
        <Button variant="primary" size="sm" onClick={triggerPrimarySignup}>
          <RefreshCw size={13} aria-hidden="true" />
          Try again
        </Button>
      </div>
    );
  } else {
    footer = (
      <div className="nx-dev-modal-row">
        <Button variant="ghost" size="sm" onClick={onClose}>
          Close
        </Button>
        <Button variant="primary" size="sm" onClick={triggerPrimarySignup}>
          <RefreshCw size={13} aria-hidden="true" />
          Try again
        </Button>
      </div>
    );
  }

  const modalNode = (
    <TooltipProvider>
      <ModalDialog
        open
        title={title}
        onClose={onClose}
        returnFocusTo={returnFocusTo !== undefined ? returnFocusTo : fallbackReturnFocusRef.current}
        overlayClassName="nx-modal-overlay"
        panelClassName="nx-modal-panel nx-dev-modal-panel nx-su-dlg"
        panelProps={{ "data-testid": "owner-signup-modal" }}
        footer={footer}
      >
        <div className="nx-su-dlg-b">
          {activeStep.kind === "intro" ? (
            <>
              <div className="nx-su-tile" aria-hidden="true">
                <KeyRound size={20} />
              </div>
              <div className="nx-su-t">First, make your passkey</div>
              <OwnerIdentityBadge ownerName={ownerName} subtitle={`Owner of ${machineName}`} />
              <div className="nx-su-s">
                One passkey, no password. Your devices sign in with it.
              </div>
              <LocalOnlyShieldLine />
            </>
          ) : activeStep.kind === "waiting-qr" ? (
            <>
              <div className="nx-su-s">Scan with your phone to make the passkey</div>
              <div className="nx-su-qr">
                {qrGeometry ? (
                  <svg
                    viewBox={`0 0 ${qrGeometry.total} ${qrGeometry.total}`}
                    shapeRendering="crispEdges"
                    role="img"
                    aria-label="Passkey signup QR code"
                    data-testid="owner-signup-qr-svg"
                    data-qr-value={activeStep.qrUrl}
                  >
                    <path d={qrGeometry.pathData} fill="currentColor" />
                  </svg>
                ) : (
                  <Loader2 size={22} aria-hidden="true" className="nx-su-spin" />
                )}
              </div>
              {activeStep.webUrl ? (
                <a
                  className="nx-su-alt"
                  href={activeStep.webUrl}
                  target="_blank"
                  rel="noreferrer"
                >
                  <ExternalLink size={12} aria-hidden="true" />
                  Open desktop browser link
                </a>
              ) : null}
              <button
                type="button"
                className="nx-su-alt"
                onClick={() => void onStartMachinePasskey()}
              >
                Use this machine or a security key
              </button>
              <LocalOnlyShieldLine />
            </>
          ) : activeStep.kind === "qr-unreachable" ? (
            <>
              <div className="nx-su-tile is-idle" aria-hidden="true">
                <Smartphone size={20} />
              </div>
              <div className="nx-su-s">
                Turn on a relay or set your HTTPS address to create a passkey on your phone — or create one on this machine below
              </div>
              <button
                type="button"
                className="nx-su-alt"
                onClick={() => void onStartMachinePasskey()}
              >
                Use this machine or a security key
              </button>
              {onOpenReachSettings ? (
                <button
                  type="button"
                  className="nx-su-alt"
                  onClick={onOpenReachSettings}
                >
                  Open Reach settings
                </button>
              ) : null}
              <LocalOnlyShieldLine />
            </>
          ) : activeStep.kind === "waiting-machine" ? (
            <>
              <div className="nx-su-tile" aria-hidden="true">
                <KeyRound size={20} />
                <span className="nx-su-ring">
                  <Loader2 size={54} />
                </span>
              </div>
              <div className="nx-su-t">Follow the passkey prompt</div>
              <div className="nx-su-s">Touch your security key or confirm on screen.</div>
              <LocalOnlyShieldLine />
            </>
          ) : activeStep.kind === "success" ? (
            <>
              <div className="nx-su-tile is-good" aria-hidden="true">
                <Check size={20} />
              </div>
              <div className="nx-su-t">You're signed up</div>
              <OwnerIdentityBadge
                ownerName={ownerName}
                subtitle={`Passkey on ${activeStep.label}`}
                activeReach
              />
            </>
          ) : activeStep.kind === "error" ? (
            <>
              <div className="nx-su-tile is-bad" aria-hidden="true">
                <AlertCircle size={20} />
              </div>
              <div className="nx-su-t">The passkey wasn't saved</div>
              <div className="nx-su-s">{activeStep.message}</div>
            </>
          ) : (
            <>
              <div className="nx-su-tile is-idle" aria-hidden="true">
                <KeyRound size={20} />
              </div>
              <div className="nx-su-t">No passkey made</div>
              <div className="nx-su-s">Nothing changed. This machine still knows you.</div>
            </>
          )}
        </div>
      </ModalDialog>
    </TooltipProvider>
  );

  return typeof document === "undefined" ? modalNode : createPortal(modalNode, document.body);
}
