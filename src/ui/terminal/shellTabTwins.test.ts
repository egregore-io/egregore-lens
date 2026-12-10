// T-910 story 3 on r2.3: a pane never holds two tabs of the same thing. A Shell tab's
// identity is its terminal endpoint (story 1's matcher), so dropping a Shell tab onto a pane
// that already holds the same endpoint focuses that pane's tab and closes the dropped one
// (a view only: the PTY is never closed by a tab close). Such a twin can only come from an
// older saved layout; every open jumps to the one tab.
import { describe, expect, it } from "vitest";
import {
  bottomPaneLeaf,
  createDefaultLayout,
  createIdFactory,
  leafTabIds,
  mainPaneLeaf,
  moveTab,
  openTab,
  type TileNode,
  type WorkbenchLayoutState,
} from "@/ui/workbench/protocol";
import { sessionShellOpenInput } from "./localShell";

const key = encodeURIComponent(JSON.stringify(["native", "timber"]));

function withTab(node: TileNode, leafId: string, surfaceId: string): TileNode {
  if (node.type === "leaf") {
    return node.id === leafId ? { ...node, tabSurfaceIds: [...leafTabIds(node), surfaceId] } : node;
  }
  return { ...node, children: [withTab(node.children[0], leafId, surfaceId), withTab(node.children[1], leafId, surfaceId)] };
}

describe("Shell tab twins", () => {
  it("dropping a Shell tab onto a pane that holds the same endpoint focuses that tab and closes the dropped twin", () => {
    const ids = createIdFactory();
    let state: WorkbenchLayoutState = createDefaultLayout(ids);
    const shell = openTab(state, sessionShellOpenInput(key, "Timber · Shell"), ids);
    state = shell.state;
    const top = mainPaneLeaf(state)!;
    const chat = top.surfaceId;
    // A twin of the same endpoint left in the top pane by an older layout.
    const twin = "legacy-shell-twin";
    state = {
      ...state,
      surfaces: { ...state.surfaces, [twin]: { ...state.surfaces[shell.surfaceId]!, id: twin } },
      regions: {
        ...state.regions,
        main: { ...state.regions.main, tree: withTab(state.regions.main.tree!, top.id, twin) },
      },
    };
    const bottom = bottomPaneLeaf(state.regions.main.tree)!;

    const next = moveTab(state, twin, { kind: "tab", leafId: bottom.id }, ids);
    expect(next.surfaces[twin]).toBeUndefined();
    expect(next.activeSurfaceId).toBe(shell.surfaceId);
    expect(leafTabIds(bottomPaneLeaf(next.regions.main.tree)!)).toEqual([shell.surfaceId]);
    expect(leafTabIds(mainPaneLeaf(next)!)).toEqual([chat]);
    expect(next.surfaces[shell.surfaceId]?.terminalBinding?.endpoint.endpointId)
      .toBe(`local-session-shell:${key}`);
  });
});
