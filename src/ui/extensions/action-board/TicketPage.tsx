import { useEffect, useState, type ReactNode } from "react";
import { DecisionChip, FileChip, TicketChip } from "@/ui/extensions/host";
import { PRIORITY_LABEL, assigneeLabel, taskType, type ActionItem } from "./actionBoardModel";
import { TicketActivity } from "./TicketActivity";
import { TicketReview } from "./TicketReview";
import { TicketBuilds, useTicketBuilds } from "./TicketBuilds";
import { useBoardLinks } from "./ticketHistory";
import "./ticketPage.css";

type Props = {
  item: ActionItem;
  project?: string | null;
  track?: string;
  manager?: string;
  editing: boolean;
  threadRequest?: string;
  story: ReactNode;
  subtasks: ReactNode;
  comments: ReactNode;
  related: ReactNode;
  extensions?: ReactNode;
};

function StoryParts({item}: {item: ActionItem}) {
  const data = item.metadata;
  const extras = [
    ["Out of scope", data.out_of_scope],
    ["Tests", data.tests],
    ["Bug report", data.bug_report],
    ["Steps to reproduce", data.steps_to_reproduce],
    ["Expected", data.expected],
    ["Actual", data.actual],
  ];
  return <>
    {extras.map(([label, text]) => typeof text === "string" && text.trim()
      ? <div key={String(label)}><h4>{label}</h4><div style={{whiteSpace:"pre-wrap"}}>{text}</div></div>
      : null)}
    {[data.design, data.mockup, item.activeReview?.repro].map((path,index) =>
      typeof path === "string" && path.trim() ? <div key={index}>
        <FileChip path={path} written={path} label={path.split("/").pop() || path}
          documentKind={index === 2 ? "repro" : index === 1 ? "mockup" : undefined}/>
      </div> : null)}
  </>;
}

function LinkedWork({ item }: {item: ActionItem}) {
  const { rows, error } = useBoardLinks(item.id);
  const links = rows.filter(row => row.fromId === item.id || row.kind === "decides");
  const decisions = links.filter(row => row.kind === "decides" || row.toType === "decision");
  const work = links.filter(row => !decisions.includes(row) && !["reviewed_by","review_round"].includes(row.kind));
  function renderLink(row: typeof links[number]) {
    const ref = row.fromId === item.id ? row.toRef : row.fromId;
    const meta = row.metadata ?? {};
    return <div className="ticket-link" key={row.id}>
      <span>{row.kind.replaceAll("_", " ")}</span>
      {/^D-\d+$/.test(ref) ? <DecisionChip alias={ref}/> :
        /^T-\d+$/.test(ref) ? <TicketChip alias={ref}/> :
        ["file","document","path"].includes(row.toType) ? <FileChip path={ref} written={ref} label={ref.split("/").pop() || ref}/> :
        <code>{ref}</code>}
      {row.toVersion && <small>@ {row.toVersion}</small>}
      {meta.origin === "auto" && <small title={typeof meta.rule === "string" ? "Auto-linked via " + meta.rule : "Auto-linked"}>auto</small>}
      {meta.docState === "draft" && <small>Draft</small>}
    </div>;
  }
  const facts = [["Repository",item.repo],["Branch",item.branch],["Pull request",item.linkedPullRequest],["Issue",item.linkedIssue],["Run",item.runId]].filter(([,v]) => v);
  return <>
    {error && <p role="alert">{error}</p>}
    <details className="ticket-decisions"><summary>Decisions <small>{decisions.length}</small></summary>
      {decisions.length ? decisions.map(renderLink) : <p>No linked decisions</p>}
    </details>
    <details className="ticket-work"><summary>Work &amp; tests <small>{facts.length + work.length + Number(!!item.linkedFile)}</small></summary>
      {facts.map(([label,value]) => <div key={label} className="ticket-link"><span>{label}</span><code>{value}</code></div>)}
      {item.linkedFile && <FileChip path={item.linkedFile} written={item.linkedFile} label={item.linkedFile.split("/").pop() || item.linkedFile}/>}
      {work.map(renderLink)}
      {!facts.length && !work.length && !item.linkedFile && <p>No linked work</p>}
    </details>
  </>;
}

export function TicketPage({item, project, track, manager, editing, threadRequest, story, subtasks, comments, related, extensions}: Props) {
  const [tab, select] = useState("Brief");
  const builds = useTicketBuilds(item.ref);
  const tabs = builds === null ? ["Brief","Review","Activity"] : ["Brief","Review","Activity","Builds"];
  useEffect(() => { select("Brief"); }, [item.id, threadRequest, editing]);
  const current = editing || !tabs.includes(tab) ? "Brief" : tab;
  const review = item.activeReview;
  const fields = [
    ["Owner", assigneeLabel(item.assignee) || "Unassigned"], ["Reviewer", review?.reviewerId || "—"],
    ["Priority", PRIORITY_LABEL[item.priority]], ["Type", item.idea ? "Idea" : item.parent_id ? "Sub-task" : item.kind === "story" ? "Story" : taskType(item) || "Ticket"],
    ["Project", project || item.project || "—"], ["Track", track || "—"], ["PM", manager || "—"],
    ["Asked for", item.metadata.asked_for], ["Due", item.dueDate], ["UI part",item.metadata.ui_part],
  ];
  return <div className="ticket-page">
    <div className="ticket-layout">
      <div className="ticket-main">
        <nav className="ticket-tabs" aria-label="Ticket sections">
          {tabs.map(name => <button type="button" key={name} aria-pressed={current===name}
            disabled={editing && name!=="Brief"} onClick={()=>select(name)}>{name}</button>)}
        </nav>
        <div className="ticket-brief" hidden={current!=="Brief"}>
          <section className="ticket-story"><h3>Story</h3>{story}<StoryParts item={item}/></section>
          {subtasks}
          {comments}
        </div>
        {current==="Review" && <TicketReview item={item}/>}
        {current==="Activity" && <TicketActivity item={item}/>}
        {current==="Builds" && builds !== null && <TicketBuilds builds={builds}/>}
      </div>
      <aside className="ticket-aside" aria-label="Ticket details">
        <section><h3>Ticket details</h3>
          <dl>{fields.map(([key,val]) => val ? <div key={String(key)}><dt>{key}</dt><dd>{String(val)}</dd></div> : null)}</dl>
          {review?.verdict?.toUpperCase() === "PASS" && !manager && !item.egregoreProjectId && <p>Not delivered: no PM</p>}
        </section>
        {related}
        <LinkedWork item={item}/>
        {extensions}
      </aside>
    </div>
  </div>;
}
