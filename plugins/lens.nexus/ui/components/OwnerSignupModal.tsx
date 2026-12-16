// Owner passkey pages (v5 signup + passkey): "Create your passkey" with the
// choice of this machine/security key or a phone, and "Set up on your phone"
// with the QR code. The step state lives with the Devices view.
import { useEffect, useState } from "react";
import { Fingerprint, KeyRound, Monitor, QrCode, Smartphone } from "lucide-react";
import { Button } from "@/ui/design/primitives/controls";
import { FIRST_PASSKEY_DEFAULT, SIGNUP_LOCAL_ONLY_LINE } from "../ownerAuthPolicy";
import { formatCountdownPadded } from "./PairDeviceModal";
import {
  CenteredStepPanel,
  ChoiceLine,
  InsetBox,
  NodeDiagram,
  QrTile,
} from "./access/AccessKit";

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

type PasskeyWhere = "machine" | "phone";

function Outcome({
  step,
  ownerName,
  onDone,
}: {
  step: PasskeyStepState;
  ownerName: string;
  onDone: () => void;
}) {
  if (step.kind === "waiting-machine")
    return (
      <InsetBox testId="owner-signup-waiting" role="status">
        <p>Follow the passkey prompt. Touch your security key or confirm on screen.</p>
      </InsetBox>
    );
  if (step.kind === "success")
    return (
      <InsetBox testId="owner-signup-success" role="status">
        <p>
          <strong>You're signed up.</strong> {ownerName}'s passkey is on {step.label}.
        </p>
        <Button variant="primary" onClick={onDone}>
          Done
        </Button>
      </InsetBox>
    );
  if (step.kind === "error")
    return (
      <InsetBox testId="owner-signup-error" role="alert">
        <p>
          <strong>The passkey wasn't saved.</strong> {step.message}
        </p>
      </InsetBox>
    );
  if (step.kind === "cancelled")
    return (
      <InsetBox testId="owner-signup-cancelled" role="status">
        <p>
          <strong>No passkey made.</strong> Nothing changed. This machine still knows you.
        </p>
      </InsetBox>
    );
  return null;
}

/** v5 "Create your passkey": where to keep it, then Create passkey. */
export function OwnerSignupPage({
  ownerName,
  machineName,
  step,
  onCancel,
  onDone,
  onStartMachinePasskey,
  onStartPhoneQr,
}: {
  ownerName: string;
  machineName: string;
  step: PasskeyStepState;
  onCancel: () => void;
  onDone: () => void;
  onStartMachinePasskey: () => Promise<void> | void;
  onStartPhoneQr: () => Promise<void> | void;
}) {
  const [where, setWhere] = useState<PasskeyWhere>(
    FIRST_PASSKEY_DEFAULT === "qr" ? "phone" : "machine",
  );
  const busy = step.kind === "waiting-machine";
  const done = step.kind === "success";
  const fromPairing = step.kind === "intro" && step.fromPairing;
  const create = () =>
    void (where === "phone" ? onStartPhoneQr() : onStartMachinePasskey());
  return (
    <CenteredStepPanel
      testId="owner-signup-modal"
      step={step.kind}
      icon={<Fingerprint size={25} />}
      title="Create your passkey"
      note={
        fromPairing
          ? `Before you pair a device, choose where to keep the passkey for ${machineName}.`
          : `Choose where to keep the passkey for ${machineName}.`
      }
      footer={
        done ? null : (
          <>
            <Button variant="default" onClick={onCancel}>
              Cancel
            </Button>
            <Button
              variant="primary"
              disabled={busy}
              data-testid="owner-signup-create"
              onClick={create}
            >
              {step.kind === "error" || step.kind === "cancelled" ? "Try again" : "Create passkey"}
            </Button>
          </>
        )
      }
    >
      <NodeDiagram
        nodes={[
          <Smartphone key="phone" size={24} />,
          <KeyRound key="key" size={24} />,
          <Monitor key="machine" size={24} />,
        ]}
      />
      <div role="radiogroup" aria-label="Where to keep the passkey">
        <ChoiceLine
          type="radio"
          name="nx-passkey-where"
          title="This machine or a security key"
          description="Confirm on screen or touch your security key."
          checked={where === "machine"}
          disabled={busy || done}
          onChange={() => setWhere("machine")}
        />
        <ChoiceLine
          type="radio"
          name="nx-passkey-where"
          title="Use your phone"
          description="Scan a code with your phone."
          checked={where === "phone"}
          disabled={busy || done}
          onChange={() => setWhere("phone")}
        />
      </div>
      <p className="nx-ax-note">You can keep using this machine without signing up.</p>
      <p className="nx-ax-fine">{SIGNUP_LOCAL_ONLY_LINE}</p>
      {done ? null : (
        <Button
          variant="default"
          disabled={busy}
          data-testid="owner-signup-phone-setup"
          onClick={() => void onStartPhoneQr()}
        >
          <QrCode size={16} aria-hidden="true" />
          Phone setup
        </Button>
      )}
      <Outcome step={step} ownerName={ownerName} onDone={onDone} />
    </CenteredStepPanel>
  );
}

/** v5 "Set up on your phone": the QR code a phone scans to make the passkey. */
export function PhonePasskeyPage({
  ownerName,
  machineName,
  step,
  onCancel,
  onDone,
  onUseThisMachine,
  onChangeRemoteAccess,
}: {
  ownerName: string;
  machineName: string;
  step: PasskeyStepState;
  onCancel: () => void;
  onDone: () => void;
  onUseThisMachine: () => void;
  onChangeRemoteAccess: () => void;
}) {
  const [now, setNow] = useState(() => Date.now());
  const expiresAt = step.kind === "waiting-qr" ? step.expiresAt ?? 0 : 0;
  useEffect(() => {
    if (!expiresAt) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(id);
  }, [expiresAt]);
  const done = step.kind === "success";
  return (
    <CenteredStepPanel
      testId="owner-signup-modal"
      step={step.kind}
      icon={<Fingerprint size={25} />}
      title="Set up on your phone"
      note="Scan the code, then follow the passkey prompt on your device."
      footer={
        done ? null : (
          <Button variant="default" onClick={onCancel}>
            Cancel
          </Button>
        )
      }
    >
      {step.kind === "waiting-qr" && step.qrUrl ? (
        <>
          <QrTile
            value={step.qrUrl}
            label="Passkey signup QR code"
            testId="owner-signup-qr-svg"
          />
          <div className="nx-ax-fine" role="status">
            Waiting for your phone
            {expiresAt ? ` · ${formatCountdownPadded(expiresAt, now)} remaining` : ""}
          </div>
        </>
      ) : step.kind === "qr-unreachable" ? (
        <InsetBox testId="owner-signup-unreachable">
          <p>
            Phones can't reach {machineName} yet. Turn on a relay or set your HTTPS
            address in Remote access, or create the passkey on this machine.
          </p>
        </InsetBox>
      ) : null}
      <p className="nx-ax-fine">{SIGNUP_LOCAL_ONLY_LINE}</p>
      {done ? null : (
        <>
          <Button variant="default" onClick={onUseThisMachine}>
            Use this machine instead
          </Button>
          <Button variant="default" onClick={onChangeRemoteAccess}>
            Change remote access
          </Button>
        </>
      )}
      <Outcome step={step} ownerName={ownerName} onDone={onDone} />
    </CenteredStepPanel>
  );
}
