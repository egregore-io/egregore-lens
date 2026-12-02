// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { LayoutStoreProvider, useLayoutPort } from "@/stores/workbench/layout";
import type { LayoutPort } from "@/ports";
import type { TileSplit } from "../tiling";
import {
  closeSurface,
  createDefaultLayout,
  createIdFactory,
  floatSurface,
  leaves,
  maximizeSurface,
  openSurface,
  pairSurfaces,
  resizeSplit,
  surfaceIdsInTree,
  swapSplitCompanion,
  unpairSurface,
} from "../layoutReducer";
import { markNavDriven } from "../../contracts/conformanceGate";

function buildRightRailWithThreeTabs() {
  const ids = createIdFactory(100);
  let state = createDefaultLayout(ids);
  const a = openSurface(state, { kind: "context", title: "Context", regionAffinity: "right", placement: "tab" }, ids);
  state = a.state;
  const b = openSurface(state, { kind: "logs", title: "Logs", regionAffinity: "right", placement: "tab" }, ids);
  state = b.state;
  const c = openSurface(state, { kind: "events", title: "Events", regionAffinity: "right", placement: "tab" }, ids);
  state = c.state;
  return { ids, state, a: a.surfaceId, b: b.surfaceId, c: c.surfaceId };
}

describe("pairSurfaces (v23 rail split pairing)", () => {
  it("pairs two tabs in the same region into a split without creating a new surface", () => {
    const { ids, state, a, b, c } = buildRightRailWithThreeTabs();
    const surfaceKeysBefore = Object.keys(state.surfaces).sort();

    const next = pairSurfaces(state, a, b, "row", ids);

    // No new surface created; surface registry is identical.
    expect(Object.keys(next.surfaces).sort()).toEqual(surfaceKeysBefore);
    expect(next.surfaces[a]).toBe(state.surfaces[a]);
    expect(next.surfaces[b]).toBe(state.surfaces[b]);

    const tree = next.regions.right.tree as TileSplit;
    expect(tree.type).toBe("split");
    expect(tree.direction).toBe("row");
    expect(tree.children[0].type).toBe("leaf");
    expect(tree.children[1].type).toBe("leaf");
    if (tree.children[0].type === "leaf" && tree.children[1].type === "leaf") {
      // Primary leaf keeps A active and C as its remaining tab; B left the tab slot.
      expect(tree.children[0].surfaceId).toBe(a);
      expect(tree.children[0].tabSurfaceIds).toEqual([a, c]);
      // Companion leaf holds B alone.
      expect(tree.children[1].surfaceId).toBe(b);
      expect(tree.children[1].tabSurfaceIds).toBeUndefined();
    }
    expect(next.regions.right.activeSurfaceId).toBe(b);
    expect(next.activeRegionId).toBe("right");
    expect(next.activeSurfaceId).toBe(b);
    expect(surfaceIdsInTree(tree).sort()).toEqual([a, b, c].sort());
  });

  it("supports column pairing and preserves single-tab cleanup when only two tabs existed", () => {
    const ids = createIdFactory(200);
    let state = createDefaultLayout(ids);
    const a = openSurface(state, { kind: "context", title: "Context", regionAffinity: "right", placement: "tab" }, ids);
    state = a.state;
    const b = openSurface(state, { kind: "logs", title: "Logs", regionAffinity: "right", placement: "tab" }, ids);
    state = b.state;

    const next = pairSurfaces(state, a.surfaceId, b.surfaceId, "column", ids);
    const tree = next.regions.right.tree as TileSplit;
    expect(tree.type).toBe("split");
    expect(tree.direction).toBe("column");
    if (tree.children[0].type === "leaf" && tree.children[1].type === "leaf") {
      expect(tree.children[0].surfaceId).toBe(a.surfaceId);
      expect(tree.children[0].tabSurfaceIds).toBeUndefined();
      expect(tree.children[1].surfaceId).toBe(b.surfaceId);
    }

    // Closing the companion collapses the split cleanly back to primary A.
    const collapsed = closeSurface(next, b.surfaceId, ids);
    expect(collapsed.regions.right.tree?.type).toBe("leaf");
    expect(surfaceIdsInTree(collapsed.regions.right.tree)).toEqual([a.surfaceId]);
  });

  it("returns state unchanged when either surface is missing, equal, floating, or in different regions", () => {
    const { ids, state, a, b } = buildRightRailWithThreeTabs();
    const mainChatId = state.regions.main.activeSurfaceId!;

    expect(pairSurfaces(state, "missing", b, "row", ids)).toBe(state);
    expect(pairSurfaces(state, a, "missing", "row", ids)).toBe(state);
    expect(pairSurfaces(state, a, a, "row", ids)).toBe(state);
    expect(pairSurfaces(state, mainChatId, b, "row", ids)).toBe(state);
    expect(pairSurfaces(state, a, mainChatId, "row", ids)).toBe(state);

    // Floating surface is not in a tiled region tree.
    const floated = floatSurface(state, b, ids);
    expect(pairSurfaces(floated, a, b, "row", ids)).toBe(floated);
  });

  it("clears maximized state when pairing splits the region", () => {
    const { ids, state, a, b } = buildRightRailWithThreeTabs();
    const maxed = maximizeSurface(state, a);
    expect(maxed.maximized?.surfaceId).toBe(a);
    const paired = pairSurfaces(maxed, a, b, "row", ids);
    expect(paired.maximized).toBeNull();
  });
});

describe("swapSplitCompanion", () => {
  it("swaps the companion leaf with another open tab in the same region without losing the displaced surface", () => {
    const { ids, state, a, b, c } = buildRightRailWithThreeTabs();
    const paired = pairSurfaces(state, a, b, "row", ids);
    const split = paired.regions.right.tree as TileSplit;

    const swapped = swapSplitCompanion(paired, split.id, c, ids);
    expect(Object.keys(swapped.surfaces).sort()).toEqual(Object.keys(paired.surfaces).sort());

    const nextSplit = swapped.regions.right.tree as TileSplit;
    expect(nextSplit.id).toBe(split.id);
    if (nextSplit.children[0].type === "leaf" && nextSplit.children[1].type === "leaf") {
      // Primary A stays visible; displaced companion B returns into the tab strip where C was.
      expect(nextSplit.children[0].surfaceId).toBe(a);
      expect(nextSplit.children[0].tabSurfaceIds).toEqual([a, b]);
      // Companion leaf now shows C.
      expect(nextSplit.children[1].surfaceId).toBe(c);
      expect(nextSplit.children[1].tabSurfaceIds).toBeUndefined();
    }
    expect(swapped.regions.right.activeSurfaceId).toBe(c);
    expect(swapped.activeSurfaceId).toBe(c);
    expect(surfaceIdsInTree(nextSplit).sort()).toEqual([a, b, c].sort());
  });

  it("swaps cleanly even when swapping the companion with the primary leaf's sole surface", () => {
    const ids = createIdFactory(300);
    let state = createDefaultLayout(ids);
    const a = openSurface(state, { kind: "context", title: "Context", regionAffinity: "right", placement: "tab" }, ids);
    state = a.state;
    const b = openSurface(state, { kind: "logs", title: "Logs", regionAffinity: "right", placement: "tab" }, ids);
    state = b.state;

    const paired = pairSurfaces(state, a.surfaceId, b.surfaceId, "row", ids);
    const split = paired.regions.right.tree as TileSplit;

    const swapped = swapSplitCompanion(paired, split.id, a.surfaceId, ids);
    const nextSplit = swapped.regions.right.tree as TileSplit;
    if (nextSplit.children[0].type === "leaf" && nextSplit.children[1].type === "leaf") {
      expect(nextSplit.children[0].surfaceId).toBe(b.surfaceId);
      expect(nextSplit.children[1].surfaceId).toBe(a.surfaceId);
    }
  });

  it("returns state unchanged for missing split, missing/cross-region surface, already-active companion, or nested second split", () => {
    const { ids, state, a, b, c } = buildRightRailWithThreeTabs();
    const mainChatId = state.regions.main.activeSurfaceId!;
    const paired = pairSurfaces(state, a, b, "row", ids);
    const split = paired.regions.right.tree as TileSplit;

    expect(swapSplitCompanion(paired, "no-such-split", c, ids)).toBe(paired);
    expect(swapSplitCompanion(paired, split.id, "no-such-surface", ids)).toBe(paired);
    expect(swapSplitCompanion(paired, split.id, mainChatId, ids)).toBe(paired);
    expect(swapSplitCompanion(paired, split.id, b, ids)).toBe(paired);

    // Nesting a split inside children[1]: outer split's second branch is no longer a leaf.
    const nested = pairSurfaces(paired, b, c, "column", ids);
    expect(swapSplitCompanion(nested, split.id, a, ids)).toBe(nested);
  });

  it("preserves existing split sizing when repeating pairSurfaces in the same direction", () => {
    const { ids, state, a, b } = buildRightRailWithThreeTabs();
    const paired = pairSurfaces(state, a, b, "row", ids);
    const split = paired.regions.right.tree as TileSplit;
    const resized = resizeSplit(paired, split.id, [0.3, 0.7]);

    const repeated = pairSurfaces(resized, a, b, "row", ids);
    const afterSplit = repeated.regions.right.tree as TileSplit;
    expect(afterSplit.id).toBe(split.id);
    expect(afterSplit.direction).toBe("row");
    expect(afterSplit.sizes).toEqual([0.3, 0.7]);
  });

  it("unpairSurface clears a rail split, keeps primary selected, and returns companion to partner tabs without closing it (B-083)", () => {
    const { ids, state, a, b, c } = buildRightRailWithThreeTabs();
    const paired = pairSurfaces(state, a, b, "row", ids);
    expect(leaves(paired.regions.right.tree)).toHaveLength(2);

    const unpaired = unpairSurface(paired, b);
    expect(unpaired.regions.right.tree?.type).toBe("leaf");
    expect(leaves(unpaired.regions.right.tree)).toHaveLength(1);
    expect(surfaceIdsInTree(unpaired.regions.right.tree)).toEqual([a, c, b]);
    expect(unpaired.surfaces[b]).toBeDefined();
    expect(
      unpaired.regions.right.tree?.type === "leaf" && unpaired.regions.right.tree.surfaceId,
    ).toBe(a);
    expect(unpaired.regions.right.activeSurfaceId).toBe(a);
    expect(unpaired.activeSurfaceId).toBe(a);

    // No-op when not in a split of two leaves.
    expect(unpairSurface(unpaired, b)).toBe(unpaired);
  });

  it("refuses pairSurfaces, swapSplitCompanion, and unpairSurface in main (rail-only scope)", () => {
    const ids = createIdFactory(300);
    let state = createDefaultLayout(ids);
    const mainA = state.regions.main.activeSurfaceId!;
    const openedB = openSurface(
      state,
      {
        kind: "chat",
        sessionId: "s-main-b",
        regionAffinity: "main",
        placement: "tab",
        navProvenance: markNavDriven("to"),
      },
      ids,
    );
    state = openedB.state;
    expect(pairSurfaces(state, mainA, openedB.surfaceId, "row", ids)).toBe(state);

    const splitInMain = openSurface(
      state,
      {
        kind: "chat",
        sessionId: "s-main-c",
        regionAffinity: "main",
        placement: "split",
        navProvenance: markNavDriven("to"),
      },
      ids,
    );
    const mainSplit = splitInMain.state.regions.main.tree as TileSplit;
    expect(mainSplit.type).toBe("split");
    expect(swapSplitCompanion(splitInMain.state, mainSplit.id, openedB.surfaceId, ids)).toBe(
      splitInMain.state,
    );
    expect(unpairSurface(splitInMain.state, splitInMain.surfaceId)).toBe(splitInMain.state);
  });
});

describe("LayoutStoreProvider pairSurface / swapSplitCompanion / unpairSurface wrappers", () => {
  afterEach(() => {
    cleanup();
  });

  it("exposes pairSurface, swapSplitCompanion, and unpairSurface on LayoutPort", () => {
    installLensRuntime(createTestRuntime());
    let port: LayoutPort | null = null;
    function Capture() {
      port = useLayoutPort();
      return null;
    }

    render(
      <WorkbenchEngineProvider>
        <LayoutStoreProvider ephemeral>
          <Capture />
        </LayoutStoreProvider>
      </WorkbenchEngineProvider>,
    );

    let a = "";
    let b = "";
    let c = "";
    act(() => {
      a = port!.openSurface({ kind: "context", title: "Context", regionAffinity: "right", placement: "tab" });
      b = port!.openSurface({ kind: "logs", title: "Logs", regionAffinity: "right", placement: "tab" });
      c = port!.openSurface({ kind: "events", title: "Events", regionAffinity: "right", placement: "tab" });
    });

    act(() => {
      port!.pairSurface!(a, b, "row");
    });

    const split = port!.state.regions.right.tree as TileSplit;
    expect(split.type).toBe("split");
    expect(leaves(split)).toHaveLength(2);
    expect(port!.state.regions.right.activeSurfaceId).toBe(b);

    act(() => {
      port!.swapSplitCompanion!(split.id, c);
    });

    const swapped = port!.state.regions.right.tree as TileSplit;
    expect(swapped.children[1].type === "leaf" && swapped.children[1].surfaceId).toBe(c);
    expect(port!.state.regions.right.activeSurfaceId).toBe(c);

    act(() => {
      port!.unpairSurface!(c);
    });
    expect(port!.state.regions.right.tree?.type).toBe("leaf");
    expect(surfaceIdsInTree(port!.state.regions.right.tree)).toContain(c);
    expect(port!.state.surfaces[c]).toBeDefined();
    expect(port!.state.regions.right.activeSurfaceId).toBe(a);
    expect(port!.state.activeSurfaceId).toBe(a);
  });
});
