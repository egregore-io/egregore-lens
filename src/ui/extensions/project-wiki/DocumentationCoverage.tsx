import { PageComing } from "@/ui/design/patterns/layout";
import { KnowledgeExplorer } from "./KnowledgeExplorer";
import { Evidence } from "./CoverageEvidence";
import { useEffect, useState } from "react";
import { BookOpen, ChevronRight, GitCommitHorizontal } from "lucide-react";
import { Button } from "@/ui/design/primitives";
import {
  readProjectPageCoverage, TicketChip, type CoverageAudience,
  type CoverageRow, type CoverageScope, type CoverageState, type GuideRecord, type ProjectCoverage,
} from "@/ui/extensions/host";
import { PinnedGuide } from "./PinnedGuide";
import "./DocumentationCoverage.css";
import "./components.css";
import "./page.css";
import "./reader.css";

const labels = {
  merged: "Merged", covered: "Covered", outstanding: "Outstanding", exempt: "Exempt", unassessed: "Unassessed",
  user: "User", developer: "Developer", internal: "Internal", verified: "Verified", missing_evidence: "Missing evidence",
  pending_generation: "Pending generation", failed_verification: "Failed verification", pending_review: "Pending review",
};
const states = ["merged", "covered", "outstanding", "exempt", "unassessed"] as const;
type Filters = { release?: string; feature?: string; audience?: CoverageAudience; state?: CoverageState; offset: number };
type Selection = { guide: GuideRecord; row: CoverageRow };

function Filter({ title, choices, value = "", change }: {
  title: string; choices: string[]; value?: string; change(value: string | undefined): void;
}) {
  return <label>{title}
    <select value={value} onChange={e => change(e.target.value || undefined)}>
      <option value="">All</option>
      {[...new Set(value ? [value, ...choices] : choices)].map(v => <option key={v} value={v}>
        {title === "Audience" ? labels[v as CoverageAudience] : v}
      </option>)}
    </select>
  </label>;
}

function Assessment({ row, scope, open }: { row: CoverageRow; scope: CoverageScope; open(selection: Selection): void }) {
  return <article>
    <div className="nc-claim">
      {scope.ticket_id ? <b>{row.ticket_ref}</b> : <TicketChip alias={row.ticket_ref} />}
      <strong>{row.title}</strong><span data-state={row.state}>{labels[row.state]}</span>
    </div>
    <small>{row.feature} · {row.release}</small>
    {row.reason && <p>{row.reason}</p>}
    {row.guides.map((guide, i) => {
      const canRead = !!(guide.commit && guide.sha256);
      return <button type="button" className="nc-guide" key={i} disabled={!canRead} onClick={() => open({ guide, row })}>
        <BookOpen size={17} aria-hidden="true" />
        <span>{guide.slug.replaceAll("-", " ")}<small>{labels[guide.audience]} · {labels[guide.state]}
          {canRead && <> · {guide.changed ? "Updated" : "Unchanged"} · {guide.commit?.slice(0, 8)}</>}</small></span>
        {canRead && <ChevronRight size={17} aria-hidden="true" />}
      </button>;
    })}
    <details><summary>Source evidence</summary>
      <p><GitCommitHorizontal size={16} aria-hidden="true"/> {row.repository_id} · <code>{row.commit}</code></p>
      <Evidence items={row.evidence}/>
    </details>
  </article>;
}

const limit = 10;
export default function DocumentationCoverage({ scope }: { scope: CoverageScope }) {
  const [filters, setFilters] = useState<Filters>({ offset: 0 });
  const [result, setResult] = useState<ProjectCoverage>();
  const [error, setError] = useState(false);
  const [selection, select] = useState<Selection>();
  const [attempt, reload] = useState(0);
  const overview = !scope.ticket_id && !scope.slug;
  useEffect(() => {
    let live = true;
    setError(false);
    setResult(undefined);
    void readProjectPageCoverage({ ...scope, ...filters, limit }).then(data => {
      if (!live) return;
      if (data.project_id !== scope.project_id || data.rows.some(row =>
          (scope.ticket_id && row.ticket_id !== scope.ticket_id) ||
          (filters.release && row.release !== filters.release) ||
          (scope.slug && !row.guides.some(g => g.kind === scope.kind && g.slug === scope.slug &&
            (!scope.commit || g.commit === scope.commit) && (!scope.sha256 || g.sha256 === scope.sha256))))) {
        throw new Error("Mismatched coverage scope");
      }
      setResult(data);
    }).catch(() => { if (live) setError(true); });
    return () => { live = false; };
  }, [scope, filters, attempt]);

  if (selection) return <PinnedGuide {...selection} projectId={scope.project_id} back={() => select(undefined)} />;
  if (error) return <div className="nc-coverage" role="alert">Documentation records are unavailable.
    <Button size="sm" onClick={() => reload(n => n + 1)}>Retry</Button></div>;
  if (!result) return <PageComing className="nc-coverage" label="Reading documentation records…" />;
  const { counts, rows, has_more } = result;
  const applicable = counts.covered + counts.outstanding;
  const release = filters.release ?? result.release ?? undefined;
  const update = (patch: Partial<Filters>) => setFilters({ ...filters, release, offset: 0, ...patch });
  return <div className="nc-coverage">
    {scope.commit && <small>{scope.slug} · {scope.commit.slice(0, 8)}</small>}
    {overview && result.releases.length > 0 && <>
      <div className="nc-filters">
        <label>Release<select value={release} onChange={e => setFilters({ release: e.target.value, offset: 0 })}>
          {result.releases.map(r => <option key={r}>{r}</option>)}
        </select></label>
        <Filter title="Feature" choices={result.features} value={filters.feature} change={feature => update({ feature, state: undefined })} />
        <Filter title="Audience" choices={result.audiences} value={filters.audience}
          change={audience => update({ audience: audience as CoverageAudience | undefined, state: undefined })} />
      </div>
      <h2>{applicable ? counts.covered + " of " + applicable + " covered" : "No applicable changes"}</h2>
      <small>{counts.unassessed > 0 ? "Incomplete assessments · " : ""}Recorded changes per feature, excluding exemptions from coverage</small>
      <div className="nc-counts">{states.map(s => <button key={s} type="button" aria-pressed={(filters.state ?? "merged") === s}
        onClick={() => update({ state: s === "merged" ? undefined : s })}>{labels[s]} · {counts[s]}</button>)}</div>
      <KnowledgeExplorer key={JSON.stringify([scope.project_id, release, filters.feature])}
        projectId={scope.project_id} release={release} feature={filters.feature} />
    </>}
    {!rows.length && <p>{overview && !result.releases.length
      ? "No documentation assessments have been recorded for this project."
      : scope.ticket_id ? "No guides recorded for this ticket." : scope.slug ? "No contributions recorded for this revision." : "No matching changes."}</p>}
    {rows.map(row => <Assessment key={JSON.stringify([row.release, row.feature, row.ticket_id])} row={row} scope={scope} open={select}/>)}
    {(filters.offset > 0 || has_more) && <div className="nc-counts">
      <Button size="sm" disabled={!filters.offset} onClick={() => update({ offset: Math.max(0, filters.offset - limit) })}>Previous</Button>
      <Button size="sm" disabled={!has_more} onClick={() => update({ offset: filters.offset + limit })}>Next</Button>
    </div>}
  </div>;
}
