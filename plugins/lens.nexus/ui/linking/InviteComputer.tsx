// An invitation for another computer: whose it is, how long it lasts, whom they see, and the code once.
import { useState } from "react";
import { InviteWithoutCodeError, sanitizeReachError } from "../machinesDevicesCommands";
import type { MachinesDevicesViewModel } from "../machinesDevicesModel";
import { OneTimeCode } from "../OneTimeCode";
import type { NexusUi } from "../runtime";
import type { MachinesDevicesHookActions } from "../useMachinesDevices";
import { NOBODY, OpenTheWay, PanelHead, seenWords, wayClosed, WhoTheySee } from "./linkParts";

const MINUTE = 60_000;
const LASTS = [[15 * MINUTE, "15 minutes"], [60 * MINUTE, "1 hour"], [24 * 60 * MINUTE, "24 hours"]] as const;

/** A name as Nexus takes it: small letters, digits, dots and dashes. */
export function computerName(typed: string): string | undefined {
  return typed.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[^a-z0-9]+/, "").slice(0, 64) || undefined;
}

export function InviteComputer({ ui, model, mine, busyKey, actions, onBack, onClose }: {
  ui: NexusUi;
  model: MachinesDevicesViewModel;
  /** Another computer of the same person. */
  mine: boolean;
  busyKey: string | null;
  actions: MachinesDevicesHookActions;
  onBack(): void;
  onClose(): void;
}) {
  const [name, setName] = useState("");
  const [lasts, setLasts] = useState<number>(LASTS[2][0]);
  const [from, setFrom] = useState(() => ui.identityName?.() ?? "");
  const [seen, setSeen] = useState(NOBODY);
  const [needsAddress, setNeedsAddress] = useState(false);
  const [address, setAddress] = useState("");
  const [left, setLeft] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The code lives only here and is gone with the panel.
  const [made, setMade] = useState<{ code: string; expiresAt: number } | null>(null);

  const create = async () => {
    setError(null);
    setLeft(null);
    try {
      const created = await actions.createInvite({
        node: computerName(name),
        mode: mine ? "owner" : "talk",
        expiresInMs: lasts,
        ...(from.trim() ? { ownerName: from.trim() } : {}),
        // One's own computer sees everything.
        ...(mine ? {} : { visibility: seenWords(seen) }),
        ...(needsAddress && address.trim() ? { publicUrl: address.trim() } : {}),
      });
      setMade({ code: created.inviteCode!, expiresAt: created.invite.expiresAt });
    } catch (failure) {
      if (failure instanceof InviteWithoutCodeError) {
        setNeedsAddress(true);
        setLeft(failure.leftInviteId);
      }
      setError(sanitizeReachError(failure));
    }
  };

  if (made) {
    return (
      <div data-testid="reach-invite-code">
        <PanelHead title={mine ? "Enter this code on the other computer" : "Send this code to them"}>
          There, in Lens: Machines and Devices, Add, Join with an invitation.
        </PanelHead>
        <OneTimeCode label="Invitation code" value={made.code} copy="Copy code" />
        <p className="nx-md-sheet-sub">
          It is shown only now, and works once, until{" "}
          {new Date(made.expiresAt).toLocaleString([], { weekday: "long", hour: "2-digit", minute: "2-digit" })}. When you close this, the code is gone.
        </p>
        <div className="nx-md-actions">
          <button type="button" className="nx-md-btn" onClick={onClose}>Done</button>
        </div>
      </div>
    );
  }
  if (wayClosed(model.wayIn) && !needsAddress) {
    return <OpenTheWay ui={ui} wayIn={model.wayIn} onCancel={onBack} onOtherWay={() => actions.openItem("door")} />;
  }
  return (
    <div data-testid="reach-add-invite">
      <PanelHead title={mine ? "Link another of your computers" : "Invite someone else’s computer"}>You get a code to send. It works once.</PanelHead>
      <label className="nx-md-field">
        <span>Name of the computer, if you know it</span>
        <input type="text" className="nx-md-input" placeholder="laptop" value={name} onChange={(event) => setName(event.currentTarget.value)} />
      </label>
      <div className="nx-md-field" role="group" aria-label="How long it lasts">
        <span>How long it lasts</span>
        <div className="nx-md-vw">
          {LASTS.map(([ms, label]) => (
            <button key={ms} type="button" aria-pressed={lasts === ms} onClick={() => setLasts(ms)}>{label}</button>
          ))}
        </div>
      </div>
      <label className="nx-md-field">
        <span>Your name, so that they know who invites</span>
        <input type="text" className="nx-md-input" maxLength={128} value={from} onChange={(event) => setFrom(event.currentTarget.value)} />
      </label>
      {mine
        ? <p className="nx-md-sheet-sub">Your computers see all agents of each other.</p>
        : <WhoTheySee value={seen} agents={model.thisComputer.agents} onChange={setSeen} />}
      {needsAddress ? (
        <label className="nx-md-field">
          <span>Address the other computer can reach</span>
          <input type="text" autoComplete="off" className="nx-md-input" placeholder="https://this-computer.example.com" value={address}
            onChange={(event) => setAddress(event.currentTarget.value)} />
        </label>
      ) : null}
      {error ? <p className="nx-md-sheet-sub" role="alert">{error}</p> : null}
      {left ? (
        <button type="button" className="nx-md-btn" data-size="sm" disabled={busyKey !== null} onClick={() => void actions.revokeInvite(left)}>
          Cancel that invitation
        </button>
      ) : null}
      <div className="nx-md-actions">
        <button type="button" className="nx-md-btn" data-tone="key" onClick={() => void create()}
          disabled={busyKey !== null || (needsAddress && !address.trim()) || (!mine && seen.mode === "selected" && seen.agentIds.length === 0)}>
          {busyKey === "inv:create" ? "Creating…" : "Create invitation"}
        </button>
        <button type="button" className="nx-md-btn" onClick={onBack}>Back</button>
      </div>
    </div>
  );
}
