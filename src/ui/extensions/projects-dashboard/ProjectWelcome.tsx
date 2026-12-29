import { useEffect, useState, useSyncExternalStore } from "react";
import { ArrowUpRight, Compass, Folder, Plus, Sparkles } from "lucide-react";
import { useLensRuntime } from "@/runtime";
import { Button } from "@/ui/design/primitives";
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
};
type Suggestions = { folders: string[]; harnesses: string[] };

/** An invitation in the workspace: one sentence and one button. No wizard blocks navigation.
 * Suggestions never leave the guide behind it. */
export function ProjectWelcome(props: Props) {
  const runtime = useLensRuntime();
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

  function openGuide() {
    setGuide(true);
    setDiscover(true);
  }

  if (guide) return <SetupGuide {...props} suggestions={probe ? suggestions : null} onExit={() => setGuide(false)} />;
  const help = <Button className="pc-welcome-help" size="sm" variant="ghost" onClick={openGuide}>
    <Sparkles aria-hidden="true" size={14} />What can Lens do?
  </Button>;
  if (props.projects.length) return help;
  return <section className="pc-first-quiet" aria-label="Welcome to Lens">
    <h1>Your first project</h1>
    <p>It brings repositories, people and decisions together. A name is enough to start.</p>
    <Button variant="primary" onClick={() => openOverlay({ kind: "create-project" })}><Plus aria-hidden="true" />New project</Button>
    {help}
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
