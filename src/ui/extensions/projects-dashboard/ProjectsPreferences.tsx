import { useEffect, useState, useSyncExternalStore } from "react";
import { ArrowRight, Layers, RotateCcw } from "lucide-react";
import { LENS_PROJECTS_REFRESH_EVENT } from "@/lib/protocol";
import { useLensRuntime } from "@/runtime";
import { Button } from "@/ui/design/primitives";
import { type ProjectMeta, useNavigation } from "@/ui/extensions/host";
import { useHomePins } from "./ProjectsHomeCardsModel";
import { ProjectSync } from "./ProjectPolicies";
import { projectsDashboardViewRef } from "./projectsDashboardNavigation";
import {
  RAIL_DEFAULT, RAIL_MIN, RAIL_MAX, readRailWidth, saveRailWidth, subscribeRailWidth,
} from "./overviewWidth";
import "./projectsPreferences.css";

function General() {
  const { projects } = useLensRuntime();
  const nav = useNavigation();
  const { pins, togglePin } = useHomePins();
  const [pinError, setPinError] = useState(false);
  const [list, setList] = useState<ProjectMeta[]>();
  const [error, setError] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let sequence = 0;
    function reload() {
      const request = ++sequence;
      setError(false);
      setList(undefined);
      void projects.list().then(result => {
        if (request === sequence) setList(result.projects.filter(p => p.status !== "archived"));
      }, () => {
        if (request === sequence) setError(true);
      });
    }
    reload();
    window.addEventListener(LENS_PROJECTS_REFRESH_EVENT, reload);
    return () => {
      sequence++;
      window.removeEventListener(LENS_PROJECTS_REFRESH_EVENT, reload);
    };
  }, [projects, retry]);

  if (error) return <div role="alert">Could not load projects. <Button onClick={() => setRetry(n => n + 1)}>Retry</Button></div>;
  if (!list) return <p role="status">Loading projects…</p>;
  if (!list.length) return <Button onClick={() => nav.to(projectsDashboardViewRef(null))}>Open Project Center</Button>;
  return <>
    <h2 data-settings-row="pinned-projects">Pinned projects <small>This device</small></h2>
    <div className="pp-group">{list.map(p =>
      <button key={p.id} role="switch" aria-checked={pins.has(p.id)} onClick={() => {
          try {
            togglePin(p.id);
            setPinError(false);
          } catch {
            setPinError(true);
          }
        }}>
        <span>{p.name}</span><i aria-hidden="true" />
      </button>)}</div>
    {pinError && <p role="alert">Could not save pins on this device.</p>}
    <h2 data-settings-row="project-links">Open Project Center</h2>
    <div className="pp-group">{list.map(p =>
      <button key={p.id} aria-label={p.name + " Project settings"} onClick={() => nav.to(projectsDashboardViewRef(p.id, { tab: "roles", page: null }))}>
        <Layers aria-hidden="true" /><span>{p.name}</span><small>Project settings</small><ArrowRight aria-hidden="true" />
      </button>)}</div>
  </>;
}

function Appearance() {
  const [failed, setFailed] = useState(false);
  function save(value: number) {
    try {
      saveRailWidth(value);
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }
  const width = useSyncExternalStore(subscribeRailWidth, readRailWidth, readRailWidth);
  return <>
    <h2>Overview</h2>
    {failed && <p role="alert">Could not save the column width.</p>}
    <div className="pp-group" data-settings-row="overview-width">
      <div className="pp-width">
        <label>Overview column width<small>Applies to layouts with a side column.</small>
          <input type="range" min={RAIL_MIN} max={RAIL_MAX} value={width}
            aria-label="Overview column width" aria-valuetext={width + " pixels"}
            onChange={e => save(e.currentTarget.valueAsNumber)} />
        </label>
        <span>{width} px</span>
        <Button variant="ghost" aria-label="Reset width" onClick={() => save(RAIL_DEFAULT)}><RotateCcw /></Button>
      </div>
    </div>
  </>;
}

const panels = { general: "General", appearance: "Appearance", sync: "Sync" };
export function ProjectsPreferences({ section }: { section?: string }) {
  // Hosts predating section routes supply no sectionId.
  const [local, setSelected] = useState("general");
  const selected = section ?? local;
  return <div className="projects-prefs">
    {!section && <>
      <label className="pp-section">Section
        <select value={selected} onChange={e => setSelected(e.target.value)}>
          {Object.entries(panels).map(([key, title]) => <option key={key} value={key}>{title}</option>)}
        </select>
      </label>
      <nav aria-label="Projects preferences">{Object.entries(panels).map(([key, title]) =>
        <button key={key} aria-pressed={selected === key} onClick={() => setSelected(key)}>{title}</button>)}</nav>
    </>}
    {selected === "sync" ? <>
      <h2 data-settings-row="projects-sync">Projects sync</h2>
      <ProjectSync pluginId="lens.projects" name="Projects" workspace />
      <small>Switching to local only keeps your data. Action Board sync is managed separately.</small>
    </> :
      selected === "appearance" ? <Appearance /> : <General />}
  </div>;
}

export function ProjectsPreferencesSurface({ contract }: import("@/ui/extensions/host").ExtensionSurfaceRenderProps) {
  const section = contract.params?.sectionId;
  return <ProjectsPreferences section={typeof section === "string" ? section : undefined} />;
}
