import { useCallback, useEffect, useState } from "react";

/**
 * Whether an element can be seen: its window is not hidden, and it is in no hidden tab, folded side or
 * scrolled-away place. Put `ref` on the element. Where the browser cannot tell, it counts as seen.
 * With `screensAway` it counts as seen that many heights of what it scrolls in before it comes.
 */
export function useOnScreen(screensAway = 0): { ref: (element: Element | null) => void; onScreen: boolean } {
  const [element, setElement] = useState<Element | null>(null);
  const [inView, setInView] = useState(() => typeof IntersectionObserver === "undefined");
  const [windowShown, setWindowShown] = useState(() => !document.hidden);
  useEffect(() => {
    if (!element || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver((entries) => setInView(entries.at(-1)!.isIntersecting),
      screensAway ? { root: scrollerOf(element), rootMargin: `${screensAway * 100}% 0px` } : undefined);
    observer.observe(element);
    return () => observer.disconnect();
  }, [element, screensAway]);
  useEffect(() => {
    const changed = () => setWindowShown(!document.hidden);
    document.addEventListener("visibilitychange", changed);
    return () => document.removeEventListener("visibilitychange", changed);
  }, []);
  const ref = useCallback((next: Element | null) => { if (next) setElement(next); }, []);
  return { ref, onScreen: inView && windowShown };
}

/** What an element scrolls in. A margin counts only around that. */
function scrollerOf(element: Element): Element | null {
  let parent = element.parentElement;
  while (parent && !/auto|scroll/.test(getComputedStyle(parent).overflowY)) parent = parent.parentElement;
  return parent;
}
