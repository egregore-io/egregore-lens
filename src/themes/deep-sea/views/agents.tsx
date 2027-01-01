import { Monitor } from "lucide-react";
import type { AgentsOffer, AgentsView, ShownAgent, ShownComputer } from "../../../../plugins/lens.nexus/ui/AgentsPlace";
import { partsOfLens } from "@/ui/theme-views/lens";
import { Sculpture } from "../Sculpture";
import "./views.css";
import "./agents.css";

const { Face, Few, Find, List, New, Nobody, Program, Subtitle, Views } = partsOfLens<AgentsOffer>();
/** So many computers have a rope of their own, and so many who work float on each of them. */
const ROPES = 3, FLOATING = [3, 2, 1], AT = [30, 7, 15];
const of = (computer: ShownComputer, ...states: ShownAgent["state"][]) => computer.agents.filter((agent) => states.includes(agent.state));

/** Agents float on ropes, one for each computer: who waits for the person at the top, who works below, and who rests near the ground. */
export default function Agents({ places, nobody, computers, programs }: AgentsView) {
  const first = [...computers].sort((a, b) => of(b, "waiting").length - of(a, "waiting").length || Number(b.here) - Number(a.here)), ropes = first.slice(0, ROPES), further = first.slice(ROPES);
  const shown = ropes.find((one) => one.project), here = computers.find((one) => one.here) ?? computers[0], water = places && !nobody && ropes.length > 0;
  return <div className="ds-view ds-agents" data-water={water ? "" : undefined}>
    <header><h1>Agents</h1><Views /><Subtitle /><span /><Find /><New /></header>
    {nobody ? <Nobody /> : !water ? <List /> : <div className="ds-column">
      <div className="ds-ropes" data-ropes={ropes.length}>{ropes.map((computer, at) => <Rope key={computer.name} of={computer} floating={ropes.length === 1 ? 5 : FLOATING[at]!} at={AT[at]!} />)}</div>
      <footer>
        {further.length > 0 && <nav aria-label="Further computers"><Few of={further} find={({ name }) => name} className="ds-ways">{(computer) => <button key={computer.name} type="button" title={computer.name} onClick={computer.showAll}>
          <Monitor aria-hidden="true" /><span>{computer.name}</span><small>{computer.count}</small>{of(computer, "waiting").length > 0 && <em>{of(computer, "waiting").length} waiting for you</em>}
        </button>}</Few></nav>}
        {here && here.projects.length > 1 && !shown && <nav aria-label="Projects"><Few of={here.projects} find={({ name }) => name} className="ds-ways">{({ id, name, count, working, waiting, open }) => <button key={id} type="button" title={name} onClick={open}
          aria-label={`${name}, ${count} ${count === 1 ? "agent" : "agents"}${working ? `, ${working} working` : ""}${waiting ? `, ${waiting} waiting for you` : ""}`}><span>{name}</span><small>{count}</small></button>}</Few></nav>}
        <nav aria-label="Programs"><Few of={programs} className="ds-ways">{(program) => <button key={program.id} type="button" onClick={program.open} aria-label={`${program.name}, ${program.count} ${program.count === 1 ? "agent" : "agents"}`}>
          <Program of={program} /><span>{program.name}</span><small>{program.count}</small></button>}</Few></nav>
      </footer>
    </div>}
  </div>;
}

/** Whoever waits is always there, however many they are. */
function Rope({ of: computer, floating, at }: { of: ShownComputer; floating: number; at: number }) {
  const { name, count, agents, showAll, project } = computer, all = project?.count ?? count;
  const waits = of(computer, "waiting"), works = of(computer, "working"), rests = agents.filter((agent) => agent.state !== "waiting" && agent.state !== "working");
  const seen = works.slice(0, floating), more = works.length - seen.length, still = all - waits.length - works.length, one = still === 1 ? rests[0] : undefined;
  return <section className="ds-rope" aria-label={name}>
    {waits.length > 0 && <div data-depth="top"><p>{waits.length === 1 ? "Waits for you" : <>Wait for you<b>{waits.length}</b></>}</p><div>{waits.map((agent) => <Buoy key={agent.key} of={agent} />)}</div></div>}
    {works.length > 0 && <div data-depth="middle"><p>At work</p><div>{seen.map((agent) => <Buoy key={agent.key} of={agent} />)}
      {more > 0 && <button type="button" className="ds-buoy" aria-label={`${more} more at work, show all ${all}`} onClick={showAll}><i>{more}</i><span>more at work</span></button>}</div></div>}
    {still > 0 && <div data-depth="low"><p>Rests</p><div>{one ? <Buoy of={one} /> :
      <button type="button" className="ds-buoy" aria-label={`${still} rest, show all ${all}`} onClick={showAll}><i>{still}</i><span>rest</span></button>}</div></div>}
    <div className="ds-rock"><Sculpture form="urchin" at={at} zoom={1.05} moves="touched" /><h2><button type="button" title={name} onClick={showAll}>{project?.name ?? name}</button><small>{all} {all === 1 ? "agent" : "agents"}</small>
      {project && <button type="button" className="lens-view-more" onClick={project.back}>Back</button>}</h2></div>
  </section>;
}

const Buoy = ({ of: agent }: { of: ShownAgent }) => <button type="button" className="ds-buoy" data-state={agent.state} title={`${agent.name}: ${agent.says}`} aria-label={`${agent.name}, ${agent.status}`} onClick={agent.open}>
  <i><Face of={agent} /></i><b>{agent.name}</b><span>{agent.says}</span></button>;
