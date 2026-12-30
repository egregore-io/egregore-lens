import { useState, type ReactNode } from "react";
import { AlarmClock, ArrowUpRight, Bell, CalendarClock, ChevronRight, Clock3, Pause, Play, Radio, Terminal } from "lucide-react";
import { Button } from "@lens/plugin";
import { JobFilterBar, JobPill, jobCadence, type Job, type JobFilters } from "./JobParts";
import { KindNetwork } from "./LoopKindStrip";
import { Target } from "./LoopInspector";
import { humanJobName, humanKind, humanResult, humanTarget, loopTime, type LoopRow } from "./loopsApi";
import "./projectJobSplit.css";

const kindIcons = { reminder: Bell, watcher: Radio, script: Terminal };

type SplitProps = {
  jobs: Job[];
  shown: Job[];
  labels?: ReadonlyMap<string, string>;
  filters: JobFilters;
  change(filters: JobFilters): void;
  inspect(id: string): void;
  toggle(job: LoopRow): void;
  busy: boolean;
  empty: ReactNode;
};

export function ProjectJobSplit({ jobs, shown, labels, filters, change, inspect, toggle, busy, empty }: SplitProps) {
  const [selectedId, select] = useState<string>();
  const selected = shown.find(job => job.id === selectedId) ?? shown[0];
  const next = shown.filter(job => job.enabled && job.next_run && Number.isFinite(Date.parse(job.next_run)))
    .sort((a, b) => Date.parse(a.next_run!) - Date.parse(b.next_run!)).slice(0, 3);
  function row(job: Job, upcoming = false) {
    const Icon = upcoming ? AlarmClock : kindIcons[job.kind];
    return <button key={job.id} type="button" className="nxjf-row" aria-pressed={job.id === selected?.id}
      onClick={() => select(job.id)}>
      <Icon size={16} aria-hidden="true" />
      <span>{humanJobName(job)}<small>{[humanKind(job.kind), humanTarget(job.target, labels).label].filter(Boolean).join(" · ")}</small></span>
      {upcoming ? <small>{loopTime(job.next_run)}</small> : job.enabled && !job.attention ? <small>{jobCadence(job)}</small> : <JobPill job={job} />}
      <ChevronRight size={14} aria-hidden="true" />
    </button>;
  }
  return <div className="nxjf">
    <div className="nxjf-filters">
      <Button variant="ghost" aria-pressed={!filters.kind} onClick={() => change({ ...filters, kind: null })}>All</Button>
      <JobFilterBar jobs={jobs} filters={filters} change={change} labels={labels} />
    </div>
    {!selected ? empty : <div className="nxjf-split">
      <div className="nxjf-stack">
        <section>
          <h2><CalendarClock size={17} aria-hidden="true" />Project jobs<small>{shown.length} {shown.length === 1 ? "job" : "jobs"}</small></h2>
          {shown.map(job => row(job))}
        </section>
        <section>
          <h2><Clock3 size={17} aria-hidden="true" />Next runs</h2>
          {next.length ? next.map(job => row(job, true)) : <small>No scheduled runs for this selection</small>}
        </section>
      </div>
      <aside className="nxjf-chosen" data-kind={selected.kind} aria-label="Selected job">
        <div className="nxjf-art" aria-hidden="true"><KindNetwork kind={selected.kind} /></div>
        <JobPill job={selected} />
        <h2>{humanJobName(selected)}</h2>
        <div>Schedule <span>{jobCadence(selected)}</span></div>
        <div>Last run <span>{selected.last_run ? loopTime(selected.last_run) : humanResult(selected.result)}</span></div>
        {selected.target && <div>Target agent <Target name={selected.target} labels={labels} /></div>}
        <footer>
          {selected.origin === "managed" && <Button variant="primary" disabled={busy || selected.can_manage === false || selected.enabled === null}
            onClick={() => toggle(selected)}>
            {selected.enabled ? <Pause size={15} /> : <Play size={15} />}{selected.enabled ? "Pause" : "Resume"}
          </Button>}
          <Button variant="ghost" onClick={() => inspect(selected.id)}>Details <ArrowUpRight size={15} /></Button>
        </footer>
      </aside>
    </div>}
  </div>;
}
