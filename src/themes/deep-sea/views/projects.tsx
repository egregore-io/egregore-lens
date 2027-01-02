import type { ProjectsOffer, ProjectsView } from "@/ui/extensions/projects-dashboard/ProjectsPlace";
import { partsOfLens } from "@/ui/theme-views/lens";
import { Cover } from "../covers";
import { Sculpture } from "../Sculpture";
import "./views.css";
import "./projects.css";

const { About, Back, Face, Facts, Few, Go, Menu, Needs, Now, Scroll, Tickets, Week } = partsOfLens<ProjectsOffer>();
type Today = Extract<ProjectsView, { project: null }>;
type Project = Exclude<ProjectsView, Today>;

export default function Projects(view: ProjectsView) {
  return view.project ? <OneProject {...view} /> : <AllProjects {...view} />;
}

/** At the surface what needs the person, below it the projects at their depth, and on the ground what stands still. */
function AllProjects({ sentence, line, reading, matters, projects, still, working, open }: Today) {
  const first = [...projects.filter((project) => project.needs), ...projects.filter((project) => !project.needs)];
  return <div className="ds-view ds-projects" data-matters={matters || undefined}>
    <Scroll label="Today">
      <section className="ds-surface" aria-label="Today">
        <Sculpture className="ds-surface-wave" form="wave" at={26} zoom={1.5} x={.56} y={.02} />
        <header><Menu /><h1>{sentence}</h1><p>{line}</p><Facts /></header>
        {matters > 0 && <section className="ds-needs" aria-label="Needs you"><Needs /></section>}
        {working.length > 0 && <section className="ds-lay ds-working">
          <h2>At work<small>{working.length}</small></h2>
          <Few of={working} find={(agent) => `${agent.name} ${agent.text} ${agent.note}`} className="ds-rows">{(agent) => <button key={agent.key} type="button" onClick={agent.open} title={agent.text}>
            <Face of={agent} /><b>{agent.name}</b><span>{agent.text === agent.name ? "" : agent.text}</span><small>{agent.note}</small>
          </button>}</Few>
        </section>}
      </section>
      <section className="ds-deep" aria-label="Projects">
        {projects.length > 0 ? <Few of={first} find={(project) => project.name} className="ds-forms">{(project) => <button key={project.id} type="button" title={project.name} onClick={() => open(project.id)}>
          <Cover of={project.cover} moves="touched" />
          <b>{project.name}</b>
          <small>{project.needs ? <em>{project.needs} waiting for you</em> : project.line}</small>
          {project.working.length > 0 && <span role="img" aria-label={`At work: ${project.working.map((agent) => agent.name).join(", ")}`}>
            {project.working.slice(0, 3).map((agent) => <Face key={agent.key} of={agent} />)}
          </span>}
        </button>}</Few> : !reading && <div className="ds-empty"><Sculpture form="scallop" at={19} zoom={1.1} /><h2>No projects yet</h2></div>}
      </section>
      {still.length > 0 && <section className="ds-ground">
        <h3>Stands still<small>{still.length}</small></h3>
        <Few of={still} find={(one) => `${one.text} ${one.note}`} className="ds-rows">{(one) => <button key={one.key} type="button" disabled={!one.open} onClick={one.open} title={one.text}>
          <span>{one.text}</span><small>{one.note}</small>
        </button>}</Few>
      </section>}
    </Scroll>
  </div>;
}

/** One project: its sculpture with its words beside it, and what it holds on plates. */
function OneProject({ project, needs }: Project) {
  return <div className="ds-view ds-projects" data-one="">
    <Scroll label={`About ${project.name}`}>
      <div className="ds-one">
        <section className="ds-one-project" aria-label="The project">
          <Back />
          <Cover of={project.cover} />
          <h1><Menu /></h1>
          <Now /><Facts /><Go />
        </section>
        <section className="ds-holds" aria-label="What it holds">
          {needs && <section className="ds-needs" aria-label="Needs you in this project"><Needs /></section>}
          <Tickets /><Week /><About />
        </section>
      </div>
    </Scroll>
  </div>;
}
