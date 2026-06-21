import { describe, expect, it } from "vitest";
import { clampFloatingOrigin, FLOATING_EDGE_KEEP } from "./floatingDrag";

const viewport = { width: 1000, height: 800 };

describe("clampFloatingOrigin", () => {
  it("passes through an origin already fully on screen", () => {
    expect(clampFloatingOrigin({ x: 200, y: 150 }, 400, viewport)).toEqual({
      x: 200,
      y: 150,
    });
  });

  it("keeps a grab strip on screen when dragged off the right edge", () => {
    const { x } = clampFloatingOrigin({ x: 99999, y: 100 }, 400, viewport);
    expect(x).toBe(viewport.width - FLOATING_EDGE_KEEP); // 920
  });

  it("lets the body slide off-left but never the whole grab strip", () => {
    const { x } = clampFloatingOrigin({ x: -99999, y: 100 }, 400, viewport);
    expect(x).toBe(-(400 - FLOATING_EDGE_KEEP)); // -320 → 80px still visible
  });

  it("never lets the titlebar hide above the top chrome", () => {
    expect(clampFloatingOrigin({ x: 100, y: -50 }, 400, viewport).y).toBe(0);
  });

  it("keeps the titlebar reachable when dragged below the viewport", () => {
    expect(clampFloatingOrigin({ x: 100, y: 99999 }, 400, viewport).y).toBe(
      viewport.height - 40,
    );
  });
});
