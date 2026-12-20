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
    // Only force a synchronous layout read on mount when we do not already have
    // a phone-viewport initial estimate; ResizeObserver delivers the exact box
    // width asynchronously without forcing synchronous layout on tap/resize.
    const isPhone =
      typeof document !== "undefined" &&
      document.documentElement.hasAttribute("data-lens-phone");
    if (!isPhone) {
      measure();
    }
    const observer = new ResizeObserver((entries) => {
      const entry = entries?.[0];
      if (entry && entry.contentRect && typeof entry.contentRect.width === "number") {
        applyWidth(entry.contentRect.width);
      } else {
        measure();
      }
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [element, levelForWidth]);
  return level;
}
