import { test } from "vitest";
import assert from "node:assert/strict";

import {
  cleanTransientRegions,
  closeRegion,
  createDefaultLayout,
  createIdFactory,
  openSurface,
  restoreRegion,
} from "../layoutReducer";
import type { WorkbenchLayoutState } from "../tiling";

function seeded(): ReturnType<typeof build> {
  return build();
}

function build() {
  const ids = createIdFactory();
  let state = createDefaultLayout(ids);
  state = restoreRegion(state, "right", ids);
  state = openSurface(
    state,
    { kind: "files", title: "Files", placement: "tab", regionAffinity: "right" },
    ids,
  ).state;
  return { ids, state };
}

function surfaceKindsIn(state: WorkbenchLayoutState, region: "right" | "bottom") {
  const tree = state.regions[region]?.tree;
  const kinds: string[] = [];
  const walk = (node: typeof tree) => {
    if (!node) return;
    if (node.type === "leaf") {
      const all = [node.surfaceId, ...(node.tabSurfaceIds ?? [])];
      for (const id of all) {
        const kind = id ? state.surfaces[id]?.kind : undefined;
        if (kind) kinds.push(kind);
      }
      return;
    }
    walk(node.children[0]);
    walk(node.children[1]);
  };
  walk(tree);
  return kinds;
}

test("clean slate: right region closes and drops BOTH tree and previousTree", () => {
  const { state } = seeded();
  assert.equal(state.regions.right.mode, "open");

  const cleaned = cleanTransientRegions(state);
  assert.equal(cleaned.regions.right.mode, "closed");
  assert.equal(cleaned.regions.right.tree, null);
  assert.equal(cleaned.regions.right.previousTree, null);
});

test("clean slate: a CLOSED region's restorable previousTree is also dropped", () => {
  const { state } = seeded();
  // Hide the panel first — closeRegion keeps previousTree for restore.
  const hidden = closeRegion(state, "right");
  assert.equal(hidden.regions.right.mode, "closed");
  assert.notEqual(hidden.regions.right.previousTree, null);

  const cleaned = cleanTransientRegions(hidden);
  assert.equal(cleaned.regions.right.previousTree, null);
});

test("clean slate: orphaned side surfaces are removed from the surface map", () => {
  const { state } = seeded();
  assert.ok(surfaceKindsIn(state, "right").length > 0);
  const sideIds = Object.values(state.surfaces)
    .filter((s) => s.regionAffinity === "right")
    .map((s) => s.id);
  assert.ok(sideIds.length > 0);

  const cleaned = cleanTransientRegions(state);
  for (const id of sideIds) {
    assert.equal(cleaned.surfaces[id], undefined, `surface ${id} lingered`);
  }
});

test("clean slate: main and left are untouched; active region falls back to main", () => {
  const { state } = seeded();
  const mainTree = state.regions.main.tree;
  const leftMode = state.regions.left.mode;

  const cleaned = cleanTransientRegions(state);
  assert.equal(cleaned.regions.main.tree, mainTree);
  assert.equal(cleaned.regions.left.mode, leftMode);
  assert.notEqual(cleaned.activeRegionId, "right");
  assert.notEqual(cleaned.activeRegionId, "bottom");
});

test("clean slate: no-op returns the SAME state object when already clean", () => {
  const { state } = seeded();
  const once = cleanTransientRegions(state);
  const twice = cleanTransientRegions(once);
  assert.equal(twice, once);
});
