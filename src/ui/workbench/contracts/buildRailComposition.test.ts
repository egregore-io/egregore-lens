import { describe, expect, it } from "vitest";
import {
  buildRailComposition,
  RAIL_STANDARD_BAND_ORDER,
} from "./buildRailComposition";

describe("buildRailComposition", () => {
  it("derives the canonical standard band order with seated ids", () => {
    const composition = buildRailComposition({
      activeProjectId: null,
      activeRailSlotId: null,
      inlineSectionIds: ["lens.nexus:home"],
      pinnedSurfaceIds: ["extension:lens.projects:dashboard"],
      surfaceIds: [
        "extension:lens.projects:dashboard",
        "extension:lens.action-board:action-board",
      ],
    });

    expect(composition.mode).toBe("standard");
    if (composition.mode !== "standard") return;
    expect(composition.bands.map((band) => band.kind)).toEqual(
      RAIL_STANDARD_BAND_ORDER,
    );
    expect(composition.bands).toContainEqual({
      kind: "pinned-surfaces",
      surfaceIds: ["extension:lens.projects:dashboard"],
    });
    expect(composition.bands).toContainEqual({
      kind: "extensions-group",
      surfaceIds: ["extension:lens.action-board:action-board"],
    });
    expect(composition.bands).toContainEqual({
      kind: "inline-extension-sections",
      sectionIds: ["lens.nexus:home"],
    });
  });

  it("treats an active rail slot as a total takeover before project scope", () => {
    expect(
      buildRailComposition({
        activeProjectId: "project-1",
        activeRailSlotId: "extension:lens.action-board:rail",
        inlineSectionIds: ["lens.nexus:home"],
        pinnedSurfaceIds: [],
        surfaceIds: [],
      }),
    ).toEqual({
      mode: "takeover",
      slot: "extension:lens.action-board:rail",
    });
  });

  it("returns project-scope mode when a project owns the rail", () => {
    expect(
      buildRailComposition({
        activeProjectId: "project-1",
        activeRailSlotId: null,
        inlineSectionIds: [],
        pinnedSurfaceIds: [],
        surfaceIds: [],
      }),
    ).toEqual({ mode: "project-scope", projectId: "project-1" });
  });

  it("is pure for identical registry snapshots", () => {
    const input = {
      activeProjectId: null,
      activeRailSlotId: null,
      inlineSectionIds: ["a", "b"],
      pinnedSurfaceIds: ["surface:b"],
      surfaceIds: ["surface:a", "surface:b"],
    };

    expect(buildRailComposition(input)).toEqual(buildRailComposition(input));
    expect(input).toEqual({
      activeProjectId: null,
      activeRailSlotId: null,
      inlineSectionIds: ["a", "b"],
      pinnedSurfaceIds: ["surface:b"],
      surfaceIds: ["surface:a", "surface:b"],
    });
  });
});
