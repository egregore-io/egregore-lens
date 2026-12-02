import { describe, expect, it } from "vitest";
import type { TileSplit } from "../tiling";
import {
  createDefaultLayout,
  createIdFactory,
  dockFloatingSurface,
  findLeaf,
  floatSurface,
  focusSurface,
  openSurface,
  splitSurface,
} from "../layoutReducer";

describe("T-639 Follow-up 1: dockFloatingSurface restores saved split leaf and tabIndex anchor", () => {
  it("returns a floated right-rail tab to its exact original tab index among sibling tabs", () => {
    const ids = createIdFactory(10);
    let state = createDefaultLayout(ids);
    const a = openSurface(state, { kind: "context", title: "Context", regionAffinity: "right", placement: "tab" }, ids);
    state = a.state;
    const b = openSurface(state, { kind: "logs", title: "Logs", regionAffinity: "right", placement: "tab" }, ids);
    state = b.state;
    const c = openSurface(state, { kind: "events", title: "Events", regionAffinity: "right", placement: "tab" }, ids);
    state = c.state;

    // Float the middle tab (index 1: Logs) -> overlay records leafId + tabIndex 1.
    const floated = floatSurface(state, b.surfaceId, ids);
    const overlay = floated.floating.find((item) => item.ref.surfaceId === b.surfaceId)!;
    expect(overlay.returnTo).toMatchObject({ region: "right", tabIndex: 1 });

    // Dock/Escape back to right rail -> restores Logs at index 1 and activates it.
    const docked = dockFloatingSurface(floated, overlay.id, "right", ids);
    const leaf = findLeaf(docked.regions.right.tree, b.surfaceId)!;
    expect(leaf.tabSurfaceIds).toEqual([a.surfaceId, b.surfaceId, c.surfaceId]);
    expect(leaf.surfaceId).toBe(b.surfaceId);
    expect(docked.regions.right.activeSurfaceId).toBe(b.surfaceId);
  });

  it("returns a floated tab to its exact saved split leaf even when another sibling split leaf is focused", () => {
    const ids = createIdFactory(50);
    let state = createDefaultLayout(ids);
    const a = openSurface(state, { kind: "context", title: "Context", regionAffinity: "right", placement: "tab" }, ids);
    state = a.state;
    const b = openSurface(state, { kind: "logs", title: "Logs", regionAffinity: "right", placement: "tab" }, ids);
    state = b.state;
    // Create a second split leaf in the right rail holding Events.
    const splitRes = splitSurface(
      state,
      a.surfaceId,
      "row",
      { kind: "events", title: "Events", regionAffinity: "right" },
      ids,
    );
    state = splitRes.state;
    const cId = splitRes.surfaceId;
    const beforeSplit = state.regions.right.tree as TileSplit;
    const firstLeafId = beforeSplit.children[0].id;

    // Float A (index 0 of firstLeaf), then focus C in the OTHER split leaf.
    const floated = focusSurface(floatSurface(state, a.surfaceId, ids), cId);
    const overlay = floated.floating.find((item) => item.ref.surfaceId === a.surfaceId)!;
    expect(overlay.returnTo).toEqual({ region: "right", leafId: firstLeafId, tabIndex: 0 });
    expect(floated.regions.right.activeSurfaceId).toBe(cId);

    // Docking back must return A to firstLeaf at index 0 — NOT into C's sibling leaf!
    const docked = dockFloatingSurface(floated, overlay.id, "right", ids);
    const afterSplit = docked.regions.right.tree as TileSplit;
    expect(afterSplit.children[0].type).toBe("leaf");
    expect(afterSplit.children[1].type).toBe("leaf");
    if (afterSplit.children[0].type === "leaf" && afterSplit.children[1].type === "leaf") {
      expect(afterSplit.children[0].id).toBe(firstLeafId);
      expect(afterSplit.children[0].tabSurfaceIds).toEqual([a.surfaceId, b.surfaceId]);
      expect(afterSplit.children[0].surfaceId).toBe(a.surfaceId);
      expect(afterSplit.children[1].surfaceId).toBe(cId);
      expect(afterSplit.children[1].tabSurfaceIds).toBeUndefined();
    }
    expect(docked.regions.right.activeSurfaceId).toBe(a.surfaceId);
  });

  it("ignores the saved leaf anchor when explicitly docking into a different region", () => {
    const ids = createIdFactory(90);
    let state = createDefaultLayout(ids);
    const a = openSurface(state, { kind: "context", title: "Context", regionAffinity: "right", placement: "tab" }, ids);
    state = a.state;
    const b = openSurface(state, { kind: "logs", title: "Logs", regionAffinity: "right", placement: "tab" }, ids);
    state = b.state;

    const floated = floatSurface(state, b.surfaceId, ids);
    const overlay = floated.floating.find((item) => item.ref.surfaceId === b.surfaceId)!;
    const dockedBottom = dockFloatingSurface(floated, overlay.id, "bottom", ids);
    expect(findLeaf(dockedBottom.regions.bottom.tree, b.surfaceId)).not.toBeNull();
    expect(findLeaf(dockedBottom.regions.right.tree, b.surfaceId)).toBeNull();
  });

  it("appends cleanly without reordering an unrelated surviving leaf when the saved split leaf collapsed", () => {
    const ids = createIdFactory(140);
    let state = createDefaultLayout(ids);
    const a = openSurface(state, { kind: "context", title: "Context", regionAffinity: "right", placement: "tab" }, ids);
    state = a.state;
    const b = openSurface(state, { kind: "logs", title: "Logs", regionAffinity: "right", placement: "tab" }, ids);
    state = b.state;
    // Split off a second right-rail leaf holding Events alone (tabIndex 0 of leaf-2).
    const splitRes = splitSurface(
      state,
      a.surfaceId,
      "row",
      { kind: "events", title: "Events", regionAffinity: "right" },
      ids,
    );
    state = splitRes.state;
    const cId = splitRes.surfaceId;
    const secondLeafId = (state.regions.right.tree as TileSplit).children[1].id;

    // Floating the sole surface in leaf-2 collapses leaf-2 out of the tree.
    const floated = floatSurface(state, cId, ids);
    const overlay = floated.floating.find((item) => item.ref.surfaceId === cId)!;
    expect(overlay.returnTo).toEqual({ region: "right", leafId: secondLeafId, tabIndex: 0 });
    expect(floated.regions.right.tree?.type).toBe("leaf");

    // Docking C back into right rail must append [A, B, C] — NOT splice C at index 0 ahead of A/B.
    const docked = dockFloatingSurface(floated, overlay.id, "right", ids);
    const leaf = findLeaf(docked.regions.right.tree, cId)!;
    expect(leaf.tabSurfaceIds).toEqual([a.surfaceId, b.surfaceId, cId]);
    expect(leaf.surfaceId).toBe(cId);
    expect(docked.regions.right.activeSurfaceId).toBe(cId);
  });
});
