import type { LayoutPort } from "@/ports/layout/LayoutPort";
import { currentPaneLeaf, findSurfaceRegion, leafTabIds, surfaceIdsInTree, type WorkbenchLayoutState } from "@/ui/workbench/protocol";

/** The tabs that stand in one strip with it, and which pane of the center that is. */
export function stripOf(state: WorkbenchLayoutState, id: string): { region: "main" | "right"; leafId?: string; tabs: string[] } | null {
  const region = findSurfaceRegion(state, id);
  if (region === "right") {
    return { region, tabs: surfaceIdsInTree(state.regions.right.tree).filter((one) => state.surfaces[one]?.presentation !== "inspector") };
  }
  const leaf = region === "main" ? currentPaneLeaf(state, id) : null;
  return leaf ? { region: "main", leafId: leaf.id, tabs: leafTabIds(leaf) } : null;
}

/** Without a mouse: a tab goes one place further, and past the end of its strip over to the other side. */
export function stepTab(port: Pick<LayoutPort, "state" | "getState" | "placeTab">, id: string, step: -1 | 1): void {
  const state = port.getState?.() ?? port.state;
  const strip = stripOf(state, id);
  if (!strip) return;
  const { region, leafId, tabs } = strip;
  const at = tabs.indexOf(id);
  const next = at + step;
  if (next >= 0 && next < tabs.length) port.placeTab?.(id, { region, leafId, before: step < 0 ? tabs[next] : tabs[next + 1] ?? null });
  else if (region === "main" && step > 0) port.placeTab?.(id, { region: "right", before: surfaceIdsInTree(state.regions.right.tree).find((one) => state.surfaces[one]?.presentation !== "inspector") ?? null });
  else if (region === "right" && step < 0) port.placeTab?.(id, { region: "main" });
  queueMicrotask(() => [...document.querySelectorAll<HTMLElement>("button[data-drag-tab]")].find((tab) => tab.dataset.dragTab === id)?.focus());
}
