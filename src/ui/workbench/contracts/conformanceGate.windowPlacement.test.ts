import { describe, expect, it } from "vitest";
import { assertSurfacePlacementAllowed } from ".";

describe("assertSurfacePlacementAllowed", () => {
  it("accepts a detachable surface", () => {
    expect(() => assertSurfacePlacementAllowed(true)).not.toThrow();
  });
  it("rejects a non-detachable surface", () => {
    expect(() => assertSurfacePlacementAllowed(false)).toThrow(/detachable/);
  });
});
