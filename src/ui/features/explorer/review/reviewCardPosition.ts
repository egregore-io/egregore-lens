export interface RectBounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface Size2D {
  width: number;
  height: number;
}

export interface Point2D {
  x: number;
  y: number;
}

export interface CardPlacement extends Point2D {
  maxWidth?: number;
  maxHeight?: number;
}

const MIN_FALLBACK_WIDTH = 180;
const MIN_FALLBACK_HEIGHT = 120;

function clamp(value: number, min: number, max: number): number {
  if (max <= min) return min;
  return Math.min(max, Math.max(min, value));
}

function makeRect(x: number, y: number, width: number, height: number): RectBounds {
  return {
    left: x,
    top: y,
    right: x + width,
    bottom: y + height,
  };
}

export function rectsOverlap(a: RectBounds, b: RectBounds): boolean {
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

/** Clamp a floating card origin so its box remains within `bounds`. */
export function clampCardPosition(
  pos: Point2D,
  bounds: RectBounds,
  cardSize: Size2D,
): Point2D {
  const width = Number.isFinite(cardSize.width) ? Math.max(0, cardSize.width) : 0;
  const height = Number.isFinite(cardSize.height) ? Math.max(0, cardSize.height) : 0;
  const maxX = Math.max(bounds.left, bounds.right - width);
  const maxY = Math.max(bounds.top, bounds.bottom - height);
  const x = Number.isFinite(pos.x) ? pos.x : bounds.left;
  const y = Number.isFinite(pos.y) ? pos.y : bounds.top;
  return {
    x: clamp(x, bounds.left, maxX),
    y: clamp(y, bounds.top, maxY),
  };
}

export function finalizeCardPlacement(
  placement: CardPlacement,
  bounds: RectBounds,
): CardPlacement {
  const availW = Math.max(0, bounds.right - placement.x);
  const availH = Math.max(0, bounds.bottom - placement.y);
  const maxWidth =
    availW > 0
      ? Math.min(placement.maxWidth ?? availW, availW)
      : placement.maxWidth;
  const maxHeight =
    availH > 0
      ? Math.min(placement.maxHeight ?? availH, availH)
      : placement.maxHeight;
  return {
    x: placement.x,
    y: placement.y,
    ...(maxWidth !== undefined ? { maxWidth } : {}),
    ...(maxHeight !== undefined ? { maxHeight } : {}),
  };
}

/**
 * Place a comment card beside the active mark (preferring outside the sheet)
 * without overlapping `markRect`. Falls back to the largest clearance side
 * with `maxWidth` or `maxHeight` on tight viewports.
 */
export function computeBesideMarkCardPosition(options: {
  bounds: RectBounds;
  markRect: RectBounds;
  sheetRect?: RectBounds | null;
  cardSize: Size2D;
  gap?: number;
}): CardPlacement {
  const { bounds, markRect, sheetRect, cardSize, gap = 12 } = options;
  const cardW = Math.max(0, cardSize.width);
  const cardH = Math.max(0, cardSize.height);
  const maxX = Math.max(bounds.left, bounds.right - cardW);
  const maxY = Math.max(bounds.top, bounds.bottom - cardH);
  const alignedY = clamp(markRect.top, bounds.top, maxY);
  const alignedX = clamp(markRect.left, bounds.left, maxX);

  const fitsWithoutMarkOverlap = (x: number, y: number, w = cardW, h = cardH) =>
    x >= bounds.left &&
    x + w <= bounds.right &&
    y >= bounds.top &&
    y + h <= bounds.bottom &&
    !rectsOverlap(makeRect(x, y, w, h), markRect);

  const pickPlacement = (): CardPlacement => {
    // 1. Right of sheet
    if (sheetRect) {
      const x = sheetRect.right + gap;
      if (fitsWithoutMarkOverlap(x, alignedY)) {
        return { x, y: alignedY };
      }
    }

    // 2. Left of sheet
    if (sheetRect) {
      const x = sheetRect.left - gap - cardW;
      if (fitsWithoutMarkOverlap(x, alignedY)) {
        return {
          x,
          y: alignedY,
          maxWidth: Math.max(0, sheetRect.left - gap - x),
        };
      }
    }

    // 3. Right of mark
    {
      const x = Math.max(bounds.left, markRect.right + gap);
      if (fitsWithoutMarkOverlap(x, alignedY)) {
        return { x, y: alignedY };
      }
    }

    // 4. Left of mark
    {
      const x = Math.min(maxX, markRect.left - gap - cardW);
      if (fitsWithoutMarkOverlap(x, alignedY)) {
        return {
          x,
          y: alignedY,
          maxWidth: Math.max(0, markRect.left - gap - x),
        };
      }
    }

    // 5. Below mark
    {
      const y = Math.max(bounds.top, markRect.bottom + gap);
      if (fitsWithoutMarkOverlap(alignedX, y)) {
        return { x: alignedX, y };
      }
    }

    // 6. Above mark
    {
      const y = Math.min(maxY, markRect.top - gap - cardH);
      if (fitsWithoutMarkOverlap(alignedX, y)) {
        return {
          x: alignedX,
          y,
          maxHeight: Math.max(0, markRect.top - gap - y),
        };
      }
    }

    // 7. Tight-viewport fallback: pick the side with the largest viable clearance.
    const rightClear = Math.max(
      0,
      bounds.right - Math.max(bounds.left, markRect.right),
    );
    const leftClear = Math.max(
      0,
      Math.min(bounds.right, markRect.left) - bounds.left,
    );
    const belowClear = Math.max(
      0,
      bounds.bottom - Math.max(bounds.top, markRect.bottom),
    );
    const aboveClear = Math.max(
      0,
      Math.min(bounds.bottom, markRect.top) - bounds.top,
    );

    const candidates = [
      {
        side: "right" as const,
        clear: rightClear,
        viable: rightClear >= MIN_FALLBACK_WIDTH,
      },
      {
        side: "left" as const,
        clear: leftClear,
        viable: leftClear >= MIN_FALLBACK_WIDTH,
      },
      {
        side: "below" as const,
        clear: belowClear,
        viable: belowClear >= MIN_FALLBACK_HEIGHT,
      },
      {
        side: "above" as const,
        clear: aboveClear,
        viable: aboveClear >= MIN_FALLBACK_HEIGHT,
      },
    ].filter((c) => c.viable);

    if (candidates.length > 0) {
      candidates.sort((a, b) => b.clear - a.clear);
      const best = candidates[0];
      const paneHeight = Math.max(0, bounds.bottom - bounds.top);
      const paneWidth = Math.max(0, bounds.right - bounds.left);
      if (best.side === "right") {
        const usedGap = Math.min(
          gap,
          Math.max(0, rightClear - MIN_FALLBACK_WIDTH),
        );
        const x = Math.max(bounds.left, markRect.right) + usedGap;
        const maxWidth = Math.min(cardW, bounds.right - x);
        const maxHeight =
          cardH > paneHeight ? Math.max(0, bounds.bottom - alignedY) : undefined;
        return {
          x,
          y: alignedY,
          maxWidth,
          ...(maxHeight !== undefined ? { maxHeight } : {}),
        };
      }
      if (best.side === "left") {
        const usedGap = Math.min(
          gap,
          Math.max(0, leftClear - MIN_FALLBACK_WIDTH),
        );
        const maxWidth = Math.min(cardW, leftClear - usedGap);
        const x = Math.min(bounds.right, markRect.left) - usedGap - maxWidth;
        const maxHeight =
          cardH > paneHeight ? Math.max(0, bounds.bottom - alignedY) : undefined;
        return {
          x,
          y: alignedY,
          maxWidth,
          ...(maxHeight !== undefined ? { maxHeight } : {}),
        };
      }
      if (best.side === "below") {
        const usedGap = Math.min(
          gap,
          Math.max(0, belowClear - MIN_FALLBACK_HEIGHT),
        );
        const y = Math.max(bounds.top, markRect.bottom) + usedGap;
        const maxHeight = Math.min(cardH, bounds.bottom - y);
        const maxWidth = cardW > paneWidth ? paneWidth : undefined;
        return {
          x: alignedX,
          y,
          maxHeight,
          ...(maxWidth !== undefined ? { maxWidth } : {}),
        };
      }
      const usedGap = Math.min(
        gap,
        Math.max(0, aboveClear - MIN_FALLBACK_HEIGHT),
      );
      const maxHeight = Math.min(cardH, aboveClear - usedGap);
      const y = Math.min(bounds.bottom, markRect.top) - usedGap - maxHeight;
      const maxWidth = cardW > paneWidth ? paneWidth : undefined;
      return {
        x: alignedX,
        y,
        maxHeight,
        ...(maxWidth !== undefined ? { maxWidth } : {}),
      };
    }

    return clampCardPosition(
      { x: bounds.right - cardW, y: bounds.bottom - cardH },
      bounds,
      cardSize,
    );
  };

  return finalizeCardPlacement(pickPlacement(), bounds);
}

/** Clamp a floating card origin AND rendered dimensions so it never overflows `bounds`. */
export function clampPlacementToBounds(
  pos: Point2D,
  bounds: RectBounds,
  size: Size2D,
): CardPlacement {
  const paneW = Math.max(0, bounds.right - bounds.left);
  const paneH = Math.max(0, bounds.bottom - bounds.top);
  const clampedWidth = paneW > 0 ? Math.min(size.width, paneW) : size.width;
  const clampedHeight = paneH > 0 ? Math.min(size.height, paneH) : size.height;
  const origin = clampCardPosition(pos, bounds, {
    width: clampedWidth,
    height: clampedHeight,
  });
  return finalizeCardPlacement(origin, bounds);
}

/**
 * Place the collapsed pill pin beside `markRect` (or at the top-right edge
 * of `bounds` when detached), checking all 4 sides before accepting overlap.
 */
export function computeMinimizedPinPosition(options: {
  bounds: RectBounds;
  markRect?: RectBounds | null;
  pinSize: Size2D;
  gap?: number;
}): Point2D {
  const { bounds, markRect, pinSize, gap = 8 } = options;
  if (!markRect) {
    return clampCardPosition(
      { x: bounds.right - pinSize.width, y: bounds.top },
      bounds,
      pinSize,
    );
  }
  const pinW = Math.max(0, pinSize.width);
  const pinH = Math.max(0, pinSize.height);
  const maxX = Math.max(bounds.left, bounds.right - pinW);
  const maxY = Math.max(bounds.top, bounds.bottom - pinH);
  const alignedY = clamp(markRect.top, bounds.top, maxY);
  const alignedX = clamp(markRect.left, bounds.left, maxX);

  const fitsWithoutMarkOverlap = (x: number, y: number) =>
    x >= bounds.left &&
    x + pinW <= bounds.right &&
    y >= bounds.top &&
    y + pinH <= bounds.bottom &&
    !rectsOverlap(makeRect(x, y, pinW, pinH), markRect);

  {
    const x = Math.max(bounds.left, markRect.right + gap);
    if (fitsWithoutMarkOverlap(x, alignedY)) return { x, y: alignedY };
  }
  {
    const x = Math.min(maxX, markRect.left - gap - pinW);
    if (fitsWithoutMarkOverlap(x, alignedY)) return { x, y: alignedY };
  }
  {
    const y = Math.max(bounds.top, markRect.bottom + gap);
    if (fitsWithoutMarkOverlap(alignedX, y)) return { x: alignedX, y };
  }
  {
    const y = Math.min(maxY, markRect.top - gap - pinH);
    if (fitsWithoutMarkOverlap(alignedX, y)) return { x: alignedX, y };
  }

  return clampCardPosition(
    { x: markRect.right + gap, y: markRect.top },
    bounds,
    pinSize,
  );
}
