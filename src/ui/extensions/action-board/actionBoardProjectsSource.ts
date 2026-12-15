import { useCallback, useEffect, useRef, useState } from "react";
import { LENS_PROJECTS_REFRESH_EVENT } from "@/lib/protocol";
import {
  createExtensionStorage,
  useProjectsListReader,
  type ProjectMeta,
  type ProjectsListReader,
} from "@/ui/extensions/host";

// --- Projects, for the Projects view ----------------------------------------
//
// The app's projects come through the bundled-extension host door
// (`useProjectsListReader`: the runtime `projects.list` of the runtime this
// view rendered under) and are re-read on the bridged `projects_changed` event
// (`LENS_PROJECTS_REFRESH_EVENT`, C35), the same bridge map that carries the
// Action Board's own change event (C38). One read at a time: events during a
// read fold into one trailing read, so reads resolve in the order they started
// and an older answer can never replace a newer one. Nothing is read or
// listened to after unmount.
//
// Reads belong to a source generation: the reader captured when they started.
// Every read calls exactly that reader, never the global runtime, so another
// provider's or a later-installed runtime's projects never answer it. When the
// reader is replaced, the old generation retires (a late answer from it,
// success or failure, is dropped, and so is its queued trailing read), what it
// had published is no longer shown, and the new reader reads at once. With no
// reader (no runtime) nothing is read and the status is `unavailable`.

type ProjectsSource = ProjectsListReader | null;

export type ActionBoardProjectsStatus =
  | { state: "loading" }
  | { state: "current" }
  | { state: "stale"; error: string }
  | { state: "unavailable" };

export type ActionBoardProjects = {
  projects: readonly ProjectMeta[];
  status: ActionBoardProjectsStatus;
};

const INITIAL: ActionBoardProjects = { projects: [], status: { state: "loading" } };
const UNAVAILABLE: ActionBoardProjects = { projects: [], status: { state: "unavailable" } };

function failureText(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return String(error || "unknown error");
}

export function useActionBoardProjects(enabled = true): ActionBoardProjects {
  const reader = useProjectsListReader();
  const source: ProjectsSource = enabled ? reader : null;
  // What was published, and for which source; another source's values are
  // never returned.
  const [state, setState] = useState<{ source: ProjectsSource; value: ActionBoardProjects }>(() => ({
    source,
    value: INITIAL,
  }));

  useEffect(() => {
    // No runtime: no read, no listener (never the global runtime).
    if (!source) return;
    const reader = source;
    // This generation's fence: set when the source is replaced or on unmount.
    let retired = false;
    let reading = false;
    let again = false;

    const publish = (change: (current: ActionBoardProjects) => ActionBoardProjects) =>
      setState((current) => {
        const base = current.source === source ? current.value : INITIAL;
        const value = change(base);
        return current.source === source && value === current.value ? current : { source, value };
      });

    const read = async () => {
      if (reading) {
        again = true;
        return;
      }
      reading = true;
      try {
        do {
          again = false;
          try {
            const result = await reader();
            if (retired) return;
            const next = Array.isArray(result?.projects) ? result.projects : [];
            publish((current) =>
              // Same rows keep the same array, so the outline is not regrouped.
              JSON.stringify(current.projects) === JSON.stringify(next) && current.status.state === "current"
                ? current
                : { projects: next, status: { state: "current" } },
            );
          } catch (error) {
            if (retired) return;
            console.warn("Action Board could not read the projects.", error);
            publish((current) => ({
              projects: current.projects,
              status: { state: "stale", error: failureText(error) },
            }));
          }
        } while (again && !retired);
      } finally {
        reading = false;
      }
    };

    const onProjectsChanged = () => void read();
    window.addEventListener(LENS_PROJECTS_REFRESH_EVENT, onProjectsChanged);
    void read();
    return () => {
      retired = true;
      window.removeEventListener(LENS_PROJECTS_REFRESH_EVENT, onProjectsChanged);
    };
  }, [source]);

  if (!source) return UNAVAILABLE;
  return state.source === source ? state.value : INITIAL;
}

// --- View state ---------------------------------------------------------------
//
// Which groups are collapsed, which projects show their archived tracks and
// the user's empty-groups choice are view state, never task data. They live in
// the Action Board's own extension storage (beside its remembered selection),
// not in the route: they are per group, not part of what the view shows.

const viewStorage = createExtensionStorage("action-board");
const PREFS_KEY = "projects-view:v1";

export type ProjectsViewPrefs = {
  /** Collapse keys of the collapsed groups (`project:<id>`, `track:<id>`, ...). */
  collapsed: readonly string[];
  /** Project ids whose archived tracks are shown. */
  showArchived: readonly string[];
  /** The user's choice; null follows the default (shown unless a filter or search is active). */
  showEmpty: boolean | null;
};

const DEFAULT_PREFS: ProjectsViewPrefs = { collapsed: [], showArchived: [], showEmpty: null };

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

let cachedPrefs: { raw: string | null; prefs: ProjectsViewPrefs } | null = null;

export function readProjectsViewPrefs(): ProjectsViewPrefs {
  let raw: string | null = null;
  try {
    raw = viewStorage.readText(PREFS_KEY);
  } catch {
    return DEFAULT_PREFS;
  }
  if (cachedPrefs && cachedPrefs.raw === raw) return cachedPrefs.prefs;
  const parsed = viewStorage.readJson<Record<string, unknown> | null>(PREFS_KEY, null);
  const prefs: ProjectsViewPrefs =
    parsed && typeof parsed === "object"
      ? {
          collapsed: stringList(parsed.collapsed),
          showArchived: stringList(parsed.showArchived),
          showEmpty: typeof parsed.showEmpty === "boolean" ? parsed.showEmpty : null,
        }
      : DEFAULT_PREFS;
  cachedPrefs = { raw, prefs };
  return prefs;
}

export function useProjectsViewPrefs(): [
  ProjectsViewPrefs,
  (update: (current: ProjectsViewPrefs) => ProjectsViewPrefs) => void,
] {
  const [prefs, setPrefs] = useState<ProjectsViewPrefs>(readProjectsViewPrefs);
  const prefsRef = useRef(prefs);
  prefsRef.current = prefs;

  useEffect(() => {
    const refresh = () => setPrefs(readProjectsViewPrefs());
    const unsubscribe = viewStorage.subscribe(PREFS_KEY, refresh);
    refresh();
    return unsubscribe;
  }, []);

  const update = useCallback((change: (current: ProjectsViewPrefs) => ProjectsViewPrefs) => {
    const next = change(prefsRef.current);
    prefsRef.current = next;
    // Reading back what was just written returns this same object.
    cachedPrefs = { raw: JSON.stringify(next), prefs: next };
    setPrefs(next);
    // A storage failure keeps the choice in this view only; it is logged.
    try {
      viewStorage.writeJson(PREFS_KEY, next);
    } catch (error) {
      console.warn("Action Board could not remember the Projects view state.", error);
    }
  }, []);

  return [prefs, update];
}
