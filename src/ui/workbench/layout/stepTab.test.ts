import { expect, it, vi } from "vitest";
import type { LayoutPort } from "@/ports/layout/LayoutPort";
import { createDefaultLayout, createIdFactory, leafTabIds, openSurface, openTab, placeTab, treeLeaves, type SurfaceOpenInput, type TabPlace } from "@/ui/workbench/protocol";
import { stepTab } from "./stepTab";

vi.stubGlobal("document", { querySelectorAll: () => [] });
const page = (id: string): SurfaceOpenInput => ({ kind: "page", title: id, params: { contributionId: id } });

function port(state: ReturnType<typeof createDefaultLayout>, ids = createIdFactory(100)) {
  const held = { state } as LayoutPort & { state: typeof state };
  Object.assign(held, { placeTab: (id: string, place: TabPlace) => { (held as { state: typeof state }).state = placeTab(held.state, id, place, ids); } });
  return held;
}
const strips = (held: LayoutPort) => treeLeaves(held.state.regions.main.tree).map(leafTabIds);

it("a tab in another pane of the center goes on in its own strip", () => {
  const ids = createIdFactory();
  const start = createDefaultLayout(ids);
  const a = openTab(start, page("a"), ids, { target: "below" });
  const pane = treeLeaves(a.state.regions.main.tree)[1]!;
  const b = openTab(a.state, page("b"), ids, { target: "current", from: a.surfaceId });
  const held = port(b.state);
  expect(strips(held)[1]).toEqual([a.surfaceId, b.surfaceId]);
  stepTab(held, b.surfaceId, -1);
  expect(strips(held)).toEqual([[start.activeSurfaceId], [b.surfaceId, a.surfaceId]]);
  expect(treeLeaves(held.state.regions.main.tree)[1]!.id).toBe(pane.id);
});

it("past the end of the center it goes to the right side, in front of the others", () => {
  const ids = createIdFactory();
  const a = openTab(createDefaultLayout(ids), page("a"), ids, { target: "current" });
  const notes = openSurface(a.state, { ...page("notes"), regionAffinity: "right", placement: "tab" }, ids);
  const held = port(notes.state);
  stepTab(held, a.surfaceId, 1);
  expect(treeLeaves(held.state.regions.right.tree).flatMap(leafTabIds)).toEqual([a.surfaceId, notes.surfaceId]);
});
