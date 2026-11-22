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

// C14 I9: a New pane pick that lands on an existing pane keeps that pane's
// title only when it is a genuine refocus. An entry that names a different
// subject (params, session or binding) retargets the pane and takes the
// entry's title.
function pickOnto(
  state: ReturnType<typeof createDefaultLayout>,
  ids: ReturnType<typeof createIdFactory>,
  input: Parameters<typeof convertSurface>[2],
) {
  const picker = openSurface(
    state,
    { kind: "picker", title: "New pane", placement: "tab", regionAffinity: "right" },
    ids,
  );
  return convertSurface(picker.state, picker.surfaceId, input, ids);
}

const viewer = {
  kind: "extension" as const,
  extensionId: "lens.test",
  extensionSurfaceId: "viewer",
  placement: "tab" as const,
  regionAffinity: "right" as const,
};

test("a generic entry without params refocuses: params and title are kept", () => {
  const ids = createIdFactory();
  const opened = openSurface(
    createDefaultLayout(ids),
    { ...viewer, title: "alpha", params: { target: "alpha" } },
    ids,
  );
  const result = pickOnto(opened.state, ids, { ...viewer, title: "Viewer" });
  assert.equal(result.surfaceId, opened.surfaceId);
  assert.deepEqual(result.state.surfaces[result.surfaceId].params, { target: "alpha" });
  assert.equal(result.state.surfaces[result.surfaceId].title, "alpha");
});

test("an entry naming the pane's current params refocuses and keeps its title", () => {
  const ids = createIdFactory();
  const opened = openSurface(
    createDefaultLayout(ids),
    { ...viewer, title: "alpha (renamed)", params: { target: "alpha", mode: "x" } },
    ids,
  );
  const result = pickOnto(opened.state, ids, {
    ...viewer,
    title: "Alpha",
    params: { mode: "x", target: "alpha" },
  });
  assert.equal(result.surfaceId, opened.surfaceId);
  assert.equal(result.state.surfaces[result.surfaceId].title, "alpha (renamed)");
});

test("an entry naming another session retargets the pane and takes the entry title", () => {
  const ids = createIdFactory();
  const opened = openSurface(
    createDefaultLayout(ids),
    { ...viewer, title: "alpha", sessionId: "s-alpha" },
    ids,
  );
  const result = pickOnto(opened.state, ids, { ...viewer, title: "Bravo", sessionId: "s-bravo" });
  assert.equal(result.surfaceId, opened.surfaceId);
  assert.equal(result.state.surfaces[result.surfaceId].sessionId, "s-bravo");
  assert.equal(result.state.surfaces[result.surfaceId].title, "Bravo");
});

test("the same chat binding refocuses and keeps the pane's title", () => {
  const ids = createIdFactory();
  const chatBinding = { resolverId: "test.resolver", target: { agent: "alpha" } };
  const opened = openSurface(
    createDefaultLayout(ids),
    { ...viewer, title: "alpha (renamed)", chatBinding },
    ids,
  );
  const result = pickOnto(opened.state, ids, {
    ...viewer,
    title: "Alpha",
    chatBinding: { resolverId: "test.resolver", target: { agent: "alpha" } },
  });
  assert.equal(result.surfaceId, opened.surfaceId);
  assert.equal(result.state.surfaces[result.surfaceId].title, "alpha (renamed)");
});
