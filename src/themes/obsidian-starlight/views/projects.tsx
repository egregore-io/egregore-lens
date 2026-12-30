import type { ProjectsOffer, ProjectsView } from "@/ui/extensions/projects-dashboard/ProjectsPlace";
import { partsOfLens } from "@/ui/theme-views/lens";
import "./views.css";
import "./projects.css";

const { About, Back, Face, Facts, Few, Go, Menu, Needs, Now, Picture, Scroll, Tickets, Week } = partsOfLens<ProjectsOffer>();
type Today = Extract<ProjectsView, { project: null }>;
type Project = Exclude<ProjectsView, Today>;

export default function Projects(view: ProjectsView) {
  return view.project ? <OneProject {...view} /> : <AllProjects {...view} />;
}

/** A wide landscape with what needs the person at its foot, and below it a place for every project. */
function AllProjects({ sentence, line, matters, projects, still, working, open }: Today) {
  return <div className="sl-view sl-projects" data-calm={!matters || undefined}>
    <Scroll label="Today">
      <header className="sl-vista">
        <Picture kind="backdrop" name="today" />
        <div className="sl-vista-words">
          <Menu />
          <h1>{sentence}</h1>
          <p>{line}</p>
          <Facts />
        </div>
      </header>
      {matters > 0 && <section className="sl-projects-needs" aria-label="Needs you"><Needs /></section>}
      {projects.length > 0 && <section className="sl-projects-covers">
        <h2>Projects</h2>
        <Few of={projects} find={(project) => project.name} className="sl-covers">{(project) => <button key={project.id} type="button" title={project.name} onClick={() => open(project.id)}>
          <Picture kind="project" index={project.cover} />
          <b>{project.name}</b>
          <small>{project.needs ? <em>{project.needs} waiting for you</em> : project.line}</small>
          {project.working.length > 0 && <span role="img" aria-label={`At work: ${project.working.map((agent) => agent.name).join(", ")}`}>
            {project.working.slice(0, 3).map((agent) => <Face key={agent.key} of={agent} />)}
          </span>}
        </button>}</Few>
      </section>}
      {still.length + working.length > 0 && <div className="sl-projects-rest">
        {working.length > 0 && <section>
          <h2>At work <small>{working.length}</small></h2>
          <Few of={working} find={(agent) => `${agent.name} ${agent.text} ${agent.note}`} className="sl-rows">{(agent) => <button key={agent.key} type="button" onClick={agent.open} title={agent.text}>
            <Face of={agent} /><b>{agent.name}</b><span>{agent.text === agent.name ? "" : agent.text}</span><small>{agent.note}</small>
          </button>}</Few>
        </section>}
        {still.length > 0 && <section>
          <h2>Stands still <small>{still.length}</small></h2>
          <Few of={still} find={(one) => `${one.text} ${one.note}`} className="sl-rows">{(one) => <button key={one.key} type="button" disabled={!one.open} onClick={one.open} title={one.text}>
            <i /><span>{one.text}</span><small>{one.note}</small>
          </button>}</Few>
        </section>}
      </div>}
    </Scroll>
  </div>;
}

/** One project: its own place over the whole width, and what it holds on plates below. */
function OneProject({ project, needs }: Project) {
  return <div className="sl-view sl-projects sl-project">
    <Scroll label={`About ${project.name}`}>
      <header className="sl-vista" data-long={project.name.length > 24 ? "" : undefined}>
        <Picture kind="project" index={project.cover} />
        <div className="sl-vista-words">
          <Back />
          <h1><Menu /></h1>
          <Now />
          <Facts />
          <Go />
        </div>
      </header>
      {needs && <section className="sl-projects-needs" aria-label="Needs you in this project"><Needs /></section>}
      <div className="sl-project-plates"><Tickets /><Week /><About /></div>
    </Scroll>
  </div>;
}
