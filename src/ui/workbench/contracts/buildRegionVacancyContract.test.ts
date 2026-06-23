import { describe, it, expect } from "vitest";
import { buildRegionVacancyContract } from "./buildRegionVacancyContract";
import { assertRegionVacancyCollapsible } from "./conformanceGate";

describe("buildRegionVacancyContract", () => {
  it("collapses an emptied optional region (right rail)", () => {
    expect(
      buildRegionVacancyContract({ regionId: "right", remainingSurfaceCount: 0 }),
    ).toEqual({ action: "collapse", regionId: "right" });
  });

  it("collapses an emptied optional region (bottom dock)", () => {
    expect(
      buildRegionVacancyContract({ regionId: "bottom", remainingSurfaceCount: 0 }),
    ).toEqual({ action: "collapse", regionId: "bottom" });
  });

  it("retains an optional region that still holds a surface", () => {
    expect(
      buildRegionVacancyContract({ regionId: "right", remainingSurfaceCount: 1 }),
    ).toEqual({ action: "retain" });
  });

  it("collapses an emptied left nav rail (also optional)", () => {
    expect(
      buildRegionVacancyContract({ regionId: "left", remainingSurfaceCount: 0 }),
    ).toEqual({ action: "collapse", regionId: "left" });
  });

  it("retains the essential main region even when empty", () => {
    expect(
      buildRegionVacancyContract({ regionId: "main", remainingSurfaceCount: 0 }),
    ).toEqual({ action: "retain" });
  });
});

describe("assertRegionVacancyCollapsible (gate)", () => {
  it("accepts the optional rails (left/right/bottom)", () => {
    expect(() => assertRegionVacancyCollapsible("left")).not.toThrow();
    expect(() => assertRegionVacancyCollapsible("right")).not.toThrow();
    expect(() => assertRegionVacancyCollapsible("bottom")).not.toThrow();
  });

  it("throws for the essential main region", () => {
    expect(() => assertRegionVacancyCollapsible("main")).toThrow(/essential/);
  });
});
