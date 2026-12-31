import { useLayoutEffect, type RefObject } from "react";
import { edgeMoved } from "./edgeMoves";

export const GROW_MS = 280;
/** Soft settle on the compositor. */
export const GROW_EASING = "cubic-bezier(0.16, 1, 0.3, 1)";

export const isCalm = () =>
  typeof window !== "undefined" &&
  typeof window.matchMedia === "function" &&
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * Marks a right-rail pane that has the whole centre. It takes its new size at
 * once and is laid out once; SideMotion moves its edge there.
 */
export function useGrowInPlace(
  slot: RefObject<HTMLElement | null>,
  grows: boolean,
  large: boolean,
) {
  const fills = grows && large;
  useLayoutEffect(() => {
    const node = slot.current;
    if (!node || !fills) return;
    node.dataset.inPlace = "large";
    edgeMoved("place", "draw");
    return () => {
      delete node.dataset.inPlace;
      // It may have been pulled narrower just before.
      node.style.width = "";
      edgeMoved("place", "draw");
    };
  }, [fills, slot]);
}
