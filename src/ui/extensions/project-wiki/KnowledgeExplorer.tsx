import { PageComing } from "@/ui/design/patterns/layout";
import { useEffect, useId, useState } from "react";
import { ChevronDown, ChevronRight, GitCommitHorizontal, Network } from "lucide-react";
import { Button } from "@/ui/design/primitives";
import {
  readProjectKnowledge, reviewProjectKnowledge, TicketChip,
  type KnowledgeLink, type ProjectKnowledgeArgs, type ProjectKnowledgeResult, type ProjectKnowledgeReviewArgs,
} from "@/ui/extensions/host";
import "./knowledgeExplorer.css";

type Props = { projectId: string; release?: string; feature?: string };
type Action = ProjectKnowledgeReviewArgs["action"];
type Choice = { link: KnowledgeLink; action: Action; into?: string };
const actions = { accept: "Accept", reject: "Reject", merge: "Merge", retire: "Retire" };
const outcomes = { accept: "accepted", reject: "rejected", merge: "merged", retire: "retired" };

function inScope(view: ProjectKnowledgeResult, args: ProjectKnowledgeArgs) {
  return view.project_id === args.project_id && (!args.release || view.release === args.release)
    && (!args.feature || view.feature === args.feature || view.aliases.includes(args.feature))
    && (!view.release || view.releases.includes(view.release))
    && (!view.feature || view.features.includes(view.feature))
    && view.candidates.every(link => link.source === view.feature)
    && view.links.every(link => link.origin !== "inferred" && (link.state === "verified" || link.state === "accepted"));
}

function Citation({ link }: { link: KnowledgeLink }) {
  return <>
    <p>{link.reason.split(/(\b(?:[a-f0-9]{40}|[a-f0-9]{64})\b)/g).map((part, index) =>
      index % 2 ? <code key={index} title={part}>{part.slice(0, 8)}</code> : part)}</p>
    <div className="nc-knowledge-citation">
      <TicketChip alias={link.ticket_ref} />
      <GitCommitHorizontal aria-hidden="true" size={15} />
      <code title={link.commit}>{link.commit.slice(0, 8)}</code>
    </div>
  </>;
}

function Review({ link, view, choice, choose, submit, saving }: {
  link: KnowledgeLink; view: ProjectKnowledgeResult; choice?: Choice; choose(choice?: Choice): void;
  submit(choice: Choice): void; saving: boolean;
}) {
  if (!view.editable || view.truncated || !(link.state === "accepted" || link.state === "pending")) return null;
  const matches = view.candidates.filter(item =>
    item.state === "accepted" && item.source === link.source && item.target === link.target);
  if (!choice || choice.link.id !== link.id) {
    const options: Action[] = link.state === "accepted" ? ["retire"] : ["accept", "reject"];
    if (link.state === "pending" && matches.length) options.push("merge");
    return <div className="nc-knowledge-actions">{options.map(action =>
      <Button key={action} size="sm" variant={action === "accept" ? "secondary" : "ghost"} disabled={saving}
        onClick={() => choose({ link, action, into: action === "merge" && matches.length === 1 ? matches[0].id : undefined })}>
        {actions[action]}
      </Button>)}</div>;
  }
  const effect = {
    accept: "Include this dependency when tracing affected features.",
    reject: "Keep this suggestion out of the confirmed dependencies.",
    retire: "Remove this dependency and its merged evidence from future results.",
    merge: "Add this evidence to a confirmed dependency.",
  };
  return <div className="nc-knowledge-confirm" role="group" aria-label={actions[choice.action] + " dependency"}>
    <p>{effect[choice.action]}</p>
    {choice.action === "merge" && <label>Merge into
      <select value={choice.into ?? ""} disabled={saving} onChange={e => choose({ ...choice, into: e.target.value })}>
        <option value="">Choose a confirmed link</option>
        {matches.map(other => <option key={other.id} value={other.id}>
          {other.target} · {other.ticket_ref} · {other.reason}
        </option>)}
      </select>
    </label>}
    <div className="nc-knowledge-actions">
      <Button size="sm" variant="ghost" disabled={saving} onClick={() => choose()}>Cancel</Button>
      <Button size="sm" variant="primary" disabled={saving || (choice.action === "merge" && !choice.into)}
        onClick={() => submit(choice)}>{saving ? "Saving…" : "Confirm"}</Button>
    </div>
  </div>;
}

function Results({ scope, change, reload }: {
  scope: ProjectKnowledgeArgs; change(scope: ProjectKnowledgeArgs): void; reload(): void;
}) {
  const [view, setView] = useState<ProjectKnowledgeResult>();
  const [choice, choose] = useState<Choice>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  useEffect(() => {
    let live = true;
    void readProjectKnowledge(scope).then(data => {
      if (!inScope(data, scope)) throw new Error();
      if (live) setView(data);
    }).catch(() => { if (live) setError("Dependencies are unavailable for this selection."); });
    return () => { live = false; };
  }, [scope]);

  async function submit({ link, action, into }: Choice) {
    if (!view?.feature || !view.release || !view.editable || view.truncated || saving) return;
    setSaving(true);
    const args: ProjectKnowledgeReviewArgs = {
      project_id: scope.project_id, feature: view.feature, release: view.release, action,
      candidate_id: link.id, expected_revision: view.revision, confirmed: true,
      ...(action === "merge" ? { merge_into: into } : {}),
    };
    try {
      const updated = await reviewProjectKnowledge(args);
      if (!inScope(updated, args) || updated.revision === view.revision || !updated.candidates.some(item =>
        item.id === link.id && item.state === outcomes[action] && (!into || item.merged_into === into))) throw new Error();
      setView(updated);
      setNotice("Dependency " + outcomes[action] + ".");
      choose(undefined);
      setSaving(false);
    } catch {
      setError("The review could not be confirmed. Refresh the evidence before trying again.");
    }
  }

  if (error) return <div className="nc-knowledge-actions" role="alert">{error}
    <Button size="sm" onClick={reload}>Refresh evidence</Button></div>;
  if (!view) return <PageComing label="Reading dependencies…" />;
  if (!view.release) return <p>No releases recorded for this project.</p>;
  const select = (release: string, feature?: string) => change({ project_id: scope.project_id, release, feature });
  const pending = view.candidates.filter(c => c.state === "pending");
  const reviewed = view.candidates.filter(c => c.state !== "pending");
  const dependencies = view.links.filter(c => c.kind === "feature");
  const records = view.links.filter(c => c.kind !== "feature");
  const reviewRow = (link: KnowledgeLink) => <li key={link.id}>
    <div><strong>{link.source}</strong> {link.relation} <strong>{link.target}</strong>
      {link.state !== "pending" && <small> · {link.state}</small>}</div>
    <Citation link={link}/>
    <Review {...{ link, view, choice, choose, submit, saving }}/>
  </li>;
  return <>
    <div className="nc-knowledge-fields">
      <label>Release<select aria-label="Dependency release" value={view.release} disabled={saving}
        onChange={e => select(e.target.value)}>
        {view.releases.map(r => <option key={r}>{r}</option>)}
      </select></label>
      {view.feature && <label>Feature<select aria-label="Dependency feature" value={view.feature} disabled={saving}
        onChange={e => select(view.release!, e.target.value)}>
        {view.features.map(f => <option key={f}>{f}</option>)}
      </select></label>}
    </div>
    {!!view.aliases.length && <small>Previously known as {view.aliases.join(", ")}</small>}
    {notice && <p role="status">{notice}</p>}
    {view.truncated ? <p role="status">Only part of this release is shown. Reviews are disabled.</p>
      : !view.editable && view.feature && <small>This release is read-only.</small>}
    {view.feature ? <>
      <h3>Confirmed dependencies</h3>
      {dependencies.length ? <ul>{dependencies.map(link => <li key={link.id}>
        <div><strong>{view.feature}</strong> {link.relation} <button className="nc-knowledge-target"
          type="button" disabled={saving} onClick={() => select(view.release!, link.target)}>{link.target}</button></div>
        {!!link.via.length && <small>Via {link.via.join(" → ")}</small>}
        <Citation link={link}/>
      </li>)}</ul> : <p>No confirmed dependencies for {view.feature}.</p>}
      {!!pending.length && <div className="nc-knowledge-pending">
        <h3>Possible dependencies · {pending.length}</h3>
        <small>These features share evidence. Only confirmed links affect the results.</small>
        <ul>{pending.map(reviewRow)}</ul>
      </div>}
      {!!reviewed.length && <details><summary>Previous reviews · {reviewed.length}</summary>
        <ul>{reviewed.map(reviewRow)}</ul></details>}
      {!!records.length && <details><summary>Source records · {records.length}</summary>
        <ul>{records.map(link => <li key={link.id}>
          <div><strong>{link.kind === "api" ? "API" : link.kind}</strong> · {link.relation} {link.target}</div>
          <Citation link={link}/>
        </li>)}</ul></details>}
    </> : <p>No features recorded for this release.</p>}
  </>;
}

function Browser({ projectId, release, feature }: Props) {
  const [scope, change] = useState<ProjectKnowledgeArgs>({ project_id: projectId, release, feature });
  const [attempt, retry] = useState(0);
  return <Results key={JSON.stringify([scope, attempt])} scope={scope} change={change} reload={() => retry(n => n + 1)}/>;
}

export function KnowledgeExplorer(props: Props) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const Chevron = open ? ChevronDown : ChevronRight;
  return <section className="nc-knowledge">
    <Button size="sm" variant="ghost" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
      <Network size={16} aria-hidden="true"/>Explore dependencies<Chevron size={16} aria-hidden="true"/>
    </Button>
    <div id={id} hidden={!open}>
      {open && <Browser key={JSON.stringify([props.projectId, props.release, props.feature])} {...props}/>}
    </div>
  </section>;
}
