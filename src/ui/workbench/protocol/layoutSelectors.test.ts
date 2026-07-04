import { describe, expect, it } from "vitest";
import { createIdFactory, createDefaultLayout, openSurface } from "./layoutReducer";
import { activeRegionExit } from "./layoutSelectors";
import type { RegionExit, SurfaceOpenInput, WorkbenchLayoutState } from "./tiling";
import { markNavDriven } from "../contracts/conformanceGate";

const ids = createIdFactory();

function makeLayoutWithExclusiveMain(exit: RegionExit): WorkbenchLayoutState {
  const base = createDefaultLayout(ids);
  const input: SurfaceOpenInput = {
    kind: "settings",
    navProvenance: markNavDriven("to"),
    title: "Settings",
    regionAffinity: "main",
    regionClaim: "exclusive",
    exit,
  };
  const { state } = openSurface(base, input, ids);
  return state;
}

describe("activeRegionExit", () => {
  it("returns undefined for a region with no exclusive/exit surface", () => {
    const state = createDefaultLayout(ids);
    expect(activeRegionExit(state, "main")).toBeUndefined();
  });

  it("returns the exit when the active surface in a region has one", () => {
    const exit: RegionExit = { kind: "deactivate-view", viewId: "coding" };
    const state = makeLayoutWithExclusiveMain(exit);
    expect(activeRegionExit(state, "main")).toEqual(exit);
  });

  it("returns undefined when the region has no active surface", () => {
    const state = createDefaultLayout(ids);
    // right region starts closed/empty
    expect(activeRegionExit(state, "right")).toBeUndefined();
  });

  it("returns undefined when active surface has no exit", () => {
    const state = createDefaultLayout(ids);
    // The default locked chat has no exit
    const mainActiveId = state.regions.main.activeSurfaceId;
    expect(mainActiveId).toBeTruthy();
    expect(activeRegionExit(state, "main")).toBeUndefined();
  });

  it("returns restore-base exit correctly", () => {
    const chatHome: SurfaceOpenInput = { kind: "chat", title: "Home" };
    const exit: RegionExit = { kind: "restore-base", regionId: "main", base: chatHome };
    const state = makeLayoutWithExclusiveMain(exit);
    const result = activeRegionExit(state, "main");
    expect(result).toEqual(exit);
    if (result?.kind === "restore-base") {
      expect(result.regionId).toBe("main");
      expect(result.base).toEqual(chatHome);
    }
  });
});
