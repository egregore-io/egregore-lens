// Shared, DOM-free geometry for dragging floating surfaces. Kept pure so the
// clamp is unit-testable without a renderer, and so the (single) pointer-drag
// implementation in FloatingSurfaceLayer has no sibling to drift from.

/** Minimum graspable strip (px) of a floating surface that must stay on screen
 * so a dragged window can never be lost past a viewport edge. */
export const FLOATING_EDGE_KEEP = 80;

export type Point = { x: number; y: number };
export type Viewport = { width: number; height: number };

/**
 * Clamp a dragged floating-surface origin so at least `FLOATING_EDGE_KEEP` px of
 * its titlebar stays on screen on every edge, independent of the window's size.
 * The left bound allows the body to slide off-left as long as the grab strip
 * remains; the top is never negative so the titlebar can't hide above the chrome.
 */
export function clampFloatingOrigin(
  origin: Point,
  width: number,
  viewport: Viewport,
): Point {
  return {
    x: Math.max(
      -(width - FLOATING_EDGE_KEEP),
      Math.min(viewport.width - FLOATING_EDGE_KEEP, origin.x),
    ),
    y: Math.max(0, Math.min(viewport.height - 40, origin.y)),
  };
}
