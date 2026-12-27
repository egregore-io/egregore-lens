import { useEffect, useState, useSyncExternalStore } from "react";
import { ArrowUpRight, BookOpen, Compass, Folder, FolderGit2, Layers, Plus, Sparkles, Users } from "lucide-react";
import { useLensRuntime } from "@/runtime";
import { Button } from "@/ui/design/primitives";
import { ProjectLandscape } from "@/ui/design/ProjectLandscape";
import {
  listRegisteredExtensions,
  listRegisteredProjectIntegrations,
  openOverlay,
  registeredExtensionIsDisabled,
  registeredExtensionsRevision,
  subscribeRegisteredExtensions,
  useNavigationOptional,
  type ProjectMeta,
} from "@/ui/extensions/host";
import { officialProjectIntegration } from "./projectDependencyState";
import { projectsDashboardViewRef } from "./projectsDashboardNavigation";
import "./ProjectWelcome.css";

type Props = {
  projects: readonly Pick<ProjectMeta, "id" | "name">[];
  onOpenProject(id: string): void;
  /** One sentence and one button, for a theme without the landscape. */
  quiet?: boolean;
};
type Suggestions = { folders: string[]; harnesses: string[] };
const VISITED = "lens.projects.welcome.v1";

function firstVisit() {
  try { return !window.localStorage.getItem(VISITED); }
  catch { return true; }
}

/** First visit is an invitation in the workspace. No wizard blocks navigation.
 * Only the local preference is durable. Suggestions never leave this guide. */
export function ProjectWelcome(props: Props) {
  const runtime = useLensRuntime();
  const [first, setFirst] = useState(() => props.projects.length === 0 && firstVisit());
  const [guide, setGuide] = useState(false);
  const [discover, setDiscover] = useState(false);
  const desktop = runtime.info?.kind === "electron-python" || runtime.info?.kind === "tauri-python";
  const probe = desktop ? runtime.projects?.discover : undefined;
  const [suggestions, setSuggestions] = useState<Suggestions | null | undefined>();
  useEffect(() => {
    if (!discover || !probe) return;
    let live = true;
    setSuggestions(undefined);
    void probe().then(value => {
      if (live) setSuggestions(value);
    }).catch(() => {
      if (live) setSuggestions(null);
    });
    return () => { live = false; };
  }, [discover, probe]);

  function enter(manual: boolean) {
    try { window.localStorage.setItem(VISITED, "yes"); } catch { /* private browsing */ }
    setFirst(false);
    setGuide(manual);
    setDiscover(true);
  }

  if (guide) return <SetupGuide {...props} suggestions={probe ? suggestions : null} onExit={() => setGuide(false)} />;
  const help = <Button className="pc-welcome-help" size="sm" variant="ghost" onClick={() => enter(true)}>
    <Sparkles aria-hidden="true" size={14} />What can Lens do?
  </Button>;
  if (props.projects.length) return help;
  if (props.quiet) return <section className="pc-first-quiet" aria-label="Welcome to Lens">
    <h1>Your first project</h1>
    <p>It brings repositories, people and decisions together. A name is enough to start.</p>
    <Button variant="primary" onClick={() => openOverlay({ kind: "create-project" })}><Plus aria-hidden="true" />New project</Button>
    {help}
  </section>;
  return <section className="pc-first" aria-label="Welcome to Lens">
    <div className="pc-welcome-hero">
      <ProjectLandscape index={2} />
      <div className="pc-first-caption"><Layers aria-hidden="true" size={17} />Projects</div>
      <h1>Create your first project</h1>
      <p>Bring repositories, people and decisions together. A name is enough to start.</p>
      <div className="pc-first-actions">
        {first ? <>
          <Button onClick={() => enter(false)}>Hop on</Button>
          <Button variant="secondary" onClick={() => enter(true)}>Set it up</Button>
        </> : <Button onClick={() => openOverlay({ kind: "create-project" })}><Plus size={16} />New project</Button>}
      </div>
    </div>
    <div className="pc-first-steps">
      {([
        [FolderGit2, "Link your work", "Connect one folder or several repositories."],
        [Users, "Bring in agents", "Link someone you know or launch a new agent."],
        [BookOpen, "Set up your library", "Start with a plan, brief or decision."],
      ] as const).map(([Icon, title, hint]) => <div key={title}>
        <span><Icon size={22} aria-hidden="true" /></span><h2>{!first && Icon === FolderGit2
          ? <button type="button" className="pc-setup-link" onClick={() => enter(true)}>{title}</button>
          : title}</h2><p>{hint}</p>
      </div>)}
    </div>
  </section>;
}

function SetupGuide({ projects, onOpenProject, suggestions, onExit }: Props & {
  suggestions?: Suggestions | null;
  onExit(): void;
}) {
  const navigation = useNavigationOptional();
  useSyncExternalStore(subscribeRegisteredExtensions, registeredExtensionsRevision, registeredExtensionsRevision);
  const installed = listRegisteredExtensions().filter(plugin => !registeredExtensionIsDisabled(plugin.id));
  const nexus = officialProjectIntegration(listRegisteredProjectIntegrations(), "nexus")?.extension;
  const harnesses = nexus && installed.some(plugin => plugin.id === nexus.id)
    ? nexus.surfaces.find(surface => surface.preferredSlot === "main" && surface.listed !== false) : undefined;
  const openTools = (harness?: string) => {
    if (nexus && harnesses) navigation?.to({
      kind: "extension-surface", extensionId: nexus.id, extensionSurfaceId: harnesses.id,
      params: harness ? { view: "harness-status", harness } : { view: "harnesses" },
    });
  };

  return (
    <section className="pc-welcome" aria-label="Project setup">
      <div className="pc-welcome-head">
        <Compass aria-hidden="true" size={20} />
        <h2>What can Lens do?</h2>
        <Button size="sm" variant="secondary" onClick={onExit}>Done</Button>
      </div>
      <div className="pc-welcome-steps">
        <section>
          <h3>Organize a project</h3>
          <p>A name is enough to start. Use the Control Center to review work and the Nerve Center for plans and decisions.</p>
          {Boolean(suggestions?.folders.length) && <p>Choose a folder to review it before linking.</p>}
          <div className="pc-welcome-actions">
            <Button size="sm" variant="secondary" onClick={() => openOverlay({ kind: "create-project" })}>Create project</Button>
            {suggestions?.folders.map(path => (
              <Button key={path} size="sm" variant="ghost" title={path} aria-label={path}
                onClick={() => openOverlay({ kind: "create-project", suggestedFolder: path })}>
                <Folder aria-hidden="true" size={14} /><span>{path.split(/[\\/]/).pop()}</span>
              </Button>
            ))}
          </div>
          {suggestions === undefined && <p role="status">Looking for folders and agent tools…</p>}
          {suggestions === null && <p>Desktop suggestions are unavailable. Choose a folder when creating a project.</p>}
          {projects.map(project => (
            <div className="pc-welcome-actions" key={project.id}>
              <Button size="sm" variant="ghost" onClick={() => onOpenProject(project.id)} aria-label={`Open ${project.name}`}>
                <span>{project.name}</span><ArrowUpRight size={14} aria-hidden="true" />
              </Button>
              {navigation && <Button size="sm" variant="ghost" aria-label={`${project.name} settings`}
                onClick={() => navigation.to(projectsDashboardViewRef(project.id, { tab: "roles", page: null }))}>Settings</Button>}
            </div>
          ))}
        </section>
        <section>
          <h3>Work with agents</h3>
          <p>Link an agent to a project or start one with a task. You choose which folders it works in.</p>
          {suggestions?.harnesses.length ? (
            <>
              <p>Tools found on this computer. You may still need to sign in.</p>
              <div className="pc-welcome-actions">
                {suggestions.harnesses.map(harness => harnesses && navigation
                  ? <Button key={harness} size="sm" variant="secondary" onClick={() => openTools(harness)}>{harness}</Button>
                  : <span key={harness}>{harness}</span>)}
              </div>
            </>
          ) : suggestions && <p>No supported tools found on this computer.</p>}
          {navigation && (harnesses
            ? <Button size="sm" variant="ghost" onClick={() => openTools()}>Manage agent tools</Button>
            : <Button size="sm" variant="ghost" onClick={() => navigation.to({ kind: "takeover", viewDefId: "settings", params: {} })}>Open Lens settings</Button>)}
        </section>
        <section>
          <h3>Explore your plugins</h3>
          {!installed.length && <p>No active plugins yet.</p>}
          {installed.map(plugin => {
            const main = plugin.surfaces.find(surface => surface.preferredSlot === "main" && surface.listed !== false);
            return (
              <div key={plugin.id}>
                {navigation && main ? (
                  <Button size="sm" variant="ghost" onClick={() => navigation.to({
                    kind: "extension-surface", extensionId: plugin.id, extensionSurfaceId: main.id, params: {},
                  })}>{plugin.name}<ArrowUpRight size={14} aria-hidden="true" /></Button>
                ) : <strong>{plugin.name}</strong>}
                <p>{plugin.description}</p>
              </div>
            );
          })}
        </section>
      </div>
    </section>
  );
}
