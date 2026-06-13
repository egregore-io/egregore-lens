import { describe, expect, it } from "vitest";
import {
  createDefaultLayout,
  createIdFactory,
  createPaneInputForViewPane,
  closeRegion,
  enforceCompanionSurfaces,
  extensionPaneContributionId,
  getWorkbenchView,
  openSurface,
  replaceRegionSurface,
  restoreRegion,
  surfaceOpenInputForViewSeed,
  viewCompositionForView,
  type WorkbenchViewDefinition,
} from "@/ui/workbench/protocol";
import "@/ui/workbench/views/register";

describe("workbench view pane contracts", () => {
  it("creates extension pane inputs for non-surface slots", () => {
    const input = createPaneInputForViewPane(
      {
        closable: false,
        contributionId: "extension",
        extensionId: "lens.projects",
        extensionSurfaceId: "project-coding-files",
        focus: false,
        id: "coding-files-left",
        params: { projectId: "p1" },
        slot: "left",
        title: "Files",
      },
      { sessionId: "s1" },
    );

    expect(input).toMatchObject({
      chrome: "rail",
      closable: false,
      componentId: extensionPaneContributionId(
        "lens.projects",
        "project-coding-files",
      ),
      extensionId: "lens.projects",
      extensionSurfaceId: "project-coding-files",
      focus: false,
      id: "coding-files-left",
      kind: "extension",
      params: { projectId: "p1", sessionId: "s1" },
      slot: "left",
      title: "Files",
    });
  });

  it("does not invent panes for unresolved non-extension contributions", () => {
    expect(
      createPaneInputForViewPane({
        contributionId: "not-registered",
        slot: "left",
      }),
    ).toBeNull();
  });

  it("declares Settings nav as a single full-rail rail seed", () => {
    const view = getWorkbenchView("settings");
    const composition = view ? viewCompositionForView(view) : null;

    expect(view?.rails?.left?.composition).toMatchObject({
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

  it("derives rail composition seeds from legacy left pane requests", () => {
    const view: WorkbenchViewDefinition = {
      id: "legacy-left",
      title: "Legacy Left",
      panes: [
        {
          contributionId: "extension",
          extensionId: "lens.example",
          extensionSurfaceId: "example-rail",
          slot: "left",
          title: "Example Rail",
        },
        {
          contributionId: "settings",
          focus: true,
          slot: "main",
          title: "Settings",
        },
      ],
    };

    const composition = viewCompositionForView(view);

    expect(composition.rails.left?.composition).toMatchObject({
      kind: "single",
      pane: {
        surfaceId: "extension:lens.example:example-rail:left",
        contributionId: extensionPaneContributionId(
          "lens.example",
          "example-rail",
        ),
        kind: "extension",
      },
      paneChrome: "none",
      backdrop: "full-rail",
    });
  });

  it("round-trips exclusive claims and companions through view composition seeds", () => {
    const owner = {
      extensionId: "lens.example",
      extensionSurfaceId: "example-main",
    };
    const view: WorkbenchViewDefinition = {
      exclusiveSlots: ["right"],
      id: "example-detail",
      title: "Example Detail",
      panes: [
        {
          contributionId: "extension",
          extensionId: owner.extensionId,
          extensionSurfaceId: owner.extensionSurfaceId,
          focus: true,
          slot: "main",
          title: "Example Main",
        },
        {
          companionOf: owner,
          contributionId: "extension",
          extensionId: owner.extensionId,
          extensionSurfaceId: "example-detail",
          id: "example-detail:right",
          regionClaim: "exclusive",
          slot: "right",
          title: "Detail",
        },
      ],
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
      "extension:lens.projects:project-coding-files:left": {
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
      activeSurfaceId: "extension:lens.projects:project-coding-files:left",
      claimedBy: {
        regionClaim: "exclusive",
        surfaceId: "extension:lens.projects:project-coding-files:left",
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
      const opened = openSurface(state, surfaceOpenInputForViewSeed(surface), ids);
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
      { kind: "chat", title: "Conversation" },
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

function openCodingComposition(
  composition: ReturnType<typeof viewCompositionForView>,
  ids: ReturnType<typeof createIdFactory>,
) {
  let state = createDefaultLayout(ids);
  const openedBySeed = new Map<string, string>();
  for (const surface of composition.surfaces
    .filter((seed) => seed.regionAffinity !== "left")
    .sort((left, right) => activationRank(left) - activationRank(right))) {
    const opened = openSurface(state, surfaceOpenInputForViewSeed(surface), ids);
    state = opened.state;
    openedBySeed.set(surface.surfaceId, opened.surfaceId || surface.surfaceId);
  }
  return { state, openedBySeed };
}
