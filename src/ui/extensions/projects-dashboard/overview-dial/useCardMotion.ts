// Opening a card. It takes its new room at once; what moves is drawn only:
// its plate grows out of the old place and what stands on it comes in, both
// with transform and opacity.
import { useCallback, useLayoutEffect, useRef, type RefObject } from "react";
import type { Part } from "./parts";

const GROW = 280, WAIT = 110, EASE = "cubic-bezier(.3, .7, .1, 1)";
const cardIn = (box: HTMLElement | null, part: Part | null) => part && box?.querySelector<HTMLElement>(`[data-card="${part}"]`);

export function useCardMotion(box: RefObject<HTMLElement>, open: Part | null) {
  const before = useRef<{ part: Part; area: DOMRect } | null>(null);
  /** Call it before the state changes. */
  const mark = useCallback((part: Part) => {
    const card = cardIn(box.current, part);
    before.current = card ? { part, area: card.getBoundingClientRect() } : null;
  }, [box]);
  useLayoutEffect(() => {
    const last = before.current;
    before.current = null;
    const card = last && cardIn(box.current, last.part);
    if (!card) return;
    card.querySelector<HTMLElement>("[data-turn]")?.focus({ preventScroll: true });
    if (typeof card.animate !== "function" || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const area = card.getBoundingClientRect(), { area: old } = last;
    if (!area.width || !area.height) return;
    const timing = { duration: GROW, easing: EASE };
    card.querySelector(":scope > .od-plate")?.animate([
      { transform: `translate(${old.left - area.left}px, ${old.top - area.top}px) scale(${old.width / area.width}, ${old.height / area.height})` },
      { transform: "none" },
    ], timing);
    // The writing waits until there is ground under it.
    card.querySelector(":scope > .od-body")?.animate([{ opacity: 0 }, { opacity: 1 }], { duration: GROW - WAIT, delay: WAIT, fill: "backwards", easing: "ease-out" });
    // A card on its way back still lies over the others.
    if (open !== last.part) card.animate([{ zIndex: 4 }, { zIndex: 4 }], GROW);
  }, [box, open]);
  return mark;
}
