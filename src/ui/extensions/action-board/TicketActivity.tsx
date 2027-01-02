import { FileFollowUp } from "./FileFollowUp";
import { useState } from "react";
import { PersonChip, ReferenceText } from "@/ui/extensions/host";
import { formatRelativeTime } from "@/ui/design/utils/relativeTime";
import { formatDuration } from "@/ui/design/utils/duration";
import { formatActorDisplay, formatUpdateSummary, type ActionItem } from "./actionBoardModel";
import { readActionBoardItems, useActionItemUpdates } from "./actionBoardStore";
import { TicketOwnerNamesSource, useTicketOwnerDisplay } from "./ticketOwnerNames";
import { useBoardActivity, useBoardEvents } from "./ticketHistory";
import { activityGroup, filters, statusChangeOf, ticketEventKindLabel, ticketEvents, type TicketEvent } from "./ticketEvents";
import { PageComing } from "@/ui/design/patterns";
import { StatusBadge } from "./ActionBoardShared";
import "./ticketHistory.css";

const NON_FOLLOWUP_KINDS = new Set([
  "status_change",
  "assignee_change",
  "held",
  "item.created",
  "item.priority_changed",
  "inbox.queued",
  "link.added",
  "link.removed",
]);

function ActivityRow({ event, item }: { event: TicketEvent; item: ActionItem }) {
  const projectId = item.egregoreProjectId;
  const display = useTicketOwnerDisplay();
  const resolveRef = (id: string) => readActionBoardItems().find(t => t.id === id)?.ref ?? null;
  const line = formatUpdateSummary(event.kind, event.summary, id => display(projectId, id), item, resolveRef);
  const kindLabel = ticketEventKindLabel(event.kind);
  const actor = formatActorDisplay(event.agentId, id => display(projectId, id));
  const rawActorLower = (event.agentId ?? "").trim().toLowerCase();
  const syntheticActor = rawActorLower === "user" || rawActorLower === "local_user" || rawActorLower === "system";
  const allowFollowUp =
    event.eventId.startsWith("update:") &&
    !event.auto &&
    !NON_FOLLOWUP_KINDS.has(event.kind);
  const { testTotals, durationMs, exitCode } = event;
  const scope = projectId ?? "";
  const change = event.kind === "status_change" ? statusChangeOf(line.text, scope) : null;
  return <li className="lens-ticket-event">
    <div className="lens-ticket-event-meta">
      {event.agentId && (syntheticActor
        ? <span className="lens-ticket-event-actor">{actor.name}</span>
        : <PersonChip name={event.agentId} projectId={projectId} />)}
      <span>{kindLabel}</span>
      <time title={new Date(event.timestampMs).toLocaleString()}>{formatRelativeTime(event.timestampMs)}</time>
    </div>
    {change
      ? <div className="lens-ticket-status-change" role="group" aria-label={line.text}>
        {change.from ? <><StatusBadge status={change.from} scope={scope} /><span aria-hidden="true">→</span></> : <span>Moved to</span>}
        <StatusBadge status={change.to} scope={scope} />
      </div>
      : <div title={line.title}><ReferenceText text={line.text} projectId={projectId || null} /></div>}
    {allowFollowUp &&
      <FileFollowUp
        item={item}
        source={event.eventId}
        sourceLabel={kindLabel}
        author={actor.name}
        body={line.text}
      />}
    {(durationMs != null || exitCode != null || testTotals) && <div className="lens-ticket-event-meta">
      {testTotals && <span>{testTotals.passed} passed · {testTotals.failed} failed</span>}
      {exitCode != null && (
        <span data-verdict={exitCode ? "HOLD" : "PASS"} title={`Exit code ${exitCode}`}>
          {exitCode === 0 ? "Succeeded" : "Failed"}
        </span>
      )}
      {durationMs != null && <span>{formatDuration(durationMs, {
        inputUnit: "milliseconds", underMinute: "seconds", subSecondLabel: durationMs + " ms",
      })}</span>}
    </div>}
    {!!event.detailLines?.length && <details>
      <summary>{event.detailLines.length} {event.kind === "held" ? "finding" : "detail"}{event.detailLines.length === 1 ? "" : "s"}</summary>
      <ul>{event.detailLines.map((detailLine, i) => <li key={i}><ReferenceText text={detailLine} projectId={projectId || null} /></li>)}</ul>
    </details>}
  </li>;
}

export function TicketActivity({ item }: { item: ActionItem }) {
  const activity = useBoardActivity(item.id);
  return <TicketActivityRows item={item} activity={activity} />;
}

export function TicketActivityRows({ item, activity }: { item: ActionItem; activity: ReturnType<typeof useBoardActivity> }) {
  const history = useBoardEvents(item.id);
  const updates = useActionItemUpdates(item.id);
  const [filter, choose] = useState<typeof filters[number]>("All");
  const [limit, setLimit] = useState(30);
  const events = ticketEvents(item.id, updates.updates, history.rows, activity.rows);
  const visible = events.filter(event => filter === "All" || activityGroup(event.kind) === filter);
  return <section className="lens-ticket-history" aria-label="Ticket activity">
    <TicketOwnerNamesSource projectIds={[item.egregoreProjectId]} />
    <div className="lens-ticket-filters" role="group" aria-label="Activity filters">
      {filters.map(name => <button key={name} type="button" aria-pressed={filter === name}
        onClick={() => { choose(name); setLimit(30); }}>{name}</button>)}
    </div>
    {history.error && <p role="alert">{history.error} <button type="button" onClick={history.refresh}>Retry</button></p>}
    {activity.error && <p role="alert">{activity.error} <button type="button" onClick={activity.more ?? activity.refresh}>Retry</button></p>}
    {updates.error && <p role="alert">Could not load updates. <button type="button" onClick={updates.refresh}>Retry</button></p>}
    {!visible.length && !history.error && !updates.error && !activity.error && (
      history.loading || updates.loading || activity.loading
        ? <PageComing shape="rows" label="Loading activity…" />
        : <p role="status">{filter === "All" ? "No activity yet." : "No matching events."}</p>
    )}
    <ol>{visible.slice(0, limit).map(event =>
      <ActivityRow key={event.eventId} event={event} item={item} />)}</ol>
    {(visible.length > limit || (activity.more && !activity.error)) && <button type="button" disabled={activity.paging}
      onClick={() => {
        activity.more?.();
        setLimit(n => n + 30);
      }}>{activity.paging ? "Loading…" : "Earlier activity"}</button>}
    {history.rows.length === 500 && <small>Board history is limited to the first 500 events.</small>}
  </section>;
}
