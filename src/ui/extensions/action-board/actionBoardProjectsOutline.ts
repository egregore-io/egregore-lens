import { isDone, isDropped } from "./actionBoardColumns";
import type { ActionTrack } from "@/runtime/types/projects";
import {
  KANBAN_STATUSES,
  byTriageOrder,
  filterActionItems,
  projectTracks,
  type ActionFilter,
  type ActionItem,
} from "./actionBoardModel";

/**
 * The Projects view's grouping: project, then the project's tracks, then
 * tasks. Pure and synchronous; the view memoises it over the store's
 * structurally shared items and tracks, and task objects pass through
 * unchanged so a memoised row keeps its identity.
 *
 * Rules (C37, "Projects view"):
 * - Projects come in the given order (the app's project order). A task whose
 *   project id is not in that list keeps a group of its own after them, named
 *   from the task, so no task is lost while the list loads or lags.
 * - Inside a project: its active tracks in track order, then its archived
 *   tracks only when asked for that project, then "No track" (only if it has
 *   tasks). A task whose track is not known (yet) is under "No track".
 * - "No project" (last): every task with no project id, a project name alone
 *   included (the C37 fall-through rule).
 * - Cancelled tasks are neither counted nor listed, as in the list view.
 * - The board filter and search apply exactly as in the list view.
 * - A group with no task to show is kept only while `showEmpty` is on; an
 *   empty project then carries no track groups, only its `empty` reason.
 */

export type ProjectsOutlineProject = { id: string; name: string; color?: string | null };

export type OutlineCounts = { open: number; done: number; total: number };

export type OutlineTaskGroup = {
  /** Collapse key: `track:<id>` or `none:<projectId>`. */
  key: string;
  track: ActionTrack | null;
  items: ActionItem[];
  counts: OutlineCounts;
};

export type OutlineProjectGroup = {
  /** Collapse key: `project:<id>`. */
  key: string;
  project: ProjectsOutlineProject;
  /** False when the project is known only from its tasks' project id. */
  listed: boolean;
  counts: OutlineCounts;
  groups: OutlineTaskGroup[];
  archivedTracks: number;
  showArchived: boolean;
  /** Why no task is shown: it has none, or the filter left none; else null. */
  empty: "none" | "filtered" | null;
};

export type OutlineLooseGroup = {
  key: "noproject";
  items: ActionItem[];
  counts: OutlineCounts;
};

export type ProjectsOutline = {
  /** A board filter or search narrows the tasks. */
  filtering: boolean;
  projects: OutlineProjectGroup[];
  noProject: OutlineLooseGroup | null;
};

export type ProjectsOutlineInput = {
  items: readonly ActionItem[];
  projects: readonly ProjectsOutlineProject[];
  tracks: readonly ActionTrack[];
  filter: ActionFilter;
  search: string;
  /** Project ids whose archived tracks are shown. */
  showArchived: ReadonlySet<string>;
  showEmpty: boolean;
};

export const NO_PROJECT_KEY = "noproject";

export function projectGroupKey(projectId: string) {
  return `project:${projectId}`;
}

export function trackGroupKey(trackId: string) {
  return `track:${trackId}`;
}

export function noTrackGroupKey(projectId: string) {
  return `none:${projectId}`;
}

const STATUS_RANK = new Map(KANBAN_STATUSES.map((status, index) => [status, index] as const));

function byListOrder(a: ActionItem, b: ActionItem) {
  const statusDelta = (STATUS_RANK.get(a.status) ?? 0) - (STATUS_RANK.get(b.status) ?? 0);
  return statusDelta || byTriageOrder(a, b);
}

function countsOf(items: readonly ActionItem[]): OutlineCounts {
  let done = 0;
  for (const item of items) if (isDone(item)) done += 1;
  return { open: items.length - done, done, total: items.length };
}

function sorted(items: ActionItem[]): ActionItem[] {
  return items.sort(byListOrder);
}

export function buildProjectsOutline({
  items,
  projects,
  tracks,
  filter,
  search,
  showArchived,
  showEmpty,
}: ProjectsOutlineInput): ProjectsOutline {
  const filtering = filter !== "all" || search.trim() !== "";
  const listedTasks = items.filter((item) => !isDropped(item));
  const shown = filterActionItems(listedTasks, {
    filter,
    routeProject: "",
    routeProjectId: "",
    search,
  });

  const projectsWithTasks = new Set(listedTasks.map((item) => item.egregoreProjectId).filter(Boolean));
  const shownByProject = new Map<string, ActionItem[]>();
  const loose: ActionItem[] = [];
  for (const item of shown) {
    if (!item.egregoreProjectId) {
      loose.push(item);
      continue;
    }
    const bucket = shownByProject.get(item.egregoreProjectId);
    if (bucket) bucket.push(item);
    else shownByProject.set(item.egregoreProjectId, [item]);
  }

  // Projects in the given order, then the ids known only from tasks.
  const listedIds = new Set(projects.map((project) => project.id));
  const unlisted = new Map<string, ProjectsOutlineProject>();
  for (const item of listedTasks) {
    const id = item.egregoreProjectId;
    if (!id || listedIds.has(id) || unlisted.has(id)) continue;
    unlisted.set(id, { id, name: item.project || "Unknown project" });
  }
  const ordered: Array<{ project: ProjectsOutlineProject; listed: boolean }> = [
    ...projects.map((project) => ({ project, listed: true })),
    ...[...unlisted.values()]
      .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
      .map((project) => ({ project, listed: false })),
  ];

  const groups: OutlineProjectGroup[] = [];
  for (const { project, listed } of ordered) {
    const projectItems = shownByProject.get(project.id) ?? [];
    const ofProject = projectTracks(tracks, project.id);
    const archivedTracks = ofProject.filter((track) => track.state === "archived").length;
    const showArchivedHere = showArchived.has(project.id);
    const base = {
      key: projectGroupKey(project.id),
      project,
      listed,
      counts: countsOf(projectItems),
      archivedTracks,
      showArchived: showArchivedHere,
    };
    if (projectItems.length === 0) {
      if (showEmpty) {
        groups.push({
          ...base,
          groups: [],
          empty: projectsWithTasks.has(project.id) ? "filtered" : "none",
        });
      }
      continue;
    }

    const known = new Set(ofProject.map((track) => track.id));
    const byTrack = new Map<string, ActionItem[]>();
    const noTrack: ActionItem[] = [];
    for (const item of projectItems) {
      if (item.trackId && known.has(item.trackId)) {
        const bucket = byTrack.get(item.trackId);
        if (bucket) bucket.push(item);
        else byTrack.set(item.trackId, [item]);
      } else {
        noTrack.push(item);
      }
    }

    const visibleTracks = [
      ...ofProject.filter((track) => track.state === "active"),
      ...(showArchivedHere ? ofProject.filter((track) => track.state === "archived") : []),
    ];
    const taskGroups: OutlineTaskGroup[] = [];
    for (const track of visibleTracks) {
      const trackItems = sorted(byTrack.get(track.id) ?? []);
      if (trackItems.length === 0 && !showEmpty) continue;
      taskGroups.push({
        key: trackGroupKey(track.id),
        track,
        items: trackItems,
        counts: countsOf(trackItems),
      });
    }
    if (noTrack.length > 0) {
      sorted(noTrack);
      taskGroups.push({
        key: noTrackGroupKey(project.id),
        track: null,
        items: noTrack,
        counts: countsOf(noTrack),
      });
    }
    groups.push({ ...base, groups: taskGroups, empty: null });
  }

  return {
    filtering,
    projects: groups,
    noProject:
      loose.length > 0
        ? { key: NO_PROJECT_KEY, items: sorted(loose), counts: countsOf(loose) }
        : null,
  };
}
