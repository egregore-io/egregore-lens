import { describe, expect, it } from "vitest";
import {
  clampFloatingOrigin,
  clampFullyVisible,
  FLOATING_EDGE_KEEP,
} from "./floatingDrag";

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

describe("clampFullyVisible", () => {
  it("passes through bounds already fully on screen", () => {
    const bounds = { x: 120, y: 60, width: 400, height: 300 };
    expect(clampFullyVisible(bounds, viewport)).toEqual(bounds);
  });

  it("snaps a float parked off-left back to the edge (the restored-clipped-brief bug)", () => {
    const parked = { x: -30, y: 40, width: 900, height: 700 };
    expect(clampFullyVisible(parked, viewport)).toEqual({ ...parked, x: 0 });
  });

  it("pulls a float stranded off-right fully back on screen", () => {
    const out = clampFullyVisible(
      { x: 950, y: 40, width: 400, height: 300 },
      viewport,
    );
    expect(out.x).toBe(viewport.width - 400);
  });

  it("shrinks bounds larger than the viewport and pins them to the origin", () => {
    const out = clampFullyVisible(
      { x: -100, y: -20, width: 1600, height: 1200 },
      viewport,
    );
    expect(out).toEqual({ x: 0, y: 0, width: 1000, height: 800 });
  });
});
