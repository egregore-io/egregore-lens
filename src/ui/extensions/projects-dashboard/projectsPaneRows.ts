import type { PanePickerRow, PanePickerSource } from "@/ui/workbench/protocol/panePickerSource";
import { LENS_PROJECTS_REFRESH_EVENT } from "@/lib/protocol";
import { relativeTimeWords } from "@/ui/design/utils/relativeTime";
import { currentProjects, evictProjectsListCache, getCachedProjectsList, readProjectsListCached, type ProjectMeta } from "@/ui/extensions/host";

const SHOWN = 3;
/** A project changed since its list was read. Heard also while the page is closed, so that it need not read at each opening. */
let changed = false;
let hears = false;

const known = () => (getCachedProjectsList(currentProjects()) ?? []).filter(({ status }) => status !== "archived");
const rowOf = ({ id, name, updated_at }: ProjectMeta): PanePickerRow => ({
  id,
  label: name,
  ...(updated_at ? { note: relativeTimeWords(updated_at) } : {}),
  open: () => ({ surfaceId: "projects-dashboard", title: name, params: { projectId: id } }),
});
const latestFirst = (projects: readonly ProjectMeta[]) => [...projects].sort((a, b) => b.updated_at - a.updated_at);

/** The page "New pane" shows the projects that changed last. */
export const projectsPaneRows: PanePickerSource = {
  read: () => ({ all: "All projects", rows: latestFirst(known()).slice(0, SHOWN).map(rowOf) }),
  subscribe(_place, listener) {
    const projects = currentProjects();
    let over = false;
    const read = (event?: Event) => {
      if (event) evictProjectsListCache(projects, event);
      changed = false;
      readProjectsListCached(projects).then(() => { if (!over) listener(); }, () => {
        // The folder stays without rows and still opens the list, which says what is wrong.
        changed = true;
      });
    };
    if (!hears) {
      hears = true;
      window.addEventListener(LENS_PROJECTS_REFRESH_EVENT, () => { changed = true; });
    }
    if (changed || !getCachedProjectsList(projects)) read();
    window.addEventListener(LENS_PROJECTS_REFRESH_EVENT, read);
    return () => {
      over = true;
      window.removeEventListener(LENS_PROJECTS_REFRESH_EVENT, read);
    };
  },
};
