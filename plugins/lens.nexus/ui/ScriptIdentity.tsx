// Script system identities on the existing Jobs rows and job page (scripts design).
// The only control is Revoke or Restore of the whole script; every action shows
// its `nexus admin scripts` counterpart.
import { useState, type ReactNode } from "react";
import { Dialog } from "radix-ui";
import { Copy, Hash, History, RotateCcw, ShieldCheck, ShieldOff, Terminal, X } from "lucide-react";
import { Button } from "@/ui/design/primitives/controls";
import { KeyValueRow, Panel, StatusPill } from "./components/kit";
import {
  activityWords,
  recentChange,
  scriptsCli,
  seenAgo,
  seenText,
  shortDate,
  shortSha,
  type SystemIdentity,
} from "./systemIdentities";

/** Revoked or Changed, the one marker an identity carries. */
export function IdentityBadge({ identity }: { identity: SystemIdentity }) {
  if (identity.state === "revoked") return <StatusPill tone="danger">Revoked</StatusPill>;
  if (recentChange(identity)) return <StatusPill tone="warning">Changed</StatusPill>;
  return null;
}

/** The identity line under a job row: "stuck-watch · System Owned by Operator · Seen 2 min [Changed]". */
export function IdentityLine({ identity, jobName }: { identity: SystemIdentity; jobName?: string }) {
  const named = jobName !== undefined && identity.name !== jobName;
  return <span className="nxj-identity-line">
    <ShieldCheck size={13} aria-hidden="true" />
    <b>{named ? `${identity.name} · System` : "System"}</b>
    <span>{[identity.owner ? `Owned by ${identity.owner}` : "", seenText(identity.lastSeenAt)].filter(Boolean).join(" · ")}</span>
    <IdentityBadge identity={identity} />
  </span>;
}

/** A copyable CLI command. */
export function CliLine({ command }: { command: string }) {
  const [note, setNote] = useState("");
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(command);
      setNote("Copied");
    } catch {
      setNote("Copy failed");
    }
  };
  return <div className="nxj-cli">
    <code>{command}</code>
    <button type="button" className="nxj-cli-copy" aria-label="Copy command" title={note || "Copy command"} onClick={() => void copy()}>
      <Copy size={14} aria-hidden="true" />
    </button>
    {note && <span className="nxj-cli-note" role="status">{note}</span>}
  </div>;
}

/** The masthead's CLI button: shows `nexus admin scripts list`. */
export function CliToggle({ open, toggle, label = "CLI" }: { open: boolean; toggle(): void; label?: string }) {
  return <Button variant="outline" aria-pressed={open} data-on={open} className="nxj-cli-toggle" onClick={toggle}>
    <Terminal size={15} aria-hidden="true" />{label}
  </Button>;
}

/** Revoke or Restore of the whole script. */
export function IdentityControl({ identity, busy, change }: { identity: SystemIdentity; busy: boolean; change(): void }) {
  const revoked = identity.state === "revoked";
  return <Button variant={revoked ? "outline" : "destructive"} disabled={busy} onClick={change}
    aria-label={`${revoked ? "Restore" : "Revoke"} ${identity.name}`}>
    {revoked ? <RotateCcw size={15} aria-hidden="true" /> : <ShieldOff size={15} aria-hidden="true" />}{revoked ? "Restore" : "Revoke"}
  </Button>;
}

/** The identity block on a script's job page: who it is, when it was seen, CLI, Use elsewhere, Revoke or Restore. */
export function IdentityCard({ identity, busy, change }: { identity: SystemIdentity; busy: boolean; change(): void }) {
  const [cli, setCli] = useState(false);
  const firstRun = identity.createdAt ?? identity.activity?.find(entry => entry.event === "created")?.at ?? null;
  return <Panel className="nxj-identity" title={<span className="nxj-identity-title"><ShieldCheck size={16} aria-hidden="true" />{identity.name}<IdentityBadge identity={identity} /></span>}>
      <p className="nxj-identity-meta">
        {["System", identity.owner ? `Owned by ${identity.owner}` : ""].filter(Boolean).join(" · ")}<br />
        {[seenText(identity.lastSeenAt), firstRun !== null ? `First run ${shortDate(firstRun)}` : ""].filter(Boolean).join(" · ")}
      </p>
      <div className="nxj-controls">
        <CliToggle open={cli} toggle={() => setCli(!cli)} />
        <Button variant="outline" disabled title="Not available yet">Use elsewhere</Button>
        <IdentityControl identity={identity} busy={busy} change={change} />
      </div>
      {cli && <CliLine command={scriptsCli("show", identity.name)} />}
    </Panel>;
}

/** The script's fingerprint (current and previous hash) and its identity activity. */
export function IdentityRecord({ identity }: { identity: SystemIdentity }) {
  const changes = (identity.activity ?? []).filter(entry => entry.event === "fingerprint_changed" && entry.from).sort((a, b) => b.at - a.at);
  const previous = changes[0];
  const activity = [...(identity.activity ?? [])].sort((a, b) => b.at - a.at).slice(0, 8);
  return <>
    <Panel className="nxj-record" title={<span className="nxj-identity-title"><Hash size={15} aria-hidden="true" />Fingerprint</span>}>
      {identity.fingerprint ? <>
        <code className="nxj-path">{identity.fingerprint.path}</code>
        <KeyValueRow label="SHA256 · Current"><code title={identity.fingerprint.sha256}>{shortSha(identity.fingerprint.sha256)}</code></KeyValueRow>
        {previous?.from && <KeyValueRow label={`SHA256 · ${shortDate(previous.at)}`}><code title={previous.from.sha256}>{shortSha(previous.from.sha256)}</code></KeyValueRow>}
      </> : <p className="nxj-muted">No fingerprint recorded.</p>}
    </Panel>
    <Panel className="nxj-record" title={<span className="nxj-identity-title"><History size={15} aria-hidden="true" />Identity activity</span>}>
      {activity.length ? activity.map((entry, index) => <KeyValueRow key={`${entry.event}:${entry.at}:${index}`} label={activityWords(entry.event)}>
        <time dateTime={new Date(entry.at).toISOString()} title={new Date(entry.at).toLocaleString()}>{seenAgo(entry.at)}</time>
      </KeyValueRow>) : <p className="nxj-muted">No activity recorded.</p>}
    </Panel>
  </>;
}

/** A confirmation over the Jobs page (scripts design draws these as overlays, not pages). */
export function ConfirmOverlay({ title, busy, close, actions, children }: {
  title: string; busy: boolean; close(): void; actions: ReactNode; children: ReactNode;
}) {
  return <Dialog.Root open onOpenChange={open => { if (!open && !busy) close(); }}>
    <Dialog.Portal>
      <Dialog.Overlay className="nxl-overlay" />
      <Dialog.Content className="nxl-dialog nxj-confirm-dialog" aria-describedby={undefined}>
        <div className="nxl-confirm nxj-confirm">
          <header>
            <Dialog.Title>{title}</Dialog.Title>
            <Dialog.Close className="nxj-confirm-close" aria-label="Close" disabled={busy}><X size={16} aria-hidden="true" /></Dialog.Close>
          </header>
          {children}
          <footer className="nx-page-actions">{actions}</footer>
        </div>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}

/** Confirm Revoke or Restore over the page, with its CLI counterpart. */
export function IdentityConfirm({ identity, scheduled, busy, error, keep, confirm }: {
  identity: SystemIdentity; scheduled: boolean; busy: boolean; error: string; keep(): void; confirm(): void;
}) {
  const revoked = identity.state === "revoked";
  const action = revoked ? "Restore" : "Revoke";
  return <ConfirmOverlay title={`${action} ${identity.name}?`} busy={busy} close={keep} actions={<>
    <Button variant="outline" disabled={busy} onClick={keep}>{revoked ? "Cancel" : "Keep"}</Button>
    <Button variant={revoked ? "primary" : "destructive"} disabled={busy} onClick={confirm}>
      {busy ? (revoked ? "Restoring…" : "Revoking…") : action}
    </Button>
  </>}>
    <div className="nxj-confirm-copy">
      {revoked
        ? <p>The script can register under the same identity again on its next run.</p>
        : <>
          <p>The current credential stops working immediately.{scheduled ? " The timer keeps firing, but the script cannot recreate its identity." : " The script cannot recreate its identity."}</p>
          <p>Only Restore brings it back under the same name.</p>
        </>}
    </div>
    <CliLine command={scriptsCli(revoked ? "restore" : "revoke", identity.name)} />
    {error && <p className="nxl-error" role="alert">{error}</p>}
  </ConfirmOverlay>;
}
