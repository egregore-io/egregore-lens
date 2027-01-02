import { useEffect, useState, type ReactNode } from "react";
import { formatRelativeTime } from "@/ui/design/utils/relativeTime";
import { ProjectCoverageDoor, PersonChip, DecisionChip, FileChip, MarkdownPathLink, ReferenceText, TicketChip, TicketAnalyticsLink } from "@/ui/extensions/host";
import { ReportAction } from "../ReportAction";
import { TicketLinks, documentKind, linkName } from "./BoardLinkPicker";
import { readActionBoardItems } from "./actionBoardStore";
import { useLensRuntimeOptional } from "@/runtime";
import {
  PRIORITY_LABEL,
  assigneeLabel,
  humanAttributionRuleLabel,
  humanUiPartLabel,
  isCommitReceipt,
  linkVersion,
  shortSha,
  taskType,
  type ActionItem,
} from "./actionBoardModel";
import { TicketStage } from "./BoardProgress";
import { TicketActivityRows } from "./TicketActivity";
import { TicketReview } from "./TicketReview";
import { TicketLifecycle } from "./TicketLifecycle";
import { AgentNudges } from "./AgentNudges";
import { useTicketTabs } from "./ticketSeats";
import { useBoardActivity, useBoardLinks } from "./ticketHistory";
import { activeBoardLinks, boardDocumentKind, updateLine } from "./actionBoardListModel";
import { JiraChip } from "./jira/JiraChip";
import { JiraConflictPanel } from "./jira/JiraConflictPanel";
import { formatExternalReporterLabel, readExternalReporter, readJiraDeleted } from "./jira/readJiraLink";
import "./ticketPage.css";
import "./ticketConversation.css";
import { said } from "@/lib/boardWord";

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

function StoryParts({item, activity}: {item: ActionItem; activity: ReturnType<typeof useBoardActivity>}) {
  const data = item.metadata;
  const links = activeBoardLinks(item);
  const designLinks = links
    .filter(link => {
      const kind = boardDocumentKind(link);
      return (kind === "design" || kind === "mockup") && link.toRef.trim().length > 0;
    })
    .sort((a, b) => {
      const aOrd = typeof a.metadata.briefOrder === "number" ? a.metadata.briefOrder : Number.POSITIVE_INFINITY;
      const bOrd = typeof b.metadata.briefOrder === "number" ? b.metadata.briefOrder : Number.POSITIVE_INFINITY;
      if (aOrd !== bOrd) return aOrd - bOrd;
      return a.createdAt - b.createdAt || a.id.localeCompare(b.id);
    });
  const repro = links.find(link => link.kind === "evidenced_by" && (link.metadata.docType === "repro" ||
    (link.metadata.kind === "hold_repro" && item.activeReview && link.toVersion === item.activeReview.roundRef)) &&
    (link.toType === "document" || link.toType === "evidence"));
  const reproPath = repro?.toRef ?? item.activeReview?.repro;
  const tests = links.filter(link => link.kind === "tested_by" && link.toType === "test_case");
  const totals = activity.rows.filter(row => row.testTotals)
    .sort((a,b) => b.timestampMs - a.timestampMs)[0]?.testTotals;
  const extras = [
    ["Bug report", data.bug_report],
    ["Steps to reproduce", data.steps_to_reproduce],
    ["Expected", data.expected],
    ["Actual", data.actual],
  ];
  return <>
    <details>
      <summary>Asked for &amp; scope</summary>
      {data.asked_for && <p><ReferenceText text={String(data.asked_for)} code projectId={item.egregoreProjectId || null} /></p>}
      {data.out_of_scope && <div><h4>Out of scope</h4><p><ReferenceText text={String(data.out_of_scope)} code projectId={item.egregoreProjectId || null} /></p></div>}
      {!data.asked_for && !data.out_of_scope && <p>No scope recorded.</p>}
    </details>
    {extras.map(([label, text]) => typeof text === "string" && text.trim()
      ? <div key={String(label)}><h4>{label}</h4><div style={{whiteSpace:"pre-wrap"}}><ReferenceText text={text} code projectId={item.egregoreProjectId || null} /></div></div>
      : null)}
    {designLinks.length === 0 ? (
      <div className="ticket-evidence"><small>Design</small>No mock-up linked</div>
    ) : (
      <div className="ticket-evidence">
        <small>Design</small>
        {designLinks.map(link => {
          const path = link.toRef.trim();
          const isMockup = boardDocumentKind(link) === "mockup";
          const metaLabel = typeof link.metadata.label === "string" && link.metadata.label.trim() ? link.metadata.label.trim() : "";
          const label = metaLabel || path.split("/").pop() || (isMockup ? "Mock-up" : path);
          return <span key={link.id} className="ticket-evidence-item">
            {/^(?:https?|lens):\/\//i.test(path)
              ? <MarkdownPathLink href={path}>{label}</MarkdownPathLink>
              : <FileChip path={path} written={path} label={label} documentKind={isMockup ? "mockup" : undefined} />}
            {link.toVersion && <small> @ {link.toVersion}</small>}
          </span>;
        })}
      </div>
    )}
    {typeof reproPath === "string" && reproPath.trim() && <div className="ticket-evidence">
      <small>Repro</small>
      {/^https?:\/\//i.test(reproPath) ? <MarkdownPathLink href={reproPath}>{reproPath}</MarkdownPathLink> :
        <FileChip path={reproPath} written={reproPath} label={reproPath.split("/").pop() || reproPath} documentKind="repro" />}
    </div>}
    <div><h4>Tests</h4>
      {totals ? <p>{totals.passed} passed · {totals.failed} failed</p> :
          !tests.length && <small>No test results recorded</small>}
      {tests.map(link => <div key={link.id}>
        <span>{link.toRef}</span>{link.toVersion && <small> @ {link.toVersion}</small>}
      </div>)}
    </div>
  </>;
}

function formatWorkProvenance(meta: Record<string, unknown>): string {
  const parts: string[] = [];
  const agent = typeof meta.agentName === "string" && meta.agentName.trim()
    ? meta.agentName.trim()
    : typeof meta.agentId === "string" && meta.agentId.trim()
      ? meta.agentId.trim()
      : "";
  if (agent) parts.push(agent);
  if (typeof meta.harness === "string" && meta.harness.trim()) parts.push(meta.harness.trim());
  if (typeof meta.model === "string" && meta.model.trim()) parts.push(meta.model.trim());
  return parts.join(" · ");
}

function LinkedWork({ item, related }: {item: ActionItem; related: ReactNode}) {
  const { rows, error, refresh } = useBoardLinks(item.id);
  const actionItems = useLensRuntimeOptional()?.actionItems;
  const remove = actionItems?.removeBoardLink;
  const reattribute = actionItems?.reattributeBoardLink;
  const [pending, setPending] = useState<string>();
  const [failed, setFailed] = useState<string>();
  const [movingLinkId, setMovingLinkId] = useState<string | null>(null);
  const [moveTargetRef, setMoveTargetRef] = useState("");
  const [moveError, setMoveError] = useState<string | null>(null);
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
  async function submitReattribute(linkId: string) {
    const cleanTarget = moveTargetRef.trim().toUpperCase();
    if (!reattribute || pending || !cleanTarget) return;
    setMoveError(null);
    setPending(linkId);
    try {
      const res = await reattribute({
        linkId,
        toItemRef: cleanTarget,
        fromItemRef: item.ref || item.id,
      });
      if (res.ok) {
        setMovingLinkId(null);
        setMoveTargetRef("");
        refresh();
      } else {
        setMoveError(res.message || "Could not move this link.");
      }
    } catch {
      setMoveError("Could not move this link.");
    } finally {
      setPending(undefined);
    }
  }
  const links = rows.filter(row => row.state !== "pruned" && row.state !== "removed" && !isCommitReceipt(row) &&
    (row.fromId === item.id || row.kind === "decides" || (row.toType === "item" && row.toRef === item.id)));
  const decisions = links.filter(row => row.kind === "decides" || row.toType === "decision");
  const associations = related ? links.filter(row => !decisions.includes(row) &&
    (row.toType === "item" || row.kind === "documented_by" || ["document","mockup","file","doc"].includes(row.toType))) : [];
  const work = links.filter(row => !decisions.includes(row) && !associations.includes(row) &&
    !["reviewed_by","review_round"].includes(row.kind));
  function renderLink(row: typeof links[number]) {
    const outgoing = row.fromId === item.id;
    const target = outgoing ? row.toRef : row.fromId;
    const matchedTicket = row.toType === "item" && !decisions.includes(row)
      ? readActionBoardItems().find(t => t.id === target) : undefined;
    const ref = matchedTicket?.ref || target;
    const unresolvedBoardId = row.toType === "item" && !matchedTicket?.ref && /^board-/i.test(target);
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
    const provenance = kind === "implemented_in" ? formatWorkProvenance(meta) : "";
    const canMove = Boolean(reattribute && outgoing && kind === "implemented_in");
    const displayRef = shortSha(ref);
    const displayVersion = linkVersion(row);
    return <div className="ticket-link" key={row.id}>
      <span>{linkName(typeof docKind === "string" ? docKind : kind === "implemented_in" ? row.toType : kind)}</span>
      {/^D-\d+$/.test(ref) ? <DecisionChip alias={ref}/> :
        /^T-[a-z0-9]+$/i.test(ref) ? <TicketChip alias={ref}/> :
        row.toType === "url" ? <MarkdownPathLink href={ref}>{label}</MarkdownPathLink> :
        ["file","document","path","mockup","doc"].includes(row.toType) ? <FileChip path={ref} written={ref} label={label}
          documentKind={documentKind(docKind)}/> :
        unresolvedBoardId ? <span>{typeof meta.label === "string" && meta.label.trim() ? meta.label.trim() : said(item.egregoreProjectId, "Linked ticket")}</span> :
        <code title={displayRef !== ref ? ref : undefined}>{displayRef}</code>}
      {displayVersion && <small title={displayVersion !== row.toVersion ? row.toVersion ?? undefined : undefined}>@ {displayVersion}</small>}
      {provenance && <small className="ticket-link-provenance">{provenance}</small>}
      {auto && <small title={humanAttributionRuleLabel(rule)}>auto</small>}
      {(row.origin ?? meta.origin) === "manual" && <small>manual</small>}
      {state && <small>{state}</small>}
      {canMove && movingLinkId !== row.id &&
        <button type="button" className="ticket-reattribute-btn" disabled={!!pending}
          aria-label={"Move " + ref + said(item.egregoreProjectId, " to another ticket")}
          title={said(item.egregoreProjectId, "Move this git work link to another ticket")}
          onClick={() => { setMovingLinkId(row.id); setMoveTargetRef(""); setMoveError(null); }}>Move…</button>}
      {remove && outgoing && (row.removable ?? meta.removable) === true &&
        <button type="button" className="ticket-unlink" disabled={!!pending}
          aria-label={(auto ? "Remove auto-link to " : "Remove link to ") + ref}
          title={auto ? "Remove and prevent automatic re-linking" : "Remove link"}
          onClick={() => void unlink(row.id, auto)}>{pending === row.id ? "…" : "×"}</button>}
      {canMove && movingLinkId === row.id &&
        <form className="ticket-reattribute-form" onSubmit={(ev) => { ev.preventDefault(); void submitReattribute(row.id); }}>
          <input type="text" value={moveTargetRef} placeholder="T-1234"
            aria-label={said(item.egregoreProjectId, "Target ticket for ") + ref}
            onChange={(ev) => setMoveTargetRef(ev.target.value)} />
          <button type="submit" disabled={!!pending || !moveTargetRef.trim()}>{pending === row.id ? "…" : "Move"}</button>
          <button type="button" disabled={!!pending}
            onClick={() => { setMovingLinkId(null); setMoveTargetRef(""); setMoveError(null); }}>Cancel</button>
          {moveError && <small role="alert">{moveError}</small>}
        </form>}
      {failed === row.id && <small role="alert">Could not remove this link.</small>}
    </div>;
  }
  const facts = [["Repository",item.repo],["Branch",item.branch],["Pull request",item.linkedPullRequest],["Issue",item.linkedIssue]].filter(([,v]) => v);
  return <>
    <TicketLinks.Provider value={{rows: associations, render: renderLink}}>{related}</TicketLinks.Provider>
    {error && <p role="alert">{error} <button type="button" onClick={refresh}>Retry</button></p>}
    <details className="ticket-decisions"><summary>Decisions</summary>
      {decisions.length ? decisions.map(renderLink) : <p>No linked decisions</p>}
    </details>
    <details className="ticket-work"><summary>Work &amp; tests</summary>
      {item.egregoreProjectId && <ProjectCoverageDoor scope={{ project_id: item.egregoreProjectId, ticket_id: item.id }} />}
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
  const added = useTicketTabs(item);
  const tabs = [...["Brief","Review","Updates"].map(name => ({ id: name, label: name, mark: null as ReactNode })), ...added];
  const activity = useBoardActivity(item.id);
  useEffect(() => { select("Brief"); }, [item.id, threadRequest, editing]);
  // A plug-in that goes takes its tab along.
  const known = tabs.some(({ id }) => id === tab);
  useEffect(() => { if (!known) select("Brief"); }, [known]);
  const current = editing || !known ? "Brief" : tab;
  const addedTab = added.find(({ id }) => id === current);
  const review = item.activeReview;
  const latest = updateLine(item, { keepLinks: true });
  const person = (name: string) => <PersonChip name={name} projectId={item.egregoreProjectId || null} />;
  const type = taskType(item);
  const owner = ownerName || assigneeLabel(item.assignee);
  const kind = item.idea ? "Idea" : item.parent_id ? "Sub-task" : hasChildren ? "Story" : said(item.egregoreProjectId, "Ticket");
  const externalReporter = readExternalReporter(item);
  const externalReporterLabel = formatExternalReporterLabel(externalReporter);
  const jiraDeleted = !item.jira ? readJiraDeleted(item) : null;
  const jiraConflict = item.jira?.state === "linked" ? item.jira.link.conflict ?? null : null;
  const fields: [string, ReactNode][] = [
    ["Owner", owner ? person(owner) : "Unassigned"],
    ["Reported by", externalReporter ? (
      <span className="lens-jira-reporter">
        {externalReporter.avatarUrl && (
          <img className="lens-jira-reporter-avatar" src={externalReporter.avatarUrl} alt="" referrerPolicy="no-referrer" />
        )}
        <span>{externalReporterLabel}</span>
      </span>
    ) : null],
    review?.reviewerId
      ? ["Reviewed by", person(review.reviewerId)]
      : item.plannedReviewerId
        ? ["Reviewer", <>{person(item.plannedReviewerId)} will review it</>]
        : ["Reviewed by", "—"],
    ["Kind", type === "general" ? "General" : kind.toLowerCase() === type ? kind : kind + " · " + type[0].toUpperCase() + type.slice(1)],
    ["Priority", PRIORITY_LABEL[item.priority]],
    ["UI part", humanUiPartLabel(item.metadata.ui_part)],
    ["Project", (project ?? item.project) || "—"],
    ["Jira", item.jira
      ? <span className="lens-jira-cell"><JiraChip sync={item.jira} /></span>
      : jiraDeleted
        ? <span className="lens-jira-note">Removed from Jira ({jiraDeleted.issueKey})</span>
        : null],
    ["Track", track || "—"], ["PM", manager ? person(manager) : "—"],
    ["Due", item.dueDate],
  ];
  return <div className="ticket-page">
    <div className="ticket-layout">
      <div className="ticket-main">
        <nav className="ticket-tabs" aria-label={said(item.egregoreProjectId, "Ticket sections")}>
          {tabs.map(({ id, label, mark }) => <button type="button" key={id} aria-pressed={current === id}
            disabled={editing && id!=="Brief"} onClick={()=>select(id)}>{label}{mark}</button>)}
        </nav>
        <div className="ticket-brief" hidden={current!=="Brief"}>
          {jiraConflict && <JiraConflictPanel itemId={item.id} conflict={jiraConflict} />}
          <section className="ticket-story"><h3>Story</h3>{story}<StoryParts item={item} activity={activity}/></section>
          {subtasks ?? <div className="ticket-subtasks">Subtasks · 0</div>}
          {comments}
        </div>
        {current==="Review" && <TicketReview item={item}/>}
        {addedTab && <div role="region" aria-label={addedTab.label}>{addedTab.body}</div>}
        {current==="Updates" && <TicketActivityRows item={item} activity={activity}/>}
        <div hidden={current!=="Updates"}>
          {!editing && <ReportAction key={item.id} target={{ itemId: item.id }} />}
          {!editing && <TicketLifecycle key={item.id} item={item}/>}
          {extensions}
        </div>
      </div>
      <aside className="ticket-aside" aria-label={said(item.egregoreProjectId, "Ticket details")}>
        <section><h3>{said(item.egregoreProjectId, "Ticket details")}</h3>
          <TicketStage item={item}/>
          <dl>{fields.map(([key,val]) => val ? <div key={String(key)}><dt>{key}</dt><dd>{val}</dd></div> : null)}</dl>
          {latest && item.latestUpdate && <small>Latest update · <ReferenceText text={latest} projectId={item.egregoreProjectId || null} /> · {formatRelativeTime(item.latestUpdate.createdAt)}</small>}
          <div className="ticket-full-title"><small>Full title</small><p>{item.title}</p></div>
          {item.ref && <TicketAnalyticsLink ticketRef={item.ref} ticketTitle={item.title} projectId={item.egregoreProjectId} />}
          {!editing && item.assignee.type === "profile" && item.assignee.id &&
            <AgentNudges key={item.assignee.id} agentId={item.assignee.id} />}
          {!item.egregoreProjectId && !manager && <p>
            <span>Not delivered: no PM</span>{" "}
            {!editing && onLinkProject && <button type="button" className="lens-task-chip lens-task-chip-action"
              onClick={onLinkProject}>Link to project</button>}
          </p>}
        </section>
        <LinkedWork key={item.id} item={item} related={related} />
      </aside>
    </div>
  </div>;
}
