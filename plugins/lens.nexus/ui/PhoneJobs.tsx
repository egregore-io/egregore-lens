import { useState, type ReactNode } from "react";
import { CalendarClock, Pause, Pencil, Play, Plus, Search, SlidersHorizontal, Trash2, UserPlus } from "lucide-react";
import { PhoneCut, PhoneFind, PhoneGroup, PhoneKey, PhonePicks, PhoneRow, PhoneSections, PhoneSign } from "@/ui/design/patterns/phone";
import { PhoneSheet } from "@/ui/design/primitives/PhoneSheet";
import { usePhonePreview } from "@/lib/phoneHistory";
import { PhonePage } from "@/ui/workbench/frame/PhonePage";
import { PhonePageSigns } from "@/ui/workbench/frame/PhonePageSigns";
import type { JobItemModel, JobsCategory } from "./jobsPageModel";
import { clockTime } from "./jobsPageModel";
import "./phoneJobs.css";

type Look = {
  job: JobItemModel;
  /** When it looks, what it asks, what it does then. */
  steps: readonly { kind: string; label: string; text: string }[];
  close(): void; busy: boolean;
  run?: { label: string; go(): void }; toggle?: { label: string; go(): void }; edit?(): void; remove?(): void;
  /** A job of the computer that Nexus can take over. */
  adopt?: { owners: readonly { id: string; name: string }[]; go(owner: string | null): void };
  below: ReactNode;
};

/** The jobs on the phone: one line each, what it does in a sheet. In a project they stand in the project's page. */
export function PhoneJobs({ inProject, line, kinds, kind, onKind, query, onQuery, problem, retry, reading, jobs, hidden, line2, icon, now, projects, project, onProject, create, open, looked, identities, editor }: {
  inProject: boolean; line: string;
  kinds: readonly { id: JobsCategory; label: string; count: number }[]; kind: JobsCategory; onKind(kind: JobsCategory): void;
  query: string; onQuery(next: string): void;
  problem: string | null; retry(): void; reading: boolean;
  jobs: readonly JobItemModel[]; hidden: readonly { title: string; count: number; show(): void }[];
  line2(job: JobItemModel): string; icon(job: JobItemModel): ReactNode; now: number;
  projects: readonly { id: string; label: string; count: number }[]; project: string; onProject(id: string): void;
  create?(): void; open(job: JobItemModel): void;
  looked: Look | null;
  identities: readonly { name: string; state: string; control: ReactNode }[];
  editor: { title: string; body: ReactNode; close(): void } | null;
}) {
  const [finding, setFinding] = useState(Boolean(query));
  const [choosing, setChoosing] = useState<Element | null>(null);
  const [asks, setAsks] = useState<"delete" | "adopt" | null>(null);
  const close = () => { setAsks(null); setChoosing(null); looked?.close(); editor?.close(); };
  usePhonePreview(!!looked || !!editor || choosing !== null, close);
  const signs = <>
    <PhoneSign bare label="Find a job" lit={Boolean(query)} aria-pressed={finding} onClick={() => { if (finding) onQuery(""); setFinding(!finding); }}><Search aria-hidden="true" /></PhoneSign>
    {projects.length > 1 && <PhoneSign bare label="Whose jobs" lit={project !== projects[0]!.id} aria-haspopup="dialog" onClick={(event) => setChoosing(event.currentTarget)}><SlidersHorizontal aria-hidden="true" /></PhoneSign>}
    {inProject && create && <PhoneSign bare label="New job" onClick={create}><Plus aria-hidden="true" /></PhoneSign>}
  </>;
  const list = <>
    {finding && <PhoneFind label="Find a job" value={query} onChange={onQuery} onClose={() => { onQuery(""); setFinding(false); }} />}
    {!inProject && <PhoneSections label="Kind" value={kind} choices={kinds.map(({ id, label, count }) => ({ id, label, count: count || undefined }))} onChange={onKind} />}
    {problem ? <p className="lens-phone-none" role="alert">{problem} <button type="button" className="lens-phone-all" onClick={retry}>Try again</button></p>
      : reading ? <p className="lens-phone-none" role="status">Reading the jobs…</p>
      : !jobs.length && <p className="lens-phone-none">{query ? "No job like that." : "No jobs yet."}</p>}
    <PhoneCut items={jobs} shown={12} keep={(job) => job.needsLook}>{(job) => (
      <PhoneRow key={job.id} className="phone-job" data-off={job.isOn ? undefined : ""} data-look={job.needsLook || undefined} lead={icon(job)} title={job.name}
        line={job.attention ?? line2(job)} end={job.isOn && job.nextRunAt ? clockTime(job.nextRunAt, now) : undefined} onPress={() => open(job)} />)}</PhoneCut>
    {hidden.map(({ title, count, show }) => <button key={title} type="button" className="lens-phone-all" onClick={show}>{title}: show all {count}</button>)}
    {identities.length > 0 && <>
      <PhoneGroup title="Scripts with a name of their own" count={identities.length} />
      {identities.map(({ name, state, control }) => <PhoneRow key={name} className="phone-job" title={name} line={state} end={control} />)}
    </>}
  </>;
  const said = looked?.steps.map(({ label, text }) => <div key={label} className="phone-job-fact"><dt>{label}</dt><dd>{text.charAt(0).toUpperCase() + text.slice(1)}</dd></div>);
  const then = (run: () => void) => () => { setAsks(null); run(); };
  return <>
    {inProject ? <><PhonePageSigns>{signs}</PhonePageSigns>{list}</>
      : <PhonePage title="Jobs" line={line} art="watcher" signs={signs}
        main={create && <PhoneKey large label="New job" onClick={create}><Plus aria-hidden="true" /></PhoneKey>}>{list}</PhonePage>}
    {choosing && <PhoneSheet label="Whose jobs?" from={choosing} onClose={() => setChoosing(null)}>
      <PhonePicks label="Whose jobs?" value={project} choices={projects.map(({ id, label, count }) => ({ id, label, line: `${count} ${count === 1 ? "job" : "jobs"}` }))}
        onChange={(id) => { setChoosing(null); onProject(id); }} />
    </PhoneSheet>}
    {looked && <PhoneSheet label={looked.job.name} subtitle={looked.job.isOn ? kinds.find(({ id }) => id === looked.job.category)?.label : "Paused"} mark={<span className="phone-job-mark">{icon(looked.job)}</span>} onClose={close}
      foot={looked.run && <button type="button" className="lens-phone-sheet-primary" disabled={looked.busy} onClick={looked.run.go}>{looked.run.label}</button>}>
      {looked.job.attention && <p className="phone-job-attention" role="status">{looked.job.attention}</p>}
      <dl className="lens-phone-facts">
        {said?.length ? said : <div className="phone-job-fact"><dt>When</dt><dd>{looked.job.whenLabel}</dd></div>}
        {looked.job.lastRunAt && <div className="phone-job-fact"><dt>Last time</dt><dd>{looked.job.lastRunLabel}</dd></div>}
      </dl>
      {looked.toggle && <button type="button" className="lens-phone-sheet-action" disabled={looked.busy} onClick={looked.toggle.go}>{looked.job.enabled === false ? <Play aria-hidden="true" size={20} /> : <Pause aria-hidden="true" size={20} />} {looked.toggle.label}</button>}
      {looked.edit && <button type="button" className="lens-phone-sheet-action" onClick={looked.edit}><Pencil aria-hidden="true" size={20} /> Edit</button>}
      {looked.adopt && <button type="button" className="lens-phone-sheet-action" disabled={looked.busy} aria-expanded={asks === "adopt"}
        onClick={() => looked.adopt!.owners.length ? setAsks("adopt") : looked.adopt!.go(null)}><UserPlus aria-hidden="true" size={20} /> Let Nexus run it</button>}
      {asks === "adopt" && looked.adopt && <PhonePicks label="Whose job is it then?" value={undefined} choices={[{ id: "", label: "Mine" }, ...looked.adopt.owners.map(({ id, name }) => ({ id, label: name }))]}
        onChange={(id) => then(() => looked.adopt!.go(id || null))()} />}
      {looked.remove && <button type="button" className="lens-phone-sheet-action" disabled={looked.busy} onClick={() => asks === "delete" ? then(looked.remove!)() : setAsks("delete")}>
        <Trash2 aria-hidden="true" size={20} /> {asks === "delete" ? "Delete it now? It stops at once." : "Delete"}</button>}
      <div className="phone-job-below">{looked.below}</div>
    </PhoneSheet>}
    {editor && <PhoneSheet label={editor.title} mark={<CalendarClock aria-hidden="true" size={20} />} onClose={editor.close}><div className="phone-job-editor">{editor.body}</div></PhoneSheet>}
  </>;
}
