import { test } from "vitest";
import assert from "node:assert/strict";
import {
  convertSurface,
  createDefaultLayout,
  createIdFactory,
  openSurface,
  restoreRegion,
  surfaceIdsInTree,
} from "../index";

test("picker flow: tab placement then in-place conversion", () => {
  const ids = createIdFactory();
  let state = restoreRegion(createDefaultLayout(ids), "right", ids);

  const before = surfaceIdsInTree(state.regions.right.tree);
  assert.equal(before.length, 1, "explorer-only default stack");

  const opened = openSurface(
    state,
    { kind: "picker", title: "New pane", placement: "tab", regionAffinity: "right" },
    ids,
  );
  state = opened.state;
  const withPicker = surfaceIdsInTree(state.regions.right.tree);
  assert.equal(withPicker.length, 2, "picker joined the tab stack");
  assert.equal(
    state.regions.right.tree?.type,
    "leaf",
    "no split was created",
  );
  assert.equal(state.regions.right.activeSurfaceId, opened.surfaceId);

  const converted = convertSurface(
    state,
    opened.surfaceId,
    { kind: "shell", title: "Terminal" },
    ids,
  );
  state = converted.state;
  const after = surfaceIdsInTree(state.regions.right.tree);
  assert.equal(after.length, 2, "stack size unchanged after conversion");
  assert.ok(
    !after.includes(opened.surfaceId),
    "picker surface gone from the tree",
  );
  assert.ok(after.includes(converted.surfaceId), "shell surface in the tree");
  assert.equal(state.surfaces[converted.surfaceId]?.kind, "shell");
  assert.equal(state.surfaces[opened.surfaceId], undefined);
  assert.equal(
    state.regions.right.activeSurfaceId,
    converted.surfaceId,
    "converted surface is active",
  );
});
