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

/** The leaf of a calendar for today. */
function Leaf() {
  const now = new Date(), say = (part: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("en", part).format(now);
  return <time className="pp-leaf" dateTime={`${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}`}><b>{now.getDate()}</b><span>{say({ month: "long" })}<br />{say({ weekday: "long" })}</span></time>;
}

/** On the left page the day and what is pinned to it, on the right one the photographs of the projects. */
function AllProjects({ sentence, line, reading, matters, projects, still, working, open }: Today) {
  const first = [...projects.filter((project) => project.needs), ...projects.filter((project) => !project.needs)];
  return <div className="pp-view pp-projects">
    <Scroll label="Today"><div className="pp-spread">
      <section className="pp-page" data-left="" aria-label="Today">
        <Menu />
        <header className="pp-day"><Leaf /><div><h1>{sentence}</h1><p>{line}</p></div></header>
        <Facts />
        {matters > 0 && <section className="pp-needs" aria-label="Needs you"><Needs /></section>}
        {working.length > 0 && <section>
          <h2>At work<small>{working.length}</small></h2>
          <Few of={working} find={(agent) => `${agent.name} ${agent.text} ${agent.note}`} className="pp-rows">{(agent) => <button key={agent.key} type="button" onClick={agent.open} title={agent.text}>
            <Face of={agent} /><b>{agent.name}</b><span>{agent.text === agent.name ? "" : agent.text}</span><small>{agent.note}</small>
          </button>}</Few>
        </section>}
      </section>
      <section className="pp-page" data-right="" aria-label="Projects">
        <h2>Projects</h2>
        {projects.length > 0 ? <Few of={first} find={(project) => project.name} className="pp-album">{(project) => <button key={project.id} type="button" title={project.name} onClick={() => open(project.id)}>
          <Picture kind="project" index={project.cover} />
          <b>{project.name}</b>
          <small>{project.needs ? <em>{project.needs} waiting for you</em> : project.line}</small>
          {project.working.length > 0 && <span role="img" aria-label={`At work: ${project.working.map((agent) => agent.name).join(", ")}`}>
            {project.working.slice(0, 3).map((agent) => <Face key={agent.key} of={agent} />)}
          </span>}
        </button>}</Few> : !reading && <p>No projects yet.</p>}
        {still.length > 0 && <section className="pp-strip">
          <h3>Stands still<small>{still.length}</small></h3>
          <Few of={still} find={(one) => `${one.text} ${one.note}`} className="pp-rows">{(one) => <button key={one.key} type="button" disabled={!one.open} onClick={one.open} title={one.text}>
            <span>{one.text}</span><small>{one.note}</small>
          </button>}</Few>
        </section>}
      </section>
    </div></Scroll>
  </div>;
}

/** One project: its photograph and its words on the left page, what it holds on the right one. */
function OneProject({ project, needs }: Project) {
  return <div className="pp-view pp-projects">
    <Scroll label={`About ${project.name}`}><div className="pp-spread">
      <section className="pp-page" data-left="" aria-label="The project">
        <Back />
        <div className="pp-cover"><Picture kind="project" index={project.cover} /></div>
        <h1><Menu /></h1>
        <Now /><Facts /><Go />
      </section>
      <section className="pp-page pp-project-holds" data-right="" aria-label="What it holds">
        {needs && <section className="pp-needs" aria-label="Needs you in this project"><Needs /></section>}
        <Tickets /><Week /><About />
      </section>
    </div></Scroll>
  </div>;
}
