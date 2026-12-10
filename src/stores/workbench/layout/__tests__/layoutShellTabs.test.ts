// T-910 story 3: shells are tabs in the work area's bottom split; the bottom Shell drawer is
// retired. What the layout saves and loads:
// - a Main shell tab is ordinary layout (a terminal surface in the main tree), the same
//   schemaVersion-2 shape the previous build (story 2) reads;
// - a session Shell tab is never saved (it is a view of a live PTY, reattach-only);
// - a Shell an older build left in the drawer (the bottom dock region) loads as a tab in the
//   work area's bottom split, keeping its surface id; Logs stay in the dock.
import { describe, expect, it } from "vitest";
import {
  bottomPaneLeaf,
  createDefaultLayout,
  createIdFactory,
  findSurfaceRegion,
  leafTabIds,
  openSurface,
  openTab,
  surfaceIdsInTree,
  type WorkbenchLayoutState,
} from "@/ui/workbench/protocol";
import { localShellOpenInput, mainShellOpenInput, sessionShellOpenInput } from "@/ui/terminal/localShell";
import { deserializeLayout, serializeLayout } from "../persistence";

const session = encodeURIComponent(JSON.stringify(["native", "timber"]));

describe("story 3: Shell tabs in the saved layout", () => {
  it("saves the Main shell tab and drops the session Shell tab; the previous build's load reads it whole", () => {
    const ids = createIdFactory();
    let state = createDefaultLayout(ids);
    state = openTab(state, sessionShellOpenInput(session, "Timber · Shell"), ids).state;
    const main = openTab(state, mainShellOpenInput("/repo"), ids);
    state = main.state;
    const loaded = deserializeLayout(serializeLayout(state))!;
    expect(loaded).not.toBeNull();
    const bottom = bottomPaneLeaf(loaded.regions.main.tree)!;
    expect(leafTabIds(bottom)).toEqual([main.surfaceId]);
    expect(loaded.surfaces[main.surfaceId]?.terminalBinding?.endpoint).toMatchObject({
      endpointId: "local-shell", metadata: { cwd: "/repo", operatorDrawer: true },
    });
    expect(Object.values(loaded.surfaces).some((surface) =>
      surface.terminalBinding?.endpoint.endpointId.startsWith("local-session-shell:"))).toBe(false);
  });

  it("moves a Shell left in the retired drawer to the work area's bottom split, keeping Logs in the dock", () => {
    const ids = createIdFactory();
    let state: WorkbenchLayoutState = createDefaultLayout(ids);
    const logs = openSurface(state, { kind: "logs", title: "Logs", regionAffinity: "bottom" }, ids);
    state = logs.state;
    const drawer = openSurface(state, localShellOpenInput({ cwd: "/repo", operatorDrawer: true }), ids);
    state = drawer.state;
    expect(surfaceIdsInTree(state.regions.bottom.tree)).toContain(drawer.surfaceId);

    const loaded = deserializeLayout(serializeLayout(state))!;
    expect(loaded).not.toBeNull();
    expect(surfaceIdsInTree(loaded.regions.bottom.tree ?? loaded.regions.bottom.previousTree ?? null))
      .not.toContain(drawer.surfaceId);
    const bottom = bottomPaneLeaf(loaded.regions.main.tree)!;
    expect(leafTabIds(bottom)).toEqual([drawer.surfaceId]);
    expect(loaded.surfaces[drawer.surfaceId]?.terminalBinding?.endpoint.endpointId).toBe("local-shell:/repo");
    expect(loaded.surfaces[logs.surfaceId]?.kind).toBe("logs");
    expect(surfaceIdsInTree(loaded.regions.bottom.tree ?? loaded.regions.bottom.previousTree ?? null))
      .toContain(logs.surfaceId);
    // Focus stays consistent: the active surface lives in the active region.
    expect(findSurfaceRegion(loaded, loaded.activeSurfaceId)).toBe(loaded.activeRegionId);
  });
});
