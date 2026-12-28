import { describe, expect, it } from "vitest";
import { canPlaceTab, createDefaultLayout, createIdFactory, leafTabIds, mainPaneLeaf, openSurface, openTab, placeTab, surfaceIdsInTree, type SurfaceOpenInput } from ".";

const right = { regionAffinity: "right", placement: "tab" } as const;
const page = (id: string): SurfaceOpenInput => ({ kind: "page", title: id, params: { contributionId: id } });

function layout({ brief = false, side = ["files", "notes"] } = {}) {
  const ids = createIdFactory();
  let state = createDefaultLayout(ids);
  const chat = state.activeSurfaceId!;
  const tabs: Record<string, string> = { chat };
  for (const id of ["agents", "board"]) {
    const opened = openTab(state, page(id), ids, { target: "current" });
    state = opened.state;
    tabs[id] = opened.surfaceId;
  }
  if (brief) {
    const opened = openSurface(state, { kind: "logs", title: "Brief", presentation: "inspector", ...right }, ids);
    state = opened.state;
    tabs.brief = opened.surfaceId;
  }
  for (const id of side) {
    const opened = openSurface(state, { ...page(id), ...right }, ids);
    state = opened.state;
    tabs[id] = opened.surfaceId;
  }
  const named = (list: string[]) => list.map((id) => Object.keys(tabs).find((name) => tabs[name] === id) ?? id);
  return {
    ids, state, tabs,
    main: (next = state) => named(leafTabIds(mainPaneLeaf(next)!)),
    side: (next = state) => named(surfaceIdsInTree(next.regions.right.tree)),
  };
}

describe("a tab put down by hand", () => {
  it("changes its place among the tabs of the center", () => {
    const { state, tabs, ids, main } = layout();
    expect(main()).toEqual(["chat", "agents", "board"]);
    expect(main(placeTab(state, tabs.board, { region: "main", before: tabs.agents }, ids))).toEqual(["chat", "board", "agents"]);
    expect(main(placeTab(state, tabs.agents, { region: "main" }, ids))).toEqual(["chat", "board", "agents"]);
  });

  it("changes its place in the right side, where the brief stays first", () => {
    const { state, tabs, ids, side } = layout({ brief: true });
    expect(side()).toEqual(["brief", "files", "notes"]);
    const next = placeTab(state, tabs.notes, { region: "right", before: tabs.files }, ids);
    expect(side(next)).toEqual(["brief", "notes", "files"]);
    expect(next.regions.right.activeSurfaceId).toBe(tabs.notes);
  });

  it("goes from the center to the right side and back, as the same tab", () => {
    const { state, tabs, ids, main, side } = layout();
    const there = placeTab(state, tabs.agents, { region: "right", before: tabs.notes }, ids);
    expect(main(there)).toEqual(["chat", "board"]);
    expect(side(there)).toEqual(["files", "agents", "notes"]);
    const back = placeTab(there, tabs.agents, { region: "main", before: tabs.board }, ids);
    expect(main(back)).toEqual(["chat", "agents", "board"]);
    expect(side(back)).toEqual(["files", "notes"]);
    expect(back.surfaces[tabs.agents]?.params).toEqual(state.surfaces[tabs.agents]?.params);
  });

  it("opens the right side when it was closed", () => {
    const { state, tabs, ids, side } = layout({ side: [] });
    const next = placeTab(state, tabs.board, { region: "right" }, ids);
    expect(next.regions.right.mode).toBe("open");
    expect(side(next)).toEqual(["board"]);
  });

  it("closes the right side when only the brief is left there, and not before", () => {
    const { state, tabs, ids } = layout({ brief: true });
    const one = placeTab(state, tabs.files, { region: "main" }, ids);
    expect(one.regions.right.mode).toBe("open");
    const none = placeTab(one, tabs.notes, { region: "main" }, ids);
    expect(none.regions.right.mode).toBe("closed");
    expect(none.activeSurfaceId).toBe(tabs.notes);
  });

  it("the brief does not move", () => {
    const { state, tabs, ids } = layout({ brief: true });
    expect(placeTab(state, tabs.brief, { region: "main" }, ids)).toBe(state);
    expect(canPlaceTab(state, tabs.brief, "main")).toBe(false);
    expect(canPlaceTab(state, tabs.brief, "right")).toBe(false);
    expect(canPlaceTab(state, tabs.files, "main")).toBe(true);
  });
});
