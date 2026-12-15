import type { CSSProperties, ReactNode } from "react";
import { ArrowRight, ChevronRight, Ban, Radio } from "lucide-react";
import {
  countedActionItems,
  humanLocalActorName,
  isGenericLocalActor,
  knownActionItemKind,
  useTicketOwnerDisplay,
  type PersistedActionItem,
} from "@/ui/extensions/host";
import { Identicon, identiconMark } from "@/ui/design/primitives";
import { overviewTicketTiles } from "./OverviewGlance";
import { HorizonSky } from "./HorizonSky";
import "./projectHorizon.css";

export function HorizonPerson({ name, projectId }: { name?: string; projectId?: string | null }) {
  const ownerDisplay = useTicketOwnerDisplay();
  const raw = name?.trim() ?? "";
  const lower = raw.toLowerCase();
  if (!raw || lower === "unassigned") return <small>Unassigned</small>;
  if (lower === "unknown") return null;
  const resolved = isGenericLocalActor(raw)
    ? { name: humanLocalActorName(raw), title: humanLocalActorName(raw) }
    : ownerDisplay(projectId, raw);
  const display = resolved.name || raw;
  return <span className="person" title={resolved.title || display} style={{ "--tone": identiconMark(display).color } as CSSProperties}>
    <Identicon seed={display} /><span>{display}</span>
  </span>;
}

export function ProjectHorizon({ projectId, name, tickets, unavailable, onOpen, tracks, children, onQueue }: {
  projectId: string; name: string;
  tickets: readonly PersistedActionItem[]; unavailable: boolean; onOpen(id: string): void;
  tracks?: ReactNode; children?: ReactNode; onQueue?(): void;
}) {
  const snapshot = unavailable ? [] : tickets;
  const counts = overviewTicketTiles(projectId, snapshot);
  const scoped = countedActionItems(snapshot.filter(ticket => ticket.egregoreProjectId === projectId))
    .filter(ticket => !["done","dropped"].includes(knownActionItemKind(ticket) ?? ""))
    .sort((a, b) => b.updatedAt - a.updatedAt);
  const active = scoped.filter(ticket => knownActionItemKind(ticket) === "active");
  const lead = counts.review[0] ?? active[0];
  const blocked = scoped.find(ticket => ticket !== lead &&
    (ticket.blocked || (knownActionItemKind(ticket) === "waiting" && ticket.status !== "paused")));
  const verb = counts.review.length ? "Review" : "Open";
  const n = counts.review.length || active.length;
  const headline = unavailable ? "Board unavailable" : n ?
    `${n}${counts.partial ? "+" : ""} ticket${n === 1 ? "" : "s"} ${counts.review.length ? "in review" : "in progress"}`
    : counts.partial ? "Waiting for updates" : counts.open ? `${counts.open} open ticket${counts.open === 1 ? "" : "s"}` : "No open tickets";
  return <div className="pc-horizon">
    <section className="vista">
      <HorizonSky />
      <div className="caption">
        <div className="eyebrow"><Radio size={18} /><span>{name}</span>
          {!!n && <b>{counts.review.length ? "Review queue" : "Current work"}</b>}</div>
        <h2>{headline}</h2>
        {lead && <>
          <p title={lead.title}>Latest · {lead.title}</p>
          <div className="by"><HorizonPerson name={lead.assignee?.id} projectId={lead.egregoreProjectId} />
            <small>{lead.ref && `${lead.ref} · `}{new Date(lead.updatedAt).toLocaleString("en-GB", {
              day: "numeric", month: "short", hour: "2-digit", minute: "2-digit",
            })}</small></div>
          <button type="button" className="review" onClick={onQueue ?? (() => onOpen(lead.id))}>
            {onQueue ? "View queue" : `${verb} ${lead.ref ?? "ticket"}`} <ArrowRight size={18} />
          </button>
        </>}
      </div>
      {blocked && <button type="button" className="second" title={blocked.title} onClick={() => onOpen(blocked.id)}>
        <Ban size={18} /><b>{blocked.title}</b><small>{blocked.ref && `${blocked.ref} · `}Blocked</small><ChevronRight size={18} />
      </button>}
    </section>
    {tracks}
    {children}
  </div>;
}

export function TrackDial({ groups }: {
  groups: readonly { id: string | null; name: string; total: number; done: number; unknown: number }[];
}) {
  const items = groups.filter(g => g.id && g.total);
  const done = items.reduce((a, g) => a + g.done, 0);
  const total = items.reduce((a, g) => a + g.total, 0);
  const partial = items.some(g => g.unknown);
  return <>
    <h2>Tracked tickets<small>{items.length} {items.length === 1 ? "track" : "tracks"}</small></h2>
    <div className="meter" role="img" aria-label={partial ? "Partial track progress" : `Tracked tickets: ${done} of ${total} done`}>
      <svg viewBox="0 0 200 200" aria-hidden="true">
        {items.slice(0, 3).map((group,i) => <g key={group.id} className={"t"+i}>
          <circle className="rim" cx="100" cy="100" r={94-i*15} />
          {!group.unknown && !!group.done && <circle className="arc" cx="100" cy="100" r={94-i*15}
            strokeDasharray={`${100*group.done/group.total} 100`} pathLength={100} />}
        </g>)}
      </svg>
      <div>{partial || !total ? <small>{partial ? "Partial" : "No tracks"}</small> :
        <><strong>{Math.round(done/total*100)}<sup>%</sup></strong><small>{done} of {total}</small></>}</div>
    </div>
    {items.slice(0,3).map((group, i) => <div className={`legend t${i}`} key={group.id}>
      <i /><span>{group.name}</span><b>{group.unknown ? "Partial" : group.done}</b>{!group.unknown && <small>/ {group.total}</small>}
    </div>)}
  </>;
}
