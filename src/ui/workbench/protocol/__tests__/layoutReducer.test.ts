import { test } from "vitest";
import assert from "node:assert/strict";

import {
  cleanTransientRegions,
  closeFloatingSurface,
  closeRegion,
  closeSurface,
  createDefaultLayout,
  createIdFactory,
  convertSurface,
  dockFloatingSurface,
  enforceCompanionSurfaces,
  ensureMainInvariant,
  findLeaf,
  findSurfaceRegion,
  floatSurface,
  focusSurface,
  leaves,
  maximizeSurface,
  moveSurface,
  normalizeSplitSizes,
  openFloatingSurface,
  openSurface,
  replaceRegionSurface,
  resizeSplit,
  restoreMaximizedSurface,
  restoreRegion,
  snapSurface,
  splitSurface,
  surfaceIdsInTree,
  type IdFactory,
} from "../layoutReducer";
import {
  isTileSplit,
  surfaceOpenInputFromInstance,
  type TileNode,
  type TileSplit,
  type WorkbenchLayoutState,
} from "../tiling";
import { markNavDriven } from "../../contracts/conformanceGate";

function mkState(): { state: WorkbenchLayoutState; ids: IdFactory } {
  const ids = createIdFactory();
  return { state: createDefaultLayout(ids), ids };
}

function mkStateWithRight(): { state: WorkbenchLayoutState; ids: IdFactory } {
  const { state, ids } = mkState();
  const restored = restoreRegion(state, "right", ids);
  // Context left the default stack (it opens via the context-cycle chip);
  // these tests exercise the files+context tab pair, so join it back.
  const withContext = openSurface(
    restored,
    { kind: "context", title: "Context", placement: "tab", regionAffinity: "right" },
    ids,
  ).state;
  return { state: focusSurface(withContext, firstKind(withContext, "files")), ids };
}

function firstKind(state: WorkbenchLayoutState, kind: string): string {
  const surface = Object.values(state.surfaces).find((s) => s.kind === kind);
  if (!surface) throw new Error(`no surface of kind ${kind}`);
  return surface.id;
}

function kindsInRegion(state: WorkbenchLayoutState, regionId: "main" | "right" | "bottom" | "left"): string[] {
  return leaves(state.regions[regionId].tree).map(
    (leaf) => state.surfaces[leaf.surfaceId]?.kind ?? "?",
  );
}

function surfaceIdsInRegion(
  state: WorkbenchLayoutState,
  regionId: "main" | "right" | "bottom" | "left",
): string[] {
  return surfaceIdsInTree(state.regions[regionId].tree);
}

function logicalKindsInRegion(
  state: WorkbenchLayoutState,
  regionId: "main" | "right" | "bottom" | "left",
): string[] {
  return surfaceIdsInRegion(state, regionId).map(
    (surfaceId) => state.surfaces[surfaceId]?.kind ?? "?",
  );
}

function mainHasChat(state: WorkbenchLayoutState): boolean {
  return kindsInRegion(state, "main").includes("chat");
}

test("review: a floated split is not evidence of a collision-remapped main slot", () => {
  const { state, ids } = mkState();
  const input = {
    kind: "extension" as const,
    extensionId: "lens.nexus",
    extensionSurfaceId: "nexus-conversation",
    surfaceId: "extension:lens.nexus:nexus-conversation:main",
    regionAffinity: "main" as const,
    placement: "tab" as const,
    navProvenance: markNavDriven("to"),
    title: "# Ops",
    params: { mode: "thread", target: "Ops" },
  };
  const ops = openSurface(state, input, ids);
  const split = splitSurface(ops.state, ops.surfaceId, "row", surfaceOpenInputFromInstance(ops.state.surfaces[ops.surfaceId]!), ids);
  const before = closeSurface(floatSurface(split.state, split.surfaceId, ids), ops.surfaceId, ids);
  assert.equal(before.surfaces[input.surfaceId], undefined);
  assert.equal(before.floating[0]?.ref.surfaceId, split.surfaceId);
  const release = openSurface(before, { ...input, title: "# Release", params: { mode: "thread", target: "Release" } }, ids);
  assert.equal(release.state.surfaces[split.surfaceId]?.params?.target, "Ops");
  assert.equal(release.state.regions.main.activeSurfaceId, release.surfaceId);
  assert.notEqual(release.surfaceId, split.surfaceId);
});

function assertMainInvariant(state: WorkbenchLayoutState): void {
  assert.ok(state.regions.main, "main region exists");
  assert.notEqual(state.regions.main.tree, null, "main.tree is not null");
  assert.ok(mainHasChat(state), "main contains a chat surface");
  assert.ok(state.surfaces[state.activeSurfaceId], "active surface resolves");
}

function assertSizesNormalized(node: TileNode | null): void {
  if (!node || node.type === "leaf") return;
  const [a, b] = node.sizes;
  assert.ok(Number.isFinite(a) && Number.isFinite(b), "sizes finite");
  assert.ok(a > 0 && b > 0, "sizes positive");
  assert.ok(Math.abs(a + b - 1) < 1e-9, `sizes sum to 1 (got ${a + b})`);
  assertSizesNormalized(node.children[0]);
  assertSizesNormalized(node.children[1]);
}

// --- Default layout ---------------------------------------------------------

test("default layout satisfies the main invariant", () => {
  const { state } = mkState();
  assert.equal(state.schemaVersion, 2);
  assertMainInvariant(state);
  assert.equal(state.regions.main.tree?.type, "leaf");
});

test("default optional regions are closed", () => {
  const { state } = mkState();
  assert.equal(state.regions.right.mode, "closed");
  assert.equal(state.regions.right.tree, null);
  assert.equal(state.regions.bottom.mode, "closed");
  assert.equal(state.regions.bottom.tree, null);
});

test("restoring the right region tabs Files and Context", () => {
  const { state } = mkStateWithRight();
  const kinds = logicalKindsInRegion(state, "right").sort();
  assert.deepEqual(kinds, ["context", "files"]);
  assert.equal(leaves(state.regions.right.tree).length, 1, "only one visible right tile");
  assert.equal(state.regions.right.mode, "open");
});

test("right region tab order stays stable when selecting a different tab", () => {
  const { state } = mkStateWithRight();
  const before = surfaceIdsInRegion(state, "right");
  const contextId = before.find((id) => state.surfaces[id].kind === "context");
  assert.ok(contextId);

  const focused = focusSurface(state, contextId);

  assert.deepEqual(surfaceIdsInRegion(focused, "right"), before);
  assert.equal(focused.regions.right.activeSurfaceId, contextId);
});

test.each(["context", "logs"])("closing a background right tab keeps %s selected and displayed", (selectedKind) => {
  const { state, ids } = mkStateWithRight();
  const logs = openSurface(state, { kind: "logs", regionAffinity: "right", placement: "tab" }, ids);
  const contextId = firstKind(state, "context");
  const selectedId = selectedKind === "context" ? contextId : logs.surfaceId;
  const closedId = selectedId === contextId ? logs.surfaceId : contextId;
  const focused = focusSurface(logs.state, selectedId);
  const closed = closeSurface(focused, closedId, ids);
  assert.equal(closed.surfaces[closedId], undefined);
  assert.deepEqual(surfaceIdsInRegion(closed, "right"), [firstKind(state, "files"), selectedId]);
  assert.equal(closed.activeSurfaceId, selectedId);
  assert.equal(closed.regions.right.activeSurfaceId, selectedId);
  assert.equal(leaves(closed.regions.right.tree)[0].surfaceId, selectedId);
});

test("closing a background tab preserves each split's displayed tab and the focused split", () => {
  const { state, ids } = mkStateWithRight();
  const logs = openSurface(state, { kind: "logs", regionAffinity: "right", placement: "tab" }, ids);
  const contextId = firstKind(state, "context");
  const split = splitSurface(logs.state, contextId, "row", { kind: "terminal" }, ids);
  const closed = closeSurface(split.state, logs.surfaceId, ids);
  assert.equal(closed.regions.right.activeSurfaceId, split.surfaceId);
  assert.equal(closed.activeSurfaceId, split.surfaceId);
  assert.deepEqual(leaves(closed.regions.right.tree).map(leaf => leaf.surfaceId), [contextId, split.surfaceId]);
});

test.each([false, true])("replacing a chat tab preserves its stack (replaced tab selected: %s)", (selected) => {
  const { state, ids } = mkStateWithRight();
  const chat = openSurface(state, {
    kind: "chat", sessionId: "old-chat", regionAffinity: "right", placement: "tab", closePolicy: "replace-with-empty-chat",
  }, ids);
  const contextId = firstKind(state, "context");
  const focused = focusSurface(chat.state, selected ? chat.surfaceId : contextId);
  const closed = closeSurface(focused, chat.surfaceId, ids);
  const tabIds = surfaceIdsInRegion(closed, "right");
  assert.deepEqual(tabIds.slice(0, 2), [firstKind(state, "files"), contextId]);
  assert.equal(tabIds.length, 3);
  const replacementId = tabIds[2];
  assert.equal(closed.surfaces[replacementId].kind, "chat");
  assert.equal(closed.surfaces[chat.surfaceId], undefined);
  const shown = selected ? replacementId : contextId;
  assert.equal(closed.activeSurfaceId, shown);
  assert.equal(closed.regions.right.activeSurfaceId, shown);
  assert.equal(leaves(closed.regions.right.tree)[0].surfaceId, shown);
});

test("closing the last background tab in another region preserves the focused region", () => {
  const { state, ids } = mkState();
  const logs = openSurface(state, { kind: "logs", regionAffinity: "right" }, ids);
  const terminal = openSurface(logs.state, { kind: "terminal", regionAffinity: "bottom" }, ids);
  const closed = closeSurface(terminal.state, logs.surfaceId, ids);
  assert.equal(closed.regions.right.mode, "closed");
  assert.equal(closed.activeSurfaceId, terminal.surfaceId);
  assert.equal(closed.activeRegionId, "bottom");
});

test("closing the last selected rail tab returns focus to the selected main pane", () => {
  const { state, ids } = mkState();
  const main = splitSurface(state, state.activeSurfaceId, "row", { kind: "logs" }, ids);
  const terminal = openSurface(main.state, { kind: "terminal", regionAffinity: "right" }, ids);
  const closed = closeSurface(terminal.state, terminal.surfaceId, ids);
  assert.equal(closed.activeRegionId, "main");
  assert.equal(closed.regions.main.activeSurfaceId, main.surfaceId);
  assert.equal(closed.activeSurfaceId, main.surfaceId);
});

test("default layout never persists stream text (only structural fields)", () => {
  const { state } = mkState();
  const json = JSON.stringify(state);
  assert.ok(!/message|stream|contents|tokens"/.test(json), "no content fields");
  for (const surface of Object.values(state.surfaces)) {
    assert.deepEqual(
      Object.keys(surface).filter(
        (k) =>
          ![
            "id",
            "kind",
            "title",
            "closePolicy",
            "regionAffinity",
            "sessionId",
            "extensionId",
            "params",
            "detachable",
          ].includes(k),
      ),
      [],
      "surface holds only structural keys",
    );
  }
});

// --- Main rules -------------------------------------------------------------

test("root main chat is locked: closing it is a no-op", () => {
  const { state, ids } = mkState();
  const root = state.activeSurfaceId;
  const next = closeSurface(state, root, ids);
  assert.equal(next, state, "state returned unchanged by reference");
});

test("split main creates two leaves and focuses the new surface", () => {
  const { state, ids } = mkState();
  const root = state.activeSurfaceId;
  const { state: next, surfaceId } = splitSurface(
    state,
    root,
    "row",
    { kind: "chat", sessionId: "s2" },
    ids,
  );
  assert.ok(isTileSplit(next.regions.main.tree as TileNode));
  assert.equal(leaves(next.regions.main.tree).length, 2);
  assert.equal(next.activeSurfaceId, surfaceId);
  assertMainInvariant(next);
});

test("closing a secondary main tile collapses to the surviving sibling", () => {
  const { state, ids } = mkState();
  const root = state.activeSurfaceId;
  const split = splitSurface(state, root, "row", { kind: "chat", sessionId: "s2" }, ids);
  const secondary = split.surfaceId;

  const closed = closeSurface(split.state, secondary, ids);
  assert.equal(closed.regions.main.tree?.type, "leaf", "split collapsed to a leaf");
  assert.equal(
    (closed.regions.main.tree as { surfaceId: string }).surfaceId,
    root,
    "sibling (root) fills main",
  );
  assert.equal(findLeaf(closed.regions.main.tree, secondary), null, "secondary removed");
  assertMainInvariant(closed);
});

test("replace-with-empty-chat policy swaps the leaf for a fresh empty chat", () => {
  const { state, ids } = mkState();
  const root = state.activeSurfaceId;
  // Make a secondary chat whose policy is explicitly replace-with-empty-chat.
  const split = splitSurface(
    state,
    root,
    "row",
    { kind: "chat", sessionId: "s2", closePolicy: "replace-with-empty-chat" },
    ids,
  );
  const secondary = split.surfaceId;
  const closed = closeSurface(split.state, secondary, ids);
  // Still two leaves (replaced in place, not collapsed) and the old surface is gone.
  assert.equal(leaves(closed.regions.main.tree).length, 2);
  assert.equal(closed.surfaces[secondary], undefined, "old surface GC'd");
  assertMainInvariant(closed);
});

test("ensureMainInvariant recreates an empty chat if main is somehow emptied", () => {
  const { state, ids } = mkState();
  const broken: WorkbenchLayoutState = {
    ...state,
    regions: {
      ...state.regions,
      main: { ...state.regions.main, tree: null, activeSurfaceId: null },
    },
  };
  const fixed = ensureMainInvariant(broken, ids);
  assertMainInvariant(fixed);
});

test("replaceRegionSurface can make settings the active main surface", () => {
  const { state, ids } = mkState();
  const replaced = replaceRegionSurface(
    state,
    "main",
    { kind: "settings", navProvenance: markNavDriven("to"), title: "Settings" },
    ids,
  ).state;

  assert.equal(replaced.regions.main.mode, "open");
  assert.equal(replaced.regions.main.tree?.type, "leaf");
  assert.equal(replaced.surfaces[replaced.activeSurfaceId]?.kind, "settings");
  assert.equal(replaced.regions.main.activeSurfaceId, replaced.activeSurfaceId);
});

// --- Right / bottom region rules -------------------------------------------

test("closing Context makes Files fill the right region", () => {
  const { state, ids } = mkStateWithRight();
  const contextId = surfaceIdsInRegion(state, "right").find(
    (id) => state.surfaces[id].kind === "context",
  );
  assert.ok(contextId);
  const closed = closeSurface(state, contextId, ids);
  assert.equal(closed.regions.right.tree?.type, "leaf");
  assert.deepEqual(logicalKindsInRegion(closed, "right"), ["files"]);
  assert.equal(closed.regions.right.mode, "open", "right stays open with one tile");
});

test("closing the final right tile disposes it before a fresh region restore", () => {
  const { state, ids } = mkStateWithRight();
  // Close context, then files -> region closes.
  const rightSurfaceIds = surfaceIdsInRegion(state, "right");
  let next = state;
  for (const surfaceId of rightSurfaceIds) next = closeSurface(next, surfaceId, ids);
  assert.equal(next.regions.right.mode, "closed");
  assert.equal(next.regions.right.tree, null);
  assert.equal(next.regions.right.previousTree, null, "closed surface is not preserved");
  for (const surfaceId of rightSurfaceIds) {
    assert.equal(next.surfaces[surfaceId], undefined, "closed surface is disposed");
  }
  assertMainInvariant(next);

  const restored = restoreRegion(next, "right", ids);
  assert.equal(restored.regions.right.mode, "open");
  assert.notEqual(restored.regions.right.tree, null, "fresh default tree present");
  for (const surfaceId of rightSurfaceIds) {
    assert.equal(restored.surfaces[surfaceId], undefined, "closed id does not resurrect");
  }
});

test("closeRegion preserves the tree and restoreRegion brings it back", () => {
  const { state, ids } = mkStateWithRight();
  const beforeKinds = logicalKindsInRegion(state, "right").sort();
  const closed = closeRegion(state, "right");
  assert.equal(closed.regions.right.mode, "closed");
  assert.equal(closed.regions.right.tree, null);
  const restored = restoreRegion(closed, "right", ids);
  assert.deepEqual(logicalKindsInRegion(restored, "right").sort(), beforeKinds, "same tree restored");
});

test("opening a closed bottom region creates a default tree; splitting + closing collapses", () => {
  const { state, ids } = mkState();
  const opened = restoreRegion(state, "bottom", ids);
  assert.equal(opened.regions.bottom.mode, "open");
  const shellId = opened.regions.bottom.activeSurfaceId;
  assert.ok(shellId);
  const split = splitSurface(opened, shellId, "row", { kind: "events" }, ids);
  assert.equal(leaves(split.state.regions.bottom.tree).length, 2);
  const closed = closeSurface(split.state, split.surfaceId, ids);
  assert.equal(closed.regions.bottom.tree?.type, "leaf", "bottom collapsed to one tile");
  // close the last bottom tile -> region closes
  const lastId = (closed.regions.bottom.tree as { surfaceId: string }).surfaceId;
  const emptied = closeSurface(closed, lastId, ids);
  assert.equal(emptied.regions.bottom.mode, "closed");
  assertMainInvariant(emptied);
});

// --- Resize / normalize -----------------------------------------------------

test("resizeSplit updates only the targeted split and normalizes ratios", () => {
  const { state, ids } = mkState();
  const root = state.activeSurfaceId;
  const split = splitSurface(state, root, "row", { kind: "chat", sessionId: "s2" }, ids);
  const splitId = (split.state.regions.main.tree as TileSplit).id;
  const resized = resizeSplit(split.state, splitId, [3, 1]);
  const sizes = (resized.regions.main.tree as TileSplit).sizes;
  assert.ok(Math.abs(sizes[0] - 0.75) < 1e-9 && Math.abs(sizes[1] - 0.25) < 1e-9);
  assertSizesNormalized(resized.regions.main.tree);
});

test("normalizeSplitSizes repairs degenerate ratios", () => {
  const tree: TileNode = {
    id: "s1",
    type: "split",
    direction: "row",
    children: [
      { id: "l1", type: "leaf", surfaceId: "a" },
      { id: "l2", type: "leaf", surfaceId: "b" },
    ],
    sizes: [0, Number.POSITIVE_INFINITY],
  };
  const fixed = normalizeSplitSizes(tree);
  assertSizesNormalized(fixed);
});

// --- Maximize ---------------------------------------------------------------

test("maximize snapshots the region and restore clears it", () => {
  const { state } = mkStateWithRight();
  const files = leaves(state.regions.right.tree).find(
    (l) => state.surfaces[l.surfaceId].kind === "files",
  );
  assert.ok(files);
  const max = maximizeSurface(state, files.surfaceId);
  assert.ok(max.maximized);
  assert.equal(max.maximized?.surfaceId, files.surfaceId);
  assert.equal(max.maximized?.regionId, "right");
  const restored = restoreMaximizedSurface(max);
  assert.equal(restored.maximized, null);
  // Region tree is untouched by maximize/restore.
  assert.deepEqual(logicalKindsInRegion(restored, "right").sort(), ["context", "files"]);
});

test("choosing another tab of the group hands the large size over to it", () => {
  const { state, ids } = mkStateWithRight();
  const files = firstKind(state, "files");
  const context = firstKind(state, "context");
  const large = focusSurface(maximizeSurface(state, files), context);
  assert.equal(large.maximized?.surfaceId, context);
  assert.equal(large.regions.right.activeSurfaceId, context);
  assert.equal(restoreMaximizedSurface(large).regions.right.activeSurfaceId, context);
  // The last one closed gives the small size back, on the next tab.
  const closed = closeSurface(large, context, ids);
  assert.equal(closed.maximized, null);
  assert.equal(closed.regions.right.activeSurfaceId, files);
});

test("a pane made large is the chosen tab, and choosing in another region leaves it alone", () => {
  const { state } = mkStateWithRight();
  const files = firstKind(state, "files");
  const context = firstKind(state, "context");
  const large = maximizeSurface(focusSurface(state, context), files);
  assert.equal(large.regions.right.activeSurfaceId, files);
  const main = state.regions.main.activeSurfaceId!;
  assert.equal(focusSurface(large, main).maximized?.surfaceId, files);
});

test("whatever opens or chooses a side pane ends the large size of a centre pane, which would hide it", () => {
  const { state, ids } = mkStateWithRight();
  const context = firstKind(state, "context");
  const large = maximizeSurface(state, state.regions.main.activeSurfaceId!);
  assert.ok(large.maximized);
  const chosen = focusSurface(large, context);
  assert.equal(chosen.maximized, null);
  assert.equal(chosen.activeSurfaceId, context);
  const opened = openSurface(large, { kind: "logs", title: "Logs", regionAffinity: "right", placement: "tab" }, ids);
  assert.equal(opened.state.maximized, null);
  assert.equal(opened.state.activeSurfaceId, opened.surfaceId);
  const shown = restoreRegion(maximizeSurface(closeRegion(state, "right"), state.regions.main.activeSurfaceId!), "right", ids);
  assert.equal(shown.maximized, null);
  assert.equal(shown.regions.right.mode, "open");
});

test("splitting an expanded surface reveals the newly focused sibling", () => {
  const { state, ids } = mkState();
  const root = state.activeSurfaceId;
  const expanded = maximizeSurface(state, root);
  const split = splitSurface(expanded, root, "row", { kind: "chat", sessionId: "s2" }, ids);
  assert.equal(split.state.activeSurfaceId, split.surfaceId);
  assert.equal(split.state.maximized, null);
  assert.ok(findLeaf(split.state.regions.main.tree, split.surfaceId));
});

test("opening another surface reveals it from beneath a maximized region", () => {
  const { state, ids } = mkStateWithRight();
  const files = firstKind(state, "files");
  const context = firstKind(state, "context");
  const maximized = maximizeSurface(state, files);

  const opened = openSurface(
    maximized,
    { kind: "context", title: "Context", placement: "tab", regionAffinity: "right" },
    ids,
  );

  assert.equal(opened.surfaceId, context);
  assert.equal(opened.state.maximized, null);
  assert.equal(opened.state.regions.right.activeSurfaceId, context);
});

test("reopening the maximized surface preserves maximize", () => {
  const { state, ids } = mkStateWithRight();
  const files = firstKind(state, "files");
  const maximized = maximizeSurface(state, files);

  const opened = openSurface(
    maximized,
    { kind: "files", title: "Files", placement: "tab", regionAffinity: "right" },
    ids,
  );

  assert.equal(opened.surfaceId, files);
  assert.equal(opened.state.maximized?.surfaceId, files);
  assert.equal(opened.state.maximized?.regionId, "right");
});

// --- Adversarial: numeric edge cases (from reducer audit) -------------------

test("resizeSplit survives extreme magnitude ratios without collapsing to zero", () => {
  const { state, ids } = mkState();
  const root = state.activeSurfaceId;
  const split = splitSurface(state, root, "row", { kind: "chat", sessionId: "s2" }, ids);
  const splitId = (split.state.regions.main.tree as TileSplit).id;
  for (const sizes of [[1e308, 1e308], [1e180, 1e-180], [Number.NaN, 1], [0, 0]] as [number, number][]) {
    const resized = resizeSplit(split.state, splitId, sizes);
    assertSizesNormalized(resized.regions.main.tree);
  }
});

test("closing, floating, or cleaning a maximized surface clears maximize without leaving an unmounted orphan", () => {
  const { state, ids } = mkStateWithRight();
  const files = leaves(state.regions.right.tree).find(
    (l) => state.surfaces[l.surfaceId].kind === "files",
  );
  assert.ok(files);

  // Closing the maximized surface clears `maximized` and GCs it immediately.
  let next = maximizeSurface(state, files.surfaceId);
  next = closeSurface(next, files.surfaceId, ids);
  assert.equal(next.maximized, null);
  assert.equal(next.surfaces[files.surfaceId], undefined);
  assertMainInvariant(next);

  // Floating a maximized surface clears `maximized` so it never stays stuck
  // both floating and maximized.
  const floated = floatSurface(maximizeSurface(state, files.surfaceId), files.surfaceId, ids);
  assert.equal(floated.maximized, null);
  assert.equal(floated.floating.length, 1);

  // Cleaning transient regions clears `maximized` if the owning region was wiped.
  const cleaned = cleanTransientRegions(maximizeSurface(state, files.surfaceId));
  assert.equal(cleaned.maximized, null);
  assert.equal(cleaned.surfaces[files.surfaceId], undefined);

  // Replacing a region's surface (fresh-surface branch) clears a maximized surface
  // that was replaced out of the region so it never remains an unmounted orphan.
  const replaced = replaceRegionSurface(
    maximizeSurface(state, files.surfaceId),
    "right",
    { kind: "logs", title: "Logs", regionAffinity: "right" },
    ids,
  );
  assert.equal(replaced.state.maximized, null);
  assert.equal(replaced.state.surfaces[files.surfaceId], undefined);
});

test("restoreMaximizedSurface GCs a surface orphaned in a legacy snapshot", () => {
  const { state, ids } = mkStateWithRight();
  const files = leaves(state.regions.right.tree).find(
    (l) => state.surfaces[l.surfaceId].kind === "files",
  );
  assert.ok(files);
  const orphanSnapshot: WorkbenchLayoutState = {
    ...closeRegion(closeSurface(state, files.surfaceId, ids), "right"),
    surfaces: {
      ...state.surfaces,
    },
    maximized: {
      surfaceId: files.surfaceId,
      regionId: "right",
      restore: { tree: null, activeSurfaceId: files.surfaceId },
    },
  };
  const next = restoreMaximizedSurface(orphanSnapshot);
  assert.equal(next.maximized, null);
  assert.equal(next.surfaces[files.surfaceId], undefined, "orphan GC'd on restore");
  assertMainInvariant(next);
});

// --- Floating overlays ------------------------------------------------------

function filesId(state: WorkbenchLayoutState): string {
  const leaf = leaves(state.regions.right.tree).find(
    (l) => state.surfaces[l.surfaceId].kind === "files",
  );
  assert.ok(leaf);
  return leaf.surfaceId;
}

test("floatSurface detaches a surface from its region into a floating overlay", () => {
  const { state, ids } = mkStateWithRight();
  const id = filesId(state);
  const floated = floatSurface(state, id, ids);
  assert.equal(findSurfaceRegion(floated, id), null, "no longer in any region tree");
  assert.equal(floated.floating.length, 1);
  assert.equal(floated.floating[0].ref.type, "surface");
  assert.ok(floated.surfaces[id], "surface kept alive by overlay");
  assert.equal(floated.activeSurfaceId, id);
  assertMainInvariant(floated);
});

test("floatSurface refuses to float a locked surface", () => {
  const { state, ids } = mkState();
  const floated = floatSurface(state, state.activeSurfaceId, ids); // locked root chat
  assert.equal(floated, state);
});

test("closeFloatingSurface removes the overlay and GCs its surface", () => {
  const { state, ids } = mkStateWithRight();
  const id = filesId(state);
  const floated = floatSurface(state, id, ids);
  const overlayId = floated.floating[0].id;
  const closed = closeFloatingSurface(floated, overlayId, ids);
  assert.equal(closed.floating.length, 0);
  assert.equal(closed.surfaces[id], undefined, "floated surface GC'd on overlay close");
  assert.ok(closed.surfaces[closed.activeSurfaceId], "focus falls back to a surviving pane");
  assertMainInvariant(closed);
});

test("dockFloatingSurface re-attaches the surface into the target region", () => {
  const { state, ids } = mkStateWithRight();
  const id = filesId(state);
  const floated = floatSurface(state, id, ids);
  const overlayId = floated.floating[0].id;
  const docked = dockFloatingSurface(floated, overlayId, "bottom", ids);
  assert.equal(docked.floating.length, 0);
  assert.equal(findSurfaceRegion(docked, id), "bottom", "surface docked into bottom");
  assertMainInvariant(docked);
});

test("dockFloatingSurface back into the origin rail does not double the surface", () => {
  const { state: base, ids } = mkState();
  // Open the right rail with its single default surface (files).
  const opened = restoreRegion(base, "right", ids);
  const files = firstKind(opened, "files");
  assert.deepEqual(
    surfaceIdsInRegion(opened, "right"),
    [files],
    "right starts with exactly one surface",
  );

  // Float that sole occupant — this collapses the rail and (the bug) stashes a
  // previousTree that still references the floated surface.
  const floated = floatSurface(opened, files, ids);
  assert.equal(floated.regions.right.mode, "closed", "rail collapses when its sole surface floats");
  const overlayId = floated.floating[0].id;

  // Dock it back into the SAME rail it was floated from.
  const docked = dockFloatingSurface(floated, overlayId, "right", ids);

  // Count actual LEAVES (rendered panes), not deduped surface ids —
  // surfaceIdsInTree() collapses duplicates and would hide the doubling.
  const occurrences = leaves(docked.regions.right.tree).filter(
    (leaf) => leaf.surfaceId === files || leaf.tabSurfaceIds?.includes(files),
  );
  assert.equal(occurrences.length, 1, `surface should dock once, found ${occurrences.length}`);
  assert.equal(docked.floating.length, 0, "overlay consumed");
  assert.equal(findSurfaceRegion(docked, files), "right", "surface lives in right");
  assertMainInvariant(docked);
});

// --- Move -------------------------------------------------------------------

test("dockFloatingSurface back into a rail that holds other tabs adds it as a tab, not a split", () => {
  const ids = createIdFactory();
  let state = restoreRegion(createDefaultLayout(ids), "right", ids);
  state = openSurface(state, { kind: "context", title: "Context", placement: "tab", regionAffinity: "right" }, ids).state;
  const files = surfaceIdsInRegion(state, "right").find((id) => state.surfaces[id]?.kind === "files")!;
  const floated = floatSurface(state, files, ids);
  const overlayId = floated.floating[0]!.id;
  const docked = dockFloatingSurface(floated, overlayId, "right", ids);
  const tree = docked.regions.right.tree!;
  assert.equal(tree.type, "leaf", "the rail stays one leaf of tabs");
  assert.ok(leaves(tree)[0]!.tabSurfaceIds?.includes(files), "files is a tab again");
  assert.equal(docked.regions.right.activeSurfaceId, files, "and the shown one");
});

test("moveSurface relocates a surface between regions and keeps main safe", () => {
  const { state, ids } = mkStateWithRight();
  const contextId = surfaceIdsInRegion(state, "right").find(
    (id) => state.surfaces[id].kind === "context",
  );
  assert.ok(contextId);
  const moved = moveSurface(state, contextId, "bottom", ids);
  assert.equal(findSurfaceRegion(moved, contextId), "bottom");
  assert.deepEqual(logicalKindsInRegion(moved, "right"), ["files"]);
  assertMainInvariant(moved);
});

// --- Open / focus dedupe ----------------------------------------------------

test("openSurface focuses an existing singleton instead of duplicating", () => {
  const { state, ids } = mkStateWithRight();
  const before = Object.keys(state.surfaces).length;
  const result = openSurface(state, { kind: "files" }, ids);
  assert.equal(Object.keys(result.state.surfaces).length, before, "no new files created");
  assert.equal(result.state.regions.right.activeSurfaceId, result.surfaceId);
});

test("convertSurface focuses existing Files singleton instead of replacing picker with duplicate", () => {
  const { state, ids } = mkStateWithRight();
  const filesId = firstKind(state, "files");
  const withPicker = openSurface(
    state,
    {
      kind: "picker",
      title: "New pane",
      placement: "tab",
      regionAffinity: "right",
    },
    ids,
  ).state;
  const pickerId = firstKind(withPicker, "picker");
  const result = convertSurface(
    withPicker,
    pickerId,
    {
      kind: "files",
      title: "Files",
      placement: "tab",
      regionAffinity: "right",
      contextScopeBinding: {
        mode: "fixed",
        target: { kind: "egregore.session", id: "session-1" },
      },
    },
    ids,
  );

  assert.equal(result.surfaceId, filesId);
  assert.equal(result.state.surfaces[pickerId], undefined, "picker is consumed");
  assert.equal(
    logicalKindsInRegion(result.state, "right").filter((kind) => kind === "files").length,
    1,
    "files remains singleton",
  );
  assert.equal(result.state.regions.right.activeSurfaceId, filesId);
  assert.deepEqual(result.state.surfaces[filesId].contextScopeBinding, {
    mode: "fixed",
    target: { kind: "egregore.session", id: "session-1" },
  });
  assert.deepEqual(result.state.surfaces[filesId].associations, [
    {
      type: "scaffold",
      direction: "bidirectional",
      role: "context",
      scaffoldKey: "file_manager",
    },
  ]);
});

test("convertSurface focuses existing Browser singleton instead of replacing picker with duplicate", () => {
  const { state, ids } = mkStateWithRight();
  const withBrowser = openSurface(
    state,
    {
      kind: "browser",
      title: "Browser",
      placement: "tab",
      regionAffinity: "right",
    },
    ids,
  ).state;
  const browserId = firstKind(withBrowser, "browser");
  const withPicker = openSurface(
    withBrowser,
    {
      kind: "picker",
      title: "New pane",
      placement: "tab",
      regionAffinity: "right",
    },
    ids,
  ).state;
  const pickerId = firstKind(withPicker, "picker");
  const result = convertSurface(
    withPicker,
    pickerId,
    {
      kind: "browser",
      title: "Browser",
      placement: "tab",
      regionAffinity: "right",
    },
    ids,
  );

  assert.equal(result.surfaceId, browserId);
  assert.equal(result.state.surfaces[pickerId], undefined, "picker is consumed");
  assert.equal(
    logicalKindsInRegion(result.state, "right").filter((kind) => kind === "browser").length,
    1,
    "browser remains singleton",
  );
  assert.equal(result.state.regions.right.activeSurfaceId, browserId);
});

test("default scaffold surfaces mount with associations instead of synthetic bindings", () => {
  const { state, ids } = mkState();
  const withRight = restoreRegion(state, "right", ids);
  const filesId = withRight.regions.right.activeSurfaceId;
  assert.ok(filesId);
  const files = withRight.surfaces[filesId];
  assert.deepEqual(files.associations, [
    {
      type: "scaffold",
      direction: "bidirectional",
      role: "context",
      scaffoldKey: "file_manager",
    },
  ]);

  const withBottom = restoreRegion(withRight, "bottom", ids);
  const shellId = withBottom.regions.bottom.activeSurfaceId;
  assert.ok(shellId);
  const shell = withBottom.surfaces[shellId];
  assert.deepEqual(shell.associations, [
    {
      type: "scaffold",
      direction: "bidirectional",
      role: "context",
      scaffoldKey: "shell",
    },
  ]);
});

test("openSurface dedupes extension surfaces by extension surface id and refreshes params", () => {
  const { state, ids } = mkStateWithRight();
  const first = openSurface(
    state,
    {
      extensionId: "lens.projects",
      extensionSurfaceId: "project-wiki",
      kind: "extension",
      params: { projectId: "alpha" },
      regionAffinity: "right",
      surfaceId: "extension:lens.projects:project-wiki:right",
      title: "Project Wiki",
    },
    ids,
  );
  const before = Object.keys(first.state.surfaces).length;
  const second = openSurface(
    first.state,
    {
      extensionId: "lens.projects",
      extensionSurfaceId: "project-wiki",
      kind: "extension",
      params: { projectId: "beta" },
      regionAffinity: "right",
      surfaceId: "extension:lens.projects:project-wiki:right",
      title: "Project Wiki",
    },
    ids,
  );
  assert.equal(second.surfaceId, first.surfaceId);
  assert.equal(Object.keys(second.state.surfaces).length, before);
  assert.deepEqual(second.state.surfaces[second.surfaceId].params, {
    projectId: "beta",
  });
});

test("openSurface keeps one tab per subject when the open names its dedupe params", () => {
  const { state, ids } = mkStateWithRight();
  const doc = (slug: string) => ({
    extensionId: "lens.projects",
    extensionSurfaceId: "project-document",
    kind: "extension" as const,
    params: { projectId: "alpha", kind: "plans", slug },
    dedupeParams: ["projectId", "kind", "slug"],
    placement: "tab" as const,
    regionAffinity: "right" as const,
    title: slug,
  });
  const first = openSurface(state, doc("roadmap"), ids);
  const second = openSurface(first.state, doc("launch"), ids);
  // A second document is a second tab; the first keeps its document.
  assert.notEqual(second.surfaceId, first.surfaceId);
  assert.equal(second.state.surfaces[first.surfaceId].params?.slug, "roadmap");
  assert.equal(second.state.surfaces[second.surfaceId].params?.slug, "launch");
  // The same document again focuses its tab rather than adding another.
  const again = openSurface(second.state, doc("roadmap"), ids);
  assert.equal(again.surfaceId, first.surfaceId);
  assert.equal(again.state.activeSurfaceId, first.surfaceId);
  assert.equal(Object.keys(again.state.surfaces).length, Object.keys(second.state.surfaces).length);
  assert.equal("dedupeParams" in again.state.surfaces[first.surfaceId], false);
});

test("openSurface with an exclusive claim takes over the whole region", () => {
  const { state, ids } = mkStateWithRight();
  assert.ok(leaves(state.regions.right.tree).length >= 1, "right starts populated");
  const result = openSurface(
    state,
    {
      kind: "page",
      params: { contributionId: "detail_takeover" },
      placement: "tab",
      regionAffinity: "right",
      regionClaim: "exclusive",
      title: "Action",
      exit: { kind: "close-surface", surfaceId: "detail_takeover" },
    },
    ids,
  );
  const rightSurfaceIds = leaves(result.state.regions.right.tree).flatMap(
    (leaf) => [...new Set([...(leaf.tabSurfaceIds ?? []), leaf.surfaceId])],
  );
  assert.deepEqual(rightSurfaceIds, [result.surfaceId], "takeover owns the region alone");
  assert.equal(result.state.surfaces[result.surfaceId].regionClaim, "exclusive");
});

test("opening a shared surface into a claimed region takes the region back", () => {
  const { state, ids } = mkStateWithRight();
  const takeover = openSurface(
    state,
    {
      kind: "page",
      params: { contributionId: "detail_takeover" },
      regionAffinity: "right",
      regionClaim: "exclusive",
      title: "Action",
      exit: { kind: "close-surface", surfaceId: "detail_takeover" },
    },
    ids,
  );
  const reclaimed = openSurface(
    takeover.state,
    { kind: "files", placement: "tab", regionAffinity: "right" },
    ids,
  );
  const rightSurfaceIds = leaves(reclaimed.state.regions.right.tree).flatMap(
    (leaf) => [...new Set([...(leaf.tabSurfaceIds ?? []), leaf.surfaceId])],
  );
  assert.deepEqual(
    rightSurfaceIds,
    [reclaimed.surfaceId],
    "the claim yields: the shared open owns the region, no tab under the takeover",
  );
  assert.notEqual(reclaimed.surfaceId, takeover.surfaceId);
});

test("re-opening the same exclusive surface refreshes instead of replacing", () => {
  const { state, ids } = mkStateWithRight();
  const first = openSurface(
    state,
    {
      extensionId: "lens.example",
      extensionSurfaceId: "detail-takeover",
      kind: "extension",
      params: { itemId: "t1" },
      regionAffinity: "right",
      regionClaim: "exclusive",
      title: "Detail",
      exit: { kind: "close-surface", surfaceId: "lens.example:detail-takeover" },
    },
    ids,
  );
  const second = openSurface(
    first.state,
    {
      extensionId: "lens.example",
      extensionSurfaceId: "detail-takeover",
      kind: "extension",
      params: { itemId: "t2" },
      regionAffinity: "right",
      regionClaim: "exclusive",
      title: "Detail",
      exit: { kind: "close-surface", surfaceId: "lens.example:detail-takeover" },
    },
    ids,
  );
  assert.equal(second.surfaceId, first.surfaceId, "same surface reused");
  assert.deepEqual(second.state.surfaces[second.surfaceId].params, {
    itemId: "t2",
  });
});

const COMPANION_OWNER = {
  extensionId: "lens.example",
  extensionSurfaceId: "board",
};

function openCompanionOwnerInMain(
  state: WorkbenchLayoutState,
  ids: IdFactory,
) {
  return openSurface(
    state,
    {
      ...COMPANION_OWNER,
      kind: "extension",
      navProvenance: markNavDriven("to"),
      placement: "tab",
      regionAffinity: "main",
      title: "Board",
    },
    ids,
  );
}

function openCompanionDetail(state: WorkbenchLayoutState, ids: IdFactory) {
  return openSurface(
    state,
    {
      extensionId: "lens.example",
      extensionSurfaceId: "board-detail",
      kind: "extension",
      companionOf: COMPANION_OWNER,
      placement: "tab",
      regionAffinity: "right",
      regionClaim: "exclusive",
      title: "Detail",
      exit: { kind: "close-surface", surfaceId: "lens.example:board-detail" },
    },
    ids,
  );
}

test("a companion surface never opens without its owner in main", () => {
  const { state, ids } = mkStateWithRight();
  const result = openCompanionDetail(state, ids);
  assert.equal(result.surfaceId, "", "open is a no-op");
  assert.equal(result.state, state, "state untouched");
});

test("a companion opens normally while its owner holds main", () => {
  const { state, ids } = mkStateWithRight();
  const withOwner = openCompanionOwnerInMain(state, ids);
  const result = openCompanionDetail(withOwner.state, ids);
  assert.ok(result.surfaceId, "companion opened");
  assert.deepEqual(
    result.state.surfaces[result.surfaceId].companionOf,
    COMPANION_OWNER,
    "the owner binding is stamped on the instance",
  );
  // Invariant holds: nothing to evict while the owner is present.
  const enforced = enforceCompanionSurfaces(result.state, ids);
  assert.ok(enforced.surfaces[result.surfaceId], "companion survives the sweep");
});

test("a companion closes the moment its owner leaves main", () => {
  const { state, ids } = mkStateWithRight();
  const withOwner = openCompanionOwnerInMain(state, ids);
  const withDetail = openCompanionDetail(withOwner.state, ids);
  const ownerGone = closeSurface(withDetail.state, withOwner.surfaceId, ids);
  const enforced = enforceCompanionSurfaces(ownerGone, ids);
  assert.equal(
    enforced.surfaces[withDetail.surfaceId],
    undefined,
    "companion evicted with its owner",
  );
});

test("a companion closes when another tab covers its owner", () => {
  const { state, ids } = mkStateWithRight();
  const withOwner = openCompanionOwnerInMain(state, ids);
  const withDetail = openCompanionDetail(withOwner.state, ids);
  // The owner stays in main's tab stack but a chat tab now shows instead.
  const covered = openSurface(
    withDetail.state,
    {
      kind: "chat",
      navProvenance: markNavDriven("to"),
      placement: "tab",
      regionAffinity: "main",
      title: "Chat",
    },
    ids,
  );
  const focused = focusSurface(covered.state, covered.surfaceId);
  const enforced = enforceCompanionSurfaces(focused, ids);
  assert.equal(
    enforced.surfaces[withDetail.surfaceId],
    undefined,
    "companion follows what the user actually sees",
  );
});

test("a floating companion closes with its owner too", () => {
  const { state, ids } = mkStateWithRight();
  const withOwner = openCompanionOwnerInMain(state, ids);
  const withDetail = openCompanionDetail(withOwner.state, ids);
  const floated = floatSurface(withDetail.state, withDetail.surfaceId, ids);
  const ownerGone = closeSurface(floated, withOwner.surfaceId, ids);
  const enforced = enforceCompanionSurfaces(ownerGone, ids);
  assert.equal(enforced.surfaces[withDetail.surfaceId], undefined);
  assert.equal(
    enforced.floating.some(
      (overlay) =>
        overlay.ref.type === "surface" &&
        overlay.ref.surfaceId === withDetail.surfaceId,
    ),
    false,
    "the overlay is gone as well",
  );
});

test("openSurface on a fresh chat session adds a tile to main", () => {
  const { state, ids } = mkState();
  const result = openSurface(
    state,
    { kind: "chat", navProvenance: markNavDriven("to"), sessionId: "s9" },
    ids,
  );
  assert.equal(leaves(result.state.regions.main.tree).length, 2);
  assert.equal(result.state.activeSurfaceId, result.surfaceId);
  assertMainInvariant(result.state);
});

// --- Fuzz: invariants hold under random operation sequences -----------------

test("main invariant holds under a long mixed operation sequence", () => {
  let { state, ids } = mkState();
  // deterministic pseudo-sequence (no Math.random)
  const ops = [0, 1, 2, 3, 4, 1, 2, 0, 3, 4, 2, 1, 0, 2, 3, 1, 4, 0, 2, 1];
  for (const op of ops) {
    const mainLeaves = leaves(state.regions.main.tree);
    const rightSurfaceIds = surfaceIdsInRegion(state, "right");
    switch (op) {
      case 0: {
        const anchor = mainLeaves[mainLeaves.length - 1]?.surfaceId ?? state.activeSurfaceId;
        state = splitSurface(state, anchor, "row", { kind: "chat", sessionId: ids("s") }, ids).state;
        break;
      }
      case 1: {
        const closable = mainLeaves
          .map((l) => state.surfaces[l.surfaceId])
          .find((s) => s && s.closePolicy !== "locked");
        if (closable) state = closeSurface(state, closable.id, ids);
        break;
      }
      case 2: {
        if (rightSurfaceIds[0]) state = closeSurface(state, rightSurfaceIds[0], ids);
        break;
      }
      case 3:
        state = restoreRegion(state, "right", ids);
        break;
      case 4:
        state = restoreRegion(state, "bottom", ids);
        break;
    }
    assertMainInvariant(state);
    assertSizesNormalized(state.regions.main.tree);
    assertSizesNormalized(state.regions.right.tree);
    assertSizesNormalized(state.regions.bottom.tree);
  }
});

// --- Navigation door: I2 wiring conformance ---------------------------------
// These assert the door FIRES through the reducer entry points, not just that
// assertNavProvenance works in isolation — unwiring either call site must turn
// at least one of these red.

test("openSurface into main without nav provenance is rejected at the door", () => {
  const { state, ids } = mkState();
  assert.throws(
    () =>
      openSurface(
        state,
        { kind: "settings", placement: "tab", regionAffinity: "main", title: "Settings" },
        ids,
      ),
    /bypassed navigation history/,
  );
});

test("replaceRegionSurface on main without nav provenance is rejected at materialization", () => {
  const { state, ids } = mkState();
  assert.throws(
    () =>
      replaceRegionSurface(
        state,
        "main",
        { kind: "settings", title: "Settings" },
        ids,
      ),
    /bypassed navigation history/,
  );
});

test("a non-main open without nav provenance stays allowed (no over-gating)", () => {
  const { state, ids } = mkState();
  const restored = restoreRegion(state, "right", ids);
  const result = openSurface(
    restored,
    { kind: "context", placement: "tab", regionAffinity: "right", title: "Context" },
    ids,
  );
  assert.notEqual(result.surfaceId, "");
  assert.ok(result.state.surfaces[result.surfaceId]);
});

// --- C16 pane context: materialize carrier door (T6) -----------------------

test("openSurface dedupe ignores paneContextBinding (I5 / authority A2)", () => {
  const ids = createIdFactory();
  const binding = { resolverId: "nexus", target: { t: "t1" } };
  const first = openSurface(
    createDefaultLayout(ids),
    { kind: "chat", navProvenance: markNavDriven("to"), chatBinding: binding, paneContextBinding: { subject: { kind: "lens.thread", id: "t1" } } },
    ids,
  ).state;
  const before = leaves(first.regions.main.tree).length;
  const second = openSurface(
    first,
    { kind: "chat", navProvenance: markNavDriven("to"), chatBinding: binding, paneContextBinding: { subject: { kind: "lens.thread", id: "OTHER" } } },
    ids,
  ).state;
  assert.equal(leaves(second.regions.main.tree).length, before);
});

test("openSurface: terminals dedupe on endpoint identity; distinct endpoints stay distinct", () => {
  const ids = createIdFactory();
  const open = (state: WorkbenchLayoutState, endpointId: string, title?: string) =>
    openSurface(
      state,
      {
        kind: "terminal",
        regionAffinity: "main",
        placement: "tab",
        navProvenance: markNavDriven("to"),
        terminalBinding: {
          endpoint: {
            providerId: "lens.plugins.nexus.terminal",
            endpointId,
            ...(title ? { title } : {}),
          },
        },
      },
      ids,
    ).state;

  const terminals = (s: WorkbenchLayoutState) =>
    Object.values(s.surfaces).filter((x) => x.kind === "terminal").length;

  const s1 = open(createDefaultLayout(ids), "agent:helper");
  assert.equal(terminals(s1), 1);
  // A DIFFERENT endpoint opens a distinct terminal pane.
  const s2 = open(s1, "agent:mona");
  assert.equal(terminals(s2), 2);
  // The SAME endpoint (even with a different title — identity is endpoint-only)
  // dedupes/refocuses instead of opening a duplicate.
  const s3 = open(s2, "agent:helper", "a different tab title");
  assert.equal(terminals(s3), 2);
});

test("openSurface fails loud when paneContextBinding conflicts with chatBinding (I7, §2.3)", () => {
  const ids = createIdFactory();
  assert.throws(() =>
    openSurface(
      createDefaultLayout(ids),
      {
        kind: "chat",
        navProvenance: markNavDriven("to"),
        chatBinding: { resolverId: "nexus", target: { t: "t1" }, bindingRef: { subject: { kind: "lens.thread", id: "t1" } } },
        paneContextBinding: { subject: { kind: "lens.thread", id: "t2" } },
      },
      ids,
    ),
  );
});

test("openSurface fails loud on a structurally-invalid paneContextBinding (§2.1)", () => {
  const ids = createIdFactory();
  assert.throws(() =>
    openSurface(
      createDefaultLayout(ids),
      { kind: "chat", navProvenance: markNavDriven("to"), paneContextBinding: { subject: { kind: "", id: "" } } },
      ids,
    ),
  );
});

test("materializeSurface preserves a valid paneContextBinding onto the instance", () => {
  const ids = createIdFactory();
  const ctx = { subject: { kind: "lens.thread", id: "t1" } };
  const opened = openSurface(
    restoreRegion(createDefaultLayout(ids), "right", ids),
    { kind: "context", regionAffinity: "right", paneContextBinding: ctx },
    ids,
  );
  assert.deepEqual(opened.state.surfaces[opened.surfaceId].paneContextBinding, ctx);
});

test("reopening an existing extension surface refreshes paneContextBinding", () => {
  const ids = createIdFactory();
  const initial = openSurface(
    createDefaultLayout(ids),
    {
      kind: "extension",
      extensionId: "lens.nexus",
      extensionSurfaceId: "nexus-conversation",
      params: { mode: "session", target: "dexter" },
      regionAffinity: "main",
      navProvenance: markNavDriven("to"),
      title: "dexter",
    },
    ids,
  );
  assert.equal(
    initial.state.surfaces[initial.surfaceId].paneContextBinding,
    undefined,
  );

  const ctx = {
    subject: {
      kind: "lens.plugins.nexus.agent",
      id: "dexter",
      label: "dexter",
    },
    purpose: "lens.auxiliary",
  };
  const reopened = openSurface(
    initial.state,
    {
      kind: "extension",
      extensionId: "lens.nexus",
      extensionSurfaceId: "nexus-conversation",
      params: { mode: "session", target: "dexter" },
      paneContextBinding: ctx,
      regionAffinity: "main",
      navProvenance: markNavDriven("to"),
      title: "dexter",
    },
    ids,
  );

  assert.equal(reopened.surfaceId, initial.surfaceId);
  assert.deepEqual(
    reopened.state.surfaces[reopened.surfaceId].paneContextBinding,
    ctx,
  );
});

// (Operator): Move to center replaces main's one thing (was: tabbed in
// beside it); still no split, and the rail keeps its surviving selection.
test("moving a background right-rail tab to center replaces main's one thing without splitting and preserves surviving right-rail selection", () => {
  const ids = createIdFactory();
  let state = createDefaultLayout(ids);
  const mainChatId = state.regions.main.activeSurfaceId!;
  const von = openSurface(state, { kind: "logs", title: "Von", placement: "tab", regionAffinity: "right" }, ids);
  const integrator = openSurface(von.state, { kind: "terminal", title: "Observer", placement: "tab", regionAffinity: "right" }, ids);
  const nel = openSurface(integrator.state, { kind: "browser", title: "nel", placement: "tab", regionAffinity: "right" }, ids);
  state = focusSurface(nel.state, integrator.surfaceId);

  const moved = moveSurface(state, nel.surfaceId, "main", ids);
  assert.equal(findSurfaceRegion(moved, nel.surfaceId), "main");
  assert.equal(moved.regions.main.tree?.type, "leaf");
  assert.equal(moved.regions.main.tree?.surfaceId, nel.surfaceId);
  assert.deepEqual(surfaceIdsInTree(moved.regions.main.tree), [nel.surfaceId]);
  assert.equal(moved.surfaces[mainChatId], undefined);
  assert.equal(moved.regions.main.activeSurfaceId, nel.surfaceId);
  assert.equal(findSurfaceRegion(moved, integrator.surfaceId), "right");
  assert.ok(!surfaceIdsInTree(moved.regions.right.tree).includes(nel.surfaceId));
  assert.equal(moved.regions.right.activeSurfaceId, integrator.surfaceId);

  // Moving back to right tabs into the right rail instead of splitting it.
  const movedBack = moveSurface(moved, nel.surfaceId, "right", ids);
  assert.equal(findSurfaceRegion(movedBack, nel.surfaceId), "right");
  assert.equal(movedBack.regions.right.tree?.type, "leaf");
  assert.equal(movedBack.regions.right.activeSurfaceId, nel.surfaceId);
  // Main falls back to a new conversation (the replaced chat left).
  const fallback = movedBack.regions.main.activeSurfaceId!;
  assert.notEqual(fallback, nel.surfaceId);
  assert.equal(movedBack.surfaces[fallback]?.kind, "chat");
});

test("reopening a moved chatBinding surface with regionAffinity:right refocuses it in main without duplicating", () => {
  const ids = createIdFactory();
  const binding = {
    resolverId: "lens.nexus.conversation",
    target: { mode: "session", gatewayUrl: "http://g", agentId: "a_nel", sessionId: "s_nel" },
  };
  const nelInput = {
    kind: "extension" as const,
    extensionId: "lens.nexus",
    extensionSurfaceId: "nexus-side-chat",
    surfaceId: "extension:lens.nexus:nexus-side-chat:right:chat-nel",
    title: "nel",
    placement: "tab" as const,
    regionAffinity: "right" as const,
    chatBinding: binding,
  };
  let state = createDefaultLayout(ids);
  state = openSurface(state, { kind: "logs", title: "Von", placement: "tab", regionAffinity: "right" }, ids).state;
  const opened = openSurface(state, nelInput, ids);
  const moved = moveSurface(opened.state, opened.surfaceId, "main", ids);
  assert.equal(findSurfaceRegion(moved, opened.surfaceId), "main");

  const reopenedBySameInput = openSurface(moved, nelInput, ids);
  assert.equal(reopenedBySameInput.surfaceId, opened.surfaceId);
  assert.equal(findSurfaceRegion(reopenedBySameInput.state, opened.surfaceId), "main");
  assert.ok(!surfaceIdsInTree(reopenedBySameInput.state.regions.right.tree).includes(opened.surfaceId));
  assert.equal(reopenedBySameInput.state.surfaces[opened.surfaceId].regionAffinity, "main");
  assert.equal(reopenedBySameInput.state.activeRegionId, "main");
  assert.equal(reopenedBySameInput.state.activeSurfaceId, opened.surfaceId);

  const reopenedByBindingOnly = openSurface(
    reopenedBySameInput.state,
    { ...nelInput, surfaceId: "extension:lens.nexus:nexus-side-chat:right:chat-alias" },
    ids,
  );
  assert.equal(reopenedByBindingOnly.surfaceId, opened.surfaceId);
  assert.equal(findSurfaceRegion(reopenedByBindingOnly.state, opened.surfaceId), "main");
  assert.ok(!surfaceIdsInTree(reopenedByBindingOnly.state.regions.right.tree).includes(opened.surfaceId));
});

test("moveSurface defensively scrubs stale duplicates from other regions and previousTree", () => {
  const ids = createIdFactory();
  let state = createDefaultLayout(ids);
  const von = openSurface(state, { kind: "logs", title: "Von", placement: "tab", regionAffinity: "right" }, ids);
  const nel = openSurface(von.state, { kind: "browser", title: "nel", placement: "tab", regionAffinity: "right" }, ids);
  // Inject a stale duplicate of nel into bottom.previousTree (closed bottom).
  const poisoned: WorkbenchLayoutState = {
    ...nel.state,
    regions: {
      ...nel.state.regions,
      bottom: {
        ...nel.state.regions.bottom,
        previousTree: { id: "stale-leaf", type: "leaf", surfaceId: nel.surfaceId },
      },
    },
  };

  const moved = moveSurface(poisoned, nel.surfaceId, "main", ids);
  assert.equal(findSurfaceRegion(moved, nel.surfaceId), "main");
  assert.ok(!surfaceIdsInTree(moved.regions.right.tree).includes(nel.surfaceId));
  assert.ok(!surfaceIdsInTree(moved.regions.bottom.previousTree ?? null).includes(nel.surfaceId));
});

test("native kind:'chat' with sessionId normalizes onto egregore.session chatBinding and deduplicates across main, floating, and dock-right", () => {
  const ids = createIdFactory();
  let state = createDefaultLayout(ids);

  // Opening a native session chat in main attaches canonical egregore.session chatBinding.
  const openedMain = openSurface(
    state,
    {
      kind: "chat",
      sessionId: "s-42",
      title: "Session 42",
      placement: "tab",
      navProvenance: markNavDriven("to"),
    },
    ids,
  );
  state = openedMain.state;
  assert.deepEqual(state.surfaces[openedMain.surfaceId]?.chatBinding, {
    resolverId: "egregore.session",
    target: { sessionId: "s-42" },
  });

  // Opening the same sessionId in right (or via replaceRegionSurface) reuses the ONE surface.
  const openedRight = openSurface(
    state,
    {
      kind: "chat",
      sessionId: "s-42",
      title: "Session 42",
      placement: "tab",
      regionAffinity: "right",
    },
    ids,
  );
  assert.equal(openedRight.surfaceId, openedMain.surfaceId);
  assert.equal(
    Object.values(openedRight.state.surfaces).filter((s) => s.kind === "chat" && s.sessionId === "s-42").length,
    1,
  );

  // Pop out to floating, then dock-right via replaceRegionSurface -> still ONE surface, now in right.
  state = floatSurface(openedRight.state, openedMain.surfaceId, ids);
  assert.equal(findSurfaceRegion(state, openedMain.surfaceId), null);
  assert.ok(state.floating.some((f) => f.ref.surfaceId === openedMain.surfaceId));
  const dockedRight = replaceRegionSurface(
    state,
    "right",
    {
      kind: "chat",
      sessionId: "s-42",
      title: "Session 42",
      regionAffinity: "right",
    },
    ids,
  );
  assert.equal(dockedRight.surfaceId, openedMain.surfaceId);
  assert.equal(findSurfaceRegion(dockedRight.state, openedMain.surfaceId), "right");
  assert.equal(dockedRight.state.floating.some((f) => f.ref.surfaceId === openedMain.surfaceId), false);
  assert.equal(
    Object.values(dockedRight.state.surfaces).filter((s) => s.kind === "chat" && s.sessionId === "s-42").length,
    1,
  );

  // Empty/unanchored draft chats (sessionId absent or "") remain unaffected without chatBinding.
  const draftA = openSurface(
    dockedRight.state,
    {
      kind: "chat",
      title: "Draft A",
      placement: "tab",
      regionAffinity: "main",
      navProvenance: markNavDriven("to"),
    },
    ids,
  );
  const draftB = openSurface(
    draftA.state,
    { kind: "chat", sessionId: "", title: "Draft B", placement: "tab", regionAffinity: "right" },
    ids,
  );
  assert.equal(draftB.state.surfaces[draftA.surfaceId]?.chatBinding, undefined);
  assert.equal(draftB.state.surfaces[draftB.surfaceId]?.chatBinding, undefined);
  assert.notEqual(draftA.surfaceId, draftB.surfaceId);
});

test("(Hold 5): keeps kind:'chat' sessionId and egregore.session chatBinding synchronized on clear and rebind", () => {
  const ids = createIdFactory();
  let state = createDefaultLayout(ids);

  const bound = openSurface(
    state,
    {
      kind: "chat",
      navProvenance: markNavDriven("to"),
      placement: "tab",
      regionAffinity: "main",
      sessionId: "s1",
      title: "Session 1",
    },
    ids,
  );
  state = bound.state;
  assert.deepEqual(state.surfaces[bound.surfaceId]?.chatBinding, {
    resolverId: "egregore.session",
    target: { sessionId: "s1" },
  });

  // Clearing sessionId: "" on an existing bound native chat clears both sessionId and stale chatBinding.
  const cleared = openSurface(
    state,
    {
      kind: "chat",
      navProvenance: markNavDriven("to"),
      surfaceId: bound.surfaceId,
      sessionId: "",
      regionAffinity: "main",
    },
    ids,
  );
  assert.equal(cleared.surfaceId, bound.surfaceId);
  assert.equal(cleared.state.surfaces[bound.surfaceId]?.sessionId, undefined);
  assert.equal(cleared.state.surfaces[bound.surfaceId]?.chatBinding, undefined);

  // Passing sessionId: "s2" alongside a stale egregore.session chatBinding for "s1" re-syncs onto "s2".
  const rebound = openSurface(
    cleared.state,
    {
      kind: "chat",
      navProvenance: markNavDriven("to"),
      placement: "tab",
      regionAffinity: "main",
      sessionId: "s2",
      chatBinding: { resolverId: "egregore.session", target: { sessionId: "s1" } },
      title: "Session 2",
    },
    ids,
  );
  assert.equal(rebound.state.surfaces[rebound.surfaceId]?.sessionId, "s2");
  assert.deepEqual(rebound.state.surfaces[rebound.surfaceId]?.chatBinding, {
    resolverId: "egregore.session",
    target: { sessionId: "s2" },
  });
});

test("openFloatingSurface creates returnTo: null, dedupes floating by raising z-order, and respects docked singletons", () => {
  const ids = createIdFactory();
  const base = createDefaultLayout(ids);

  const opened = openFloatingSurface(
    base,
    {
      kind: "files",
      title: "Files",
      regionAffinity: "right",
      closePolicy: "close-leaf",
      cardinality: 1,
      detachable: true,
    },
    ids,
  );
  assert.equal(opened.state.floating.length, 1);
  assert.equal(opened.state.floating[0]!.ref.surfaceId, opened.surfaceId);
  assert.equal(opened.state.floating[0]!.returnTo, null);
  assert.equal(opened.state.activeSurfaceId, opened.surfaceId);
  assert.equal(opened.state.regions.right.mode, "closed");

  // Open another floating overlay above it, then re-open files -> raises z-order without duplicating.
  const logsFloat = openFloatingSurface(
    opened.state,
    { kind: "logs", title: "Logs", regionAffinity: "bottom", closePolicy: "close-leaf" },
    ids,
  );
  assert.equal(logsFloat.state.floating.length, 2);
  const raised = openFloatingSurface(
    logsFloat.state,
    { kind: "files", title: "Files", regionAffinity: "right", closePolicy: "close-leaf", cardinality: 1 },
    ids,
  );
  assert.equal(raised.surfaceId, opened.surfaceId);
  assert.equal(raised.state.floating.length, 2);
  const filesOverlay = raised.state.floating.find((o) => o.ref.surfaceId === opened.surfaceId)!;
  const logsOverlay = raised.state.floating.find((o) => o.ref.surfaceId === logsFloat.surfaceId)!;
  assert.ok(filesOverlay.zIndex > logsOverlay.zIndex);

  // Dock files into open bottom and focus main chat, then openFloatingSurface -> focuses docked bottom without ripping out!
  const dockedBottom = dockFloatingSurface(raised.state, filesOverlay.id, "bottom", ids);
  const mainChatFocused = focusSurface(dockedBottom, dockedBottom.regions.main.activeSurfaceId!);
  const revealed = openFloatingSurface(
    mainChatFocused,
    { kind: "files", title: "Files", regionAffinity: "right", closePolicy: "close-leaf", cardinality: 1 },
    ids,
  );
  assert.equal(revealed.surfaceId, opened.surfaceId);
  assert.equal(revealed.state.floating.length, 1); // only logs remains floating
  assert.equal(revealed.state.regions.bottom.mode, "open");
  assert.equal(revealed.state.activeSurfaceId, opened.surfaceId);
  assert.equal(findSurfaceRegion(revealed.state, opened.surfaceId), "bottom");
});

test("floatSurface records returnTo anchor and dockFloatingSurface / snapSurface support left, right, main, bottom", () => {
  const { state, ids } = mkStateWithRight();
  const id = filesId(state);
  const leftBefore = state.regions.left;

  const floated = floatSurface(state, id, ids);
  assert.equal(floated.floating.length, 1);
  assert.equal(floated.floating[0]!.returnTo?.region, "right");
  assert.ok(floated.floating[0]!.returnTo?.leafId);
  assert.equal(typeof floated.floating[0]!.returnTo?.tabIndex, "number");

  // Dock left -> horizontal row split [filesLeaf, mainChatTree] on left of main, never touching left rail.
  const dockedLeft = dockFloatingSurface(floated, floated.floating[0]!.id, "left", ids);
  assert.equal(dockedLeft.floating.length, 0);
  assert.equal(findSurfaceRegion(dockedLeft, id), "main");
  assert.equal(dockedLeft.surfaces[id]?.regionAffinity, "main");
  assert.deepEqual(dockedLeft.regions.left, leftBefore);
  const mainTree = dockedLeft.regions.main.tree!;
  assert.equal(mainTree.type, "split");
  if (mainTree.type === "split") {
    assert.equal(mainTree.direction, "row");
    assert.ok(findLeaf(mainTree.children[0], id));
  }

  // snapSurface across bottom -> main -> left -> right -> floatSurface -> dock center (main)
  const snappedBottom = snapSurface(dockedLeft, id, "bottom", ids);
  assert.equal(findSurfaceRegion(snappedBottom, id), "bottom");
  const snappedMain = snapSurface(snappedBottom, id, "main", ids);
  assert.equal(findSurfaceRegion(snappedMain, id), "main");
  // Snapping from main tab/right-side to left splits main with files on children[0].
  const snappedLeftFromMain = snapSurface(snappedMain, id, "left", ids);
  assert.equal(findSurfaceRegion(snappedLeftFromMain, id), "main");
  assert.equal(snappedLeftFromMain.regions.main.tree?.type, "split");

  const refloated = floatSurface(snappedLeftFromMain, id, ids);
  const dockedCenter = dockFloatingSurface(refloated, refloated.floating[0]!.id, "main", ids);
  assert.equal(dockedCenter.floating.length, 0);
  assert.equal(findSurfaceRegion(dockedCenter, id), "main");
});

test("openFloatingSurface ignores closed previousTree, opens floating, and scrubs stale previousTree copy", () => {
  const ids = createIdFactory();
  const withFiles = openSurface(
    createDefaultLayout(ids),
    { kind: "files", title: "Files", regionAffinity: "right", closePolicy: "close-leaf", cardinality: 1 },
    ids,
  );
  const withSibling = openSurface(
    withFiles.state,
    { kind: "context", title: "Context", regionAffinity: "right", placement: "tab" },
    ids,
  );
  const closedRight = closeRegion(withSibling.state, "right");
  assert.equal(closedRight.regions.right.mode, "closed");
  assert.ok(surfaceIdsInTree(closedRight.regions.right.previousTree ?? null).includes(withFiles.surfaceId));

  const floated = openFloatingSurface(
    closedRight,
    { kind: "files", title: "Files", regionAffinity: "right", closePolicy: "close-leaf", cardinality: 1 },
    ids,
  );

  assert.equal(floated.state.regions.right.mode, "closed");
  assert.equal(floated.state.floating.length, 1);
  assert.equal(floated.state.floating[0]!.ref.surfaceId, floated.surfaceId);
  assert.equal(floated.state.floating[0]!.returnTo, null);
  assert.equal(
    surfaceIdsInTree(floated.state.regions.right.previousTree ?? null).includes(withFiles.surfaceId),
    false,
  );
  assert.equal(floated.state.surfaces[withFiles.surfaceId], undefined);
  // Restoring right brings back Context without resurrecting a duplicate files singleton.
  const restored = restoreRegion(floated.state, "right", ids);
  assert.deepEqual(logicalKindsInRegion(restored, "right"), ["context"]);
});

test("moveSurface clears maximized when another surface in targetRegion is maximized", () => {
  const { state, ids } = mkStateWithRight();
  const files = filesId(state);
  const rightSibling = openSurface(
    state,
    { kind: "logs", title: "Logs", regionAffinity: "right", placement: "tab" },
    ids,
  );
  const inMain = moveSurface(rightSibling.state, files, "main", ids);
  const maximizedSibling = maximizeSurface(inMain, rightSibling.surfaceId);
  assert.equal(maximizedSibling.maximized?.surfaceId, rightSibling.surfaceId);
  assert.equal(maximizedSibling.maximized?.regionId, "right");

  const movedBack = moveSurface(maximizedSibling, files, "right", ids);
  assert.equal(movedBack.maximized, null);
  assert.equal(movedBack.regions.right.activeSurfaceId, files);
});

test("floatSurface lifts a preserved previousTree surface keeping its ID and rail returnTo", () => {
  const ids = createIdFactory();
  const opened = openSurface(
    createDefaultLayout(ids),
    { kind: "context", title: "Context Explorer", regionAffinity: "right", placement: "tab" },
    ids,
  );
  const withSibling = openSurface(
    opened.state,
    { kind: "files", title: "Files", regionAffinity: "right", placement: "tab" },
    ids,
  );
  const closedRight = closeRegion(withSibling.state, "right");
  assert.equal(closedRight.regions.right.mode, "closed");
  assert.ok(surfaceIdsInTree(closedRight.regions.right.previousTree ?? null).includes(opened.surfaceId));

  const floated = floatSurface(closedRight, opened.surfaceId, ids);
  const overlay = floated.floating.find((o) => o.ref.surfaceId === opened.surfaceId);
  assert.ok(overlay);
  assert.equal(overlay.returnTo?.region, "right");
  assert.equal(floated.activeSurfaceId, opened.surfaceId);
  assert.equal(floated.regions.right.mode, "closed");
  assert.equal(
    surfaceIdsInTree(floated.regions.right.previousTree ?? null).includes(opened.surfaceId),
    false,
  );
  assert.ok(surfaceIdsInTree(floated.regions.right.previousTree ?? null).includes(withSibling.surfaceId));
});

test("unbound extension open on deterministic legacy singleton ID never overwrites an existing bound chat surface", () => {
  const ids = createIdFactory();
  const legacyId = "extension:lens.nexus:nexus-conversation:main";
  const sessionBinding = {
    resolverId: "lens.nexus.conversation",
    target: {
      mode: "session",
      gatewayUrl: "http://127.0.0.1:4100",
      agentId: "a_legacy",
      sessionId: "s_legacy",
    },
  };
  const openedSession = openSurface(
    createDefaultLayout(ids),
    {
      kind: "extension",
      extensionId: "lens.nexus",
      extensionSurfaceId: "nexus-conversation",
      surfaceId: legacyId,
      regionAffinity: "main",
      placement: "tab",
      navProvenance: markNavDriven("to"),
      title: "legacy-agent",
      params: {
        mode: "session",
        target: "legacy-agent",
        gatewayUrl: "http://127.0.0.1:4100",
        agentId: "a_legacy",
        sessionId: "s_legacy",
      },
      chatBinding: sessionBinding,
    },
    ids,
  );
  assert.equal(openedSession.surfaceId, legacyId);

  // Unbound #Nexus reference-chip open carries deterministic surfaceId with no chatBinding.
  const openedChannel = openSurface(
    openedSession.state,
    {
      kind: "extension",
      extensionId: "lens.nexus",
      extensionSurfaceId: "nexus-conversation",
      surfaceId: legacyId,
      regionAffinity: "main",
      placement: "tab",
      navProvenance: markNavDriven("to"),
      title: "# Nexus",
      params: { mode: "thread", target: "Nexus" },
    },
    ids,
  );

  // Must mint a fresh ID instead of overwriting params/title onto the bound session surface.
  assert.notEqual(openedChannel.surfaceId, legacyId);
  assert.equal(openedChannel.state.surfaces[legacyId]?.title, "legacy-agent");
  assert.deepEqual(openedChannel.state.surfaces[legacyId]?.chatBinding, sessionBinding);
  assert.equal(openedChannel.state.surfaces[legacyId]?.params?.mode, "session");

  const channelSurface = openedChannel.state.surfaces[openedChannel.surfaceId];
  assert.ok(channelSurface);
  assert.equal(channelSurface.title, "# Nexus");
  assert.deepEqual(channelSurface.params, { mode: "thread", target: "Nexus" });
  assert.equal(channelSurface.chatBinding, undefined);

  // A repeat unbound open reuses the unbound surface instead of creating a third tab.
  const reopenedChannel = openSurface(
    openedChannel.state,
    {
      kind: "extension",
      extensionId: "lens.nexus",
      extensionSurfaceId: "nexus-conversation",
      surfaceId: legacyId,
      regionAffinity: "main",
      placement: "tab",
      navProvenance: markNavDriven("to"),
      title: "# ops",
      params: { mode: "thread", target: "ops" },
    },
    ids,
  );
  assert.equal(reopenedChannel.surfaceId, openedChannel.surfaceId);
  assert.deepEqual(reopenedChannel.state.surfaces[reopenedChannel.surfaceId]?.params, {
    mode: "thread",
    target: "ops",
  });
  assert.equal(reopenedChannel.state.surfaces[legacyId]?.params?.mode, "session");

  // Floating the collision-remapped unbound surface and reopening with the colliding deterministic ID
  // must focus and refresh the floated pane instead of creating a duplicate.
  const floated = floatSurface(reopenedChannel.state, reopenedChannel.surfaceId, ids);
  assert.deepEqual(
    floated.floating.map((overlay) => overlay.ref.surfaceId),
    [reopenedChannel.surfaceId],
  );
  const afterFloatReopen = openSurface(
    floated,
    {
      kind: "extension",
      extensionId: "lens.nexus",
      extensionSurfaceId: "nexus-conversation",
      surfaceId: legacyId,
      regionAffinity: "main",
      placement: "tab",
      navProvenance: markNavDriven("to"),
      title: "# release",
      params: { mode: "thread", target: "release" },
    },
    ids,
  );
  assert.equal(afterFloatReopen.surfaceId, reopenedChannel.surfaceId);
  assert.deepEqual(
    afterFloatReopen.state.floating.map((overlay) => overlay.ref.surfaceId),
    [reopenedChannel.surfaceId],
  );
  assert.equal(afterFloatReopen.state.activeSurfaceId, reopenedChannel.surfaceId);
  assert.deepEqual(afterFloatReopen.state.surfaces[reopenedChannel.surfaceId]?.params, {
    mode: "thread",
    target: "release",
  });
  assert.deepEqual(afterFloatReopen.state.surfaces[legacyId]?.chatBinding, sessionBinding);
});

test("openFloatingSurface avoids explicit surfaceId collision with an incompatible bound surface", () => {
  const { state, ids } = mkState();
  const legacyId = "extension:lens.nexus:nexus-conversation:main";
  const sessionBinding = {
    resolverId: "lens.nexus.conversation",
    target: {
      mode: "session",
      gatewayUrl: "http://127.0.0.1:4100",
      agentId: "a_legacy",
      sessionId: "s_legacy",
    },
  };
  const withBound = openSurface(
    state,
    {
      kind: "extension",
      extensionId: "lens.nexus",
      extensionSurfaceId: "nexus-conversation",
      surfaceId: legacyId,
      regionAffinity: "right",
      placement: "tab",
      title: "legacy-agent",
      params: {
        mode: "session",
        target: "legacy-agent",
        gatewayUrl: "http://127.0.0.1:4100",
        agentId: "a_legacy",
        sessionId: "s_legacy",
      },
      chatBinding: sessionBinding,
    },
    ids,
  );

  const floatedUnbound = openFloatingSurface(
    withBound.state,
    {
      kind: "extension",
      extensionId: "lens.nexus",
      extensionSurfaceId: "nexus-conversation",
      surfaceId: legacyId,
      regionAffinity: "main",
      placement: "tab",
      navProvenance: markNavDriven("to"),
      title: "# Nexus",
      params: { mode: "thread", target: "Nexus" },
    },
    ids,
  );

  // Must remap to a fresh floating ID and preserve the bound right-rail surface verbatim.
  assert.notEqual(floatedUnbound.surfaceId, legacyId);
  assert.equal(floatedUnbound.state.surfaces[legacyId]?.title, "legacy-agent");
  assert.deepEqual(floatedUnbound.state.surfaces[legacyId]?.chatBinding, sessionBinding);
  assert.equal(floatedUnbound.state.surfaces[floatedUnbound.surfaceId]?.chatBinding, undefined);
  assert.deepEqual(
    floatedUnbound.state.floating.map((overlay) => overlay.ref.surfaceId),
    [floatedUnbound.surfaceId],
  );

  // Repeat openFloatingSurface call reuses the remapped floating pane without duplicating.
  const repeatFloat = openFloatingSurface(
    floatedUnbound.state,
    {
      kind: "extension",
      extensionId: "lens.nexus",
      extensionSurfaceId: "nexus-conversation",
      surfaceId: legacyId,
      regionAffinity: "main",
      placement: "tab",
      navProvenance: markNavDriven("to"),
      title: "# Nexus",
      params: { mode: "thread", target: "Nexus" },
    },
    ids,
  );
  assert.equal(repeatFloat.surfaceId, floatedUnbound.surfaceId);
  assert.deepEqual(
    repeatFloat.state.floating.map((overlay) => overlay.ref.surfaceId),
    [floatedUnbound.surfaceId],
  );
});

test("focusSurface preserves state identity when the target surface is already active", () => {
  const { state } = mkStateWithRight();
  const mainId = state.regions.main.activeSurfaceId!;
  const focused = focusSurface(state, mainId);
  assert.equal(focused.activeSurfaceId, mainId);
  assert.equal(focused.activeRegionId, "main");
  assert.equal(focusSurface(focused, mainId), focused);
});
