import type { ReactNode } from "react";
import { ArrowRight, ChevronRight } from "lucide-react";
import { knownActionItemKind, type PersistedActionItem } from "@/ui/extensions/host";
import { HorizonPerson } from "./ProjectHorizon";
import { overviewTicketTiles } from "./OverviewGlance";
import { overviewTracks } from "./overviewTracks";
import { officialProjectIntegration, type OwnedProjectIntegration } from "./projectDependencyState";
import type { Appearance } from "./projectAppearance";
import type { WorkspaceResource } from "./projectWorkspaces";
import "./controlLayouts.css";

type Layout = Exclude<Appearance["control"]["layout"], "horizon">;
type Card = "queue" | "tracks" | "work" | "activity" | "agents" | "folders" | "closed" | "board";
const columns: Record<Layout, Card[][]> = {
  focus: [["queue", "tracks"], ["work", "activity"], ["agents", "closed", "folders"]],
  desk: [["queue", "work", "folders"], ["tracks", "activity", "agents", "closed"]],
  workbench: [["activity", "agents", "folders"], ["queue", "work", "tracks", "closed"]],
  library: [["tracks", "queue", "folders"], ["board", "activity", "closed", "agents"]],
  sections: [["queue", "agents", "folders"], ["board", "tracks", "activity", "closed"]],
  spotlight: [["queue", "tracks", "folders"], ["board", "agents", "closed", "activity"]],
  team: [["agents", "folders"], ["activity", "work", "closed"], ["queue", "tracks"]],
  mosaic: [["queue", "tracks", "work", "activity", "agents", "folders", "closed"]],
  reader: [["agents", "folders"], ["queue", "work"], ["tracks", "activity", "closed"]],
  gallery: [["board", "tracks", "queue", "activity", "agents", "closed", "folders"]],
};

type Props = {
  layout: Layout;
  projectId: string;
  name: string;
  actions: readonly PersistedActionItem[];
  unavailable: boolean;
  integrations?: readonly OwnedProjectIntegration[];
  current: PersistedActionItem[];
  closed: PersistedActionItem[];
  decisions?: number;
  linked?: number;
  agents: ReactNode;
  activity: ReactNode;
  folders?: WorkspaceResource[];
  open(id: string): void;
  queue?(): void;
  files(): void;
  showAgents?(): void;
};

const stages = ["In progress", "In review", "Blocked"] as const;
function stage(item: PersistedActionItem) {
  if (item.blocked || knownActionItemKind(item) === "waiting") return 2;
  return knownActionItemKind(item) === "review" ? 1 : 0;
}

export function ControlLayouts(props: Props) {
  const TrackData = officialProjectIntegration(props.integrations ?? [], "action-board")?.integration.TrackData;
  if (!TrackData || props.unavailable) return <Cards {...props} />;
  return <TrackData>{({tracks, status}) => <Cards {...props}
    groups={status.state === "current" ? overviewTracks(props.projectId, tracks, props.actions) : undefined} />}</TrackData>;
}

function Cards({ layout, projectId, name, actions, unavailable, current, closed, decisions, linked, groups,
  agents, activity, folders, open, queue, showAgents, files }: Props & {groups?: ReturnType<typeof overviewTracks>}) {
  const counts = overviewTicketTiles(projectId, unavailable ? [] : actions);
  const tracks = groups?.filter(group => group.id && group.total);
  const review = counts.review;
  const blocked = current.find(item => stage(item) === 2);
  const known = (n: number) => unavailable ? "—" : `${n}${counts.partial ? "+" : ""}`;
  const row = (ticket: PersistedActionItem, label: string) =>
    <button type="button" className="pc-item" key={ticket.id} onClick={() => open(ticket.id)}>
      <i data-stage={knownActionItemKind(ticket) === "done" ? 3 : stage(ticket)} />
      <span><b>{ticket.title}</b><small>{ticket.ref} · {ticket.status === "paused" ? "Paused" : label}</small></span>
      <HorizonPerson name={ticket.assignee?.id} projectId={ticket.egregoreProjectId} />
    </button>;
  const cards: Record<Card, ReactNode> = {
    queue: <>
      <h2>Review queue<small>{known(counts.blocked)} blocked</small></h2>
      <div className="pc-queue">
        <svg aria-hidden="true" viewBox="0 0 300 130" preserveAspectRatio="xMidYMid slice" stroke="currentColor" fill="none">
          {Array.from({length: 20}, (_, i) => <path key={i} d={`M-5 ${100+i*4}Q60 ${18+i*4} 146 ${64+i*4}T325 ${-24+i*4}`} />)}
        </svg>
        <small>{name}{decisions != null && ` · ${decisions} open decision${decisions === 1 ? "" : "s"}`}</small>
        <h3>{unavailable ? "Board unavailable" : `${known(review.length)} ticket${review.length === 1 ? "" : "s"} in review`}</h3>
        {review[0] && <p>Latest · {review[0].title}</p>}
        {queue && !unavailable && <button className="moreRows" onClick={queue}>View all {review.length} <ArrowRight size={17} /></button>}
      </div>
      {blocked && row(blocked, "Blocked")}
    </>,
    tracks: <>
      <h2>Tracks<small>{tracks?.length && !tracks.some(t => t.unknown)
        ? `${tracks.reduce((n,t) => n+t.done,0)} of ${tracks.reduce((n,t) => n+t.total,0)} closed` : null}</small></h2>
      {!tracks?.length && <p>{tracks ? "No tracks." : "Track data unavailable."}</p>}
      {tracks?.map((t,i) => <div key={t.id} className="pc-track">
        <b>{t.name}</b><small>{t.unknown ? "Partial" : `${t.done} / ${t.total}`}</small>
        {!t.unknown && <div data-stage={i%3 === 2 ? 3 : i%3} style={{
          backgroundSize: `${100/Math.min(100,t.total)}% 100%`,
        }}><span style={{ width: `${100*t.done/t.total}%` }} /></div>}
      </div>)}
    </>,
    work: <>
      <h2>Current work<small>{known(current.length)} tickets</small></h2>
      {current.slice(0,4).map(ticket => row(ticket,stages[stage(ticket)]))}
      {queue && !unavailable && <button className="moreRows" onClick={queue}>All {current.length} tickets <ArrowRight size={15} aria-hidden="true" /></button>}
    </>,
    activity,
    agents,
    folders: <>
      <h2>Folders<small>{folders?.length ?? "—"}</small></h2>
      {folders?.slice(0,3).map(folder => <button type="button" className="pc-item" key={folder.id} onClick={files}>
        <i data-stage={0}/><span><b>{folder.label}</b><small>{folder.kind === "repo" ? "Repository" : "Folder"}</small></span><ChevronRight size={16} />
      </button>)}
      <button className="moreRows" onClick={files}>All linked folders <ArrowRight size={15} aria-hidden="true" /></button>
    </>,
    closed: <>
      <h2>Recently closed<small>{known(closed.length)} closed</small></h2>
      {closed.slice(0,3).map(ticket => row(ticket, "Closed"))}
    </>,
    board: <>
      <h2>Work by stage<small>{known(current.length)} tickets</small></h2>
      <div className="pc-stages">{stages.map((label, i) => {
        const list = current.filter(ticket => stage(ticket) === i);
        return <div key={label}><small>{label} · {known(list.length)}</small>
          {list.slice(0,2).map(ticket => row(ticket, label))}
          {list.length > 2 && queue && <button className="moreRows" onClick={queue}>View all <ArrowRight size={15} aria-hidden="true" /></button>}
        </div>;
      })}</div>
    </>,
  };
  return <div className="pc-variant" data-layout={layout}>
    <div className="pc-counters">
      <button data-stage={1} onClick={queue}><strong>{known(review.length)}</strong>In review</button>
      <button data-stage={2} onClick={queue}><strong>{known(counts.blocked)}</strong>Blocked</button>
      <button data-stage={3} onClick={showAgents} disabled={!showAgents}><strong>{linked ?? "—"}</strong>Linked agents</button>
      <button data-stage={0} onClick={queue}><strong>{tracks?.length ?? "—"}</strong>Tracks</button>
    </div>
    <div className="pc-columns">{columns[layout].map((column, index) =>
      <div key={index}>{column.map(id => <div key={id} data-card={id}>{cards[id]}</div>)}</div>
    )}</div>
  </div>;
}
