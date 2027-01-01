import { timeOfDay } from "@/ui/design/utils/dayClock";
import { useState } from "react";
import { ArrowRight, Ban, CircleCheck, CirclePlay, Eye, Pause, Ticket, type LucideIcon } from "lucide-react";
import { activityCaption, projectAuthor } from "./projectActivityDisplay";
import { humanizeEnumToken, useOperatorIdentity, knownActionItemKind, type PersistedActionItem, type ProjectActivityEntry } from "@/ui/extensions/host";
import type { OverviewFleet } from "./OverviewRightColumn";
import { useProjectActivity } from "./useProjectActivity";
import { HorizonPerson } from "./ProjectHorizon";

const stage: Record<string, [string, string, LucideIcon]> = {
  paused: ["Paused", "t0", Pause],
  active: ["In progress", "t0", CirclePlay], review: ["In review", "t1", Eye],
  waiting: ["Blocked", "state-waiting", Ban], done: ["Done", "t2", CircleCheck],
};

export function CurrentWork({ tickets, unavailable, open, all }: {
  tickets: PersistedActionItem[]; unavailable: boolean; open(id: string): void; all?(): void;
}) {
  return <section className="active">
    <h2>Current work<small>{unavailable ? "—" : `${tickets.length} ticket${tickets.length === 1 ? "" : "s"}`}</small></h2>
    {!tickets.length && <p>{unavailable ? "Board unavailable." : "Nothing in flight."}</p>}
    {tickets.slice(0,4).map(ticket => {
      const kind = knownActionItemKind(ticket);
      const [status, color, Icon] = stage[ticket.blocked ? "waiting" : ticket.status === "paused" ? "paused" : kind ?? ""] ?? [humanizeEnumToken(ticket.status, "Open"), "t0", Ticket];
      return <button key={ticket.id} className="task" title={ticket.title} onClick={() => open(ticket.id)}>
        <span className="glyph"><Icon size={20} /></span>
        <span className="what"><b>{ticket.title}</b><small>{ticket.ref}</small></span>
        <span className={`state ${color}`}><i />{status}</span>
        <HorizonPerson name={ticket.assignee?.id} projectId={ticket.egregoreProjectId} />
      </button>;
    })}
    {all && !unavailable && <button className="moreRows" onClick={all}>All {tickets.length} ticket{tickets.length === 1 ? "" : "s"} <ArrowRight size={15} aria-hidden="true" /></button>}
  </section>;
}

export function LinkedAgents({ fleet, all }: { fleet: OverviewFleet; all?(): void }) {
  const members = fleet.linked ?? [];
  return <section className="people">
    <h2>Linked agents<small>{fleet.sourceUnknown && !members.length ? "—" : members.length}</small></h2>
    {!members.length && <p>{fleet.sourceUnknown ? "Agent data unavailable." : "No agents linked."}</p>}
    {members.slice(0,4).map(member => <button key={member.id} className="member"
      onClick={member.open ?? all} disabled={!member.open && !all}>
      <HorizonPerson name={member.name} /><small>{member.role ?? "Agent"}</small>
    </button>)}
    {all && <button className="moreRows" onClick={all}>
      {members.length ? `All ${members.length} linked agent${members.length === 1 ? "" : "s"}` : "Agents"} <ArrowRight size={15} aria-hidden="true" />
    </button>}
  </section>;
}

export function RecentActivity({ projectId, actions, open }: { projectId: string; actions: readonly PersistedActionItem[]; open(entry: ProjectActivityEntry): void }) {
  const operator = useOperatorIdentity({ projectId });
  const feed = useProjectActivity(projectId, { overview: "everything", limit: 4 });
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone.split("/").pop()?.replaceAll("_", " ");
  return <section className="updates">
    <h2>Activity<small>{zone} time</small></h2>
    {feed.error ? <button className="moreRows" onClick={() => void feed.refresh()}>Retry loading changes</button>
      : !feed.items.length && <p>{feed.loading ? "Loading activity…" : "No activity yet"}</p>}
    {feed.items.slice(0,4).map(entry => {
      const name = projectAuthor(entry.actor, entry.kind === "your_comment", operator?.name);
      const caption = activityCaption(entry, actions);
      return <button key={entry.id} className="log" title={caption} onClick={() => open(entry)}>
        <i className={entry.kind === "done" ? "t2" : "t1"} />
        <span><small className="pc-log-time">{timeOfDay(new Date(entry.created_at))}</small>
          {name && <HorizonPerson name={name} />}<span className="summary">{caption}</span>
        </span>
      </button>;
    })}
  </section>;
}

export function RecentlyClosed({ tickets, open }: { tickets: PersistedActionItem[]; open(id: string): void }) {
  const [more, setMore] = useState(false);
  return <details><summary>Recently closed</summary>
    {!tickets.length && <p>No closed tickets.</p>}
    {tickets.slice(0, more ? undefined : 5).map(item =>
      <button key={item.id} onClick={() => open(item.id)}>{item.ref} · {item.title}<HorizonPerson name={item.assignee?.id} projectId={item.egregoreProjectId} /></button>)}
    {tickets.length > 5 && <button onClick={() => setMore(!more)}>{more ? "Show less" : "Show all"}</button>}
  </details>;
}
