import { describe, expect, it } from "vitest";
import { modelCatalogForHarness, supportsSteer } from "./harnesses";

describe("Nexus harness steer capability", () => {
  it("exposes only the native Claude and Codex lanes", () => {
    expect(supportsSteer("claude")).toBe(true);
    expect(supportsSteer("codex")).toBe(true);
    expect(supportsSteer("hermes")).toBe(false);
    expect(supportsSteer("opencode")).toBe(false);
    expect(supportsSteer(null)).toBe(false);
  });
});

describe("Nexus model catalog", () => {
  it("NEVER invents a default for an unknown harness", () => {
    expect(modelCatalogForHarness("fable")).toEqual([]);
    expect(modelCatalogForHarness(null)).toEqual([]);
    expect(modelCatalogForHarness(undefined)).toEqual([]);
  });

  it("exposes real catalogs only for known harnesses", () => {
    expect(modelCatalogForHarness("claude").length).toBeGreaterThan(0);
    expect(modelCatalogForHarness("codex").length).toBeGreaterThan(0);
  });
});
