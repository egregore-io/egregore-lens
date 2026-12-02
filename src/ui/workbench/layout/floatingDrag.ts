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

export type Bounds = Point & { width: number; height: number };

/**
 * Clamp floating-surface bounds so the WHOLE window is visible. Parking a
 * float partially off-left is allowed mid-drag (clampFloatingOrigin), but a
 * float must never REAPPEAR parked: on layout rehydration and whenever a
 * surface is programmatically opened into an overlay, the window snaps fully
 * on screen — otherwise restored content renders clipped past the viewport
 * edge with no drag in sight to explain it.
 */
export function clampFullyVisible(bounds: Bounds, viewport: Viewport): Bounds {
  const width = Math.min(bounds.width, viewport.width);
  const height = Math.min(bounds.height, viewport.height);
  return {
    width,
    height,
    x: Math.max(0, Math.min(viewport.width - width, bounds.x)),
    y: Math.max(0, Math.min(viewport.height - height, bounds.y)),
  };
}
