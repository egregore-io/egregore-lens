import { describe, expect, it } from "vitest";
import {
  createDefaultLayout,
  createIdFactory,
  closeRegion,
  enforceCompanionSurfaces,
  getWorkbenchView,
  openSurface,
  replaceRegionSurface,
  restoreRegion,
  surfaceOpenInputForViewSeed,
  viewCompositionForView,
  type WorkbenchViewDefinition,
} from "@/ui/workbench/protocol";
import {
  registerWorkbenchView,
  unregisterWorkbenchView,
} from "./views";
import { defaultExit } from "../contracts/regionExit";
import { markNavDriven } from "../contracts/conformanceGate";
import "@/ui/workbench/views/register";

describe("workbench view pane contracts", () => {
  it("declares Settings nav as a single full-rail rail seed", () => {
    const view = getWorkbenchView("settings");
    const composition = view ? viewCompositionForView(view) : null;

    expect(view).toBeTruthy();
    expect("panes" in view!).toBe(false);
    expect(view?.composition.rails?.left?.composition).toMatchObject({
      kind: "single",
      pane: {
        surfaceId: "settings_nav",
        contributionId: "settings_nav",
      },
      paneChrome: "none",
      backdrop: "full-rail",
    });
    expect(composition?.rails.left?.composition).toMatchObject({
      kind: "single",
      pane: {
        surfaceId: "settings_nav",
        contributionId: "settings_nav",
      },
      paneChrome: "none",
      backdrop: "full-rail",
    });
    expect(composition?.regions.main?.tenancy?.defaultTenant).toMatchObject({
      kind: "surface",
      surface: { kind: "chat", closePolicy: "locked" },
    });
    expect(composition?.regions.left?.mode).toBe("open");
    expect(composition?.regions.right?.mode).toBe("closed");
    expect(composition?.focusSurfaceId).toBe("settings");
  });

  it("round-trips exclusive claims and companions through view composition seeds", () => {
    const owner = {
      extensionId: "lens.example",
      extensionSurfaceId: "example-main",
    };
    const view: WorkbenchViewDefinition = {
      composition: {
        exit: { kind: "deactivate-view", viewId: "example-detail" },
        focusSurfaceId: "example-main",
        regions: {
          right: {
            id: "right",
            mode: "open",
            tenancy: {
              activeSurfaceId: "example-detail:right",
              claimedBy: {
                companionOf: owner,
                extensionId: owner.extensionId,
                extensionSurfaceId: "example-detail",
                regionClaim: "exclusive",
                surfaceId: "example-detail:right",
                exit: { kind: "deactivate-view", viewId: "example-detail" },
              },
            },
          },
        },
        surfaces: [
          {
            surfaceId: "example-main",
            contributionId: "extension",
            extensionId: owner.extensionId,
            extensionSurfaceId: owner.extensionSurfaceId,
            kind: "extension",
            regionAffinity: "main",
            title: "Example Main",
          },
          {
            surfaceId: "example-detail:right",
            companionOf: owner,
            contributionId: "extension",
            extensionId: owner.extensionId,
            extensionSurfaceId: "example-detail",
            kind: "extension",
            regionAffinity: "right",
            regionClaim: "exclusive",
            title: "Detail",
          },
        ],
      },
      id: "example-detail",
      title: "Example Detail",
    };

    const composition = viewCompositionForView(view, { itemId: "a1" });
    const detail = composition.surfaces.find(
      (surface) => surface.surfaceId === "example-detail:right",
    );

    expect(detail).toMatchObject({
      companionOf: owner,
      extensionId: owner.extensionId,
      extensionSurfaceId: "example-detail",
      params: { itemId: "a1" },
      regionAffinity: "right",
      regionClaim: "exclusive",
    });
    expect(composition.regions.right?.tenancy?.claimedBy).toMatchObject({
      regionClaim: "exclusive",
      surfaceId: "example-detail:right",
    });
  });

  it("declares Coding Mode regions and companions from the registered view", () => {
    const view = getWorkbenchView("coding");
    expect(view).toBeTruthy();

    const composition = viewCompositionForView(view!, { sessionId: "s1" });
    const surfacesById = Object.fromEntries(
      composition.surfaces.map((surface) => [surface.surfaceId, surface]),
    );

    expect(surfacesById).toMatchObject({
      "project-coding-files": {
        companionOf: {
          extensionId: "lens.projects",
          extensionSurfaceId: "project-coding",
        },
        regionAffinity: "left",
      },
      "extension:lens.projects:project-coding:main": {
        regionAffinity: "main",
      },
      "extension:lens.projects:project-coding-panels:right": {
        companionOf: {
          extensionId: "lens.projects",
          extensionSurfaceId: "project-coding",
        },
        regionAffinity: "right",
      },
      shell: {
        companionOf: {
          extensionId: "lens.projects",
          extensionSurfaceId: "project-coding",
        },
        kind: "shell",
        regionAffinity: "bottom",
      },
    });
    expect(composition.regions.left?.tenancy).toMatchObject({
      activeSurfaceId: "project-coding-files",
      claimedBy: {
        regionClaim: "exclusive",
        surfaceId: "project-coding-files",
      },
    });
    expect(composition.regions.main?.tenancy).toMatchObject({
      activeSurfaceId: "extension:lens.projects:project-coding:main",
      claimedBy: {
        regionClaim: "exclusive",
        surfaceId: "extension:lens.projects:project-coding:main",
      },
    });
    expect(composition.regions.right?.tenancy).toMatchObject({
      activeSurfaceId: "extension:lens.projects:project-coding-panels:right",
      claimedBy: {
        regionClaim: "exclusive",
        surfaceId: "extension:lens.projects:project-coding-panels:right",
      },
    });
    expect(composition.regions.bottom?.tenancy).toMatchObject({
      activeSurfaceId: "shell",
      claimedBy: {
        regionClaim: "exclusive",
        surfaceId: "shell",
      },
    });
    expect(composition.rails.left?.composition).toMatchObject({
      kind: "single",
      pane: {
        paneId: "extension:lens.projects:project-coding-files:left",
        surfaceId: "project-coding-files",
      },
      paneChrome: "none",
      backdrop: "full-rail",
    });
    expect(composition.focusSurfaceId).toBe(
      "extension:lens.projects:project-coding:main",
    );
    // Bug fix (Task 4a): bottom region now has mode:"open" so the terminal renders.
    expect(composition.regions.bottom?.mode).toBe("open");
  });

  it("closes Coding right and bottom companions when the main owner leaves", () => {
    const view = getWorkbenchView("coding");
    expect(view).toBeTruthy();
    const composition = viewCompositionForView(view!, { sessionId: "s1" });
    const ids = createIdFactory();
    let state = createDefaultLayout(ids);
    const openedBySeed = new Map<string, string>();

    for (const surface of composition.surfaces
      .filter((seed) => seed.regionAffinity !== "left")
      .sort((left, right) => activationRank(left) - activationRank(right))) {
      const opened = openSurface(state, navInputForViewSeed(surface), ids);
      state = opened.state;
      openedBySeed.set(surface.surfaceId, opened.surfaceId || surface.surfaceId);
    }

    const panelsId = openedBySeed.get(
      "extension:lens.projects:project-coding-panels:right",
    );
    const shellId = openedBySeed.get("shell");
    expect(panelsId).toBeTruthy();
    expect(shellId).toBeTruthy();
    expect(state.surfaces[panelsId!]?.companionOf).toEqual({
      extensionId: "lens.projects",
      extensionSurfaceId: "project-coding",
    });
    expect(state.surfaces[shellId!]?.companionOf).toEqual({
      extensionId: "lens.projects",
      extensionSurfaceId: "project-coding",
    });

    state = replaceRegionSurface(
      state,
      "main",
      {
        kind: "chat",
        navProvenance: markNavDriven("reconcile"),
        title: "Conversation",
      },
      ids,
    ).state;
    state = enforceCompanionSurfaces(state, ids);

    expect(state.surfaces[panelsId!]).toBeUndefined();
    expect(state.surfaces[shellId!]).toBeUndefined();
  });

  it("restores the Coding terminal through the bottom region contract", () => {
    const view = getWorkbenchView("coding");
    expect(view).toBeTruthy();
    const composition = viewCompositionForView(view!, { sessionId: "s1" });
    const ids = createIdFactory();
    const opened = openCodingComposition(composition, ids);
    const shellId = opened.openedBySeed.get("shell");

    expect(shellId).toBeTruthy();
    expect(opened.state.regions.bottom.mode).toBe("open");

    let state = closeRegion(opened.state, "bottom");
    expect(state.regions.bottom.mode).toBe("closed");

    state = restoreRegion(state, "bottom", ids);
    state = enforceCompanionSurfaces(state, ids);

    expect(state.regions.bottom.mode).toBe("open");
    expect(state.surfaces[shellId!]?.companionOf).toEqual({
      extensionId: "lens.projects",
      extensionSurfaceId: "project-coding",
    });
  });
});

function activationRank(surface: { regionAffinity: string; companionOf?: unknown }) {
  if (surface.regionAffinity === "main" && !surface.companionOf) return 0;
  if (surface.regionAffinity === "main") return 1;
  if (!surface.companionOf) return 2;
  return 3;
}

function navInputForViewSeed(
  surface: Parameters<typeof surfaceOpenInputForViewSeed>[0],
) {
  const input = surfaceOpenInputForViewSeed(surface);
  return input.regionAffinity === "main"
    ? { ...input, navProvenance: markNavDriven("to") }
    : input;
}

function openCodingComposition(
  composition: ReturnType<typeof viewCompositionForView>,
  ids: ReturnType<typeof createIdFactory>,
) {
  let state = createDefaultLayout(ids);
  const openedBySeed = new Map<string, string>();
  for (const surface of composition.surfaces
    .filter((seed) => seed.regionAffinity !== "left")
    .sort((left, right) => activationRank(left) - activationRank(right))) {
    const opened = openSurface(state, navInputForViewSeed(surface), ids);
    state = opened.state;
    openedBySeed.set(surface.surfaceId, opened.surfaceId || surface.surfaceId);
  }
  return { state, openedBySeed };
}

describe("viewCompositionForView — mode field", () => {
  const base: WorkbenchViewDefinition = {
    id: "test-view",
    title: "Test",
    composition: {
      exit: defaultExit({ claimKind: "takeover-view", viewId: "test-view" }),
    },
  };

  it("defaults mode to takeover when omitted", () => {
    registerWorkbenchView(base);
    const comp = viewCompositionForView(base);
    expect(comp.mode).toBe("takeover");
    unregisterWorkbenchView("test-view");
  });

  it("preserves augment when specified", () => {
    const view: WorkbenchViewDefinition = {
      ...base,
      composition: { ...base.composition, mode: "augment" as const },
    };
    registerWorkbenchView(view);
    const comp = viewCompositionForView(view);
    expect(comp.mode).toBe("augment");
    unregisterWorkbenchView("test-view");
  });
});
