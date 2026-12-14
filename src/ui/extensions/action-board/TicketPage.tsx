import { useEffect, useRef, useState, type ReactNode } from "react";
import { formatRelativeTime } from "@/ui/design/utils/relativeTime";
import { PersonChip, DecisionChip, FileChip, MarkdownPathLink, TicketChip } from "@/ui/extensions/host";
import { ReportAction } from "../ReportAction";
import { TicketLinks, documentKind, linkName } from "./BoardLinkPicker";
import { readActionBoardItems } from "./actionBoardStore";
import { useLensRuntimeOptional } from "@/runtime";
import { PRIORITY_LABEL, assigneeLabel, taskType, type ActionItem } from "./actionBoardModel";
import { TicketActivity } from "./TicketActivity";
import { TicketReview } from "./TicketReview";
import { TicketLifecycle } from "./TicketLifecycle";
import { AgentNudges } from "./AgentNudges";
import { TicketBuildLink, TicketBuilds, useTicketBuilds } from "./TicketBuilds";
import { useBoardLinks } from "./ticketHistory";
import { activeBoardLinks, boardDocumentKind, updateLine } from "./actionBoardListModel";
import "./ticketPage.css";

type Props = {
  item: ActionItem;
  hasChildren?: boolean;
  ownerName?: string;
  project?: string | null;
  track?: string;
  manager?: string;
  onLinkProject?: () => void;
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
  const links = activeBoardLinks(item);
  const document = (type: string) => links.find(link => boardDocumentKind(link) === type);
  const repro = links.find(link => link.kind === "evidenced_by" && (link.metadata.docType === "repro" ||
    (link.metadata.kind === "hold_repro" && item.activeReview && link.toVersion === item.activeReview.roundRef)) &&
    (link.toType === "document" || link.toType === "evidence"));
  const tests = links.filter(link => link.kind === "tested_by" && link.toType === "test_case");
  const extras = [
    ["Bug report", data.bug_report],
    ["Steps to reproduce", data.steps_to_reproduce],
    ["Expected", data.expected],
    ["Actual", data.actual],
  ];
  return <>
    {(data.asked_for || data.out_of_scope) && <details>
      <summary>Asked for &amp; scope</summary>
      {data.asked_for && <p>{data.asked_for}</p>}
      {data.out_of_scope && <div><h4>Out of scope</h4><p>{data.out_of_scope}</p></div>}
    </details>}
    {extras.map(([label, text]) => typeof text === "string" && text.trim()
      ? <div key={String(label)}><h4>{label}</h4><div style={{whiteSpace:"pre-wrap"}}>{text}</div></div>
      : null)}
    {[document("design"), document("mockup"), repro].map((link,index) => {
      const path = link?.toRef ?? (index === 2 ? item.activeReview?.repro : null);
      return typeof path === "string" && path.trim() ? <div key={index} className="ticket-evidence">
        <small>{index === 2 ? "Repro" : "Design"}</small>
        {/^https?:\/\//i.test(path) ? <MarkdownPathLink href={path}>{path}</MarkdownPathLink> :
          <FileChip path={path} written={path} label={path.split("/").pop() || path}
            documentKind={index === 2 ? "repro" : index === 1 ? "mockup" : undefined}/>}
        {index !== 2 && link?.toVersion && <small>@ {link.toVersion}</small>}
      </div> : null;
    })}
    {tests.length > 0 && <div><h4>Tests</h4>{tests.map(link => <div key={link.id}>
      <span>{link.toRef}</span>{link.toVersion && <small> @ {link.toVersion}</small>}
    </div>)}</div>}
  </>;
}

function LinkedWork({ item, related }: {item: ActionItem; related: ReactNode}) {
  const { rows, error, refresh } = useBoardLinks(item.id);
  const remove = useLensRuntimeOptional()?.actionItems?.removeBoardLink;
  const [pending, setPending] = useState<string>();
  const [failed, setFailed] = useState<string>();
  async function unlink(linkId: string, auto: boolean) {
    if (!remove || pending) return;
    setFailed(undefined);
    setPending(linkId);
    try {
      const result = await remove({ itemId: item.id, linkId, suppressAuto: auto });
      if (result.removed) refresh();
      else setFailed(linkId);
    } catch {
      setFailed(linkId);
    } finally {
      setPending(undefined);
    }
  }
  const links = rows.filter(row => row.state !== "pruned" && row.state !== "removed" &&
    (row.fromId === item.id || row.kind === "decides" || (row.toType === "item" && row.toRef === item.id)));
  const decisions = links.filter(row => row.kind === "decides" || row.toType === "decision");
  const associations = related ? links.filter(row => !decisions.includes(row) &&
    (row.toType === "item" || row.kind === "documented_by" || ["document","mockup","file","doc"].includes(row.toType))) : [];
  const work = links.filter(row => !decisions.includes(row) && !associations.includes(row) &&
    !["reviewed_by","review_round"].includes(row.kind));
  function renderLink(row: typeof links[number]) {
    const outgoing = row.fromId === item.id;
    const target = outgoing ? row.toRef : row.fromId;
    const ref = row.toType === "item" && !decisions.includes(row)
      ? readActionBoardItems().find(t => t.id === target)?.ref || target : target;
    const meta = row.metadata ?? {};
    const docKind = meta.docKind ?? meta.docType;
    const inverse: Record<string,string> = {parent_of: "sub_task_of", blocks: "blocked_by",
      duplicates: "duplicated_by", follow_up_of: "has_follow_up", causes: "caused_by"};
    const kind = outgoing ? row.kind : inverse[row.kind] ?? row.kind;
    const label = typeof meta.label === "string" && meta.label.trim() ? meta.label : ref.split("/").pop() || ref;
    const auto = (row.origin ?? meta.origin) === "auto";
    const rule = row.rule ?? meta.rule;
    const docState = row.docState ?? meta.docState;
    const state = docState === "draft" ? "Draft" : docState === "complete" ? "Complete" : null;
    return <div className="ticket-link" key={row.id}>
      <span>{linkName(typeof docKind === "string" ? docKind : kind === "implemented_in" ? row.toType : kind)}</span>
      {/^D-\d+$/.test(ref) ? <DecisionChip alias={ref}/> :
        /^T-[a-z0-9]+$/i.test(ref) ? <TicketChip alias={ref}/> :
        row.toType === "url" ? <MarkdownPathLink href={ref}>{label}</MarkdownPathLink> :
        ["file","document","path","mockup","doc"].includes(row.toType) ? <FileChip path={ref} written={ref} label={label}
          documentKind={documentKind(docKind)}/> :
        <code>{ref}</code>}
      {row.toVersion && <small>@ {row.toVersion}</small>}
      {auto && <small title={typeof rule === "string" && rule ? "Auto-linked via " + rule : "Auto-linked"}>auto</small>}
      {(row.origin ?? meta.origin) === "manual" && <small>manual</small>}
      {state && <small>{state}</small>}
      {remove && outgoing && (row.removable ?? meta.removable) === true &&
        <button type="button" className="ticket-unlink" disabled={!!pending}
          aria-label={(auto ? "Remove auto-link to " : "Remove link to ") + ref}
          title={auto ? "Remove and prevent automatic re-linking" : "Remove link"}
          onClick={() => void unlink(row.id, auto)}>{pending === row.id ? "…" : "×"}</button>}
      {failed === row.id && <small role="alert">Could not remove this link.</small>}
    </div>;
  }
  const facts = [["Repository",item.repo],["Branch",item.branch],["Pull request",item.linkedPullRequest],["Issue",item.linkedIssue],["Run",item.runId]].filter(([,v]) => v);
  return <>
    <TicketLinks.Provider value={{rows: associations, render: renderLink}}>{related}</TicketLinks.Provider>
    {error && <p role="alert">{error} <button type="button" onClick={refresh}>Retry</button></p>}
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

export function TicketPage({item, hasChildren, ownerName, project, track, manager, onLinkProject, editing, threadRequest, story, subtasks, comments, related, extensions}: Props) {
  // Keep the discussion mounted: its seat keys drafts by ticket and thread.
  const [section, setSection] = useState({ id: item.id, tab: "Brief" });
  const tab = section.id === item.id ? section.tab : "Brief";
  const select = (tab: string) => setSection({ id: item.id, tab });
  const builds = useTicketBuilds(item.ref);
  const buildsButton = useRef<HTMLButtonElement>(null);
  const hasBuilds = builds !== null;
  const tabs = hasBuilds ? ["Brief","Review","Activity","Builds"] : ["Brief","Review","Activity"];
  useEffect(() => { select("Brief"); }, [item.id, threadRequest, editing]);
  useEffect(() => {
    if (tab === "Builds" && !hasBuilds) select("Brief");
  }, [tab, hasBuilds]);
  const current = editing || !tabs.includes(tab) ? "Brief" : tab;
  const review = item.activeReview;
  const latest = updateLine(item);
  const person = (name: string) => <PersonChip name={name} projectId={item.egregoreProjectId || null} />;
  const fields: [string, ReactNode][] = [
    ["Owner", ownerName ? person(ownerName) : assigneeLabel(item.assignee) || "Unassigned"],
    ["Reviewed by", review?.reviewerId ? person(review.reviewerId) : "—"],
    ["Priority", PRIORITY_LABEL[item.priority]], ["Type", item.idea ? "Idea" : item.parent_id ? "Sub-task" : hasChildren ? "Story" : taskType(item) || "Ticket"],
    ["Project", project || item.project || "—"], ["Track", track || "—"], ["PM", manager ? person(manager) : "—"],
    ["Asked for", item.metadata.asked_for], ["Due", item.dueDate], ["UI part",item.metadata.ui_part],
  ];
  return <div className="ticket-page">
    <div className="ticket-layout">
      <div className="ticket-main">
        <nav className="ticket-tabs" aria-label="Ticket sections">
          {tabs.map(name => <button type="button" key={name} ref={name === "Builds" ? buildsButton : null} aria-pressed={current===name}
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
          {!editing && <ReportAction key={item.id} target={{ itemId: item.id }} />}
          {!editing && <TicketLifecycle key={JSON.stringify([item.id, item.updatedAt, item.status, item.assignee.id, item.egregoreProjectId])} item={item}/>}
          <dl>{fields.map(([key,val]) => val ? <div key={String(key)}><dt>{key}</dt><dd>{val}</dd></div> : null)}</dl>
          {latest && item.latestUpdate && <small>Latest update · {latest} · {formatRelativeTime(item.latestUpdate.createdAt)}</small>}
          {!editing && item.assignee.type === "profile" && item.assignee.id &&
            <AgentNudges key={item.assignee.id} agentId={item.assignee.id} />}
          {!item.egregoreProjectId && !manager && <p>
            <span>Not delivered: no PM</span>{" "}
            {!editing && onLinkProject && <button type="button" className="lens-task-chip lens-task-chip-action"
              onClick={onLinkProject}>Link to project</button>}
          </p>}
        </section>
        {builds && !editing && current !== "Builds" &&
          <TicketBuildLink builds={builds} open={() => {
            select("Builds");
            buildsButton.current?.focus();
            buildsButton.current?.scrollIntoView?.({ block: "start", inline: "nearest" });
          }} />}
        <LinkedWork key={item.id} item={item} related={related}/>
        {extensions}
      </aside>
    </div>
  </div>;
}
