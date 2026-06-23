import { describe, expect, it } from "vitest";
import { buildRailPlacementContract } from ".";

describe("buildRailPlacementContract", () => {
  it("promotes a pinned node to the primary zone at depth 0", () => {
    expect(
      buildRailPlacementContract({
        defaultZone: "extensions-group",
        defaultDepth: 1,
        pinned: true,
      }),
    ).toEqual({ zone: "primary", depth: 0 });
  });
  it("keeps an unpinned node at its default zone + depth", () => {
    expect(
      buildRailPlacementContract({
        defaultZone: "extensions-group",
        defaultDepth: 1,
        pinned: false,
      }),
    ).toEqual({ zone: "extensions-group", depth: 1 });
  });
});
