import { Monitor, Users } from "lucide-react";
import type { AgentsOffer, AgentsView, ShownAgent, ShownComputer } from "../../../../plugins/lens.nexus/ui/AgentsPlace";
import { partsOfLens } from "@/ui/theme-views/lens";
import "./views.css";
import "./agents.css";

const { Face, Few, Find, List, New, Nobody, Program, Subtitle, Views } = partsOfLens<AgentsOffer>();
/** A house never grows: these are the windows of the first, the second and the third one. */
const WINDOWS = [6, 4, 2];
const waiting = (computer: ShownComputer) => computer.agents.filter((agent) => agent.state === "waiting").length;

/** Agents live in houses, one for each computer. Its last window counts whoever has none. */
export default function Agents({ places, nobody, computers, programs }: AgentsView) {
  const first = [...computers].sort((a, b) => waiting(b) - waiting(a) || Number(b.here) - Number(a.here)), houses = first.slice(0, WINDOWS.length), further = first.slice(WINDOWS.length);
  const shown = houses.find((one) => one.project), here = computers.find((one) => one.here) ?? computers[0], street = places && !nobody && houses.length > 0;
  return <div className="pp-view pp-agents" data-street={street ? "" : undefined}>
    <header><h1><span className="pp-sign" aria-hidden="true"><Users /></span>Agents</h1><Views /><Subtitle /><span /><Find /><New /></header>
    {nobody ? <Nobody /> : !street ? <List /> : <div className="pp-street">
      <div className="pp-houses">{houses.map((computer, at) => <House key={computer.name} of={computer} windows={WINDOWS[at]!} />)}</div>
      <i className="pp-grass" aria-hidden="true" />
      <footer>
        {further.length > 0 && <nav aria-label="Further computers"><Few of={further} find={({ name }) => name} className="pp-way">{(computer) => <button key={computer.name} type="button" title={computer.name} onClick={computer.showAll}>
          <Monitor aria-hidden="true" /><span>{computer.name}</span><small>{computer.count}</small>{waiting(computer) > 0 && <em>{waiting(computer)} waiting for you</em>}
        </button>}</Few></nav>}
        {here && here.projects.length > 1 && !shown && <nav aria-label="Projects"><Few of={here.projects} find={({ name }) => name} className="pp-way">{({ id, name, count, working, waiting, open }) => <button key={id} type="button" title={name} onClick={open}
          aria-label={`${name}, ${count} ${count === 1 ? "agent" : "agents"}${working ? `, ${working} working` : ""}${waiting ? `, ${waiting} waiting for you` : ""}`}><span>{name}</span><small>{count}</small></button>}</Few></nav>}
        <nav aria-label="Programs"><Few of={programs} className="pp-way">{(program) => <button key={program.id} type="button" onClick={program.open} aria-label={`${program.name}, ${program.count} ${program.count === 1 ? "agent" : "agents"}`}>
          <Program of={program} /><span>{program.name}</span><small>{program.count}</small></button>}</Few></nav>
      </footer>
    </div>}
  </div>;
}

/** Whoever waits for the person always has a window: with many of them the windows scroll. */
function House({ of: { name, count, agents, showAll, project }, windows }: { of: ShownComputer; windows: number }) {
  const all = project?.count ?? count, waits = agents.filter((agent) => agent.state === "waiting"), others = agents.filter((agent) => agent.state !== "waiting");
  const free = Math.max(0, windows - waits.length), seen = others.slice(0, all - waits.length <= free ? free : Math.max(0, free - 1)), rest = all - waits.length - seen.length;
  const used = waits.length + seen.length + (rest ? 1 : 0);
  return <section className="pp-house" data-windows={windows} aria-label={name}>
    <i aria-hidden="true" />
    <div data-scrolls={waits.length >= windows ? "" : undefined}>
      {[...waits, ...seen].map((agent) => <Room key={agent.key} of={agent} />)}
      {rest > 0 && <button type="button" className="pp-room" data-rest="" aria-label={`${rest} more, show all ${all}`} onClick={showAll}><b>{rest}</b><span>more</span></button>}
      {Array.from({ length: Math.max(0, windows - used) }, (_, at) => <i key={at} className="pp-room" data-dark="" aria-hidden="true" />)}
    </div>
    <h2><button type="button" title={name} onClick={showAll}>{project?.name ?? name}</button>{project && <button type="button" className="lens-view-more" onClick={project.back}>Back</button>}</h2>
  </section>;
}

const Room = ({ of: agent }: { of: ShownAgent }) => <button type="button" className="pp-room" data-state={agent.state} title={`${agent.name}: ${agent.says}`} aria-label={`${agent.name}, ${agent.status}`} onClick={agent.open}>
  <Face of={agent} /><b>{agent.name}</b><span>{agent.says}</span></button>;
