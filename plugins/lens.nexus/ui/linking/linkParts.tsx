// What pairing a phone, inviting and joining have in common.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { displayHost } from "../devicesApi";
import { notifyDevicesChanged } from "../devicesStore";
import type { PeerVisibility } from "../linksApi";
import { isRelayConsentRequiredError, sanitizeReachError, saveRemoteAccessWayCommand, toggleRemoteAccessCommand } from "../machinesDevicesCommands";
import type { LocalAgentModel, MachinesDevicesViewModel } from "../machinesDevicesModel";
import { OPT_IN_EGREGORE_RELAY_URL } from "../ownerAuthPolicy";
import type { NexusUi } from "../runtime";

export type WayIn = MachinesDevicesViewModel["wayIn"];

export function PanelHead({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="nx-md-sheet-head">
      <div>
        <h2>{title}</h2>
        {children ? <p className="nx-md-sheet-sub">{children}</p> : null}
      </div>
    </div>
  );
}

/** Which agents of this computer the other one sees. */
export type Seen = Readonly<{ mode: PeerVisibility["mode"]; agentIds: readonly string[] }>;
export const NOBODY: Seen = { mode: "none", agentIds: [] };

/** The words Nexus takes for it. Nobody chosen is nobody, never everybody. */
export function seenWords({ mode, agentIds }: Seen): string {
  if (mode !== "selected") return mode;
  return agentIds.length ? agentIds.join(",") : "none";
}

/**
 * A choice that is saved at once. The next press goes on from what was chosen last, not from what
 * Nexus last reported: otherwise two quick presses would bring back what the first one took away.
 * One save runs at a time, and the last choice is always the last one sent.
 */
export function useSeenChoice(stored: PeerVisibility | null, save: (words: string) => Promise<boolean>) {
  const [chosen, setChosen] = useState<Seen | null>(null);
  const wanted = useRef<Seen | null>(null);
  const saving = useRef(false);
  const storedWords = stored ? seenWords(stored) : null;
  useEffect(() => {
    // Nexus says the same now, or somebody else has changed it since.
    if (!saving.current) setChosen((now) => now?.mode === "selected" && now.agentIds.length === 0 && storedWords === "none" ? now : null);
  }, [storedWords]);
  const choose = async (next: Seen) => {
    wanted.current = next;
    setChosen(next);
    if (saving.current) return;
    saving.current = true;
    try {
      while (wanted.current) {
        const now: Seen = wanted.current;
        wanted.current = null;
        // What went wrong stands on the page; shown is again what Nexus has.
        if (!(await save(seenWords(now))) && !wanted.current) setChosen(null);
      }
    } finally {
      saving.current = false;
    }
  };
  return { seen: chosen ?? stored, choose: (next: Seen) => void choose(next) };
}

export function WhoTheySee({ value, agents, disabled, onChange }: {
  value: Seen;
  agents: readonly LocalAgentModel[];
  disabled?: boolean;
  onChange(value: Seen): void;
}) {
  const options = [
    ["none", "Nobody yet", "Choose agents now or later"],
    ["selected", "Chosen agents", "Only these, by name, and they can message them"],
    ["all", "All my agents", "By name, and they can message them"],
  ] as const;
  return (
    <div className="nx-md-sheet-sec" role="group" aria-label="Who they see">
      <h3>Who they see</h3>
      {options.map(([mode, name, hint]) => (
        <button key={mode} type="button" className="nx-md-way-option" disabled={disabled} aria-pressed={value.mode === mode}
          onClick={() => onChange({ mode, agentIds: mode === "selected" ? value.agentIds : [] })}>
          <span className="nx-md-row-main">
            <span className="nx-md-row-name">{name}</span>
            <span className="nx-md-row-sub">{hint}</span>
          </span>
        </button>
      ))}
      {value.mode === "selected" ? agents.map((agent) => (
        <label key={agent.agentId} className="nx-md-check-row">
          <span>{agent.name}</span>
          <span className="nx-md-switch">
            <input type="checkbox" disabled={disabled} checked={value.agentIds.includes(agent.agentId)}
              onChange={(event) => onChange({
                mode: "selected",
                agentIds: event.currentTarget.checked
                  ? [...value.agentIds, agent.agentId]
                  : value.agentIds.filter((id) => id !== agent.agentId),
              })} />
            <span className="nx-md-sw-track" aria-hidden="true" />
          </span>
        </label>
      )) : null}
      {value.mode === "selected" && agents.length === 0 ? <p className="nx-md-sheet-sub">No agent runs on this computer.</p> : null}
    </div>
  );
}

const RELAY_HOST = new URL(OPT_IN_EGREGORE_RELAY_URL).hostname;

/** Whether an address leads through the relay that Egregore runs. */
export function throughEgregore(url: string): boolean {
  try {
    const { hostname } = new URL(url);
    return hostname === RELAY_HOST || hostname.endsWith(`.${RELAY_HOST}`);
  } catch {
    return false;
  }
}

/** The notice where a link leads through that relay. */
export function RelayNotice({ url }: { url: string }) {
  return throughEgregore(url) ? (
    <div className="nx-md-sheet-sec"><h3>This goes through the Egregore relay</h3><RelayWords /></div>
  ) : null;
}

export function RelayWords() {
  return (
    <>
      <p className="nx-md-sheet-sub">
        Your traffic runs through Egregore’s server. We do not read your data, and it stays yours.
      </p>
      <p className="nx-md-sheet-sub">
        We see which devices connect, when, and how much is sent. We may count this for general statistics, not tied to a person.
      </p>
    </>
  );
}

/** Nothing reaches this computer yet, or only from here. */
export const wayClosed = (wayIn: WayIn): boolean => !wayIn.enabled || wayIn.way === "none";

/** Opens the way in: the Egregore relay, or what the person had set up before. */
export function OpenTheWay({ ui, wayIn, consentRequired = false, onOtherWay, onCancel, onOpened }: {
  ui: NexusUi;
  wayIn: WayIn;
  consentRequired?: boolean;
  onOtherWay(): void;
  onCancel(): void;
  onOpened?(): void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [forcedConsent, setForcedConsent] = useState(false);
  const relay = wayIn.way === "none" || wayIn.way === "egregore_relay";
  const selfHostedRelay = wayIn.way === "self_hosted_relay";
  const selfHostedNeedsConsent =
    selfHostedRelay && (wayIn.needsRelayConsent || consentRequired || forcedConsent);
  const selfHostedHost = selfHostedRelay
    ? displayHost(wayIn.address) || wayIn.address
    : "";
  const open = async () => {
    setBusy(true);
    setError(null);
    try {
      if (relay) {
        await saveRemoteAccessWayCommand(ui, {
          way: "egregore_relay",
          address: "",
          enabled: true,
          relayConsentAccepted: true,
        });
      } else if (selfHostedNeedsConsent) {
        await saveRemoteAccessWayCommand(ui, {
          way: "self_hosted_relay",
          address: wayIn.address,
          enabled: true,
          relayConsentAccepted: true,
        });
      } else {
        await toggleRemoteAccessCommand(ui, true);
      }
      onOpened?.();
    } catch (failure) {
      if (selfHostedRelay && isRelayConsentRequiredError(failure)) {
        setForcedConsent(true);
        notifyDevicesChanged();
        return;
      }
      setError(sanitizeReachError(failure, "The way in could not be opened. Try again."));
      // It may be open all the same: look once.
      notifyDevicesChanged();
    } finally {
      setBusy(false);
    }
  };
  return (
    <div data-testid="reach-open-way">
      <PanelHead
        title={
          relay
            ? "This goes through the Egregore relay"
            : selfHostedNeedsConsent
              ? "This goes through your relay"
              : "The way in is closed"
        }
      />
      {relay ? (
        <RelayWords />
      ) : selfHostedNeedsConsent ? (
        <p className="nx-md-sheet-sub">
          Traffic between your phones or browsers and this computer will run through your relay
          {selfHostedHost ? ` (${selfHostedHost})` : ""}.
        </p>
      ) : (
        <p className="nx-md-sheet-sub">
          You chose {wayIn.wayName.toLowerCase()}. Open it, so that the other side can reach this computer.
        </p>
      )}
      {error ? <p className="nx-md-sheet-sub" role="alert">{error}</p> : null}
      <div className="nx-md-actions">
        <button type="button" className="nx-md-btn" data-tone="key" disabled={busy} onClick={() => void open()}>
          {busy ? "Connecting…" : relay || selfHostedNeedsConsent ? "Continue" : "Open it"}
        </button>
        <button type="button" className="nx-md-btn" disabled={busy} onClick={onCancel}>Not now</button>
        <button type="button" className="nx-md-btn" data-tone="quiet" disabled={busy} onClick={onOtherWay}>Use another way</button>
      </div>
    </div>
  );
}
