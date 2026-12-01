import { describe, expect, it } from "vitest";
import {
  MIN_FLOATING_HEIGHT,
  MIN_FLOATING_WIDTH,
  clampResizedBounds,
  type Bounds,
} from "../floatingDrag";

const VIEWPORT = { width: 1280, height: 800 };
const BASE: Bounds = { x: 200, y: 150, width: 500, height: 400 };

describe("clampResizedBounds (8-direction resize)", () => {
  it("resizes each of the 8 directions cleanly inside the viewport", () => {
    expect(clampResizedBounds(BASE, "e", 80, 0, VIEWPORT)).toEqual({
      x: 200,
      y: 150,
      width: 580,
      height: 400,
    });
    expect(clampResizedBounds(BASE, "s", 0, 60, VIEWPORT)).toEqual({
      x: 200,
      y: 150,
      width: 500,
      height: 460,
    });
    expect(clampResizedBounds(BASE, "w", -50, 0, VIEWPORT)).toEqual({
      x: 150,
      y: 150,
      width: 550,
      height: 400,
    });
    expect(clampResizedBounds(BASE, "n", 0, -40, VIEWPORT)).toEqual({
      x: 200,
      y: 110,
      width: 500,
      height: 440,
    });
    expect(clampResizedBounds(BASE, "se", 70, 50, VIEWPORT)).toEqual({
      x: 200,
      y: 150,
      width: 570,
      height: 450,
    });
    expect(clampResizedBounds(BASE, "nw", -40, -30, VIEWPORT)).toEqual({
      x: 160,
      y: 120,
      width: 540,
      height: 430,
    });
    expect(clampResizedBounds(BASE, "ne", 60, -30, VIEWPORT)).toEqual({
      x: 200,
      y: 120,
      width: 560,
      height: 430,
    });
    expect(clampResizedBounds(BASE, "sw", -50, 50, VIEWPORT)).toEqual({
      x: 150,
      y: 150,
      width: 550,
      height: 450,
    });
  });

  it("enforces minimum width and height without shifting the opposite anchor edge", () => {
    const shrunkWest = clampResizedBounds(BASE, "w", 400, 0, VIEWPORT);
    expect(shrunkWest).toEqual({
      x: BASE.x + BASE.width - MIN_FLOATING_WIDTH,
      y: BASE.y,
      width: MIN_FLOATING_WIDTH,
      height: BASE.height,
    });
    expect(shrunkWest.x + shrunkWest.width).toBe(BASE.x + BASE.width);

    const shrunkNorth = clampResizedBounds(BASE, "n", 0, 400, VIEWPORT);
    expect(shrunkNorth).toEqual({
      x: BASE.x,
      y: BASE.y + BASE.height - MIN_FLOATING_HEIGHT,
      width: BASE.width,
      height: MIN_FLOATING_HEIGHT,
    });
    expect(shrunkNorth.y + shrunkNorth.height).toBe(BASE.y + BASE.height);

    const shrunkEast = clampResizedBounds(BASE, "e", -400, 0, VIEWPORT);
    expect(shrunkEast).toEqual({
      x: BASE.x,
      y: BASE.y,
      width: MIN_FLOATING_WIDTH,
      height: BASE.height,
    });

    const shrunkSouth = clampResizedBounds(BASE, "s", 0, -400, VIEWPORT);
    expect(shrunkSouth).toEqual({
      x: BASE.x,
      y: BASE.y,
      width: BASE.width,
      height: MIN_FLOATING_HEIGHT,
    });
  });

  it("clamps dragged edges inside viewport boundaries", () => {
    expect(clampResizedBounds(BASE, "nw", -500, -500, VIEWPORT)).toEqual({
      x: 0,
      y: 0,
      width: BASE.x + BASE.width,
      height: BASE.y + BASE.height,
    });
    expect(clampResizedBounds(BASE, "se", 2000, 2000, VIEWPORT)).toEqual({
      x: BASE.x,
      y: BASE.y,
      width: VIEWPORT.width - BASE.x,
      height: VIEWPORT.height - BASE.y,
    });
  });
});
