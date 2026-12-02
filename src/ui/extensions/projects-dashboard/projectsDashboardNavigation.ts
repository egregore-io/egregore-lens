import { useEffect, useState, useSyncExternalStore } from "react";
import type { ViewRef } from "@/ui/extensions/host";
import { extensionSubViewFor } from "@/stores/workbench/navigation/extensionSubView";
import {
  dashboardPlaceFromSubView,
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
// The surface publishes its place (tab and Nerve Center page) here whenever it
// changes; readers subscribe. Until a surface publishes, the place is read
// from the surface's registered Back/Forward adapter (non-reactive), which is
// the same value the navigation head carries.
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

function adapterPlace(): DashboardPlace {
  return dashboardPlaceFromSubView(
    extensionSubViewFor({
      kind: "extension-surface",
      extensionId: PROJECTS_EXTENSION_ID,
      extensionSurfaceId: PROJECTS_DASHBOARD_SURFACE_ID,
    }),
  );
}

function placeKey(place: DashboardPlace): string {
  return JSON.stringify(dashboardSubView(place));
}

/**
 * Where the Control Center of `projectId` is (its tab and Nerve Center page),
 * or null when it is not the one showing (`showing` false). Re-read after
 * every commit of the caller and on every publish.
 */
export function useProjectsDashboardPlace(projectId: string | null, showing: boolean): DashboardPlace | null {
  const current = useSyncExternalStore(subscribe, () => published, () => published);
  // Fallback when the surface does not publish: the adapter's value, checked
  // again one frame after each render (the surface commits its own state
  // after the navigation that re-rendered this reader).
  const [fallbackKey, setFallbackKey] = useState<string>(() => placeKey(adapterPlace()));
  useEffect(() => {
    if (!showing || current) return undefined;
    const check = () => {
      const key = placeKey(adapterPlace());
      setFallbackKey((previous) => (previous === key ? previous : key));
    };
    check();
    if (typeof window === "undefined" || typeof window.requestAnimationFrame !== "function") return undefined;
    const frame = window.requestAnimationFrame(check);
    return () => window.cancelAnimationFrame(frame);
  });
  if (!projectId || !showing) return null;
  if (current) return current.projectId === projectId ? current.place : { tab: "overview", page: null };
  const parsed = JSON.parse(fallbackKey) as Record<string, string> | null;
  return dashboardPlaceFromSubView(parsed);
}

export function resetProjectsDashboardPlaceForTests(): void {
  published = null;
  listeners.clear();
}
