import { paneSplittingEnabled } from "@/lib/buildFeatures";
import { leafTabIds, tabPlacementKindOf, treeLeaves } from "./paneTabs";
import type { RegionId, RegionLayout, TileLeaf, TileNode, WorkbenchLayoutState } from "./tiling";

// ---------------------------------------------------------------------------
// A layout that holds split panes, where panes do not split: the tabs of the
// panes come together in one pane per region, left to right and top to bottom.
// The bottom pane of the work area stays when it holds a terminal. No tab is
// dropped. The result is an ordinary layout that any version can read.
// ---------------------------------------------------------------------------

type Surfaces = WorkbenchLayoutState["surfaces"];

/** Every tab of `leaves` (and `more` behind them) in the first pane. `shown` is in front when it is one of them. */
function onePane(leaves: TileLeaf[], shown: string | null | undefined, more: string[] = []): TileLeaf {
  const [first] = leaves;
  if (leaves.length === 1 && more.length === 0) return first!;
  const tabs = [...new Set([...leaves.flatMap(leafTabIds), ...more])];
  return {
    ...first!,
    surfaceId: shown && tabs.includes(shown) ? shown : first!.surfaceId,
    tabSurfaceIds: tabs.length > 1 ? tabs : undefined,
  };
}

/** The tree without splits. In main the bottom pane stays, with its terminals only. */
function treeTogether(
  tree: TileNode,
  regionId: RegionId,
  active: string | null | undefined,
  surfaces: Surfaces,
): TileNode {
  if (tree.type === "leaf") return tree;
  const isTerminal = (id: string) => {
    const surface = surfaces[id];
    return surface !== undefined && tabPlacementKindOf(surface) === "terminal";
  };
  if (regionId === "main" && tree.direction === "column") {
    const upper = treeLeaves(tree.children[0]);
    const lower = treeLeaves(tree.children[1]);
    const above = new Set(upper.flatMap(leafTabIds));
    const below = [...new Set(lower.flatMap(leafTabIds))].filter((id) => !above.has(id));
    const terminals = below.filter(isTerminal);
    if (terminals.length > 0) {
      const others = below.filter((id) => !isTerminal(id));
      if (upper.length === 1 && lower.length === 1 && others.length === 0) return tree;
      const shown = [active, ...lower.map((leaf) => leaf.surfaceId)].find((id) => id && terminals.includes(id));
      return {
        ...tree,
        children: [
          onePane(upper, active, others),
          {
            ...lower[0]!,
            surfaceId: shown ?? terminals[0]!,
            tabSurfaceIds: terminals.length > 1 ? terminals : undefined,
          },
        ],
      };
    }
  }
  return onePane(treeLeaves(tree), active);
}

/**
 * The layout with its split panes brought together: the shown trees, the trees
 * kept for closed regions and the one an expanded pane goes back to. The tabs
 * of main that came together are marked deliberate, so a restore keeps them all.
 */
export function bringSplitsTogether(
  state: WorkbenchLayoutState,
  splitting = paneSplittingEnabled,
): WorkbenchLayoutState {
  if (splitting) return state;
  const cameTogether = new Set<string>();
  const together = (tree: TileNode, regionId: RegionId, active: string | null | undefined): TileNode => {
    const next = treeTogether(tree, regionId, active, state.surfaces);
    if (next !== tree && regionId === "main") {
      for (const id of leafTabIds(treeLeaves(next)[0]!)) cameTogether.add(id);
    }
    return next;
  };

  let regions = state.regions;
  for (const region of Object.values(state.regions)) {
    const tree = region.tree && together(region.tree, region.id, region.activeSurfaceId);
    const previousTree =
      region.previousTree &&
      together(region.previousTree, region.id, region.previousActiveSurfaceId ?? region.activeSurfaceId);
    if (tree === region.tree && previousTree === region.previousTree) continue;
    const next: RegionLayout = { ...region, tree };
    if (previousTree !== undefined) next.previousTree = previousTree;
    regions = { ...regions, [region.id]: next };
  }

  let maximized = state.maximized;
  if (maximized?.restore.tree) {
    const { restore, regionId } = maximized;
    const tree = together(maximized.restore.tree, regionId, restore.activeSurfaceId);
    if (tree !== restore.tree) maximized = { ...maximized, restore: { ...restore, tree } };
  }

  if (regions === state.regions && maximized === state.maximized) return state;
  let surfaces = state.surfaces;
  for (const id of cameTogether) {
    const surface = surfaces[id];
    if (surface && surface.tabbedIn !== true) surfaces = { ...surfaces, [id]: { ...surface, tabbedIn: true } };
  }
  return { ...state, regions, maximized, surfaces };
}

/**
 * Whether main still shows a split that is not the bottom pane: its last
 * terminal closed while another tab was there.
 */
export function bottomPaneLostItsTerminals(state: WorkbenchLayoutState): boolean {
  const tree = state.regions.main.tree;
  if (tree?.type !== "split") return false;
  return !treeLeaves(tree.children[1]).flatMap(leafTabIds).some((id) => {
    const surface = state.surfaces[id];
    return surface !== undefined && tabPlacementKindOf(surface) === "terminal";
  });
}
