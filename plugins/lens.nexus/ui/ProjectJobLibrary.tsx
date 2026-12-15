import { useState } from "react";
import { ArrowUpRight, Check, ChevronDown, ChevronRight, HardDrive, Plus, Search, X } from "lucide-react";
import { Target } from "./LoopInspector";
import type { LoopKind } from "./loopsApi";
import { collections, collectionSummary, columns, compareJobs, projectJob, type Job, type JobView, type SortKey } from "./projectJobModel";
import "./projectJobLibrary.css";

const kinds = Object.keys(collections) as LoopKind[];
const keys = Object.keys(columns) as SortKey[];

type LibraryProps = {
  jobs: Job[] | null;
  selected?: string;
  targetLabels?: ReadonlyMap<string, string>;
  create(): void;
  openAll(): void;
  inspect(id: string): void;
};

function LibraryRow({ row, targetLabels, inspect, selected }: { row: JobView; targetLabels?: ReadonlyMap<string, string>; inspect(id: string): void; selected: boolean }) {
  const { job, name, schedule, short, last, status, type } = row;
  const label = <span className="jl-type">{type.slice(0, -1)}</span>;
  const result = <span className="jl-status" data-ok={status === "Succeeded" || status === "Listening" || status === "Running"}
    data-warning={!!job.attention || status === "Failed" || status === "Timed out" || status === "Ran out of memory" || status === "Paused after repeated failures"}>{status}</span>;
  return <tr data-family={job.kind} data-selected={selected} onClick={event => {
    if (!(event.target as HTMLElement).closest("button")) event.currentTarget.querySelector("button")?.click();
  }}>
    <td>
      <button type="button" className="jl-open" aria-label={"Inspect " + name} title={name} onClick={event => { event.currentTarget.focus(); inspect(job.id); }}>
        <b>{name}</b>
        {label}
        {job.attention && <span className="nxl-warn">{job.attention}</span>}
      </button>
    </td>
    <td className="jl-col-type">{label}</td>
    <td className="jl-col-schedule" title={job.schedule ?? undefined}>
      {short === schedule ? schedule : <><span className="jl-long">{schedule}</span><span className="jl-short">{short}</span></>}
    </td>
    <td className="jl-col-target"><Target project name={job.target} labels={targetLabels} /></td>
    <td className="jl-col-last" title={job.last_run ?? undefined}>{last}<span className="jl-compact">{result}</span></td>
    <td className="jl-col-status">{result}</td>
    <td className="jl-arrow"><ChevronRight aria-hidden="true" size={16} /></td>
  </tr>;
}

export function ProjectJobLibrary({ jobs, targetLabels, openAll, create, inspect, selected }: LibraryProps) {
  const [kind, setKind] = useState<LoopKind | null>(null);
  const [target, setTarget] = useState<string | undefined>();
  const [query, setQuery] = useState("");
  const [attention, setAttention] = useState(false);
  const [sort, setSort] = useState<{ key: SortKey; descending: boolean } | null>(null);
  const rows = (jobs ?? []).map(job => projectJob(job, targetLabels)).sort((a, b) => kinds.indexOf(a.job.kind) - kinds.indexOf(b.job.kind));
  const targets = [...new Set(rows.map(row => row.target))];
  if (target !== undefined && !targets.includes(target)) targets.push(target);
  const terms = query.trim().toLowerCase().split(/\s+/);
  const filtered = !!kind || target !== undefined || !!query || attention;
  const warnings = rows.filter(row => row.job.attention).length;
  const shown = rows.filter(row => (!kind || row.job.kind === kind) && (target === undefined || target === row.target)
    && (!attention || row.job.attention) && terms.every(term => row.search.includes(term)));
  if (sort) shown.sort((a, b) => compareJobs(a, b, sort.key, sort.descending));
  const reset = () => { setQuery(""); setKind(null); setTarget(undefined); setAttention(false); };
  const machine = rows.filter(row => row.job.origin !== "managed").length;

  return <div className="nxl-library">
    <header className="jl-cover">
      <div><h1>Job library</h1>
        {jobs && <p>{rows.length} {rows.length === 1 ? "job" : "jobs"} {machine === rows.length && machine ? "on this machine" : "in this project"} · {kinds.length} collections</p>}
      </div>
      <div className="jl-actions">
        <button type="button" onClick={openAll}>All jobs <ArrowUpRight size={16} /></button>
        <button type="button" onClick={create}><Plus size={16} /> New job</button>
      </div>
    </header>
    {jobs && <>
      <div className="jl-mast" role="group" aria-label="Filter by job type">
        {kinds.map(key => {
          const group = rows.filter(row => row.job.kind === key);
          const summary = collectionSummary(group);
          return <button type="button" key={key} className="jl-lane" data-family={key} aria-pressed={kind === key}
            onClick={() => setKind(kind === key ? null : key)}>
            <span className="jl-caption"><strong>{collections[key]}</strong><span>{group.length}</span></span>
            <span className="jl-summary" title={summary}>{summary}</span>
            {kind === key && <span className="jl-check"><Check size={16} /></span>}
          </button>;
        })}
      </div>
      <div className="jl-tools">
        <div className="jl-scope">
          <h2>{kind ? collections[kind] : "Project jobs"}</h2>
          <span aria-live="polite" aria-atomic="true">{shown.length}</span>
          {filtered && shown.length > 0 && <button type="button" onClick={reset}>Clear <X size={14} /></button>}
        </div>
        {(warnings > 0 || attention) && <button type="button" className="jl-attention" aria-pressed={attention}
          onClick={() => setAttention(!attention)}>Needs attention {warnings}</button>}
        <label className="jl-search"><Search size={16} />
          <input type="search" aria-label="Search jobs" placeholder="Search jobs" value={query} onChange={e => setQuery(e.target.value)} />
        </label>
        <label className="jl-target">
          <select aria-label="Filter by target" value={target === undefined ? "" : targets.indexOf(target)}
            onChange={e => setTarget(e.target.value ? targets[Number(e.target.value)] : undefined)}>
            <option value="">All targets</option>
            {targets.map((value, index) => <option key={index} value={index}>{value}</option>)}
          </select>
          <ChevronDown size={15} />
        </label>
      </div>
      <div className="jl-table">
        {shown.length > 0 ? <table aria-label="Project jobs">
          <thead><tr>
            {keys.map(key => <th key={key} scope="col" className={"jl-col-" + key}
              aria-sort={sort?.key === key ? sort.descending ? "descending" : "ascending" : "none"}>
              <button type="button" onClick={() => setSort({ key, descending: sort?.key === key && !sort.descending })}>
                {columns[key]}<ChevronDown size={14} />
              </button>
            </th>)}
            <th className="jl-arrow" aria-label="Details" />
          </tr></thead>
          <tbody>{shown.map(row => <LibraryRow key={row.job.id} row={row} targetLabels={targetLabels} selected={selected === row.job.id} inspect={inspect} />)}</tbody>
        </table> : <div className="nxl-empty">
          {filtered ? <><p>No jobs match these filters.</p><button type="button" onClick={reset}>Clear filters</button></>
            : <><strong>No jobs for this project.</strong><p>Use New job to schedule a reminder, run a script or start a watcher.</p></>}
        </div>}
      </div>
      {machine > 0 && <footer><HardDrive size={15} />Machine jobs are read only.</footer>}
    </>}
  </div>;
}
