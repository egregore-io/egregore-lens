import { describe, expect, it } from "vitest";
import { buildRailNestingContract, railNestingStyle } from ".";
import { MAX_RAIL_DEPTH, RAIL_DEPTH_VAR } from "./railNestingConstants";

describe("buildRailNestingContract", () => {
  it("sets the depth custom property and the indent class at depth 0", () => {
    const c = buildRailNestingContract({ depth: 0 });
    expect(c.style).toEqual({ [RAIL_DEPTH_VAR]: 0 });
    expect(c.className).toBe("lens-rail-indent");
    expect(c.depth).toBe(0);
  });
  it("sets the depth custom property at a nested depth", () => {
    expect(buildRailNestingContract({ depth: 3 }).style).toEqual({
      [RAIL_DEPTH_VAR]: 3,
    });
  });
  it("railNestingStyle returns only the style object", () => {
    expect(railNestingStyle(2)).toEqual({ [RAIL_DEPTH_VAR]: 2 });
  });
  it("rejects out-of-bounds depth via the gate", () => {
    expect(() => buildRailNestingContract({ depth: -1 })).toThrow();
    expect(() => buildRailNestingContract({ depth: 1.5 })).toThrow();
    expect(() => buildRailNestingContract({ depth: MAX_RAIL_DEPTH + 1 })).toThrow();
  });
});
