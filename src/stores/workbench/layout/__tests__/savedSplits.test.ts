// A workspace saved with split panes, loaded where panes do not split: no tab is
// lost, not on this load and not on the next one.
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  closeRegion,
  createDefaultLayout,
  createIdFactory,
  leafTabIds,
  maximizeSurface,
  openSurface,
  openTab,
  splitSurface,
  surfaceIdsInTree,
  treeLeaves,
  type SurfaceOpenInput,
  type WorkbenchLayoutState,
} from "@/ui/workbench/protocol";
import { mainShellOpenInput } from "@/ui/terminal/localShell";
import { deserializeLayout, serializeLayout } from "../persistence";

const build = vi.hoisted(() => ({ egregoreChatEnabled: true, paneSplittingEnabled: true }));
vi.mock("@/lib/buildFeatures", () => build);
beforeEach(() => { build.paneSplittingEnabled = true; });

const page = (id: string): SurfaceOpenInput => ({ kind: "page", title: id, params: { contributionId: id } });
const panes = (state: WorkbenchLayoutState) => treeLeaves(state.regions.main.tree).map(leafTabIds);

/** Chat, a page beside it, a page under that one, and a shell pane when asked. */
function saved(withShell: boolean) {
  const ids = createIdFactory();
  let state = createDefaultLayout(ids);
  const chat = state.activeSurfaceId;
  if (withShell) state = openTab(state, mainShellOpenInput(), ids).state;
  const shell = withShell ? state.activeSurfaceId : null;
  const a = splitSurface(state, chat, "row", page("a"), ids);
  const b = splitSurface(a.state, a.surfaceId, "column", page("b"), ids);
  const firstRail = openSurface(b.state, { ...page("r1"), regionAffinity: "right" }, ids);
  const secondRail = openSurface(firstRail.state, { ...page("r2"), regionAffinity: "right" }, ids);
  return { state: secondRail.state, main: [chat, a.surfaceId, b.surfaceId], rail: [firstRail.surfaceId, secondRail.surfaceId], shell };
}

describe("loading saved splits without splitting", () => {
  it.each([false, true])("two loads one after the other keep every tab (shell pane: %s)", (withShell) => {
    const { state, main, rail, shell } = saved(withShell);
    expect(panes(state).length).toBeGreaterThan(2);
    build.paneSplittingEnabled = false;
    const first = deserializeLayout(serializeLayout(state))!;
    const second = deserializeLayout(serializeLayout(first))!;
    for (const loaded of [first, second]) {
      expect(panes(loaded)).toEqual(shell ? [main, [shell]] : [main]);
      expect(treeLeaves(loaded.regions.right.tree).map(leafTabIds)).toEqual([rail]);
      expect(loaded.regions.right.activeSurfaceId).toBe(rail[1]);
      expect(Object.keys(loaded.surfaces).sort()).toEqual(Object.keys(state.surfaces).sort());
    }
  });

  it("keeps the tabs of a closed rail and of the panes behind an expanded one", () => {
    const { state, main, rail } = saved(false);
    const expanded = maximizeSurface(closeRegion(state, "right"), main[1]!);
    build.paneSplittingEnabled = false;
    const loaded = deserializeLayout(serializeLayout(deserializeLayout(serializeLayout(expanded))!))!;
    expect(treeLeaves(loaded.regions.right.previousTree).map(leafTabIds)).toEqual([rail]);
    expect(loaded.maximized?.surfaceId).toBe(main[1]);
    expect(surfaceIdsInTree(loaded.maximized!.restore.tree)).toEqual(main);
    expect(panes(loaded)).toEqual([main]);
    expect(loaded.regions.main.activeSurfaceId).toBe(main[1]);
  });

  it("what it saves still loads where panes split", () => {
    const { state, main } = saved(false);
    build.paneSplittingEnabled = false;
    const text = serializeLayout(deserializeLayout(serializeLayout(state))!);
    build.paneSplittingEnabled = true;
    expect(panes(deserializeLayout(text)!)).toEqual([main]);
  });
});
