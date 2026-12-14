import { useState } from "react";
import { Columns2, Layers, Network, RotateCcw, type LucideIcon } from "lucide-react";
import { knownActionItemKind, type PersistedActionItem, type ProjectActivityEntry } from "@/ui/extensions/host";
import type { OverviewFleet } from "./OverviewRightColumn";
import { useProjectActivity } from "./useProjectActivity";
import { HorizonPerson } from "./ProjectHorizon";

const stage: Record<string, [string, string, LucideIcon]> = {
  active: ["In progress", "t0", Network], review: ["In review", "t1", Columns2],
  waiting: ["Blocked", "state-waiting", Layers], done: ["Done", "t2", RotateCcw],
};

export function CurrentWork({ tickets, unavailable, open, all }: {
  tickets: PersistedActionItem[]; unavailable: boolean; open(id: string): void; all?(): void;
}) {
  return <section className="active">
    <h2>Current work<small>{unavailable ? "—" : `${tickets.length} ticket${tickets.length === 1 ? "" : "s"}`}</small></h2>
    {!tickets.length && <p>{unavailable ? "Board unavailable." : "Nothing in flight."}</p>}
    {tickets.slice(0,4).map(ticket => {
      const kind = knownActionItemKind(ticket);
      const [status, color, Icon] = stage[ticket.blocked ? "waiting" : kind ?? ""] ?? [ticket.status, "t0", Layers];
      return <button key={ticket.id} className="task" title={ticket.title} onClick={() => open(ticket.id)}>
        <span className="glyph"><Icon size={20} /></span>
        <span className="what"><b>{ticket.title}</b><small>{ticket.ref}</small></span>
        <span className={`state ${color}`}><i />{ticket.status === "paused" ? "Paused" : status}</span>
        <HorizonPerson name={ticket.assignee?.id} />
      </button>;
    })}
    {all && !unavailable && <button className="moreRows" onClick={all}>All {tickets.length} ticket{tickets.length === 1 ? "" : "s"} →</button>}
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
      {members.length ? `All ${members.length} linked agent${members.length === 1 ? "" : "s"}` : "Agents"} →
    </button>}
  </section>;
}

export function RecentActivity({ projectId, open }: { projectId: string; open(entry: ProjectActivityEntry): void }) {
  const feed = useProjectActivity(projectId, { overview: "everything", limit: 4 });
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone.split("/").pop()?.replaceAll("_", " ");
  return <section className="updates">
    <h2>Activity<small>{zone} time</small></h2>
    {feed.error ? <button className="moreRows" onClick={() => void feed.refresh()}>Retry loading changes</button>
      : !feed.items.length && <p>{feed.loading ? "Loading activity…" : "No activity yet"}</p>}
    {feed.items.slice(0,4).map(entry => <button key={entry.id} className="log" onClick={() => open(entry)}>
      <i className={entry.kind === "done" ? "t2" : "t1"} />
      <span><small>{new Date(entry.created_at).toLocaleTimeString("en-GB", {hour: "2-digit", minute: "2-digit"})}</small>
        <HorizonPerson name={entry.actor} /><span className="summary">{entry.summary}</span>
      </span>
    </button>)}
  </section>;
}

export function RecentlyClosed({ tickets, open }: { tickets: PersistedActionItem[]; open(id: string): void }) {
  const [more, setMore] = useState(false);
  return <details><summary>Recently closed</summary>
    {!tickets.length && <p>No closed tickets.</p>}
    {tickets.slice(0, more ? undefined : 5).map(item =>
      <button key={item.id} onClick={() => open(item.id)}>{item.ref} · {item.title}<HorizonPerson name={item.assignee?.id} /></button>)}
    {tickets.length > 5 && <button onClick={() => setMore(!more)}>{more ? "Show less" : "Show all"}</button>}
  </details>;
}
