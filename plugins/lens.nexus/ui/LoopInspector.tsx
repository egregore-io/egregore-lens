import { useEffect, useRef, useState } from "react";
import { AlarmClock, BellRing, Eye, Inbox, Pencil, Play, RefreshCw, Repeat2, TerminalSquare, Trash2, X } from "lucide-react";
import { Identicon } from "./identicon";
import { loopSchedule, loopTime, type LoopCandidate, type LoopEntry, type LoopKind, type LoopRow, type LoopsBackend } from "./loopsApi";

export function KindMark({ kind }: { kind: LoopKind }) {
  const Icon = { reminder: BellRing, script: TerminalSquare, watcher: Eye }[kind];
  return <span className="nxl-kind" data-kind={kind} aria-label={kind}><Icon size={15} /></span>;
}

export function Target({ name }: { name: string | null }) {
  return name ? <span className="nxl-target"><Identicon name={name} />{name}</span> : <span>No agent</span>;
}

export function Delivery({ mode }: { mode: LoopRow["delivery"] }) {
  return <span className="nxl-delivery" data-mode={mode}>{mode === "wake" ? <AlarmClock size={12} /> : <Inbox size={12} />}
    {mode === "wake" ? "Wake" : "Quiet"}</span>;
}

export function Toggle({ row, busy, toggle }: { row: LoopRow; busy: boolean; toggle(): void }) {
  return <button type="button" role="switch" aria-label={`Enable ${row.name}`} aria-checked={row.enabled === true}
    title={row.enabled === null ? "Unit state unavailable" : row.enabled ? "Turn off" : "Turn on"}
    disabled={busy || row.enabled === null} className="nxl-toggle" data-enabled={String(row.enabled)} onClick={toggle}><span /></button>;
}

export function LoopInspector({ item, backend, busy, runUnavailable, close, edit, run, toggle, remove, logFocus, version }: {
  item: LoopRow | LoopCandidate; backend: LoopsBackend; busy: boolean; runUnavailable: boolean; close(): void;
  edit(): void; run(): void; toggle(): void; remove(): void; logFocus: number; version: number;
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
  return <aside className="nxl-inspector" aria-label={`Inspect ${item.name}`} onKeyDown={event => {
    if (event.key === "Escape" && !event.defaultPrevented) { event.stopPropagation(); close(); }
  }}>
    <header><Repeat2 size={15} /><b>Loop</b><code title={item.id}>{item.unit ?? item.id}</code>
      <button type="button" ref={closeRef} className="nxl-icon" onClick={close} aria-label="Close inspector"><X size={15} /></button></header>
    <div className="nxl-inspector-body">
      <div className="nxl-inspector-title"><KindMark kind={item.kind} /><div><h2>{item.name}</h2>
        <span className="nxl-inspector-tags"><small>{item.kind}</small><Target name={item.target} />{managed && <Delivery mode={item.delivery} />}</span></div></div>
      {managed && <div className="nxl-inspector-actions">
        <Toggle row={item} busy={busy} toggle={toggle} /><span>{item.enabled === null ? "Unknown" : item.enabled ? "On" : "Off"}</span>
        <button className="nxl-btn" disabled={busy || runUnavailable || (item.kind === "watcher" && item.enabled !== true)} onClick={run}><Play size={14} />Run now</button>
        <button className="nxl-btn" disabled={busy} onClick={edit}><Pencil size={14} />Edit</button>
        <button className="nxl-icon" disabled={busy} onClick={remove} aria-label={`Delete ${item.name}`}><Trash2 size={14} /></button>
      </div>}
      <dl className="nxl-meta">
        <dt>When</dt><dd>{loopSchedule(item.schedule)}</dd>
        <dt>Next run</dt><dd>{loopTime(item.next_run)}</dd>
        <dt>Last run</dt><dd>{loopTime(item.last_run)}</dd>
        <dt>Result</dt><dd>{item.result ?? "Unknown"}</dd>
        <dt>Runs in</dt><dd>{managed && item.scheduler === "in-process" ? "Runs while Nexus is running" : item.origin === "cron" ? "User crontab" : "User systemd"}</dd>
        {item.unit && <><dt>Unit</dt><dd><code>{item.unit}</code></dd></>}
        {!managed && <><dt>Status</dt><dd>{item.enabled === null ? "Unknown" : item.enabled ? "On" : "Off"} · Read only</dd></>}
        {managed && <><dt>Made by</dt><dd>{item.made_by}</dd><dt>Changed</dt><dd>{loopTime(item.changed_at)}</dd></>}
        {item.attention && <><dt>Attention</dt><dd className="nxl-warn">{item.attention}</dd></>}
      </dl>
      {managed && item.command && <section><h3>{item.kind === "reminder" ? "Message" : "Command"}</h3>
        <pre className="nxl-payload">{item.command}</pre></section>}
      <section><div className="nxl-log-head"><h3 ref={log} tabIndex={-1}>Run log</h3>
        <button className="nxl-icon" onClick={() => setReload(n => n + 1)} aria-label="Refresh log"><RefreshCw size={14} /></button></div>
        {error ? <p role="alert">Could not read the log.</p> : entries === null ? <p role="status">Reading history…</p> :
          entries.length === 0 ? <p>{item.origin === "cron" ? "Cron keeps no per-job run history." : "No run history available."}</p> :
            <ol className="nxl-log">{entries.map((entry, i) => <li key={`${entry.at}:${i}`}>
              <time dateTime={entry.at} title={entry.at}>{loopTime(entry.at)}</time>
              <span><strong>{entry.result}</strong>{entry.message && <small>{entry.message}</small>}</span>
            </li>)}</ol>}
      </section>
    </div>
  </aside>;
}
