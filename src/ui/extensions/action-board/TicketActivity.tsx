import { FileFollowUp } from "./FileFollowUp";
import { useState } from "react";
import { PersonChip, ReferenceText } from "@/ui/extensions/host";
import { formatRelativeTime } from "@/ui/design/utils/relativeTime";
import { formatDuration } from "@/ui/design/utils/duration";
import { ownerChangeText, type ActionItem } from "./actionBoardModel";
import { useActionItemUpdates } from "./actionBoardStore";
import { TicketOwnerNamesSource, useTicketOwnerDisplay } from "./ticketOwnerNames";
import { updateKindSpec } from "./ActionBoardLatestUpdateMark";
import { useBoardActivity, useBoardEvents } from "./ticketHistory";
import { activityGroup, filters, ticketEvents, type TicketEvent } from "./ticketEvents";
import "./ticketHistory.css";

function ActivityRow({ event, item }: { event: TicketEvent; item: ActionItem }) {
  const projectId = item.egregoreProjectId;
  const display = useTicketOwnerDisplay();
  const line = ownerChangeText(event.kind, event.summary, id => display(projectId, id));
  const spec = updateKindSpec(event.kind);
  const { testTotals, durationMs, exitCode } = event;
  return <li className="lens-ticket-event">
    <div className="lens-ticket-event-meta">
      {event.agentId && <PersonChip name={event.agentId} projectId={projectId} />}
      <span>{spec.kind === event.kind ? spec.label : event.kind.replaceAll(/[._]/g, " ")}</span>
      <time title={new Date(event.timestampMs).toLocaleString()}>{formatRelativeTime(event.timestampMs)}</time>
    </div>
    <div title={line.title}><ReferenceText text={line.text} /></div>
    {event.eventId.startsWith("update:") && event.kind !== "held" &&
      <FileFollowUp item={item} source={event.eventId} author={event.agentId ?? ""} body={event.summary}/>}
    {(durationMs != null || exitCode != null || testTotals) && <div className="lens-ticket-event-meta">
      {testTotals && <span>{testTotals.passed} passed · {testTotals.failed} failed</span>}
      {exitCode != null && <span data-verdict={exitCode ? "HOLD" : "PASS"}>Exit {exitCode}</span>}
      {durationMs != null && <span>{formatDuration(durationMs, {
        inputUnit: "milliseconds", underMinute: "seconds", subSecondLabel: durationMs + " ms",
      })}</span>}
    </div>}
    {!!event.detailLines?.length && <details>
      <summary>{event.detailLines.length} {event.kind === "held" ? "finding" : "detail"}{event.detailLines.length === 1 ? "" : "s"}</summary>
      <ul>{event.detailLines.map((line, i) => <li key={i}><ReferenceText text={line} /></li>)}</ul>
    </details>}
  </li>;
}

export function TicketActivity({ item }: { item: ActionItem }) {
  const history = useBoardEvents(item.id);
  const activity = useBoardActivity(item.id);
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
    {!visible.length && !history.error && !updates.error && !activity.error && <p role="status">
      {history.loading || updates.loading || activity.loading ? "Loading activity…" : filter === "All" ? "No activity yet." : "No matching events."}
    </p>}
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
