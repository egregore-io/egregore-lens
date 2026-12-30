import { useState, type ReactNode } from "react";
import { Activity, ArrowRight, ChartSpline, ChevronRight, CircleCheck, CircleDashed, Gauge, ListChecks, Radio, Users } from "lucide-react";
import { humanizeEnumToken, knownActionItemKind, useOperatorIdentity, type PersistedActionItem as Ticket, type ProjectActivityEntry } from "@/ui/extensions/host";
import { Identicon } from "@/ui/design/primitives";
import { overviewTicketTiles } from "./OverviewGlance";
import type { OverviewFleet } from "./OverviewRightColumn";
import { formatRelativeTime } from "@/ui/design/utils/relativeTime";
import { decoActivityCaption, projectAuthor } from "./projectActivityDisplay";
import { useProjectActivity } from "./useProjectActivity";
import { HorizonPerson } from "./ProjectHorizon";
import { HorizonSky } from "./HorizonSky";
import { usePictureFamily } from "./projectDesign";
import "./decoOverview.css";

interface Props {
  projectId: string;
  name: string;
  tickets: Ticket[];
  current: Ticket[];
  closed: Ticket[];
  total: number | null;
  unavailable: boolean;
  now: number;
  fleet: OverviewFleet;
  needs: ReactNode;
  tracks: ReactNode;
  folders: ReactNode;
  onOpen(id: string): void;
  onQueue?(): void;
  onActivity(entry: ProjectActivityEntry): void;
  onStatistics?(): void;
  onTeam?(): void;
}

function Age({ at, now }: { at: number; now: number }) {
  const age = formatRelativeTime(at, { now, dateFallbackAfterDays: 7, shortDateFallback: true });
  return <time title={new Date(at).toLocaleString()}>{/^\d+[mhd]$/.test(age) ? age + " ago" : age}</time>;
}

function ActivityBars({ items, now }: { items: readonly ProjectActivityEntry[]; now: number }) {
  const buckets = Array<number>(48).fill(0);
  for (const row of items) {
    const age = now - new Date(row.created_at).getTime();
    if (age >= 0 && age < 86400000) buckets[47 - Math.floor(age / 1800000)]++;
  }
  const max = Math.max(1, ...buckets);
  const label = "Activity in the latest " + items.length + " entries, by half hour";
  return <div title={label}>
    <div className="deco-bars" role="img" aria-label={label}>
      {buckets.map((count, i) => <i key={i} style={{ height: count / max * 100 + "%" }} />)}
    </div>
    <small className="deco-split">24 h ago<span>Now</span></small>
  </div>;
}

export function DecoOverview(props: Props) {
  const pictures = usePictureFamily();
  const { projectId, tickets, unavailable, current, closed, total, onStatistics, onQueue, onOpen } = props;
  const [more, setMore] = useState(false);
  const operator = useOperatorIdentity({ projectId });
  const feed = useProjectActivity(projectId, { overview: "everything", limit: 100 });
  const counts = overviewTicketTiles(projectId, tickets);
  const active = current.filter(ticket => knownActionItemKind(ticket) === "active");
  const lead = counts.review[0] ?? active[0] ?? current[0];
  const n = counts.review.length || active.length || counts.open;
  const members = props.fleet.linked ?? [];
  const percent = total ? Math.round(100 * closed.length / total) : null;

  function row(item: Ticket) {
    const kind = knownActionItemKind(item);
    const done = kind === "done";
    return <button key={item.id} className="deco-row" onClick={() => onOpen(item.id)}>
      {done ? <CircleCheck /> : <CircleDashed />}
      <span className="deco-task"><b title={item.title}>{item.title}</b><small><HorizonPerson name={item.assignee?.id} projectId={projectId} /> · <Age at={item.updatedAt} now={props.now} /></small></span>
      <span className="deco-state" data-state={done ? "done" : item.blocked ? "blocked" : kind}>{done ? "Done" : item.blocked ? "Blocked" : humanizeEnumToken(item.status, "Open")}</span>
      <ChevronRight aria-hidden="true" />
    </button>;
  }

  return <div className="deco-overview">
    <div className="deco-main">
      <section className="deco-lead" data-pictures={pictures}>
        {pictures === "starlight" && <HorizonSky />}
        <div><Radio /> {props.name}</div>
        <h2>{unavailable ? "Board unavailable" : n ? <>{n}{counts.partial && "+"} ticket{n !== 1 && "s"}<br />
          {counts.review.length ? "in review" : active.length ? "in progress" : "open"}</> : counts.partial ? "Waiting for updates" : "No open tickets"}</h2>
        {lead && <p title={lead.title}>{lead.title}</p>}
        <div>{(onQueue || lead) && <button onClick={onQueue ?? (() => onOpen(lead.id))}>View queue <ArrowRight /></button>}
          {onStatistics && <button onClick={onStatistics}><ChartSpline />Statistics<ChevronRight aria-hidden="true" /></button>}</div>
      </section>
      <div className="deco-two">
        <section>
          <h2><ListChecks /> Current work {onQueue && <button onClick={onQueue}>Board<ChevronRight aria-hidden="true" /></button>}</h2>
          {current.slice(0,3).map(row)}
          {!current.length && <small>{unavailable ? "Board unavailable." : "Nothing in flight."}</small>}
        </section>
        <section>
          <h2><Activity /> Project activity {onStatistics && <button onClick={onStatistics}>Statistics<ChevronRight aria-hidden="true" /></button>}</h2>
          {feed.error ? <button onClick={() => void feed.refresh()}>Retry loading changes</button> :
            !feed.items.length ? <small>{feed.loading ? "Loading activity…" : "No activity yet"}</small> :
            <ActivityBars items={feed.items} now={props.now} />}
          {feed.items.slice(0,3).map(entry => {
            const author = projectAuthor(entry.actor, entry.kind === "your_comment", operator?.name);
            const caption = decoActivityCaption(entry, tickets);
            return <button key={entry.id} className="deco-row" onClick={() => props.onActivity(entry)} title={entry.summary}>
              {author && <Identicon seed={author} />}<b>{caption}</b>
              <small><Age at={entry.created_at} now={props.now} /></small>
            </button>;
          })}
        </section>
      </div>
      {!unavailable && <section>
        <h2><CircleCheck /> Recently closed</h2>
        {!closed.length && <small>No closed tickets.</small>}
        {closed.slice(0, more ? undefined : 3).map(row)}
        {closed.length > 3 && <button aria-expanded={more} onClick={() => setMore(!more)}>{more ? "Show less" : "Show all"}</button>}
      </section>}
    </div>
    <aside className="deco-side">
      {props.needs && <div className="deco-needs">{props.needs}</div>}
      <section className="deco-progress">
        <h2><Gauge /> Progress {onStatistics && <button onClick={onStatistics}>Details<ChevronRight aria-hidden="true" /></button>}</h2>
        <div className="deco-split"><strong>{percent === null ? "—" : percent+"%"}</strong>
          <small>{total === null ? "Unavailable" : closed.length+" of "+total+" tickets"}</small></div>
        {percent !== null && <div className="deco-ticks"><div style={{width: percent+"%"}} /></div>}
        {props.tracks}
      </section>
      <section>
        <h2><Users /> Linked agents {props.onTeam && <button onClick={props.onTeam}>Team<ChevronRight aria-hidden="true" /></button>}</h2>
        <div className="deco-agents">
          {!members.length && <small>{props.fleet.sourceUnknown ? "Agent data unavailable." : "No agents linked."}</small>}
          {members.slice(0,6).map(m => <button key={m.id} title={m.name} aria-label={m.name}
            disabled={!m.open && !props.onTeam} onClick={m.open ?? props.onTeam}><Identicon seed={m.name} /></button>)}
        </div>
      </section>
      {props.folders}
    </aside>
  </div>;
}
