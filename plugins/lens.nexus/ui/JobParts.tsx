// Pieces shared by the v5 Jobs pages: status pills, the job table, the
// kind/search/agent filters, the back link and schedule wording. Built on the
// Nexus page kit; nothing here talks to the backend.
import type { ReactNode } from "react";
import { ArrowLeft, ArrowUpRight, ChevronRight, Globe, HardDrive, History, ShieldCheck, TriangleAlert } from "lucide-react";
import { Button, Select } from "@/ui/design/primitives/controls";
import { ListRow, Panel, SearchField, StatusPill, type StatusPillTone } from "./components/kit";
import { Target } from "./LoopInspector";
import { LoopKindStrip } from "./LoopKindStrip";
import { canonicalTargetKey, humanJobName, humanKind, humanTarget, loopSchedule, type LoopCandidate, type LoopKind, type LoopRow } from "./loopsApi";
import { collections } from "./projectJobModel";
import { IdentityControl, IdentityLine } from "./ScriptIdentity";
import { identityNeedsAttention, type SystemIdentity } from "./systemIdentities";
import "./jobs.css";

export type Job = LoopRow | LoopCandidate;

/** The one status pill a job shows in every list and on its page. */
export function jobStatus(job: Job): { label: string; tone: StatusPillTone } {
  if (job.attention) return { label: job.attention, tone: "warning" };
  if (job.enabled === null) return { label: "Unknown", tone: "default" };
  if (!job.enabled) return { label: job.origin === "managed" ? "Paused" : "Off", tone: "warning" };
  return { label: job.kind === "watcher" ? "Running" : "On", tone: "good" };
}

export function JobPill({ job }: { job: Job }) {
  const { label, tone } = jobStatus(job);
  return <StatusPill tone={tone}>{label}</StatusPill>;
}

/** Short cadence for list rows: "Every 15 min", "Daily at 09:00". */
export function jobCadence(job: Job): string {
  return loopSchedule(job.schedule).replace(/^Every (\d+) minutes$/, "Every $1 min").replace(/^Fridays at/, "Fri at");
}

/** This machine's time zone, which every schedule runs in: "Manila time". */
export function machineTimeZone(): { id: string; label: string } {
  const id = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const city = id.split("/").pop()!.replace(/_/g, " ");
  return { id, label: id === "UTC" ? "UTC" : `${city} time` };
}

/** "Asia/Manila" shown the way the schedule picker lists it. */
export function zoneOption(id: string): string {
  return id.split("/").join(" / ").replace(/_/g, " ");
}

/** Big clock and cadence of a schedule: "09:00" and "Every day". */
export function scheduleParts(schedule: string | null | undefined): { clock: string; cadence: string } {
  const label = loopSchedule(schedule);
  const timed = /^(.*?) at (\d{1,2}:\d{2})(?: (AM|PM))?$/i.exec(label);
  if (!timed) return { clock: label, cadence: "" };
  let [hour, minute] = timed[2]!.split(":").map(Number) as [number, number];
  const suffix = timed[3]?.toUpperCase();
  if (suffix) hour = (hour % 12) + (suffix === "PM" ? 12 : 0);
  const clock = `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
  const lead = timed[1]!;
  const cadence = /^daily$/i.test(lead) ? "Every day" : /^weekdays$/i.test(lead) ? "Every weekday" : /^(\w+)days$/i.test(lead) ? `Every ${lead.replace(/s$/, "")}` : lead;
  return { clock, cadence };
}

const DAY = 86_400_000;
/** "Today · 09:00", "Yesterday · 09:00", "Monday · 09:00", "12 Dec · 09:00". */
export function dayStamp(stamp: string | null, joiner = " · "): string {
  if (!stamp) return "—";
  const date = new Date(stamp);
  if (Number.isNaN(date.getTime())) return stamp;
  const time = date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", hour12: false });
  const start = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((start(date) - start(new Date())) / DAY);
  const day = days === 0 ? "Today" : days === 1 ? "Tomorrow" : days === -1 ? "Yesterday"
    : Math.abs(days) < 7 ? date.toLocaleDateString(undefined, { weekday: "long" })
    : date.toLocaleDateString(undefined, { day: "numeric", month: "short" });
  return `${day}${joiner}${time}`;
}

/** The roster member a job target names: by agent id first, then by name. */
export function jobTargetMember<M extends { name: string; agentId?: string | null }>(members: readonly M[], target: string): M | undefined {
  const raw = target.replace(/^agent:/, "");
  return members.find(member => member.agentId === raw) ?? members.find(member => member.name === raw);
}

/** The back link above a sub-page title ("Jobs", "Job details"). */
export function BackLink({ label, onClick }: { label: string; onClick(): void }) {
  return <Button variant="outline" onClick={onClick}><ArrowLeft size={15} aria-hidden="true" />{label}</Button>;
}

/** Links under a page to its related pages ("Run history", "Custom schedule"). */
export function RelatedLinks({ links }: { links: readonly { label: string; onClick(): void }[] }) {
  if (!links.length) return null;
  return <nav className="nxj-related" aria-label="Related">
    {links.map(link => <button key={link.label} type="button" onClick={link.onClick}>{link.label}<ArrowUpRight size={13} aria-hidden="true" /></button>)}
  </nav>;
}

export type JobFilters = { kind: LoopKind | null; query: string; agent: string; attention?: boolean };
export const noFilters: JobFilters = { kind: null, query: "", agent: "", attention: false };

/** Script identities keyed by the job they belong to (T-1661). */
export type JobIdentities = ReadonlyMap<string, SystemIdentity>;

/** A job needs attention when its run does, or its script identity was revoked or changed. */
export function jobNeedsAttention(job: Job, identities?: JobIdentities): boolean {
  return !!job.attention || identityNeedsAttention(identities?.get(job.id));
}

/** What search matches: the job's names, type, target, schedule, status and script identity.
 *  Not its run times, so "pm" finds pm-notice and not every job that last ran after noon. */
export function jobSearchText(job: Job, labels?: ReadonlyMap<string, string>, identity?: SystemIdentity): string {
  return [humanJobName(job), job.name, job.id, job.unit, collections[job.kind], humanKind(job.kind), humanTarget(job.target, labels).label,
    job.target, job.schedule, loopSchedule(job.schedule), jobCadence(job), jobStatus(job).label, job.result, job.attention, job.origin,
    job.origin === "managed" ? job.delivery : "read only", identity?.name].filter(Boolean).join(" ").toLowerCase();
}

export function filtersActive(filters: JobFilters): boolean {
  return !!filters.kind || !!filters.agent || !!filters.attention || !!filters.query.trim();
}

export function filterJobs(jobs: readonly Job[], filters: JobFilters, labels?: ReadonlyMap<string, string>, identities?: JobIdentities): Job[] {
  const terms = filters.query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  return jobs.filter(job => (!filters.kind || job.kind === filters.kind)
    && (!filters.agent || canonicalTargetKey(job.target, labels) === filters.agent)
    && (!filters.attention || jobNeedsAttention(job, identities))
    && terms.every(term => jobSearchText(job, labels, identities?.get(job.id)).includes(term)));
}

/** Kind strip, search and agent select over one list of jobs. */
export function JobFilterBar({ jobs, filters, change, labels, attentionCount = 0 }: {
  jobs: readonly Job[]; filters: JobFilters; change(next: JobFilters): void; labels?: ReadonlyMap<string, string>;
  /** Jobs that need attention; the Needs attention filter shows while any do or it is on. */
  attentionCount?: number;
}) {
  const agents = new Map<string, string>();
  for (const job of jobs) {
    const key = canonicalTargetKey(job.target, labels);
    if (key && !agents.has(key)) agents.set(key, humanTarget(job.target, labels).label);
  }
  if (filters.agent && !agents.has(filters.agent)) agents.set(filters.agent, filters.agent.replace(/^\w+:/, ""));
  return <>
    <LoopKindStrip jobs={jobs} selected={filters.kind} choose={kind => change({ ...filters, kind })} />
    <div className="nx-split nxj-filters">
      <SearchField label="Search jobs" placeholder="Search jobs" value={filters.query} onChange={query => change({ ...filters, query })} />
      <Select aria-label="Target agent" value={filters.agent} onChange={event => change({ ...filters, agent: event.currentTarget.value })}>
        <option value="">All agents</option>
        {[...agents].map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </Select>
      {(attentionCount > 0 || filters.attention) && <Button variant="outline" aria-pressed={!!filters.attention} data-on={!!filters.attention}
        className="nxj-attention" onClick={() => change({ ...filters, attention: !filters.attention })}>
        <TriangleAlert size={14} aria-hidden="true" />Needs attention<small>{attentionCount}</small>
      </Button>}
    </div>
  </>;
}

/** The bordered job list: name and type, target, schedule, status, chevron. */
export function JobTable({ jobs, labels, open, empty, label, identities, controls, selected }: {
  jobs: readonly Job[]; labels?: ReadonlyMap<string, string>; open(job: Job): void; empty: ReactNode; label: string; identities?: JobIdentities;
  /** Row switch and actions beside each row (scripts-v6). */
  controls?(job: Job): ReactNode;
  /** The job open in the inspector beside the list. */
  selected?: string;
}) {
  return <div className="nxj-table" role="list" aria-label={label}>
    {jobs.length ? jobs.map(job => {
      const name = humanJobName(job);
      const identity = identities?.get(job.id);
      return <div key={job.id} role="listitem" className="nxj-item" data-selected={selected === job.id}><button type="button" className="nxj-row" data-kind={job.kind} aria-label={`Inspect ${name}`} onClick={() => open(job)}>
        <span className="nxj-name"><b>{name}</b><small>{[humanKind(job.kind), identity?.name, identity ? "System" : ""].filter(Boolean).join(" · ")}</small></span>
        <span className="nxj-target"><Target name={job.target} labels={labels} /></span>
        <span className="nxj-when">{jobCadence(job)}</span>
        <span className="nxj-status">{identity?.state === "revoked" ? <StatusPill tone="danger">Revoked</StatusPill> : <JobPill job={job} />}</span>
        {!controls && <ChevronRight className="nxj-chevron" size={14} aria-hidden="true" />}
      </button>{controls && <div className="nxj-row-controls">{controls(job)}</div>}</div>;
    }) : <div className="nxj-none">{empty}</div>}
  </div>;
}

/** "Found on this machine" and "Global" side by side under the All jobs list. */
export function MachinePanels({ found, global, busy, open, adopt, identities, unattached = [], changeIdentity, selected, controls }: {
  found: readonly LoopCandidate[]; global: readonly Job[]; busy: boolean;
  open(job: Job, log?: boolean): void; adopt(job: LoopCandidate): void;
  identities?: JobIdentities;
  /** Script identities with no job on this machine: still listed so they can be revoked. */
  unattached?: readonly SystemIdentity[];
  changeIdentity?(identity: SystemIdentity): void;
  selected?: string;
  /** Switch and ⋯ menu for the Global panel's managed jobs. */
  controls?(job: Job): ReactNode;
}) {
  if (!found.length && !global.length && !unattached.length) return null;
  return <div className="nx-grid2 nxj-machine">
    {(found.length > 0 || unattached.length > 0) && <Panel title="Found on this machine">
      {found.map(job => {
        const name = humanJobName(job);
        const identity = identities?.get(job.id);
        return <ListRow key={job.id} className="nxj-found" data-selected={selected === job.id} leading={<HardDrive size={17} aria-hidden="true" />}
          title={<button type="button" className="nx-list-title-btn" aria-label={`Inspect ${name}`} onClick={() => open(job)}>{name}</button>}
          subtitle={<>{[jobCadence(job), "Read only", job.attention].filter(Boolean).join(" · ")}{identity && <IdentityLine identity={identity} jobName={job.name} />}</>}
          trailing={<span className="nxj-found-acts">
            <Button variant="ghost" aria-label={`Open log for ${name}`} onClick={() => open(job, true)}><History size={14} aria-hidden="true" />Open log</Button>
            <Button variant="outline" disabled={busy} aria-label={`Adopt ${name}`} onClick={() => adopt(job)}>Adopt</Button>
            {identity && changeIdentity && <IdentityControl identity={identity} busy={busy} change={() => changeIdentity(identity)} />}
          </span>} />;
      })}
      {unattached.map(identity => <ListRow key={`identity:${identity.name}`} className="nxj-found" leading={<ShieldCheck size={17} aria-hidden="true" />}
        title={identity.name}
        subtitle={<>No job found for this script<IdentityLine identity={identity} /></>}
        trailing={changeIdentity ? <span className="nxj-found-acts"><IdentityControl identity={identity} busy={busy} change={() => changeIdentity(identity)} /></span> : undefined} />)}
    </Panel>}
    {global.length > 0 && <Panel title="Global">
      {global.map(job => controls
        ? <ListRow key={job.id} className="nxj-found" data-selected={selected === job.id} leading={<Globe size={17} aria-hidden="true" />}
          title={<button type="button" className="nx-list-title-btn" aria-label={`Inspect ${humanJobName(job)}`} onClick={() => open(job)}>{humanJobName(job)}</button>}
          subtitle={`${jobCadence(job)} · Machine-wide`} trailing={<span className="nxj-found-acts"><JobPill job={job} />{controls(job)}</span>} />
        : <ListRow key={job.id} leading={<Globe size={17} aria-hidden="true" />} title={humanJobName(job)}
          subtitle={`${jobCadence(job)} · Machine-wide`} trailing={<JobPill job={job} />} onClick={() => open(job)}
          ariaLabel={`Inspect ${humanJobName(job)}`} />)}
    </Panel>}
  </div>;
}
