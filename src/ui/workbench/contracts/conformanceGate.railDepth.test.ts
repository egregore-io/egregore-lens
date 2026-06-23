import { describe, expect, it } from "vitest";
import { assertRailDepthWithinBounds } from ".";
import { MAX_RAIL_DEPTH } from "./railNestingConstants";

describe("assertRailDepthWithinBounds", () => {
  it("accepts 0 and the max depth", () => {
    expect(() => assertRailDepthWithinBounds(0)).not.toThrow();
    expect(() => assertRailDepthWithinBounds(MAX_RAIL_DEPTH)).not.toThrow();
  });
  it("rejects negative, fractional, and over-max depths", () => {
    expect(() => assertRailDepthWithinBounds(-1)).toThrow(/integer in \[0/);
    expect(() => assertRailDepthWithinBounds(2.5)).toThrow();
    expect(() => assertRailDepthWithinBounds(MAX_RAIL_DEPTH + 1)).toThrow();
  });
});
