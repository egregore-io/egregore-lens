// Saved split panes, where panes do not split: one pane per region, every tab kept.
import { describe, expect, it } from "vitest";
import { bottomPaneLostItsTerminals, bringSplitsTogether } from "../bringSplitsTogether";
import { createDefaultLayout, createIdFactory, surfaceIdsInTree } from "../layoutReducer";
import { leafTabIds, treeLeaves } from "../paneTabs";
import type { SurfaceInstance, TileLeaf, TileNode, WorkbenchLayoutState } from "../tiling";

const leaf = (...tabs: string[]): TileLeaf => ({
  id: `leaf-${tabs[0]}`,
  type: "leaf",
  surfaceId: tabs[0]!,
  ...(tabs.length > 1 ? { tabSurfaceIds: tabs } : {}),
});
let splits = 0;
const split = (direction: "row" | "column", a: TileNode, b: TileNode): TileNode => ({
  id: `split-${(splits += 1)}`,
  type: "split",
  direction,
  children: [a, b],
  sizes: [0.7, 0.3],
});
/** Ids that start with "t" are terminals, all others pages. */
const surface = (id: string): SurfaceInstance => ({
  id,
  kind: id.startsWith("t") ? "terminal" : "page",
  title: id,
  closePolicy: "close-leaf",
  regionAffinity: "main",
});

function layout(tree: TileNode, active: string, regionId: "main" | "right" = "main"): WorkbenchLayoutState {
  const base = createDefaultLayout(createIdFactory());
  const surfaces = Object.fromEntries(surfaceIdsInTree(tree).map((id) => [id, surface(id)]));
  return {
    ...base,
    activeRegionId: regionId,
    activeSurfaceId: active,
    surfaces: { ...(regionId === "main" ? {} : base.surfaces), ...surfaces },
    regions: { ...base.regions, [regionId]: { ...base.regions[regionId], mode: "open", tree, activeSurfaceId: active } },
  };
}
const panes = (tree: TileNode | null | undefined) =>
  treeLeaves(tree).map((pane) => ({ shown: pane.surfaceId, tabs: leafTabIds(pane) }));

describe("bringSplitsTogether", () => {
  const three = split("row", leaf("a", "b"), split("column", leaf("c"), leaf("d", "e")));

  it("changes nothing where panes split", () => {
    const state = layout(three, "d");
    expect(bringSplitsTogether(state, true)).toBe(state);
  });

  it("puts every tab in one pane, in reading order, the focused one in front, and marks them", () => {
    const next = bringSplitsTogether(layout(three, "d"), false);
    expect(panes(next.regions.main.tree)).toEqual([{ shown: "d", tabs: ["a", "b", "c", "d", "e"] }]);
    expect(Object.values(next.surfaces).every((item) => item.tabbedIn)).toBe(true);
    expect(Object.keys(next.surfaces)).toHaveLength(5);
    expect(next.activeSurfaceId).toBe("d");
    expect(bringSplitsTogether(next, false)).toBe(next);
  });

  it("keeps the bottom pane with its terminals; its other tabs go behind the tabs of main", () => {
    const bottom = split("row", leaf("t1", "x"), leaf("y", "t2"));
    const tree = split("column", split("row", leaf("a"), leaf("b")), bottom);
    const next = bringSplitsTogether(layout(tree, "t2"), false);
    expect(next.regions.main.tree).toMatchObject({ type: "split", id: tree.id, direction: "column", sizes: [0.7, 0.3] });
    expect(panes(next.regions.main.tree)).toEqual([
      { shown: "a", tabs: ["a", "b", "x", "y"] },
      { shown: "t2", tabs: ["t1", "t2"] },
    ]);
    expect(next.surfaces.y!.tabbedIn).toBe(true);
    expect(next.surfaces.t1!.tabbedIn).toBeUndefined();
    expect(panes(bringSplitsTogether(layout(tree, "y"), false).regions.main.tree)[0]!.shown).toBe("y");
  });

  it("leaves a layout with only the bottom pane as it is", () => {
    const state = layout(split("column", leaf("a", "b"), leaf("t1", "t2")), "a");
    expect(bringSplitsTogether(state, false)).toBe(state);
  });

  it("a lower half without a terminal, and a terminal elsewhere, are ordinary splits", () => {
    expect(panes(bringSplitsTogether(layout(split("column", leaf("a"), leaf("b")), "b"), false).regions.main.tree))
      .toEqual([{ shown: "b", tabs: ["a", "b"] }]);
    expect(panes(bringSplitsTogether(layout(split("row", leaf("a"), leaf("t1")), "a"), false).regions.main.tree))
      .toEqual([{ shown: "a", tabs: ["a", "t1"] }]);
  });

  it("brings the rail together, also with a terminal in its lower half", () => {
    const next = bringSplitsTogether(layout(split("column", leaf("a"), leaf("t1", "b")), "b", "right"), false);
    expect(panes(next.regions.right.tree)).toEqual([{ shown: "b", tabs: ["a", "t1", "b"] }]);
  });

  it("brings together the kept tree of a closed rail and the tree behind an expanded pane", () => {
    const state = layout(three, "a");
    const kept = split("row", leaf("r1"), leaf("r2"));
    const next = bringSplitsTogether({
      ...state,
      surfaces: { ...state.surfaces, r1: surface("r1"), r2: surface("r2") },
      regions: {
        ...state.regions,
        right: { ...state.regions.right, mode: "closed", tree: null, previousTree: kept, previousActiveSurfaceId: "r2" },
      },
      maximized: { surfaceId: "a", regionId: "main", restore: { tree: three, activeSurfaceId: "a" } },
    }, false);
    expect(panes(next.regions.right.previousTree)).toEqual([{ shown: "r2", tabs: ["r1", "r2"] }]);
    expect(next.maximized?.surfaceId).toBe("a");
    expect(next.maximized?.restore.tree).toEqual(next.regions.main.tree);
  });
});

it("a bottom pane without terminals is no bottom pane", () => {
  expect(bottomPaneLostItsTerminals(layout(split("column", leaf("a"), leaf("t1", "b")), "a"))).toBe(false);
  expect(bottomPaneLostItsTerminals(layout(split("column", leaf("a"), leaf("b")), "a"))).toBe(true);
  expect(bottomPaneLostItsTerminals(layout(leaf("a"), "a"))).toBe(false);
});
