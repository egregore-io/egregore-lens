import { useEffect, useRef, useState, type CSSProperties } from "react";
import { AlarmClock, Bell, Check, CircleCheck, CodeXml, Hash, Inbox, Pause, Pencil, Play, Radio, RefreshCw, ShieldCheck, Trash2, TriangleAlert } from "lucide-react";
import { formatSupportDetails } from "@/lib/humanLabels";
import { Button } from "@lens/plugin";
import { DetailPage, KeyValueRow, ListRow, PageHeader, Panel, StatePanel, StatusPill } from "./components/kit";
import { Identicon, identiconMark } from "./identicon";
import { BackLink, JobPill, RelatedLinks, dayStamp, machineTimeZone, scheduleParts } from "./JobParts";
import { IdentityCard, IdentityRecord } from "./ScriptIdentity";
import type { SystemIdentity } from "./systemIdentities";
import {
  AUTHORITY_WORDS,
  humanEntryMessage,
  humanJobName,
  humanKind,
  humanMadeBy,
  humanOwner,
  humanResult,
  humanTarget,
  loopSchedule,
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
    title={locked ? "Only the job owner, the operator, or an agent granted access can change this job." : row.enabled === null ? "Unit state unavailable" : row.enabled ? "Turn off" : "Turn on"}
    disabled={busy || locked || row.enabled === null} className="nxl-toggle" data-enabled={String(row.enabled)} onClick={toggle}><span /></button>;
}

type Item = LoopRow | LoopCandidate;

/** Where a job runs, in the words of the job page. */
export function runsIn(item: Item): string {
  if (item.origin === "cron") return "Scheduled task";
  if (item.origin === "systemd") return "Background service";
  return "Nexus";
}

const CANNED = new Set(["Run success.", "Run failed.", "Run stopped.", "Run started.", "Could not start run.", "Worker stopped during run."]);
const okResult = (result: string) => ["success", "succeeded"].includes(result.trim().toLowerCase());

/** One run as the run log and run history word it. */
export function runWords(entry: LoopEntry) {
  const ok = okResult(entry.result);
  const text = humanEntryMessage(entry.message);
  const lines = text.split("\n").map(line => line.trim()).filter(Boolean);
  const summary = CANNED.has(entry.message.trim()) ? "" : (lines[0] ?? "");
  return {
    ok,
    headline: ok ? "Completed" : humanResult(entry.result),
    summary,
    detail: text,
    log: summary || (ok ? "Completed" : humanResult(entry.result)),
    pill: ok ? { label: "Success", tone: "good" as const } : entry.result.trim().toLowerCase() === "failed" || humanResult(entry.result) === "Failed"
      ? { label: "Failed", tone: "danger" as const } : { label: humanResult(entry.result), tone: "warning" as const },
  };
}

export function useRunHistory(backend: LoopsBackend, id: string, version: number) {
  const [entries, setEntries] = useState<LoopEntry[] | null>(null);
  const [error, setError] = useState(false);
  const [reload, setReload] = useState(0);
  const [loads, setLoads] = useState(0);
  useEffect(() => {
    let active = true;
    setError(false);
    void backend.invoke<{ entries: LoopEntry[] }>("loops_history", { loopId: id }).then(data => {
      if (!active) return;
      if (Array.isArray(data?.entries)) { setEntries(data.entries); setLoads(n => n + 1); }
      else setError(true);
    }, () => { if (active) setError(true); });
    return () => { active = false; };
  }, [backend, id, version, reload]);
  return { entries, error, loads, refresh: () => setReload(n => n + 1) };
}

export function emptyHistory(item: Item) {
  return item.origin === "cron" ? "Scheduled cron tasks do not keep per-job run history." : "No run history available.";
}

/** Run history (job-log): every run, expandable to its output. */
function RunHistory({ item, backend, version, back }: { item: Item; backend: LoopsBackend; version: number; back(): void }) {
  const { entries, error, loads, refresh } = useRunHistory(backend, item.id, version);
  const [open, setOpen] = useState<number | null>(null);
  const [note, setNote] = useState("");
  const newest = useRef<string | null | undefined>(undefined);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus(); }, []);
  useEffect(() => {
    if (!entries) return;
    const top = entries[0]?.at ?? null;
    if (newest.current !== undefined && note === "checking") setNote(top === newest.current ? "No newer runs." : "Newer runs loaded.");
    newest.current = top;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loads]);
  const title = humanJobName(item);
  return <DetailPage width="narrow" className="nxj-page" role="region" aria-label={`Run history for ${title}`}>
    <PageHeader before={<BackLink label="Job details" onClick={back} />} title={<span ref={heading} tabIndex={-1}>Run history</span>}
      subtitle="Inspect the outcome of each scheduled check." />
    <div className="nx-stack">
      <Panel title={title} action={<Button variant="outline" onClick={() => { setNote("checking"); refresh(); }} aria-label="Refresh"><RefreshCw size={14} aria-hidden="true" />Refresh</Button>}>
        {error ? <StatePanel tone="error" title="Could not read the log." actions={<Button variant="outline" onClick={refresh}>Retry</Button>} />
          : entries === null ? <StatePanel tone="loading" title="Reading history…" />
          : entries.length === 0 ? <StatePanel title={emptyHistory(item)} />
          : <ol className="nxj-runs">{entries.map((entry, index) => {
            const words = runWords(entry);
            const expanded = open === index;
            return <li key={`${entry.at}:${index}`}>
              <ListRow onClick={() => setOpen(expanded ? null : index)} aria-expanded={expanded}
                leading={words.ok ? <CircleCheck size={17} aria-hidden="true" /> : <TriangleAlert size={17} aria-hidden="true" />}
                title={<><time dateTime={entry.at} title={entry.at}>{dayStamp(entry.at)}</time> · {words.headline}</>}
                subtitle={words.summary || undefined}
                trailing={<StatusPill tone={words.pill.tone}>{words.pill.label}</StatusPill>} />
              {expanded && (words.ok
                ? <pre className="nxj-output">{words.detail || "No output."}</pre>
                : <div className="nxj-inset">{words.detail || "The run did not report a reason."}</div>)}
            </li>;
          })}</ol>}
      </Panel>
      {note && note !== "checking" && <div className="nxj-inset" role="status">{note}</div>}
    </div>
  </DetailPage>;
}

export function AuthorityMark({ row }: { row: LoopRow }) {
  if (!row.authority) return null;
  const words = AUTHORITY_WORDS[row.authority];
  return <span title={row.authority_reason ?? words.meaning}>
    <StatusPill tone={row.authority === "registered" ? "good" : "default"}>{words.label}</StatusPill>
  </span>;
}

/** Who made a loop, whether it acts for the operator, and the one step that lets it. */
export function LoopAuthorityRows({ row, busy, register }: { row: LoopRow; busy: boolean; register?: () => void }) {
  const words = AUTHORITY_WORDS[row.authority ?? "unknown"];
  return <>
    <KeyValueRow label="In Nexus"><AuthorityMark row={row} /></KeyValueRow>
    <KeyValueRow label="Made by">{humanMadeBy(row.made_by)}</KeyValueRow>
    <p className="nxj-muted">{words.meaning}{row.authority_reason && row.authority !== "unknown" ? ` ${row.authority_reason.replace(/\.$/, "")}.` : ""}</p>
    {row.authority === "plain" && !row.program_sha256 && <p className="nxj-muted">Its program file does not match its saved settings. Save it again before registering.</p>}
    {row.authority === "plain" && register && <Button variant="outline" disabled={busy || !row.program_sha256} onClick={register}>
      <ShieldCheck size={15} aria-hidden="true" />Register with my authority</Button>}
  </>;
}

export function LoopInspector({ item, projectLabel, targetLabels, backend, busy, runUnavailable, close, edit, run, toggle, remove, register, adopt, schedule, openAgent, logFocus, version, notice, identity, changeIdentity }: {
  item: Item; projectLabel?: string; targetLabels?: ReadonlyMap<string, string>; backend: LoopsBackend; busy: boolean; runUnavailable: boolean; close(): void;
  edit(): void; run(): void; toggle(): void; remove(): void; register?: () => void; adopt?: () => void; schedule?: () => void; openAgent?: (target: string) => void;
  logFocus: number; version: number; notice?: string;
  /** The script's system identity, with Revoke or Restore of the whole script. */
  identity?: SystemIdentity; changeIdentity?: (identity: SystemIdentity) => void;
}) {
  const [history, setHistory] = useState(Boolean(logFocus));
  const { entries, error } = useRunHistory(backend, item.id, version);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (logFocus) setHistory(true);
    else heading.current?.focus();
  }, [logFocus]);
  if (history) return <RunHistory item={item} backend={backend} version={version} back={() => setHistory(false)} />;
  const managed = item.origin === "managed";
  const canManage = managed ? item.can_manage !== false : false;
  const title = humanJobName(item);
  const parts = scheduleParts(item.schedule);
  const zone = machineTimeZone();
  const owner = humanOwner(item, targetLabels);
  const target = humanTarget(item.target, targetLabels);
  const ownerTarget = item.owner_kind === "agent" && item.owner_id ? `agent:${item.owner_id}` : item.target;
  const ownerIsTarget = !item.owner_kind || (item.owner_kind === "agent" && humanTarget(ownerTarget, targetLabels).label === target.label);
  const peopleRow = (token: string | null, label: string, role: string) => {
    const agent = humanTarget(token, targetLabels);
    const go = openAgent && agent.kind === "agent" && token ? () => openAgent(token) : undefined;
    return <ListRow key={role} leading={<span className="nx-agent-av"><Identicon name={agent.seed || label} /></span>} title={label} subtitle={role}
      chevron={!!go} onClick={go} ariaLabel={go ? `Open ${label}` : undefined} />;
  };
  const expression = [item.schedule ?? "Always on", zone.id].join(" · ");
  const canRun = !busy && canManage && !runUnavailable && (item.kind !== "watcher" || item.enabled === true);
  return <DetailPage width="wide" className="nxj-page" role="region" aria-label={`Inspect ${title}`} onKeyDown={event => {
    if (event.key === "Escape" && !event.defaultPrevented) { event.stopPropagation(); close(); }
  }}>
    <PageHeader before={<BackLink label="Jobs" onClick={close} />}
      title={<span ref={heading} tabIndex={-1}>{title}</span>}
      subtitle={`${projectLabel ?? (managed ? "Workspace" : "This machine")} · ${humanKind(item.kind)}`}
      actions={managed ? <>
        <Button variant="outline" disabled={busy || !canManage} onClick={edit}><Pencil size={15} aria-hidden="true" />Edit</Button>
        <Button variant="primary" disabled={!canRun} onClick={run}><Play size={15} aria-hidden="true" />Run now</Button>
      </> : adopt ? <Button variant="primary" disabled={busy} onClick={adopt}><Check size={15} aria-hidden="true" />Adopt into Nexus</Button> : undefined} />
    {notice && <Panel role="status" className="nxj-notice">{notice}</Panel>}
    <div className="nx-split">
      <div className="nx-stack">
        {identity && <IdentityCard identity={identity} busy={busy || !changeIdentity} change={() => changeIdentity?.(identity)} />}
        <Panel title="Schedule">
          <div className="nxj-clock-row"><strong className="nxj-clock">{parts.clock || "—"}</strong><JobPill job={item} /></div>
          <p className="nxj-cadence">{[parts.cadence, item.schedule === null ? "" : zone.label].filter(Boolean).join(" · ")}</p>
          <KeyValueRow label="Next run">{item.next_run ? dayStamp(item.next_run, " at ") : "—"}</KeyValueRow>
          <KeyValueRow label="Runs in">{runsIn(item)}</KeyValueRow>
          {item.attention && <KeyValueRow label="Attention"><span className="nxl-warn">{item.attention}</span></KeyValueRow>}
          <div className="nxj-people">
            {target.kind === "none" && !item.owner_kind ? peopleRow(null, "No agent", "Owner")
              : ownerIsTarget ? peopleRow(target.kind === "none" ? null : item.target, target.kind === "none" ? owner : target.label, target.kind === "none" ? "Owner" : "Owner and recipient")
              : <>{peopleRow(ownerTarget, owner, "Owner")}{target.kind !== "none" && peopleRow(item.target, target.label, "Recipient")}</>}
          </div>
        </Panel>
        {managed && <Panel title={item.kind === "reminder" ? "Message" : "Command"}>
          {item.kind === "reminder" ? <p className="nxj-message">{item.command}</p> : <pre className="nxj-output">{item.command}</pre>}
          <KeyValueRow label="Delivery">{item.delivery === "wake" ? "Wake agent" : "Quiet"}</KeyValueRow>
          <KeyValueRow label="Can edit">{["Owner and you", ...(item.allowed_actors ?? []).map(a => a === "privileged" ? "Privileged agents" : humanTarget(a, targetLabels).label)].join(", ")}</KeyValueRow>
        </Panel>}
      </div>
      <div className="nx-stack">
        {identity && <IdentityRecord identity={identity} />}
        {item.origin === "managed" && item.authority && <Panel title="Authority">
          <LoopAuthorityRows row={item} busy={busy} register={register} />
        </Panel>}
        <Panel title="Run log">
          {error ? <StatePanel tone="error" title="Could not read the log." />
            : entries === null ? <StatePanel tone="loading" title="Reading history…" />
            : entries.length === 0 ? <StatePanel title={emptyHistory(item)} />
            : <ol className="nxj-log">{entries.slice(0, 4).map((entry, index) => {
              const words = runWords(entry);
              return <li key={`${entry.at}:${index}`} data-ok={words.ok}>
                <time dateTime={entry.at} title={entry.at}>{dayStamp(entry.at)}</time>
                <p>{words.log}</p>
              </li>;
            })}</ol>}
        </Panel>
        <Panel title="Controls">
          {managed ? <div className="nxj-controls">
            <Button variant="outline" disabled={busy || !canManage || item.enabled === null} onClick={toggle}
              title={!canManage ? "Only the job owner, the operator, or an agent granted access can change this job." : undefined}>
              {item.enabled === false ? <><Play size={15} aria-hidden="true" />Resume</> : <><Pause size={15} aria-hidden="true" />Pause</>}
            </Button>
            <Button variant="outline" disabled={busy || !canManage} onClick={remove} aria-label={`Delete ${title}`}><Trash2 size={15} aria-hidden="true" />Delete</Button>
          </div> : <p className="nxj-muted">Machine jobs are read only.</p>}
          <details className="nxj-tech">
            <summary>Technical details</summary>
            <div className="nxj-mono">{expression}</div>
            <dl className="nxl-meta">
              {item.unit && <><dt>Unit</dt><dd><code>{item.unit}</code></dd></>}
              {title !== item.name && <><dt>Source name</dt><dd><code>{item.name}</code></dd></>}
              {item.schedule && item.schedule !== loopSchedule(item.schedule) && <><dt>Schedule expression</dt><dd><code>{item.schedule}</code></dd></>}
            </dl>
            <Button
              variant="outline"
              onClick={() => {
                const details = formatSupportDetails([
                  ["Job ID", item.id],
                  ["Target", item.target],
                  ["Unit", item.unit],
                ]);
                if (details) void navigator.clipboard?.writeText?.(details);
              }}
            >
              Copy details
            </Button>
          </details>
        </Panel>
      </div>
    </div>
    <RelatedLinks links={[{ label: "Run history", onClick: () => setHistory(true) },
      ...(managed && canManage && schedule && item.kind !== "watcher" ? [{ label: "Custom schedule", onClick: schedule }] : [])]} />
  </DetailPage>;
}
