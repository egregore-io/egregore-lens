// T-910 rollback safety (Owner: T-910 ships as its own build and must roll back
// to d1b9f8d3 cleanly). Story 1 adds no persisted key and no new shape: the
// layout it saves is the same schemaVersion-2 WorkbenchLayoutState (tiling.ts
// and persistence.ts are unchanged from d1b9f8d3). This test builds a layout
// the new model writes (tabs in the top pane, a bottom split spanning the
// work area, Files/Browser/ticket/page/terminal tabs, a tab dragged out of
// the rail) and checks that the d1b9f8d3 load path (deserializeLayout and the
// layout invariants it hydrates through) reads it back whole, without a throw.
import { describe, expect, it } from "vitest";
import {
  assertLayoutCardinality,
  createDefaultLayout,
  createIdFactory,
  ensureMainInvariant,
  focusSurface,
  mainPaneLeaf,
  leafTabIds,
  moveSurface,
  moveTab,
  openSurface,
  openTab,
  restoreRegion,
  surfaceIdsInTree,
  treeLeaves,
  type SurfaceOpenInput,
  type WorkbenchLayoutState,
} from "@/ui/workbench/protocol";
import { deserializeLayout, serializeLayout } from "../persistence";

// SurfaceInstance / TileLeaf / TileSplit / RegionLayout fields as defined at
// d1b9f8d3 (src/ui/workbench/protocol/tiling.ts, unchanged by T-910).
const SURFACE_KEYS = new Set([
  "id", "kind", "title", "closePolicy", "regionAffinity", "cardinality", "regionClaim",
  "companionOf", "sessionId", "chatBinding", "paneContextBinding", "contextScopeBinding",
  "terminalBinding", "associations", "extensionId", "extensionSurfaceId", "params", "exit",
  "headerInset", "ownsHeader", "presentation", "detachable", "remappedFromSurfaceId",
  // T-910 r2: deliberately tabbed in. An older build ignores the field (its
  // load path copies surfaces as they are and nothing there reads it).
  "tabbedIn",
]);
const NODE_KEYS = new Set(["id", "type", "surfaceId", "tabSurfaceIds", "direction", "children", "sizes"]);
const STATE_KEYS = new Set(["schemaVersion", "activeRegionId", "activeSurfaceId", "regions", "surfaces", "floating", "maximized"]);

const chat: SurfaceOpenInput = {
  kind: "extension",
  extensionId: "lens.nexus",
  extensionSurfaceId: "nexus-conversation",
  title: "Timber",
  chatBinding: {
    resolverId: "lens.nexus.conversation",
    target: { mode: "session", gatewayUrl: "ws://gw", agentId: "a-timber", sessionId: "s-timber" },
  },
};
const ticket = (taskRef: string): SurfaceOpenInput => ({
  kind: "extension",
  extensionId: "lens.action-board",
  extensionSurfaceId: "action-board-task",
  title: taskRef,
  params: { taskRef },
  chatBinding: { resolverId: "lens.comments.task-thread", target: { taskRef } },
});

function newModelLayout(): WorkbenchLayoutState {
  const ids = createIdFactory();
  let state = createDefaultLayout(ids);
  state = openTab(state, chat, ids).state;
  state = openTab(state, { kind: "files", title: "Editor", params: { filesMode: "edit" } }, ids).state;
  state = openTab(state, ticket("T-1010"), ids).state;
  state = openTab(state, { kind: "page", title: "Agents", params: { contributionId: "agents" } }, ids).state;
  state = openTab(state, { kind: "browser", title: "Browser" }, ids).state;
  state = openTab(state, {
    kind: "terminal",
    title: "Main shell",
    terminalBinding: { endpoint: { providerId: "lens.plugins.test.terminal", endpointId: "main" } },
  }, ids).state;
  state = restoreRegion(state, "right", ids);
  const rail = openSurface(state, { ...ticket("T-1129"), placement: "tab", regionAffinity: "right" }, ids);
  state = rail.state;
  const topLeaf = treeLeaves(state.regions.main.tree)[0]!;
  state = moveTab(state, rail.surfaceId, { kind: "split", leafId: topLeaf.id, edge: "right" }, ids);
  return state;
}

function keysOutside(value: unknown, allowed: Set<string>): string[] {
  if (!value || typeof value !== "object") return [];
  return Object.keys(value).filter((key) => !allowed.has(key));
}

function nodeKeysOutside(node: unknown): string[] {
  if (!node || typeof node !== "object") return [];
  const record = node as { children?: unknown[] };
  return [
    ...keysOutside(node, NODE_KEYS),
    ...(Array.isArray(record.children) ? record.children.flatMap(nodeKeysOutside) : []),
  ];
}

describe("rollback safety: the saved layout stays the d1b9f8d3 shape", () => {
  it("writes no key the d1b9f8d3 build does not know", () => {
    const saved = JSON.parse(serializeLayout(newModelLayout())) as WorkbenchLayoutState;
    expect(saved.schemaVersion).toBe(2);
    expect(keysOutside(saved, STATE_KEYS)).toEqual([]);
    for (const surface of Object.values(saved.surfaces)) {
      expect(keysOutside(surface, SURFACE_KEYS)).toEqual([]);
    }
    for (const region of Object.values(saved.regions)) {
      expect(nodeKeysOutside(region.tree)).toEqual([]);
      expect(nodeKeysOutside(region.previousTree)).toEqual([]);
    }
  });

  it("reads back whole through the d1b9f8d3 load path, with no throw from its invariants", () => {
    const state = newModelLayout();
    const restored = deserializeLayout(serializeLayout(state));
    expect(restored).not.toBeNull();
    expect(() => assertLayoutCardinality(restored!)).not.toThrow();
    const checked = ensureMainInvariant(restored!, createIdFactory(500));
    expect(surfaceIdsInTree(checked.regions.main.tree).sort()).toEqual(
      surfaceIdsInTree(state.regions.main.tree).sort(),
    );
    expect(checked.regions.main.tree).toEqual(state.regions.main.tree);
    expect(Object.keys(checked.surfaces).sort()).toEqual(Object.keys(state.surfaces).sort());
  });
});

// T-910 r2 migration (Owner's 31-tab main): before r2 every open added a tab
// to main. A restored main pane keeps its shown tab plus the tabs that were
// deliberately tabbed in (marked tabbedIn); unmarked ones leave the layout
// (their chats stay reachable from the rail; a draft lives in memory only).
describe("restore: main keeps its shown tab and its deliberate tabs", () => {
  it("drops main's unmarked background tabs from a saved layout", () => {
    const ids = createIdFactory();
    let state = createDefaultLayout(ids);
    const opened: string[] = [];
    for (const name of ["A", "B", "C", "D"]) {
      const result = openTab(state, { kind: "page", title: name, params: { contributionId: `p-${name}` } }, ids, { target: "current" });
      state = result.state;
      opened.push(result.surfaceId);
    }
    const leaf = treeLeaves(state.regions.main.tree)[0]!;
    // A pre-r2 save: main holds every tab, none marked; D is shown; B was
    // marked as deliberately tabbed in.
    const saved = JSON.parse(serializeLayout(state)) as WorkbenchLayoutState;
    for (const id of Object.keys(saved.surfaces)) delete (saved.surfaces[id] as { tabbedIn?: boolean }).tabbedIn;
    (saved.surfaces[opened[1]!] as { tabbedIn?: boolean }).tabbedIn = true;
    const restored = deserializeLayout(JSON.stringify(saved))!;
    const restoredLeaf = treeLeaves(restored.regions.main.tree).find((candidate) => candidate.id === leaf.id)!;
    expect(restoredLeaf.surfaceId).toBe(opened[3]);
    expect([...(restoredLeaf.tabSurfaceIds ?? [restoredLeaf.surfaceId])].sort()).toEqual([opened[1]!, opened[3]!].sort());
    expect(restored.surfaces[opened[0]!]).toBeUndefined();
    expect(restored.surfaces[opened[2]!]).toBeUndefined();
    expect(restored.surfaces[opened[1]!]).toBeDefined();
  });
});

// T-910 r2.1 (item 6): once a tab is tabbed in deliberately, main's base item
// is part of the set the user built and survives a restore, on every
// deliberate path. Owner's old non-deliberate pile still prunes.
describe("main's base item survives once a tab is tabbed in deliberately", () => {
  const page = (name: string): SurfaceOpenInput => ({ kind: "page", title: name, params: { contributionId: `p-${name}` } });
  const restoredMain = (state: WorkbenchLayoutState) => leafTabIds(mainPaneLeaf(deserializeLayout(serializeLayout(state))!)!);

  it("Open as tab in main: A, then B and C tabbed in, B shown: restore gives [A, B, C]", () => {
    const ids = createIdFactory();
    let state = createDefaultLayout(ids);
    const a = openTab(state, page("A"), ids);
    state = a.state;
    const b = openTab(state, page("B"), ids, { asTab: true });
    state = b.state;
    const c = openTab(state, page("C"), ids, { asTab: true });
    state = focusSurface(c.state, b.surfaceId);
    expect(restoredMain(state)).toEqual([a.surfaceId, b.surfaceId, c.surfaceId]);
  });

  it("moveTab from a named pane (the rail) into main's strip: restore keeps the base", () => {
    const ids = createIdFactory();
    let state = createDefaultLayout(ids);
    const a = openTab(state, page("A"), ids);
    state = a.state;
    const b = openSurface(state, { ...page("B"), regionAffinity: "right", placement: "tab" }, ids);
    state = b.state;
    state = moveTab(state, b.surfaceId, { kind: "tab", leafId: mainPaneLeaf(state)!.id }, ids);
    expect(restoredMain(state)).toEqual([a.surfaceId, b.surfaceId]);
  });

  it("the static Files tab joining main: restore keeps the base", () => {
    const ids = createIdFactory();
    let state = createDefaultLayout(ids);
    const a = openTab(state, page("A"), ids);
    state = a.state;
    // T-910 railfix: Files defaults to the rail; brought into main by name it joins as
    // a tab (was: the default open).
    const files = openTab(state, { kind: "files", title: "Editor" }, ids, { target: "main" });
    state = files.state;
    expect(restoredMain(state)).toEqual([a.surfaceId, files.surfaceId]);
  });

  it("Operator's old non-deliberate pile still prunes to its shown tab, plus a later deliberate tab", () => {
    const ids = createIdFactory();
    let state = createDefaultLayout(ids);
    const pile: string[] = [];
    for (const name of ["P1", "P2", "P3", "P4"]) {
      const result = openTab(state, page(name), ids, { target: "current" });
      state = result.state;
      pile.push(result.surfaceId);
    }
    // A pre-r2 save: nothing marked, P4 shown.
    const saved = JSON.parse(serializeLayout(state)) as WorkbenchLayoutState;
    for (const id of Object.keys(saved.surfaces)) delete (saved.surfaces[id] as { tabbedIn?: boolean }).tabbedIn;
    let legacy = deserializeLayout(JSON.stringify(saved))!;
    expect(leafTabIds(mainPaneLeaf(legacy)!)).toEqual([pile[3]]);
    // The same pile loaded by an r2 build that never pruned it (still in
    // memory), then one deliberate tab-in: only the shown base is kept.
    legacy = JSON.parse(JSON.stringify(saved)) as WorkbenchLayoutState;
    const later = openTab(legacy, page("Later"), ids, { asTab: true });
    expect([...restoredMain(later.state)].sort()).toEqual([pile[3]!, later.surfaceId].sort());
  });
});

// T-910 r2.1 (item 4, Timber): the static Files tab behaves the same whichever
// path brings it into main. Moved from the rail it is still a static tab:
// the next ordinary open does not replace it.
describe("Files moved from the rail into main stays a static tab", () => {
  it("Move to center of Files, then a plain open: Files survives in main", () => {
    const ids = createIdFactory();
    let state = createDefaultLayout(ids);
    const a = openTab(state, { kind: "page", title: "A", params: { contributionId: "p-A" } }, ids);
    state = a.state;
    const files = openSurface(state, { kind: "files", title: "Editor", regionAffinity: "right", placement: "tab" }, ids);
    state = moveSurface(files.state, files.surfaceId, "main", ids);
    expect(leafTabIds(mainPaneLeaf(state)!)).toEqual([a.surfaceId, files.surfaceId]);
    const next = openTab(state, { kind: "page", title: "N", params: { contributionId: "p-N" } }, ids);
    expect(next.state.surfaces[files.surfaceId]).toBeDefined();
    expect(leafTabIds(mainPaneLeaf(next.state)!)).toContain(files.surfaceId);
    expect(leafTabIds(mainPaneLeaf(next.state)!)).toContain(next.surfaceId);
  });
});

// T-910 r2.2 (Timber): a legacy lone, unmarked Files tab in main. A plain open
// of X has nothing to replace (Files is never replaced), so X joins beside
// Files; the pair must survive a restore whichever of them is shown.
describe("a plain open beside a lone legacy Files tab survives a restore", () => {
  function loneLegacyFiles() {
    const ids = createIdFactory();
    let state = createDefaultLayout(ids);
    const files = openTab(state, { kind: "files", title: "Editor" }, ids);
    state = files.state;
    // Legacy: main holds only Files, unmarked (a pre-r2.1 save pruned to it).
    const leaf = mainPaneLeaf(state)!;
    const saved = JSON.parse(serializeLayout(state)) as WorkbenchLayoutState;
    for (const id of Object.keys(saved.surfaces)) delete (saved.surfaces[id] as { tabbedIn?: boolean }).tabbedIn;
    const only = { ...leaf, surfaceId: files.surfaceId, tabSurfaceIds: undefined };
    (saved.regions.main as { tree: unknown }).tree = only;
    saved.regions.main.activeSurfaceId = files.surfaceId;
    for (const id of Object.keys(saved.surfaces)) if (id !== files.surfaceId && saved.surfaces[id]!.regionAffinity === "main") delete saved.surfaces[id];
    return { state: deserializeLayout(JSON.stringify(saved))!, ids, files: files.surfaceId };
  }

  it("X shown: restore keeps [Files, X]", () => {
    const { state, ids, files } = loneLegacyFiles();
    expect(leafTabIds(mainPaneLeaf(state)!)).toEqual([files]);
    const x = openTab(state, { kind: "page", title: "X", params: { contributionId: "p-X" } }, ids);
    expect(leafTabIds(mainPaneLeaf(x.state)!)).toEqual([files, x.surfaceId]);
    const restored = deserializeLayout(serializeLayout(x.state))!;
    expect(leafTabIds(mainPaneLeaf(restored)!)).toEqual([files, x.surfaceId]);
  });

  it("Files shown again before the restart: restore still keeps [Files, X]", () => {
    const { state, ids, files } = loneLegacyFiles();
    const x = openTab(state, { kind: "page", title: "X", params: { contributionId: "p-X" } }, ids);
    const back = focusSurface(x.state, files);
    const restored = deserializeLayout(serializeLayout(back))!;
    expect(leafTabIds(mainPaneLeaf(restored)!)).toEqual([files, x.surfaceId]);
  });
});

