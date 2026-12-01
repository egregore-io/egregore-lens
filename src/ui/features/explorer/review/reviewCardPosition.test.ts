// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import {
  clampCardPosition,
  clampPlacementToBounds,
  computeBesideMarkCardPosition,
  computeMinimizedPinPosition,
  rectsOverlap,
  type RectBounds,
} from "./reviewCardPosition";
import {
  getRememberedReviewCardPosition,
  resetRememberedReviewCardPositionsForTest,
  setRememberedReviewCardPosition,
} from "./reviewCardPositionStore";

function placementRect(
  pos: { x: number; y: number; maxWidth?: number; maxHeight?: number },
  cardSize: { width: number; height: number },
): RectBounds {
  const width = pos.maxWidth ?? cardSize.width;
  const height = pos.maxHeight ?? cardSize.height;
  return {
    left: pos.x,
    top: pos.y,
    right: pos.x + width,
    bottom: pos.y + height,
  };
}

describe("reviewCardPosition", () => {
  const cardSize = { width: 300, height: 200 };

  it("prefers right of sheet when room is available", () => {
    const bounds = { left: 12, top: 12, right: 1200, bottom: 800 };
    const sheetRect = { left: 100, top: 24, right: 740, bottom: 760 };
    const markRect = { left: 180, top: 220, right: 320, bottom: 260 };

    const pos = computeBesideMarkCardPosition({
      bounds,
      markRect,
      sheetRect,
      cardSize,
      gap: 12,
    });

    expect(pos).toMatchObject({ x: 752, y: 220 });
    expect(pos.x + pos.maxWidth!).toBeLessThanOrEqual(bounds.right);
    expect(pos.y + pos.maxHeight!).toBeLessThanOrEqual(bounds.bottom);
    expect(rectsOverlap(placementRect(pos, cardSize), markRect)).toBe(false);
    expect(rectsOverlap(placementRect(pos, cardSize), sheetRect)).toBe(false);
  });

  it("falls back to left of sheet when right of sheet does not fit", () => {
    const bounds = { left: 12, top: 12, right: 1000, bottom: 800 };
    const sheetRect = { left: 360, top: 24, right: 940, bottom: 760 };
    const markRect = { left: 420, top: 200, right: 560, bottom: 250 };

    const pos = computeBesideMarkCardPosition({
      bounds,
      markRect,
      sheetRect,
      cardSize,
      gap: 12,
    });

    expect(pos).toMatchObject({ x: 48, y: 200 });
    expect(rectsOverlap(placementRect(pos, cardSize), markRect)).toBe(false);
    expect(rectsOverlap(placementRect(pos, cardSize), sheetRect)).toBe(false);
  });

  it("places right of mark when sheet margins cannot hold the card", () => {
    const bounds = { left: 12, top: 12, right: 800, bottom: 700 };
    const sheetRect = { left: 40, top: 20, right: 770, bottom: 680 };
    const markRect = { left: 120, top: 180, right: 260, bottom: 240 };

    const pos = computeBesideMarkCardPosition({
      bounds,
      markRect,
      sheetRect,
      cardSize,
      gap: 12,
    });

    expect(pos).toMatchObject({ x: 272, y: 180 });
    expect(rectsOverlap(placementRect(pos, cardSize), markRect)).toBe(false);
  });

  it("places left of mark when right of mark overflows bounds", () => {
    const bounds = { left: 12, top: 12, right: 800, bottom: 700 };
    const sheetRect = { left: 40, top: 20, right: 770, bottom: 680 };
    const markRect = { left: 460, top: 180, right: 680, bottom: 240 };

    const pos = computeBesideMarkCardPosition({
      bounds,
      markRect,
      sheetRect,
      cardSize,
      gap: 12,
    });

    expect(pos).toMatchObject({ x: 148, y: 180 });
    expect(rectsOverlap(placementRect(pos, cardSize), markRect)).toBe(false);
  });

  it("places below mark when neither left nor right fits", () => {
    const bounds = { left: 12, top: 12, right: 560, bottom: 700 };
    const sheetRect = { left: 20, top: 20, right: 540, bottom: 680 };
    const markRect = { left: 180, top: 140, right: 440, bottom: 210 };

    const pos = computeBesideMarkCardPosition({
      bounds,
      markRect,
      sheetRect,
      cardSize,
      gap: 12,
    });

    expect(pos).toMatchObject({ x: 180, y: 222 });
    expect(rectsOverlap(placementRect(pos, cardSize), markRect)).toBe(false);
  });

  it("places above mark when left, right, and below do not fit", () => {
    const bounds = { left: 12, top: 12, right: 560, bottom: 520 };
    const sheetRect = { left: 20, top: 20, right: 540, bottom: 500 };
    const markRect = { left: 180, top: 300, right: 440, bottom: 420 };

    const pos = computeBesideMarkCardPosition({
      bounds,
      markRect,
      sheetRect,
      cardSize,
      gap: 12,
    });

    expect(pos).toMatchObject({ x: 180, y: 88 });
    expect(rectsOverlap(placementRect(pos, cardSize), markRect)).toBe(false);
  });

  it("uses tight-viewport maxWidth fallback without intersecting markRect", () => {
    const bounds = { left: 12, top: 12, right: 460, bottom: 320 };
    const markRect = { left: 40, top: 80, right: 200, bottom: 260 };

    const pos = computeBesideMarkCardPosition({
      bounds,
      markRect,
      cardSize,
      gap: 12,
    });

    expect(pos.maxWidth).toBeGreaterThanOrEqual(180);
    expect(pos.maxWidth).toBeLessThan(cardSize.width);
    expect(rectsOverlap(placementRect(pos, cardSize), markRect)).toBe(false);
  });

  it("uses tight-viewport maxHeight fallback without intersecting markRect", () => {
    const bounds = { left: 12, top: 12, right: 400, bottom: 340 };
    const markRect = { left: 100, top: 40, right: 300, bottom: 160 };

    const pos = computeBesideMarkCardPosition({
      bounds,
      markRect,
      cardSize,
      gap: 12,
    });

    expect(pos.maxHeight).toBeGreaterThanOrEqual(120);
    expect(pos.maxHeight).toBeLessThan(cardSize.height);
    expect(rectsOverlap(placementRect(pos, cardSize), markRect)).toBe(false);
  });

  it("constrains maxHeight on short panes for left/right seventh fallback and maxWidth on narrow panes for above/below seventh fallback", () => {
    // Short pane (height 160 < cardSize.height 200): left/right fallback also caps maxHeight
    const shortBounds = { left: 12, top: 12, right: 460, bottom: 172 };
    const markForRight = { left: 40, top: 30, right: 200, bottom: 150 };
    const rightPos = computeBesideMarkCardPosition({
      bounds: shortBounds,
      markRect: markForRight,
      cardSize,
      gap: 12,
    });
    expect(rightPos.maxWidth).toBeGreaterThanOrEqual(180);
    expect(rightPos.maxHeight).toBe(shortBounds.bottom - rightPos.y);
    expect(rightPos.y + rightPos.maxHeight!).toBeLessThanOrEqual(
      shortBounds.bottom,
    );
    expect(rectsOverlap(placementRect(rightPos, cardSize), markForRight)).toBe(
      false,
    );

    // Narrow pane (width 240 < cardSize.width 300): above/below fallback also caps maxWidth
    const narrowBounds = { left: 12, top: 12, right: 252, bottom: 340 };
    const markForBelow = { left: 40, top: 30, right: 220, bottom: 160 };
    const belowPos = computeBesideMarkCardPosition({
      bounds: narrowBounds,
      markRect: markForBelow,
      cardSize,
      gap: 12,
    });
    expect(belowPos.maxHeight).toBeGreaterThanOrEqual(120);
    expect(belowPos.maxWidth).toBe(narrowBounds.right - narrowBounds.left);
    expect(belowPos.x + belowPos.maxWidth!).toBeLessThanOrEqual(
      narrowBounds.right,
    );
    expect(rectsOverlap(placementRect(belowPos, cardSize), markForBelow)).toBe(
      false,
    );
  });

  it("clamps to bottom-right only when mark fills the entire viewport", () => {
    const bounds = { left: 12, top: 12, right: 380, bottom: 280 };
    const markRect = { left: 20, top: 20, right: 370, bottom: 270 };

    const pos = computeBesideMarkCardPosition({
      bounds,
      markRect,
      cardSize,
      gap: 12,
    });

    expect(pos).toMatchObject({ x: 80, y: 80 });
    expect(pos.x + pos.maxWidth!).toBeLessThanOrEqual(bounds.right);
    expect(pos.y + pos.maxHeight!).toBeLessThanOrEqual(bounds.bottom);
  });

  it("clamps dragged positions inside live stage bounds and handles non-finite values", () => {
    const bounds = { left: 12, top: 12, right: 700, bottom: 500 };
    expect(clampCardPosition({ x: -50, y: 900 }, bounds, cardSize)).toEqual({
      x: 12,
      y: 300,
    });
    expect(
      clampCardPosition({ x: Number.NaN, y: Infinity }, bounds, cardSize),
    ).toEqual({
      x: 12,
      y: 12,
    });
  });

  it("computes minimized pin beside mark and parks at pane edges on scroll or detached", () => {
    const bounds = { left: 12, top: 12, right: 700, bottom: 500 };
    const pinSize = { width: 92, height: 28 };

    expect(
      computeMinimizedPinPosition({
        bounds,
        markRect: { left: 100, top: 150, right: 200, bottom: 190 },
        pinSize,
      }),
    ).toEqual({ x: 208, y: 150 });

    // Falls back to left of mark when right overflows
    expect(
      computeMinimizedPinPosition({
        bounds,
        markRect: { left: 560, top: 150, right: 650, bottom: 190 },
        pinSize,
      }),
    ).toEqual({ x: 460, y: 150 });

    // Clamps to top/bottom edge when mark scrolls out of view
    expect(
      computeMinimizedPinPosition({
        bounds,
        markRect: { left: 100, top: -40, right: 200, bottom: -10 },
        pinSize,
      }),
    ).toEqual({ x: 208, y: 12 });

    // Detached missing page parks at top-right edge
    expect(computeMinimizedPinPosition({ bounds, pinSize })).toEqual({
      x: 608,
      y: 12,
    });

    // Wide mark on narrow pane tries below-mark before overlapping
    const narrowBounds = { left: 12, top: 12, right: 308, bottom: 500 };
    const wideMark = { left: 45, top: 140, right: 275, bottom: 240 };
    const widePin = { width: 100, height: 28 };
    const belowPin = computeMinimizedPinPosition({
      bounds: narrowBounds,
      markRect: wideMark,
      pinSize: widePin,
    });
    expect(belowPin).toEqual({ x: 45, y: 248 });
    expect(
      rectsOverlap(placementRect(belowPin, widePin), wideMark),
    ).toBe(false);

    // Falls back to above-mark when right, left, and below are blocked
    const tightBottomBounds = { left: 12, top: 12, right: 308, bottom: 260 };
    const abovePin = computeMinimizedPinPosition({
      bounds: tightBottomBounds,
      markRect: wideMark,
      pinSize: widePin,
    });
    expect(abovePin).toEqual({ x: 45, y: 104 });
    expect(
      rectsOverlap(placementRect(abovePin, widePin), wideMark),
    ).toBe(false);
  });

  it("clamps both position and rendered dimensions inside narrow scroll bounds", () => {
    const bounds = { left: 76, top: 12, right: 308, bottom: 500 };
    const clamped = clampPlacementToBounds(
      { x: 400, y: 20 },
      bounds,
      { width: 296, height: 200 },
    );
    expect(clamped).toEqual({
      x: 76,
      y: 20,
      maxWidth: 232,
      maxHeight: 480,
    });
    expect(clamped.x + clamped.maxWidth!).toBeLessThanOrEqual(bounds.right);
    expect(clamped.y + clamped.maxHeight!).toBeLessThanOrEqual(bounds.bottom);
  });

  it("always guarantees origin-relative bounds invariant across computeBesideMarkCardPosition and clampPlacementToBounds", () => {
    const scenarios = [
      {
        bounds: { left: 12, top: 12, right: 388, bottom: 298 },
        markRect: { left: 56, top: 50, right: 308, bottom: 150 },
        sheetRect: { left: 20, top: 20, right: 380, bottom: 270 },
        size: { width: 280, height: 130 },
      },
      {
        bounds: { left: 12, top: 12, right: 628, bottom: 468 },
        markRect: { left: 110, top: 64, right: 410, bottom: 372 },
        sheetRect: { left: 20, top: 20, right: 620, bottom: 460 },
        size: { width: 300, height: 220 },
      },
      {
        bounds: { left: 64, top: 12, right: 300, bottom: 220 },
        markRect: { left: 80, top: 40, right: 160, bottom: 100 },
        sheetRect: null,
        size: { width: 300, height: 240 },
      },
    ];
    for (const s of scenarios) {
      const auto = computeBesideMarkCardPosition({
        bounds: s.bounds,
        markRect: s.markRect,
        sheetRect: s.sheetRect,
        cardSize: s.size,
      });
      expect(auto.x).toBeGreaterThanOrEqual(s.bounds.left);
      expect(auto.y).toBeGreaterThanOrEqual(s.bounds.top);
      expect(auto.x + auto.maxWidth!).toBeLessThanOrEqual(s.bounds.right);
      expect(auto.y + auto.maxHeight!).toBeLessThanOrEqual(s.bounds.bottom);

      const clamped = clampPlacementToBounds(
        { x: s.bounds.right + 100, y: s.bounds.top + 40 },
        s.bounds,
        s.size,
      );
      expect(clamped.x).toBeGreaterThanOrEqual(s.bounds.left);
      expect(clamped.y).toBeGreaterThanOrEqual(s.bounds.top);
      expect(clamped.x + clamped.maxWidth!).toBeLessThanOrEqual(s.bounds.right);
      expect(clamped.y + clamped.maxHeight!).toBeLessThanOrEqual(
        s.bounds.bottom,
      );
    }
  });
});

describe("reviewCardPositionStore", () => {
  afterEach(() => {
    resetRememberedReviewCardPositionsForTest();
  });

  it("persists per-file positions, rejects invalid values, and bounds records at 128", () => {
    setRememberedReviewCardPosition("/docs/a.pdf", { x: 120, y: 240 });
    expect(getRememberedReviewCardPosition("/docs/a.pdf")).toEqual({
      x: 120,
      y: 240,
    });
    expect(getRememberedReviewCardPosition("/docs/b.pdf")).toBeNull();

    setRememberedReviewCardPosition("/docs/a.pdf", {
      x: Number.NaN,
      y: 10,
    });
    expect(getRememberedReviewCardPosition("/docs/a.pdf")).toEqual({
      x: 120,
      y: 240,
    });

    for (let i = 0; i < 135; i++) {
      setRememberedReviewCardPosition(`/docs/file-${i}.pdf`, { x: i, y: i });
    }
    // Oldest entries beyond 128 are evicted.
    expect(getRememberedReviewCardPosition("/docs/a.pdf")).toBeNull();
    expect(getRememberedReviewCardPosition("/docs/file-134.pdf")).toEqual({
      x: 134,
      y: 134,
    });
  });
});
