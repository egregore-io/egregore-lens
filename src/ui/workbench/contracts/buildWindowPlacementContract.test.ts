import { describe, expect, it } from "vitest";
import { buildWindowPlacementContract } from ".";

const base = {
  detachable: true,
  regionId: "main" as const,
  title: "Chat",
};

describe("buildWindowPlacementContract", () => {
  it("resolves tiled to the region", () => {
    expect(
      buildWindowPlacementContract({ ...base, requested: "tiled" }),
    ).toEqual({ mode: "tiled", regionId: "main" });
  });
  it("resolves overlay with bounds", () => {
    expect(
      buildWindowPlacementContract({ ...base, requested: "overlay" }),
    ).toEqual({ mode: "overlay", bounds: undefined });
  });
  it("resolves a detachable surface to a detached window", () => {
    expect(
      buildWindowPlacementContract({ ...base, requested: "detached-window" }),
    ).toEqual({ mode: "detached-window", title: "Chat" });
  });
  it("throws when a non-detachable surface requests a window", () => {
    expect(() =>
      buildWindowPlacementContract({
        ...base,
        detachable: false,
        requested: "detached-window",
      }),
    ).toThrow(/detachable/);
  });
});
