import { useLayoutEffect, useState } from "react";

/**
 * The one "fold by my own width" measurement: maps an element's own width to
 * a fold level (0 = wide) with `levelForWidth`, live as the element resizes.
 * An unmeasured element (null, no layout yet, no ResizeObserver) stays wide.
 * Used by the surface frame row and by the chat composer (T-910 story 2).
 */
export function useWidthFoldLevel<L extends number>(
  element: HTMLElement | null,
  levelForWidth: (width: number) => L,
): L | 0 {
  const [level, setLevel] = useState<L | 0>(0);
  useLayoutEffect(() => {
    if (!element) {
      setLevel(0);
      return undefined;
    }
    const measure = () => setLevel(levelForWidth(element.getBoundingClientRect().width));
    measure();
    if (typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [element, levelForWidth]);
  return level;
}
