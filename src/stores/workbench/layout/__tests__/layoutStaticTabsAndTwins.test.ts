// T-910 r2.3 (coordinator's real-app check of cfd6b9d76, items 5 and 6).
//
// (5) Files is lost on restart: main shows Timber, the rail's Editor button
// adds Files beside it ([Timber, Editor]), a plain open of nimbus replaces the
// shown tab ([nimbus*, Editor]); after a restart main is [nimbus] and Files is
// gone. The Editor button's path (navigation -> openWorkspaceFilesPane with
// target "main" -> openSurface) never marks Files, and the restore prune
// keeps only shown or marked tabs. A window's static tab is never pruned.
//
// (6) Two tabs of the same agent in one pane: Split right on Plank makes a
// second Plank view in a new pane; dragging the original Plank tab into that
// pane left the pane showing Plank twice. A pane never holds two tabs of the
// same thing: the drop focuses the pane's own tab and closes the duplicate.
import { describe, expect, it } from "vitest";
import type { LayoutPort } from "@/ports/layout/LayoutPort";
import {
  createDefaultLayout,
  createIdFactory,
  findSurfaceRegion,
  leafTabIds,
  mainPaneLeaf,
  moveTab,
  openSurface,
  openTab,
  splitSurface,
  surfaceOpenInputFromInstance,
  treeLeaves,
  type SurfaceOpenInput,
  type WorkbenchLayoutState,
} from "@/ui/workbench/protocol";
import { markNavDriven } from "@/ui/workbench/contracts/conformanceGate";
import { openWorkspaceFilesPane } from "@/ui/workbench/routing/openWorkspaceFilesPane";
import { deserializeLayout, serializeLayout } from "../persistence";

const agent = (name: string): SurfaceOpenInput => ({
  kind: "extension",
  extensionId: "lens.nexus",
  extensionSurfaceId: "nexus-conversation",
  title: name,
  chatBinding: {
    resolverId: "lens.nexus.conversation",
    target: { mode: "session", gatewayUrl: "ws://gw", agentId: `a-${name}`, sessionId: `s-${name}` },
  },
});

/** The layout port the Editor button drives, over the real reducer. */
function portOver(initial: WorkbenchLayoutState, ids: ReturnType<typeof createIdFactory>) {
  let state = initial;
  const port = {
    get state() { return state; },
    getState: () => state,
    openSurface: (input: SurfaceOpenInput) => {
      const result = openSurface(state, input, ids);
      state = result.state;
      return result.surfaceId;
    },
    restoreMaximizedSurface: () => {},
  } as unknown as LayoutPort;
  return { port, read: () => state, write: (next: WorkbenchLayoutState) => { state = next; } };
}

/** The rail's Editor button: navigation.to({ kind: "files" }) opens the
 *  editor in main through openWorkspaceFilesPane (NavigationProvider). */
function editorButton(port: LayoutPort): string {
  // The same input NavigationProvider.openFilesSurface passes.
  const id = openWorkspaceFilesPane(port, {
    target: "main",
    mode: "edit",
    input: { kind: "files", navProvenance: markNavDriven("to") },
  });
  expect(id).toBeTruthy();
  return id!;
}

const restoredMain = (state: WorkbenchLayoutState) => leafTabIds(mainPaneLeaf(deserializeLayout(serializeLayout(state))!)!);

describe("the static Files tab survives a restore whichever path brought it", () => {
  it("Run A: Architect shown, the Editor button adds Files, a plain open of builder, restart: main keeps Files", () => {
    const ids = createIdFactory();
    const architect = openTab(createDefaultLayout(ids), agent("Timber"), ids);
    const { port, read, write } = portOver(architect.state, ids);
    const files = editorButton(port);
    expect(leafTabIds(mainPaneLeaf(read())!)).toEqual([architect.surfaceId, files]);
    // Back to Timber, then a plain open of nimbus replaces the shown tab.
    write({ ...read(), regions: { ...read().regions, main: { ...read().regions.main, activeSurfaceId: architect.surfaceId } } });
    const builder = openTab(read(), agent("nimbus"), ids);
    expect(leafTabIds(mainPaneLeaf(builder.state)!)).toEqual([builder.surfaceId, files]);
    expect(restoredMain(builder.state)).toEqual([builder.surfaceId, files]);
  });

  it("Run B: the Editor button first, then a chat, then a plain open, restart: main keeps Files", () => {
    const ids = createIdFactory();
    const { port, read } = portOver(createDefaultLayout(ids), ids);
    const files = editorButton(port);
    const architect = openTab(read(), agent("Timber"), ids);
    const builder = openTab(architect.state, agent("nimbus"), ids);
    const tabs = leafTabIds(mainPaneLeaf(builder.state)!);
    expect(tabs).toContain(files);
    expect(tabs).toContain(builder.surfaceId);
    const restored = restoredMain(builder.state);
    expect(restored).toContain(files);
    expect(restored).toContain(builder.surfaceId);
  });

  it("the Browser static tab in main is kept too; an unrelated unmarked background tab still prunes", () => {
    const ids = createIdFactory();
    const architect = openTab(createDefaultLayout(ids), agent("Timber"), ids);
    let state = architect.state;
    const browser = openSurface(state, { kind: "browser", title: "Browser", regionAffinity: "right", placement: "tab" }, ids);
    state = browser.state;
    const page = openSurface(state, { kind: "page", title: "P", params: { contributionId: "p" }, regionAffinity: "right", placement: "tab" }, ids);
    state = page.state;
    // A saved main pane [Timber, Browser, P], Timber shown, nothing marked (the
    // prune is the only thing under test here).
    const saved = JSON.parse(serializeLayout(state)) as WorkbenchLayoutState;
    for (const id of Object.keys(saved.surfaces)) delete (saved.surfaces[id] as { tabbedIn?: boolean }).tabbedIn;
    for (const id of [browser.surfaceId, page.surfaceId]) (saved.surfaces[id] as { regionAffinity: string }).regionAffinity = "main";
    saved.regions.right = { ...saved.regions.right, mode: "closed", tree: null, previousTree: null, activeSurfaceId: null };
    const leaf = mainPaneLeaf(saved)!;
    (saved.regions.main as { tree: unknown }).tree = { ...leaf, surfaceId: architect.surfaceId, tabSurfaceIds: [architect.surfaceId, browser.surfaceId, page.surfaceId] };
    saved.regions.main.activeSurfaceId = architect.surfaceId;
    const restored = leafTabIds(mainPaneLeaf(deserializeLayout(JSON.stringify(saved))!)!);
    expect(restored).toEqual([architect.surfaceId, browser.surfaceId]);
  });
});

describe("a pane never holds two tabs of the same thing", () => {
  function splitScribe() {
    const ids = createIdFactory();
    const scribe = openTab(createDefaultLayout(ids), agent("Plank"), ids);
    let state = scribe.state;
    // "Split right": a second Plank view in a new pane (surfaceFrameLayout).
    const split = splitSurface(state, scribe.surfaceId, "row", surfaceOpenInputFromInstance(state.surfaces[scribe.surfaceId]!), ids);
    state = split.state;
    const paneB = treeLeaves(state.regions.main.tree).find((leaf) => leafTabIds(leaf).includes(split.surfaceId))!;
    return { ids, state, original: scribe.surfaceId, clone: split.surfaceId, paneB: paneB.id };
  }

  it("Split right on Scribe, then the original Scribe tab dropped on that pane's strip: one Scribe tab there", () => {
    const { ids, state, original, clone, paneB } = splitScribe();
    const dropped = moveTab(state, original, { kind: "tab", leafId: paneB }, ids);
    const pane = treeLeaves(dropped.regions.main.tree).find((leaf) => leaf.id === paneB)!;
    expect(leafTabIds(pane)).toEqual([clone]);
    expect(dropped.surfaces[original]).toBeUndefined();
    expect(dropped.activeSurfaceId).toBe(clone);
    const scribeTabs = treeLeaves(dropped.regions.main.tree).flatMap(leafTabIds)
      .filter((id) => dropped.surfaces[id]?.title === "Plank");
    expect(scribeTabs).toEqual([clone]);
  });

  it("a different agent dropped on the same pane still joins as a tab", () => {
    const { ids, state, clone, paneB } = splitScribe();
    const verifier = openSurface(state, { ...agent("vector"), regionAffinity: "right", placement: "tab" }, ids);
    expect(findSurfaceRegion(verifier.state, verifier.surfaceId)).toBe("right");
    const dropped = moveTab(verifier.state, verifier.surfaceId, { kind: "tab", leafId: paneB }, ids);
    const pane = treeLeaves(dropped.regions.main.tree).find((leaf) => leaf.id === paneB)!;
    expect(leafTabIds(pane)).toEqual([clone, verifier.surfaceId]);
  });
});
