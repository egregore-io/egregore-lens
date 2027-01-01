import { useEffect, useState } from "react";
import { PageComing } from "@/ui/design/patterns/layout";
import { useProjectsListReader } from "@/ui/extensions/host";
import { ChangesTab } from "./ChangesTab";
import type { ChangesStore } from "./changesStore";

/** The changes of one project in a pane of their own. Without a project it asks which one. */
export function ChangesWindow({ store, projectId, changeKey, onChoose }: { store: ChangesStore; projectId: string; changeKey: string; onChoose(projectId: string): void }) {
  return projectId ? <ChangesTab key={`${projectId}/${changeKey}`} store={store} projectId={projectId} openAt={changeKey} /> : <WhichProject onChoose={onChoose} />;
}

function WhichProject({ onChoose }: { onChoose(projectId: string): void }) {
  const read = useProjectsListReader();
  const [projects, setProjects] = useState<readonly { id: string; name: string }[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [turn, setTurn] = useState(0);
  useEffect(() => {
    let shown = true;
    setFailed(false);
    read?.().then(({ projects: all }) => {
      if (shown) setProjects(all.filter(({ status }) => status !== "archived"));
    }, () => { if (shown) setFailed(true); });
    return () => { shown = false; };
  }, [read, turn]);
  if (failed) {
    return (
      <div className="changes-tab">
        <div className="changes-empty" role="alert">
          <p>Could not read the projects.</p>
          <button type="button" className="changes-btn" onClick={() => setTurn(turn + 1)}>Try again</button>
        </div>
      </div>
    );
  }
  if (!projects) return <PageComing label="Changes" />;
  return (
    <div className="changes-tab">
      <div className="changes-which">
        <h2>{projects.length ? "Changes of which project?" : "No projects yet"}</h2>
        {projects.map(({ id, name }) => <button key={id} type="button" onClick={() => onChoose(id)}>{name}</button>)}
      </div>
    </div>
  );
}
