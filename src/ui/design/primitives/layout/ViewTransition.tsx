import type { ReactNode } from "react";

export type ViewTransitionDirection = "up" | "down" | "left" | "right";

export type ViewTransitionProps = {
  children: ReactNode;
  className?: string;
  direction?: ViewTransitionDirection;
  /**
   * Fill the parent (flex column, 100% block/inline size) — use for surfaces
   * whose inner scroll/virtualization needs a defined height. Leave off (the
   * default) for content blocks that should flow at their natural height.
   */
  fill?: boolean;
};

/**
 * Slides + fades a view / page / surface into place when it mounts or swaps.
 *
 * Re-triggers on swap via the React key — pass a `key` that changes per view,
 * e.g. `<ViewTransition key={section}>…</ViewTransition>`. The wrapper is
 * layout-neutral (fills its parent and passes sizing through) so it can sit
 * between a tile/page container and its content without breaking flex / height
 * / scroll chains. Honors `prefers-reduced-motion` (animation collapses to none
 * via the shared motion tokens). Direction defaults to "up".
 */
export function ViewTransition({
  children,
  className,
  direction = "up",
  fill = false,
}: ViewTransitionProps) {
  return (
    <div
      className={className ? `lens-view-enter ${className}` : "lens-view-enter"}
      data-dir={direction}
      data-fill={fill ? "true" : undefined}
    >
      {children}
    </div>
  );
}
