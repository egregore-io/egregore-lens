import { useLayoutEffect, useState, type RefObject } from "react";

/** From this width the list can stand beside the content. */
export const ROOM_FOR_BOTH_PX = 712;

/** Whether the pane is at least this wide. Rendering changes only when the answer does. */
export function usePaneAtLeast(pane: RefObject<HTMLElement | null>, width: number): boolean {
  const [wide, setWide] = useState(false);
  useLayoutEffect(() => {
    const node = pane.current;
    if (!node) return;
    const measure = () => {
      // A hidden pane has no width; it keeps the answer it had.
      if (node.clientWidth) setWide(node.clientWidth >= width);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [pane, width]);
  return wide;
}
