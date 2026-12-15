import { useEffect, useRef, useState, type CSSProperties } from "react";
import { AlarmClock, Bell, CodeXml, Download, Hash, Inbox, Pencil, Play, Radio, RefreshCw, Repeat2, Trash2, X } from "lucide-react";
import { Identicon, identiconMark } from "./identicon";
import {
  humanEntryMessage,
  humanJobName,
  humanKind,
  humanMadeBy,
  humanOwner,
  humanResult,
  humanScheduler,
  humanTarget,
  loopSchedule,
  loopTime,
  type LoopCandidate,
  type LoopEntry,
  type LoopKind,
  type LoopRow,
  type LoopsBackend,
} from "./loopsApi";

const jobIcons = { reminder: Bell, script: CodeXml, watcher: Radio };

export function KindMark({ kind, project = false }: { kind: LoopKind; project?: boolean }) {
  const Icon = jobIcons[kind];
  return <span className="nxl-kind" data-kind={kind} role="img" aria-label={humanKind(kind)}>
    <Icon size={project ? 20 : 15} aria-hidden="true" />
  </span>;
}

export function Target({ name, project = false, labels }: { name: string | null; project?: boolean; labels?: ReadonlyMap<string, string> }) {
  const resolved = humanTarget(name, labels);
  if (resolved.kind === "none") return <span>No agent</span>;
  if (resolved.kind === "thread") {
    const labelText = resolved.label.replace(/^#/, "");
    return <span className={project ? "nxl-target nxl-project-target" : "nxl-target"} title={resolved.label}
      style={project ? { "--target-tone": identiconMark(resolved.seed).color } as CSSProperties : undefined}>
      <Hash size={12} aria-hidden="true" /><span>{labelText}</span>
    </span>;
  }
  if (!project) return <span className="nxl-target"><Identicon name={resolved.seed} />{resolved.label}</span>;
  return <span className="nxl-target nxl-project-target" title={resolved.label}
    style={{ "--target-tone": identiconMark(resolved.seed).color } as CSSProperties}>
    <Identicon name={resolved.seed} /><span>{resolved.label}</span>
  </span>;
}

export function Delivery({ mode }: { mode: LoopRow["delivery"] }) {
  return <span className="nxl-delivery" data-mode={mode}>{mode === "wake" ? <AlarmClock size={12} /> : <Inbox size={12} />}
    {mode === "wake" ? "Wake" : "Quiet"}</span>;
}

export function Toggle({ row, busy, toggle }: { row: LoopRow; busy: boolean; toggle(): void }) {
  const locked = row.can_manage === false;
  return <button type="button" role="switch" aria-label={`Enable ${row.name}`} aria-checked={row.enabled === true}
    title={locked ? "Only the job owner, Earl, or an agent granted access can change this job." : row.enabled === null ? "Unit state unavailable" : row.enabled ? "Turn off" : "Turn on"}
    disabled={busy || locked || row.enabled === null} className="nxl-toggle" data-enabled={String(row.enabled)} onClick={toggle}><span /></button>;
}

export function LoopInspector({ item, project, targetLabels, backend, busy, runUnavailable, close, edit, run, toggle, remove, adopt, logFocus, version }: {
  item: LoopRow | LoopCandidate; project?: boolean; targetLabels?: ReadonlyMap<string, string>; backend: LoopsBackend; busy: boolean; runUnavailable: boolean; close(): void;
  edit(): void; run(): void; toggle(): void; remove(): void; adopt?: () => void; logFocus: number; version: number;
}) {
  const [entries, setEntries] = useState<LoopEntry[] | null>(null);
  const [error, setError] = useState(false);
  const [reload, setReload] = useState(0);
  const log = useRef<HTMLHeadingElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (logFocus) log.current?.focus();
    else closeRef.current?.focus();
  }, [logFocus]);
  useEffect(() => {
    let active = true;
    setError(false);
    setEntries(null);
    void backend.invoke<{ entries: LoopEntry[] }>("loops_history", { loopId: item.id }).then(data => {
      if (!active) return;
      if (Array.isArray(data?.entries)) setEntries(data.entries);
      else setError(true);
    }, () => { if (active) setError(true); });
    return () => { active = false; };
  }, [backend, item.id, version, reload]);
  const managed = item.origin === "managed";
  const canManage = managed ? item.can_manage !== false : false;
  const title = humanJobName(item);
  const ownerLabel = humanOwner(item, targetLabels);
  const scheduleLabel = loopSchedule(item.schedule);
  const resultLabel = item.result ? humanResult(item.result) : (!item.last_run && managed ? "Never ran" : "No result");
  const schedulerLabel = humanScheduler(item.origin, managed ? item.scheduler : undefined);
  return <aside className="nxl-inspector" aria-label={`Inspect ${title}`} onKeyDown={event => {
    if (event.key === "Escape" && !event.defaultPrevented) { event.stopPropagation(); close(); }
  }}>
    <header><Repeat2 size={15} /><b>{title}</b>
      <button type="button" ref={closeRef} className="nxl-icon" onClick={close} aria-label="Close inspector"><X size={15} /></button></header>
    <div className="nxl-inspector-body">
      <div className="nxl-inspector-title"><KindMark project={project} kind={item.kind} /><div><h2>{title}</h2>
        <span className="nxl-inspector-tags"><small>{humanKind(item.kind)}</small><Target project={project} name={item.target} labels={targetLabels} />{managed && <Delivery mode={item.delivery} />}</span></div></div>
      {managed && <div className="nxl-inspector-actions">
        <Toggle row={item} busy={busy} toggle={toggle} /><span>{item.enabled === null ? "Unknown" : item.enabled ? "On" : "Off"}</span>
        <button className="nxl-btn" disabled={busy || !canManage || runUnavailable || (item.kind === "watcher" && item.enabled !== true)} onClick={run}><Play size={14} />Run now</button>
        <button className="nxl-btn" disabled={busy || !canManage} onClick={edit}><Pencil size={14} />Edit</button>
        <button className="nxl-icon" disabled={busy || !canManage} onClick={remove} aria-label={`Delete ${title}`}><Trash2 size={14} /></button>
      </div>}
      {!managed && adopt && <div className="nxl-inspector-actions">
        <button type="button" className="nxl-btn nxl-primary" disabled={busy} onClick={adopt}><Download size={14} />Adopt into Nexus</button>
      </div>}
      <dl className="nxl-meta">
        <dt>Owner</dt><dd>{ownerLabel}</dd>
        <dt>When</dt><dd>{scheduleLabel}</dd>
        <dt>Next run</dt><dd>{loopTime(item.next_run)}</dd>
        <dt>Last run</dt><dd>{loopTime(item.last_run)}</dd>
        <dt>Result</dt><dd>{resultLabel}</dd>
        <dt>Runs in</dt><dd>{schedulerLabel}</dd>
        {!managed && <><dt>Status</dt><dd>{item.enabled === null ? "Unknown" : item.enabled ? "On" : "Off"} · Discovered on machine</dd></>}
        {managed && <><dt>Made by</dt><dd>{humanMadeBy(item.made_by)}</dd><dt>Changed</dt><dd>{loopTime(item.changed_at)}</dd></>}
        {managed && item.allowed_actors && item.allowed_actors.length > 0 && <><dt>Access</dt><dd>{item.allowed_actors.map(a => a === "privileged" ? "Privileged agents" : a).join(", ")}</dd></>}
        {item.attention && <><dt>Attention</dt><dd className="nxl-warn">{item.attention}</dd></>}
      </dl>
      {managed && item.command && <section><h3>{item.kind === "reminder" ? "Message" : "Command"}</h3>
        <pre className="nxl-payload">{item.command}</pre></section>}
      <section><div className="nxl-log-head"><h3 ref={log} tabIndex={-1}>Run log</h3>
        <button className="nxl-icon" onClick={() => setReload(n => n + 1)} aria-label="Refresh log"><RefreshCw size={14} /></button></div>
        {error ? <p role="alert">Could not read the log.</p> : entries === null ? <p role="status">Reading history…</p> :
          entries.length === 0 ? <p>{item.origin === "cron" ? "Scheduled cron tasks do not keep per-job run history." : "No run history available."}</p> :
            <ol className="nxl-log">{entries.map((entry, i) => <li key={`${entry.at}:${i}`}>
              <time dateTime={entry.at} title={entry.at}>{loopTime(entry.at)}</time>
              <span><strong>{humanResult(entry.result)}</strong>{entry.message && <small>{humanEntryMessage(entry.message)}</small>}</span>
            </li>)}</ol>}
      </section>
      <details className="nxl-tech-details">
        <summary>Technical details</summary>
        <dl className="nxl-meta">
          <dt>ID</dt><dd><code>{item.id}</code></dd>
          {item.unit && <><dt>Unit</dt><dd><code>{item.unit}</code></dd></>}
          {title !== item.name && <><dt>Source name</dt><dd><code>{item.name}</code></dd></>}
          {item.schedule && item.schedule !== scheduleLabel && <><dt>Schedule expression</dt><dd><code>{item.schedule}</code></dd></>}
          {item.target && <><dt>Target ID</dt><dd><code>{item.target}</code></dd></>}
        </dl>
      </details>
    </div>
  </aside>;
}
