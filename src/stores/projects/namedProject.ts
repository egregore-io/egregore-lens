import { useEffect, useState } from "react";
import { LENS_PROJECTS_REFRESH_EVENT } from "@/lib/protocol";
import { useLensRuntimeOptional } from "@/runtime/LensRuntimeProvider";
import { coverIndex, portfolioCovers } from "@/ui/design/ProjectLandscape";
import { evictProjectDetailCache, evictProjectsListCache, getCachedProjectsList, readProjectDetailCached, readProjectsListCached } from "./projectReadCache";

export type NamedProject = Readonly<{ id: string; name: string; /** One of the six covers, as the Projects page shows it. */ cover: number }>;

/** The project that an agent names as its own. Null while it is read, and when there is none of that name. */
export function useNamedProject(name: string | null): NamedProject | null {
  const projects = useLensRuntimeOptional()?.projects ?? null;
  const [found, setFound] = useState<NamedProject | null>(null);
  useEffect(() => {
    if (!projects || !name) { setFound(null); return; }
    let live = true, turn = 0;
    const read = async (event?: Event) => {
      const mine = ++turn;
      if (event) evictProjectsListCache(projects, event);
      const all = (getCachedProjectsList(projects) ?? (await readProjectsListCached(projects)).projects).filter((one) => one.status !== "archived");
      const project = all.find((one) => one.name === name);
      if (project && event) evictProjectDetailCache(projects, project.id, event);
      const chosen = project && (await readProjectDetailCached(projects, project.id)).project?.metadata?.cover;
      if (live && mine === turn) setFound(project ? { id: project.id, name, cover: coverIndex(project.id, chosen || portfolioCovers(all).get(project.id)) } : null);
    };
    // Without an answer there is no picture of a project: the place shows another one.
    const again = (event?: Event) => void read(event).catch(() => { if (live) setFound(null); });
    again();
    window.addEventListener(LENS_PROJECTS_REFRESH_EVENT, again);
    return () => { live = false; window.removeEventListener(LENS_PROJECTS_REFRESH_EVENT, again); };
  }, [projects, name]);
  return found;
}
