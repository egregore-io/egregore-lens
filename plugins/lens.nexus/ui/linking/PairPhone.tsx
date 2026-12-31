// Pairing a phone from start to end in one place: scan, compare the number, done.
import { CopySign, CopyWord } from "@/ui/design/motion/CopyWords";
import { useEffect, useRef, useState } from "react";
import { Check } from "lucide-react";
import { QrTile } from "../components/access/AccessKit";
import { pairingUrlFor } from "../components/PairDeviceModal";
import type { DeviceScope, IssuedEnrollment } from "../devicesApi";
import { notifyDevicesChanged } from "../devicesStore";
import { issueDeviceEnrollmentCommand, sanitizeReachError } from "../machinesDevicesCommands";
import type { MachinesDevicesViewModel, PendingDeviceRequestModel } from "../machinesDevicesModel";
import { OneTimeCode } from "../OneTimeCode";
import type { NexusUi } from "../runtime";
import type { MachinesDevicesHookActions } from "../useMachinesDevices";
import { OpenTheWay, PanelHead, wayClosed } from "./linkParts";

const STEPS = ["Scan", "Compare", "Done"] as const;

function Steps({ at }: { at: number }) {
  return (
    <ol className="nx-md-steps">
      {STEPS.map((step, index) => <li key={step} aria-current={index === at ? "step" : undefined} data-was={index < at || undefined}>{step}</li>)}
    </ol>
  );
}

const clock = (at: number) => new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const inGroups = (code: string) => /^\d{6}$/.test(code) ? `${code.slice(0, 3)} ${code.slice(3)}` : code;

type End = Readonly<{ kind: "done"; label: string; see: boolean; message: boolean; owner: boolean } | { kind: "refused" | "late" }>;

export function PairPhone({ ui, model, busyKey, actions, onBack, onClose }: {
  ui: NexusUi;
  model: MachinesDevicesViewModel;
  busyKey: string | null;
  actions: MachinesDevicesHookActions;
  onBack(): void;
  onClose(): void;
}) {
  const { wayIn } = model;
  // The code lives only here and is gone with the panel.
  const [issued, setIssued] = useState<IssuedEnrollment | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [typing, setTyping] = useState(false);
  const [copied, setCopied] = useState(false);
  const [end, setEnd] = useState<End | null>(null);
  const [round, setRound] = useState(0);
  const asked = useRef(false);
  const settling = useRef(false);

  const closed = wayClosed(wayIn);
  const ready = !closed && wayIn.pairingReady && wayIn.reachableHost !== null;
  const request = issued ? model.pendingRequests.find((item) => item.enrollmentId === issued.enrollmentId) ?? null : null;

  // One code per round, as soon as a phone can use it.
  useEffect(() => {
    if (!ready) return;
    let live = true;
    setIssued(null);
    setError(null);
    asked.current = false;
    issueDeviceEnrollmentCommand(ui).then(
      (next) => { if (live) setIssued(next); },
      (failure) => { if (live) setError(sanitizeReachError(failure, "No code could be made. Try again.")); },
    );
    return () => { live = false; };
  }, [ready, round, ui]);

  // A code nobody used ends at its hour. That is when it is over, not a look for changes.
  useEffect(() => {
    if (!issued || request || end) return;
    const timer = window.setTimeout(() => setEnd({ kind: "late" }), Math.max(0, issued.expiresAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [end, issued, request]);

  // It asked and was answered elsewhere, or its hour is over.
  useEffect(() => {
    if (request) asked.current = true;
    else if (asked.current && !settling.current && !end) setEnd({ kind: "late" });
  }, [end, request]);

  const again = () => {
    setEnd(null);
    setTyping(false);
    setRound((now) => now + 1);
  };
  const settle = async (work: () => Promise<boolean>, next: End) => {
    settling.current = true;
    const worked = await work();
    if (worked) setEnd(next);
    // What went wrong stands on the page, with the way to repair it.
    else onClose();
  };

  if (end?.kind === "done") {
    const may = end.owner ? "It counts as you." : end.see && end.message ? "It can see and message your agents."
      : end.see ? "It can see your agents." : "It can message your agents.";
    return (
      <div data-testid="reach-pair-done">
        <PanelHead title={`${end.label} is connected`} />
        <Steps at={2} />
        <span className="nx-md-done" aria-hidden="true"><Check size={26} /></span>
        <p className="nx-md-sheet-sub" role="status">{may} You can change that or remove it any time, under Devices.</p>
        <div className="nx-md-actions">
          <button type="button" className="nx-md-btn" data-tone="key" onClick={onClose}>Done</button>
          <button type="button" className="nx-md-btn" onClick={again}>Pair another</button>
        </div>
      </div>
    );
  }
  if (end) {
    const refused = end.kind === "refused";
    return (
      <div data-testid="reach-pair-ended">
        <PanelHead title={refused ? "It was not let in" : "The code has expired"} />
        <p className="nx-md-sheet-sub" role="status">
          {refused
            ? "Somebody else may have used the code. It no longer works, and that device learned nothing about this computer."
            : "It no longer works. Nothing was connected here."}
        </p>
        <div className="nx-md-actions">
          <button type="button" className="nx-md-btn" data-tone="key" onClick={again}>Make a new code</button>
          <button type="button" className="nx-md-btn" onClick={onClose}>Close</button>
        </div>
      </div>
    );
  }
  if (request) {
    return (
      <PhoneAsks request={request} busy={busyKey !== null}
        onLetIn={({ see, message, owner, ownerName }) => {
          const scopes: DeviceScope[] = [...(see ? ["read" as const] : []), ...(message ? ["message" as const] : [])];
          void settle(
            () => owner
              ? actions.approveOwnerPhone(request.enrollmentId, request.confirmationCode, ownerName, { stay: true })
              : actions.approveRequest(request.enrollmentId, request.confirmationCode, scopes, { stay: true }),
            { kind: "done", label: request.label, see, message, owner },
          );
        }}
        onOther={() => void settle(() => actions.declineRequest(request.enrollmentId, { stay: true }), { kind: "refused" })} />
    );
  }
  if (closed) return <OpenTheWay ui={ui} wayIn={wayIn} onCancel={onBack} onOtherWay={() => actions.openItem("door")} />;

  const link = ready ? pairingUrlFor(issued, wayIn.reachableAddress, wayIn.pairingReady) : null;
  if (!ready || !issued || !link) {
    const waits = !ready && !wayIn.tunnelError && (wayIn.tunnelState === "connecting" || wayIn.tunnelState === null);
    return (
      <div data-testid="reach-pair-waiting">
        <PanelHead title="Pair a phone" />
        {error ? <p className="nx-md-sheet-sub" role="alert">{error}</p>
          : ready ? <p className="nx-md-sheet-sub" role="status">Making a code…</p>
            : waits ? <p className="nx-md-sheet-sub" role="status">Connecting to {wayIn.wayName}…</p>
              : <p className="nx-md-sheet-sub" role="alert">
                {wayIn.tunnelError || wayIn.reachableHost === null
                  ? `${wayIn.wayName} is not connected, so phones cannot reach this computer yet.`
                  : "This Nexus cannot pair phones safely this way yet. Update Nexus, or use another way."}
              </p>}
        <div className="nx-md-actions">
          <button type="button" className="nx-md-btn" onClick={error ? again : notifyDevicesChanged}>Try again</button>
          {!ready ? <button type="button" className="nx-md-btn" data-tone="quiet" onClick={() => actions.openItem("door")}>Use another way</button> : null}
          <button type="button" className="nx-md-btn" data-tone="quiet" onClick={onBack}>Back</button>
        </div>
      </div>
    );
  }

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
    } catch {
      setError("The link could not be copied.");
    }
  };
  return (
    <div data-testid="reach-add-phone">
      <PanelHead title="Pair a phone">{typing ? "On your phone or in a browser, open the address and enter the code." : "Scan this with the camera of your phone."}</PanelHead>
      <Steps at={0} />
      {typing ? (
        <div className="nx-md-sheet-sec">
          <div className="nx-md-once-code">{link.split("?")[0]!.replace(/^https?:\/\//, "")}</div>
          <OneTimeCode label="Pairing code" value={issued.pairingCode} copy="Copy code" />
        </div>
      ) : <QrTile value={link} label="Pairing code for your phone" />}
      <p className="nx-md-sheet-sub nx-md-waits" role="status">Waiting for your phone<small>Works once, until {clock(issued.expiresAt)}</small></p>
      {error ? <p className="nx-md-sheet-sub" role="alert">{error}</p> : null}
      <div className="nx-md-actions">
        <button type="button" className="nx-md-btn" onClick={() => void copy()}><CopySign copied={copied} size={15} /><CopyWord copied={copied} before="Copy link for a browser" /></button>
        <button type="button" className="nx-md-btn" data-tone="quiet" onClick={() => setTyping(!typing)}>
          {typing ? "Show the picture to scan" : "Use a code instead"}
        </button>
        {/* A Nexus that does not report a phone by itself is asked by this press. */}
        <button type="button" className="nx-md-btn" data-tone="quiet" onClick={notifyDevicesChanged}>My phone shows a number</button>
      </div>
    </div>
  );
}

function PhoneAsks({ request, busy, onLetIn, onOther }: {
  request: PendingDeviceRequestModel;
  busy: boolean;
  onLetIn(may: { see: boolean; message: boolean; owner: boolean; ownerName: string }): void;
  onOther(): void;
}) {
  const [see, setSee] = useState(true);
  const [message, setMessage] = useState(true);
  const [owner, setOwner] = useState(false);
  const [ownerName, setOwnerName] = useState("");
  const rows = [
    ["See your agents", "Read chats and what they are doing", see, setSee, owner],
    ["Message your agents", "Write to them and answer their questions", message, setMessage, owner],
    ["This is my own phone", "It counts as you, with a passkey", owner, setOwner, false],
  ] as const;
  return (
    <div data-testid="reach-pair-asks">
      <PanelHead title="Does your phone show this number?" />
      <Steps at={1} />
      <div className="nx-md-code-box" data-testid="reach-pair-number">{inGroups(request.confirmationCode)}</div>
      <p className="nx-md-sheet-sub">{request.label}, asked {request.whenLabel.toLowerCase() === "now" ? "just now" : request.whenLabel}.</p>
      <div className="nx-md-sheet-sec">
        <h3>What it may do</h3>
        {rows.map(([name, hint, on, set, off]) => (
          <label key={name} className="nx-md-check-row">
            <span>{name}<small>{hint}</small></span>
            <span className="nx-md-switch">
              <input type="checkbox" checked={on} disabled={busy || off} onChange={(event) => set(event.currentTarget.checked)} />
              <span className="nx-md-sw-track" aria-hidden="true" />
            </span>
          </label>
        ))}
        {owner ? (
          <label className="nx-md-field">
            <span>Your name</span>
            <input type="text" className="nx-md-input" value={ownerName} onChange={(event) => setOwnerName(event.currentTarget.value)} />
          </label>
        ) : null}
      </div>
      <div className="nx-md-actions">
        <button type="button" className="nx-md-btn" data-tone="key" disabled={busy || (!owner && !see && !message)}
          onClick={() => onLetIn({ see, message, owner, ownerName })}>{busy ? "Working…" : "Same number, let it in"}</button>
        <button type="button" className="nx-md-btn" disabled={busy} onClick={onOther}>Different number</button>
      </div>
    </div>
  );
}
