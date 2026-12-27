// A build where panes do not split: whatever asks for a second pane gets a tab
// in the pane that is there; only the terminals keep a pane at the bottom.
import { describe, expect, it, vi } from "vitest";
import {
  createDefaultLayout,
  createIdFactory,
  dockFloatingSurface,
  findSurfaceRegion,
  floatSurface,
  focusSurface,
  maximizeSurface,
  moveTab,
  openSurface,
  openTab,
  pairSurfaces,
  closeRegion,
  snapSurface,
  splitSurface,
  surfaceIdsInTree,
  type IdFactory,
} from "../layoutReducer";
import { bottomPaneLeaf, leafTabIds, treeLeaves } from "../paneTabs";
import { markNavDriven } from "../../contracts/conformanceGate";
import type { SurfaceOpenInput, TileNode, WorkbenchLayoutState } from "../tiling";

vi.mock("@/lib/buildFeatures", () => ({ egregoreChatEnabled: true, paneSplittingEnabled: false }));

const page = (id: string): SurfaceOpenInput => ({ kind: "page", title: id, params: { contributionId: id } });
const railPage = (id: string): SurfaceOpenInput => ({ ...page(id), regionAffinity: "right" });
const terminal = (endpointId: string): SurfaceOpenInput => ({
  kind: "terminal",
  title: endpointId,
  terminalBinding: { endpoint: { providerId: "test.terminal", endpointId } },
});
const lane = (agentId: string): SurfaceOpenInput => ({
  kind: "auxiliary",
  title: agentId,
  regionAffinity: "right",
  placement: "tab",
  params: { agentId },
  dedupeParams: ["agentId"],
  behind: true,
});

function mk() {
  const ids = createIdFactory();
  const state = createDefaultLayout(ids);
  return { ids, state, chat: state.activeSurfaceId };
}
const tabs = (tree: TileNode | null) => treeLeaves(tree).map(leafTabIds);
const main = (state: WorkbenchLayoutState) => tabs(state.regions.main.tree);
const right = (state: WorkbenchLayoutState) => tabs(state.regions.right.tree);

function withTerminal(ids: IdFactory, state: WorkbenchLayoutState) {
  const opened = openTab(state, terminal("one"), ids);
  return { state: opened.state, shell: opened.surfaceId };
}

describe("opening beside a pane makes a tab", () => {
  it.each(["right", "below"] as const)("a tab opened %s of main joins main, in front and kept by a restore", (target) => {
    const { ids, state, chat } = mk();
    const opened = openTab(state, page("a"), ids, { target });
    expect(main(opened.state)).toEqual([[chat, opened.surfaceId]]);
    expect(opened.state.regions.main.activeSurfaceId).toBe(opened.surfaceId);
    expect(opened.state.surfaces[chat]!.tabbedIn).toBe(true);
    expect(opened.state.surfaces[opened.surfaceId]!.tabbedIn).toBe(true);
  });

  it("an open that asks for a split joins the shown pane of the rail and of main", () => {
    let { ids, state, chat } = mk();
    const a = openSurface(state, railPage("a"), ids);
    const b = openSurface(a.state, { ...railPage("b"), placement: "split" }, ids);
    expect(right(b.state)).toEqual([[a.surfaceId, b.surfaceId]]);
    expect(b.state.regions.right.activeSurfaceId).toBe(b.surfaceId);
    const c = openSurface(
      b.state,
      { ...page("c"), regionAffinity: "main", navProvenance: markNavDriven("to") },
      ids,
    );
    expect(main(c.state)).toEqual([[chat, c.surfaceId]]);
    expect(c.state.surfaces[c.surfaceId]!.tabbedIn).toBe(true);
  });

  it("splitting a surface adds a tab; the same thing again is its own tab", () => {
    const { ids, state, chat } = mk();
    const a = splitSurface(state, chat, "row", page("a"), ids);
    expect(main(a.state)).toEqual([[chat, a.surfaceId]]);
    const again = splitSurface(a.state, chat, "column", page("a"), ids);
    expect(again.surfaceId).toBe(a.surfaceId);
    expect(main(again.state)).toEqual([[chat, a.surfaceId]]);
  });

  it("pairing two rail tabs brings the companion to the front and keeps the order", () => {
    const { ids, state } = mk();
    const a = openSurface(state, railPage("a"), ids);
    const b = openSurface(a.state, { ...railPage("b"), placement: "tab" }, ids);
    const paired = pairSurfaces(focusSurface(b.state, a.surfaceId), a.surfaceId, b.surfaceId, "row", ids);
    expect(right(paired)).toEqual([[a.surfaceId, b.surfaceId]]);
    expect(paired.regions.right.activeSurfaceId).toBe(b.surfaceId);
  });

  it("a tab dropped on an edge joins that pane", () => {
    const { ids, state, chat } = mk();
    const a = openSurface(state, railPage("a"), ids);
    const leafId = treeLeaves(a.state.regions.main.tree)[0]!.id;
    const moved = moveTab(a.state, a.surfaceId, { kind: "split", leafId, edge: "right" }, ids);
    expect(main(moved)).toEqual([[chat, a.surfaceId]]);
    expect(moved.surfaces[a.surfaceId]!.tabbedIn).toBe(true);
  });

  it("docking or snapping left adds a tab in main and replaces nothing", () => {
    const { ids, state, chat } = mk();
    const a = openSurface(state, railPage("a"), ids);
    const snapped = snapSurface(a.state, a.surfaceId, "left", ids);
    expect(main(snapped)).toEqual([[chat, a.surfaceId]]);
    expect(snapSurface(focusSurface(snapped, chat), a.surfaceId, "left", ids).regions.main.activeSurfaceId).toBe(a.surfaceId);
    const floated = floatSurface(a.state, a.surfaceId, ids);
    expect(main(dockFloatingSurface(floated, floated.floating[0]!.id, "left", ids))).toEqual([[chat, a.surfaceId]]);
  });
});

describe("the terminals keep their pane at the bottom", () => {
  it("opens it, joins it, and nothing else is put there", () => {
    const { ids, state, chat } = mk();
    const one = withTerminal(ids, state);
    expect(main(one.state)).toEqual([[chat], [one.shell]]);
    const two = openTab(one.state, terminal("two"), ids);
    expect(main(two.state)).toEqual([[chat], [one.shell, two.surfaceId]]);
    // The terminal has the focus: a page beside it goes to the pane above.
    const a = openTab(two.state, page("a"), ids, { target: "right", from: two.surfaceId });
    const b = splitSurface(a.state, two.surfaceId, "row", page("b"), ids);
    expect(main(b.state)).toEqual([[chat, a.surfaceId, b.surfaceId], [one.shell, two.surfaceId]]);
  });

  it("a floating terminal goes back there, also when the pane is gone", () => {
    const { ids, state, chat } = mk();
    const one = withTerminal(ids, state);
    const floated = floatSurface(one.state, one.shell, ids);
    expect(main(floated)).toEqual([[chat]]);
    const docked = dockFloatingSurface(floated, floated.floating[0]!.id, "main", ids);
    expect(main(docked)).toEqual([[chat], [one.shell]]);
    expect(bottomPaneLeaf(docked.regions.main.tree)?.surfaceId).toBe(one.shell);
  });

  it("a floating page docks into main as a tab when its pane is gone", () => {
    const { ids, state, chat } = mk();
    const a = openTab(state, page("a"), ids, { target: "right" });
    const floated = floatSurface(a.state, a.surfaceId, ids);
    const overlay = { ...floated.floating[0]!, returnTo: { region: "main" as const, leafId: "gone" } };
    const docked = dockFloatingSurface({ ...floated, floating: [overlay] }, overlay.id, "main", ids);
    expect(main(docked)).toEqual([[chat, a.surfaceId]]);
    expect(docked.surfaces[a.surfaceId]!.tabbedIn).toBe(true);
  });
});

describe("opening behind", () => {
  it("joins the shown rail pane without taking its front or the focus", () => {
    const { ids, state, chat } = mk();
    const a = openSurface(state, railPage("a"), ids);
    const before = focusSurface(a.state, chat);
    const woken = openSurface(before, lane("x"), ids);
    expect(right(woken.state)).toEqual([[a.surfaceId, woken.surfaceId]]);
    expect(woken.state.regions.right.activeSurfaceId).toBe(a.surfaceId);
    expect(treeLeaves(woken.state.regions.right.tree)[0]!.surfaceId).toBe(a.surfaceId);
    expect(woken.state.activeSurfaceId).toBe(chat);
    // Each lane has its own tab, and one already open changes nothing.
    const other = openSurface(woken.state, lane("y"), ids);
    expect(right(other.state)[0]).toHaveLength(3);
    expect(openSurface(other.state, lane("x"), ids).state).toBe(other.state);
  });

  it("opens a closed rail with its tabs, under an expanded pane that stays expanded", () => {
    const { ids, state, chat } = mk();
    const a = openSurface(state, railPage("a"), ids);
    const closed = maximizeSurface(closeRegion(a.state, "right"), chat);
    const woken = openSurface(closed, lane("x"), ids);
    expect(woken.state.regions.right.mode).toBe("open");
    expect(right(woken.state)).toEqual([[a.surfaceId, woken.surfaceId]]);
    expect(woken.state.regions.right.activeSurfaceId).toBe(woken.surfaceId);
    expect(woken.state.maximized?.surfaceId).toBe(chat);
    expect(woken.state.activeSurfaceId).toBe(chat);
    expect(surfaceIdsInTree(woken.state.regions.right.tree).map((id) => findSurfaceRegion(woken.state, id))).toEqual(["right", "right"]);
  });
});
