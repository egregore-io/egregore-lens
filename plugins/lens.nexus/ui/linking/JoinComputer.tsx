// Joining with a code: what the invitation says comes first, linking is the second press.
import { useState } from "react";
import { decodePeerInviteCode, type DecodedInvitePreview } from "../linksApi";
import type { MachinesDevicesViewModel } from "../machinesDevicesModel";
import type { MachinesDevicesHookActions } from "../useMachinesDevices";
import { NOBODY, PanelHead, RelayNotice, seenWords, WhoTheySee } from "./linkParts";

export function JoinComputer({ model, busyKey, actions, onClose }: {
  model: MachinesDevicesViewModel;
  busyKey: string | null;
  actions: MachinesDevicesHookActions;
  onClose(): void;
}) {
  const [byToken, setByToken] = useState(false);
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [invitation, setInvitation] = useState<DecodedInvitePreview | null>(null);
  const [seen, setSeen] = useState(NOBODY);

  if (invitation) {
    const mine = invitation.mode === "owner";
    const rows = [
      ["Who invites", invitation.owner ?? "No name given"],
      ["Whose computer", mine ? "One of your own" : "Somebody else’s"],
      ...(invitation.expiresAt ? [["Works until", new Date(invitation.expiresAt).toLocaleString([], { weekday: "long", hour: "2-digit", minute: "2-digit" })]] : []),
    ];
    return (
      <div data-testid="reach-join-look">
        <PanelHead title={`Join ${invitation.node}?`}>This is what the invitation says. Nothing is connected yet.</PanelHead>
        {rows.map(([label, value]) => <div key={label} className="nx-md-check-row"><span>{label}</span><span>{value}</span></div>)}
        {mine
          ? <p className="nx-md-sheet-sub">Your computers see all agents of each other. Join only if this one is yours.</p>
          : <WhoTheySee value={seen} agents={model.thisComputer.agents} onChange={setSeen} />}
        <RelayNotice url={invitation.url} />
        {error ? <p className="nx-md-sheet-sub" role="alert">{error}</p> : null}
        <div className="nx-md-actions">
          <button type="button" className="nx-md-btn" data-tone="key"
            disabled={busyKey !== null || (!mine && seen.mode === "selected" && seen.agentIds.length === 0)}
            onClick={async () => {
              setError(null);
              // The code is kept when it did not work: it may be the only copy.
              const failure = await actions.acceptInvite(code.trim(), mine ? undefined : seenWords(seen));
              if (failure) setError(failure);
            }}>{busyKey === "inv:accept" ? "Joining…" : "Join"}</button>
          <button type="button" className="nx-md-btn" onClick={() => { setInvitation(null); setError(null); }}>Back</button>
        </div>
      </div>
    );
  }

  const look = () => {
    const read = decodePeerInviteCode(code);
    if (read.status === "valid") {
      setError(null);
      setInvitation(read.preview);
    } else setError(read.status === "empty" ? "Paste the code first." : read.message);
  };
  return (
    <div data-testid="reach-add-join">
      <PanelHead title="Join with an invitation">{byToken ? undefined : "Paste the code you got. You see what it is before anything is connected."}</PanelHead>
      <div className="nx-md-vw" role="group" aria-label="How to join">
        <button type="button" aria-pressed={!byToken} onClick={() => setByToken(false)}>Invitation code</button>
        <button type="button" aria-pressed={byToken} onClick={() => setByToken(true)}>Direct token</button>
      </div>
      {byToken ? <ByToken busyKey={busyKey} actions={actions} onClose={onClose} /> : (
        <form onSubmit={(event) => { event.preventDefault(); look(); }}>
          <label className="nx-md-field">
            <span>Invitation code</span>
            <input type="password" autoComplete="off" className="nx-md-input" placeholder="Paste invitation code" value={code}
              onChange={(event) => setCode(event.currentTarget.value)} />
          </label>
          {error ? <p className="nx-md-sheet-sub" role="alert">{error}</p> : null}
          <div className="nx-md-actions">
            <button type="submit" className="nx-md-btn" data-tone="key" disabled={!code.trim()}>Look at it</button>
            <button type="button" className="nx-md-btn" onClick={onClose}>Cancel</button>
          </div>
        </form>
      )}
    </div>
  );
}

function ByToken({ busyKey, actions, onClose }: { busyKey: string | null; actions: MachinesDevicesHookActions; onClose(): void }) {
  const [node, setNode] = useState("");
  const [url, setUrl] = useState("");
  const [token, setToken] = useState("");
  return (
    <>
      {/* A token takes no choice of agents. */}
      <p className="nx-md-sheet-sub">Once linked, the other computer sees all your agents by name and can message them.</p>
      <label className="nx-md-field">
        <span>Computer name</span>
        <input type="text" className="nx-md-input" placeholder="builder-1" value={node} onChange={(event) => setNode(event.currentTarget.value)} />
      </label>
      <label className="nx-md-field">
        <span>Address</span>
        <input type="text" autoComplete="off" className="nx-md-input" placeholder="https://builder.example.com" value={url}
          onChange={(event) => setUrl(event.currentTarget.value)} />
      </label>
      <label className="nx-md-field">
        <span>Token</span>
        <input type="password" autoComplete="off" className="nx-md-input" placeholder="Paste token" value={token}
          onChange={(event) => setToken(event.currentTarget.value)} />
      </label>
      <RelayNotice url={url.trim()} />
      <div className="nx-md-actions">
        <button type="button" className="nx-md-btn" data-tone="key" disabled={busyKey !== null || !node.trim() || !url.trim() || !token.trim()}
          onClick={async () => {
            if (!(await actions.linkByToken({ node: node.trim(), url: url.trim(), token: token.trim() }))) return;
            setToken("");
            setUrl("");
          }}>{busyKey === "link:token" ? "Linking…" : "Link computer"}</button>
        <button type="button" className="nx-md-btn" onClick={onClose}>Cancel</button>
      </div>
    </>
  );
}
