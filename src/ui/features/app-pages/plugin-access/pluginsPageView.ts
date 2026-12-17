import type { ViewRef } from "@/stores/workbench/navigation/viewRef";
import type { WorkbenchLayoutState } from "@/ui/workbench/protocol";
import {
  activeWorkbenchViewIdFromSnapshot,
  requestWorkbenchViewDeactivation,
} from "@/ui/workbench/routing";

/** T-1771: plugin access lives on the Plugins marketplace page (app page "extensions"). */
export const PLUGINS_PAGE_VIEW: ViewRef = { kind: "app-page", page: "extensions" };

/** Settings > Plugins page id before T-1771; old links to it redirect to the Plugins page. */
export const LEGACY_PLUGINS_SETTINGS_PAGE = "plugins";

/** Whether the Plugins page is already the main view (a review then needs no Back target). */
export function isPluginsPageMain(state: WorkbenchLayoutState): boolean {
  if (activeWorkbenchViewIdFromSnapshot()) return false;
  const id = state.regions.main?.activeSurfaceId;
  const surface = id ? state.surfaces[id] : undefined;
  return surface?.kind === "page" && surface.params?.contributionId === "extensions";
}

/** Show the Plugins page, leaving a takeover (e.g. Settings) first so its
 * restored layout does not cover the page. */
export function showPluginsPage(navigate: (ref: ViewRef) => void): void {
  const takeover = activeWorkbenchViewIdFromSnapshot();
  if (!takeover) {
    navigate(PLUGINS_PAGE_VIEW);
    return;
  }
  requestWorkbenchViewDeactivation(takeover);
  window.requestAnimationFrame(() => navigate(PLUGINS_PAGE_VIEW));
}
