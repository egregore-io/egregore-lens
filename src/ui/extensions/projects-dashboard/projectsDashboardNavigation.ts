import { useSyncExternalStore } from "react";
import type { ViewRef } from "@/ui/extensions/host";
import {
  dashboardSubView,
  PROJECTS_DASHBOARD_SURFACE_ID,
  type DashboardPlace,
} from "./projectsDashboardSubView";

export const PROJECTS_CENTER_TITLE = "Projects Center";

const PROJECTS_EXTENSION_ID = "lens.projects";

/**
 * The Control Center (or, with no project, Projects Center). With `place` it
 * names one of the Control Center's own views (C-005 sub-view): a tab and, on
 * the Nerve Center tab, the page. Overview with no page is the default view
 * and carries no sub-view, so navigating to it from another tab of the same
 * project lands on Overview (C-015: the project bar's Overview row).
 */
export function projectsDashboardViewRef(
  projectId: string | null | undefined,
  place?: DashboardPlace,
): ViewRef {
  const id = typeof projectId === "string" ? projectId.trim() : "";
  const subView = id && place ? dashboardSubView(place) : null;
  return {
    kind: "extension-surface",
    extensionId: PROJECTS_EXTENSION_ID,
    extensionSurfaceId: PROJECTS_DASHBOARD_SURFACE_ID,
    params: id ? { projectId: id } : {},
    ...(subView ? { subView } : {}),
  };
}

// ---------------------------------------------------------------------------
// The Control Center's current place, for the project bar's "you are here".
//
// The main Control Center publishes its place (tab and Nerve Center page)
// here whenever it changes; readers subscribe. Nothing published: Overview.
// ---------------------------------------------------------------------------

type Published = Readonly<{ projectId: string; place: DashboardPlace }>;

let published: Published | null = null;
const listeners = new Set<() => void>();

/** Called by the Control Center when its project, tab or page changes. */
export function publishProjectsDashboardPlace(projectId: string | null, place: DashboardPlace | null): void {
  const next = projectId && place ? { projectId, place } : null;
  if (JSON.stringify(next) === JSON.stringify(published)) return;
  published = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * Where the Control Center of `projectId` is (its tab and Nerve Center page),
 * or null when it is not the one showing (`showing` false).
 */
export function useProjectsDashboardPlace(projectId: string | null, showing: boolean): DashboardPlace | null {
  const current = useSyncExternalStore(subscribe, () => published, () => published);
  if (!projectId || !showing) return null;
  return current && current.projectId === projectId ? current.place : { tab: "overview", page: null };
}

export function resetProjectsDashboardPlaceForTests(): void {
  published = null;
  listeners.clear();
}
