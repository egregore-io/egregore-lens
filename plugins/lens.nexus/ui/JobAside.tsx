// The inline job inspector beside the Jobs list (scripts design): the job's identity,
// its actions, its schedule readings, command, fingerprint, identity activity and
// run log. On a phone it takes the list's place.
import { useEffect, useRef } from "react";
import { ScrollText, X } from "lucide-react";
import { Button } from "@lens/plugin";
import { KeyValueRow, StatePanel } from "./components/kit";
import { dayStamp, type Job } from "./JobParts";
import { LoopAuthorityRows, emptyHistory, runWords, runsIn, useRunHistory } from "./LoopInspector";
import { humanJobName, humanKind, humanResult, humanTarget, loopSchedule, type LoopsBackend } from "./loopsApi";
import { IdentityCard, IdentityRecord } from "./ScriptIdentity";
import type { SystemIdentity } from "./systemIdentities";

export function JobAside({ item, identity, backend, version, busy, logFocus, targetLabels, runUnavailable, close, run, edit, remove, register, adopt, history, changeIdentity }: {
  item: Job; identity?: SystemIdentity; backend: LoopsBackend; version: number; busy: boolean; logFocus: number;
  targetLabels?: ReadonlyMap<string, string>; runUnavailable: boolean;
  close(): void; run(): void; edit(): void; remove(): void; register(): void; adopt?(): void; history(): void;
  changeIdentity?: (identity: SystemIdentity) => void;
}) {
  const { entries, error } = useRunHistory(backend, item.id, version);
  const heading = useRef<HTMLHeadingElement>(null);
  const log = useRef<HTMLElement>(null);
  const frame = useRef<HTMLElement>(null);
  useEffect(() => {
    heading.current?.focus({ preventScroll: true });
    if (logFocus) log.current?.scrollIntoView?.({ block: "nearest" });
    else frame.current?.scrollIntoView?.({ block: "nearest" });
  }, [logFocus, item.id]);
  const managed = item.origin === "managed";
  const canManage = managed && item.can_manage !== false;
  const canRun = !busy && canManage && !runUnavailable && (item.kind !== "watcher" || item.enabled === true);
  const title = humanJobName(item);
  const target = humanTarget(item.target, targetLabels);
  const status = managed ? (item.enabled === null ? "Unknown" : item.enabled ? "Active" : "Paused") : `${item.enabled === false ? "Off" : "On"} · Read only`;
  return <aside ref={frame} className="nxj-aside nx-panel" role="region" aria-label={`Inspect ${title}`} onKeyDown={event => {
    if (event.key === "Escape" && !event.defaultPrevented) { event.stopPropagation(); close(); }
  }}>
    <div className="nxj-aside-top">
      <small>Job · {managed ? "Managed" : item.unit ?? item.name}</small>
      <button type="button" className="nxj-aside-close" aria-label="Close inspector" onClick={close}><X size={16} aria-hidden="true" /></button>
    </div>
    <h2 ref={heading} tabIndex={-1}>{title}</h2>
    <p className="nxj-aside-sub">{[humanKind(item.kind), target.kind === "none" ? "No agent" : target.label].join(" · ")}</p>
    {identity && <IdentityCard identity={identity} busy={busy || !changeIdentity} change={() => changeIdentity?.(identity)} />}
    <div className="nxj-aside-actions">
      {managed ? <>
        <Button variant="outline" disabled={!canRun} onClick={run}>Run now</Button>
        <Button variant="ghost" disabled={busy || !canManage} onClick={edit}>Edit</Button>
        <Button variant="ghost" onClick={() => log.current?.scrollIntoView({ block: "nearest" })}>Open log</Button>
        <Button variant="ghost" className="nxj-danger" disabled={busy || !canManage} onClick={remove} aria-label={`Delete ${title}`}>Delete</Button>
      </> : <>
        {adopt && <Button variant="outline" disabled={busy} onClick={adopt}>Adopt into Nexus</Button>}
        <p className="nxj-muted">Machine jobs are read only.</p>
      </>}
    </div>
    <section className="nxj-aside-section">
      <KeyValueRow label="When">{managed ? loopSchedule(item.schedule) : item.schedule ?? "Always on"}</KeyValueRow>
      <KeyValueRow label="Next run">{item.next_run ? dayStamp(item.next_run) : "—"}</KeyValueRow>
      <KeyValueRow label="Last run">{item.last_run ? dayStamp(item.last_run) : "—"}</KeyValueRow>
      <KeyValueRow label="Result">{item.result ? humanResult(item.result) : "—"}</KeyValueRow>
      <KeyValueRow label="Runs in">{runsIn(item)}</KeyValueRow>
      <KeyValueRow label="Status">{item.attention ? <span className="nxl-warn">{item.attention}</span> : status}</KeyValueRow>
    </section>
    {managed && <section className="nxj-aside-section">
      <h3>{item.kind === "reminder" ? "Message" : "Command"}</h3>
      {item.kind === "reminder" ? <p className="nxj-message">{item.command}</p> : <code className="nxj-path">{item.command}</code>}
    </section>}
    {item.origin === "managed" && item.authority && <section className="nxj-aside-section">
      <h3>Authority</h3>
      <LoopAuthorityRows row={item} busy={busy} register={register} />
    </section>}
    {identity && <IdentityRecord identity={identity} />}
    <section className="nxj-aside-section" ref={log} id={`nxj-log-${item.id}`}>
      <h3><ScrollText size={15} aria-hidden="true" />Run log</h3>
      {error ? <StatePanel tone="error" title="Could not read the log." />
        : entries === null ? <StatePanel tone="loading" title="Reading history…" />
        : entries.length === 0 ? <p className="nxj-muted">{emptyHistory(item)}</p>
        : entries.slice(0, 4).map((entry, index) => <KeyValueRow key={`${entry.at}:${index}`} label={<time dateTime={entry.at} title={entry.at}>{dayStamp(entry.at)}</time>}>
          {runWords(entry).log}
        </KeyValueRow>)}
      <Button variant="link" onClick={history}>Run history</Button>
    </section>
  </aside>;
}
