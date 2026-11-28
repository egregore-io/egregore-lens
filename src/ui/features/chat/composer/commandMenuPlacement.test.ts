import { describe, expect, it } from "vitest";
import { placeCommandMenu } from "./commandMenuPlacement";

const options = { preferredWidth: 384, maxHeight: 256, desiredHeight: 120, gap: 16, margin: 8 };

describe("placeCommandMenu (T-522)", () => {
  it("shifts left to stay inside the window for a narrow right-rail input", () => {
    // Bob's case: input at x=620, 165px wide, in an 800px window.
    const placed = placeCommandMenu({ left: 620, top: 500, bottom: 560 }, { width: 800, height: 700 }, options);
    expect(placed.left + placed.width).toBeLessThanOrEqual(792);
    expect(placed.left).toBeGreaterThanOrEqual(8);
    expect(placed.side).toBe("above");
  });

  it("narrows to the window when the window is smaller than the list", () => {
    const placed = placeCommandMenu({ left: 40, top: 300, bottom: 340 }, { width: 300, height: 600 }, options);
    expect(placed).toMatchObject({ left: 8, width: 284 });
  });

  it("flips below the input when the space above is too short", () => {
    const placed = placeCommandMenu({ left: 100, top: 60, bottom: 100 }, { width: 1200, height: 800 }, options);
    expect(placed.side).toBe("below");
    expect(placed.top).toBe(116);
    expect(placed.maxHeight).toBe(256);
  });

  it("caps the height to the room above in a short or zoomed window", () => {
    // Zoom 0.5 with a short pane: little room either way, above is larger.
    const placed = placeCommandMenu({ left: 100, top: 90, bottom: 130 }, { width: 1200, height: 170 }, options);
    expect(placed.side).toBe("above");
    expect(placed.maxHeight).toBe(66);
    expect(placed.bottom).toBe(170 - 90 + 16);
  });
});
