import type { CSSProperties } from "react";
import type { AgentsOffer, AgentsView, ShownComputer } from "../../../../plugins/lens.nexus/ui/AgentsPlace";
import { partsOfLens } from "@/ui/theme-views/lens";
import "./views.css";
import "./agents.css";

const { Face, Few, Find, List, New, Nobody, Picture, Program, Subtitle, Views } = partsOfLens<AgentsOffer>();
/** So many stand there with what they do. More of them show their face and name alone. */
const WITH_WORDS = 8;
/** The sky never holds more: whoever has no place in it is one body, and a key to the list. */
const IN_THE_SKY = 14;

/** One moon, and who goes round it. */
export default function Agents({ places, nobody, computers, programs }: AgentsView) {
  const here = computers.find((one) => one.here) ?? computers[0], far = computers.filter((one) => one !== here);
  const total = here?.project?.count ?? here?.count ?? 0, round = here ? here.agents.slice(0, total > IN_THE_SKY ? IN_THE_SKY - 1 : IN_THE_SKY) : [];
  const rest = total - round.length, seats = round.length + (rest ? 1 : 0);
  const sky = places && !nobody && here;
  return <div className="sl-view sl-agents" data-sky={sky ? "" : undefined}>
    {(sky || nobody) && <Picture kind="backdrop" name="agents" calm={!sky} />}
    <header><h1>Agents</h1><Subtitle /><span /><Views /><Find /><New /></header>
    {nobody ? <Nobody /> : !sky ? <List /> : <>
      <div className="sl-agents-sky">
        <div className="sl-agents-orbits" aria-hidden="true"><i /><i /></div>
        <Moon of={here} />
        {round.map((agent, at) => <button key={agent.key} type="button" className="sl-agent" data-state={agent.state} {...seat(at, seats)} title={`${agent.name}: ${agent.says}`} aria-label={`${agent.name}, ${agent.status}`} onClick={agent.open}>
          <Face of={agent} /><b>{agent.name}</b><small><i />{agent.says}</small>
        </button>)}
        {rest > 0 && <button type="button" className="sl-agent sl-agents-rest" {...seat(round.length, seats)} aria-label={`${rest} rest, show all ${total}`} onClick={here.showAll}><b>{rest}</b><span>rest</span></button>}
        {far.map((computer) => <Moon key={computer.name} of={computer} />)}
      </div>
      <footer>
        {here.projects.length > 1 && !here.project && <nav aria-label="Projects">
          <Few of={here.projects} find={({ name }) => name} className="sl-keys">{({ id, name, count, working, waiting, open }) => <button key={id} type="button" title={name} onClick={open}
            aria-label={`${name}, ${count} ${count === 1 ? "agent" : "agents"}${working ? `, ${working} working` : ""}${waiting ? `, ${waiting} waiting for you` : ""}`}><span>{name}</span><small>{count}</small></button>}</Few>
        </nav>}
        <nav aria-label="Programs">
          <Few of={programs} className="sl-keys">{(program) => <button key={program.id} type="button" onClick={program.open} aria-label={`${program.name}, ${program.count} ${program.count === 1 ? "agent" : "agents"}`}>
            <Program of={program} />{program.name}<small>{program.count}</small>
          </button>}</Few>
        </nav>
      </footer>
    </>}
  </div>;
}

/** They stand evenly, now on the one orbit, now on the other. Above and below the moon only the outer one has room. */
function seat(at: number, of: number) {
  const turn = -160 + at * 360 / of, steep = Math.abs(Math.cos(turn * Math.PI / 180)) < .4;
  return { "data-small": of > WITH_WORDS ? "" : undefined, "data-outer": steep || at % 2 ? "" : undefined, style: { "--turn": `${turn}deg` } as CSSProperties };
}

/** A computer: the large moon in the middle, or a small one far away with those who wait or work there. */
function Moon({ of: { name, here, count, agents, showAll, project } }: { of: ShownComputer }) {
  return <div className="sl-moon" data-far={here ? undefined : ""}>
    <Picture kind="computer" name={name} />
    <div>
      <b title={project?.name ?? name}>{project?.name ?? name}</b>
      <small>{project?.count ?? count} {(project?.count ?? count) === 1 ? "agent" : "agents"}</small>
      {project && <button type="button" onClick={project.back}>Back</button>}
      {!here && count > agents.length && <button type="button" onClick={showAll}>Show all</button>}
    </div>
    {!here && <span>{agents.map((agent) => <button key={agent.key} type="button" title={`${agent.name}: ${agent.says}`} aria-label={`${agent.name}, ${agent.status}`} data-state={agent.state} onClick={agent.open}><Face of={agent} /><i /></button>)}</span>}
  </div>;
}
