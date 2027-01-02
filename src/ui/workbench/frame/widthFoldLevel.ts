import { useLayoutEffect, useState } from "react";
import { flushSync } from "react-dom";

/**
 * The one "fold by my own width" measurement: maps an element's own width to
 * a fold level (0 = wide) with `levelForWidth`, live as the element resizes.
 * An unmeasured element (null, no layout yet, no ResizeObserver) stays wide.
 * Used by the surface frame row and by the chat composer (story 2).
 */
export function useWidthFoldLevel<L extends number>(
  element: HTMLElement | null,
  levelForWidth: (width: number) => L,
): L | 0 {
  // On phone viewports, initialize from window.innerWidth so the very first
  // render already matches the narrow fold level without a synchronous
  // useLayoutEffect reflow + double render during tap-to-open transitions.
  const [level, setLevel] = useState<L | 0>(() => {
    if (
      typeof document !== "undefined" &&
      typeof window !== "undefined" &&
      document.documentElement.hasAttribute("data-lens-phone")
    ) {
      return levelForWidth(window.innerWidth);
    }
    return 0;
  });
  useLayoutEffect(() => {
    if (!element) {
      setLevel(0);
      return undefined;
    }
    const applyWidth = (width: number) => {
      const next = levelForWidth(width);
      setLevel((prev) => (prev === next ? prev : next));
    };
    const measure = () => applyWidth(element.getBoundingClientRect().width);
    if (typeof ResizeObserver === "undefined") {
      measure();
      return undefined;
    }
    // The observer tells the width as soon as the page has its places, before anything is painted.
    // Asking for it here would lay out the page once more, each time a pane changes its chat.
    let drawn = false;
    const observer = new ResizeObserver((entries) => {
      const width = entries?.[0]?.contentRect?.width;
      const apply = () => typeof width === "number" ? applyWidth(width) : measure();
      if (drawn) apply();
      else flushSync(apply);
      drawn = true;
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [element, levelForWidth]);
  return level;
}
