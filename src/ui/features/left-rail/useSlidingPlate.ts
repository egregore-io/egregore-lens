import { useLayoutEffect, type RefObject } from "react";

const CHOSEN = '[aria-current]:not([aria-current="false"]), [data-selected], [data-active="true"]';
/** The plate lies on the line itself, for that one keeps its place whatever happens around it. */
const LINE = ".lens-lr-row, .nx-sess-row, .nx-chan-item, .lens-rl-row, .lens-board-rail-item, .lens-board-rail-project-row, .lens-page-line";
const FAR = 900;

/** Another line is chosen: its plate comes from where the last one was. Nothing is measured until then. */
export function useSlidingPlate(roll: RefObject<HTMLElement | null>) {
  useLayoutEffect(() => {
    const box = roll.current;
    if (!box || typeof MutationObserver === "undefined" || typeof box.animate !== "function") return;
    const find = () => box.querySelector(CHOSEN)?.closest<HTMLElement>(LINE) ?? null;
    let last = find();
    const observer = new MutationObserver(() => {
      const next = find();
      if (next === last) return;
      const from = last;
      last = next;
      if (!from?.isConnected || !next || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
      const way = from.getBoundingClientRect().top - next.getBoundingClientRect().top;
      if (!way || Math.abs(way) > FAR) return;
      next.animate([{ transform: `translateY(${way}px)` }, { transform: "none" }], { duration: 240, easing: "cubic-bezier(0.2, 0, 0, 1)", pseudoElement: "::before" });
    });
    observer.observe(box, { subtree: true, childList: true, attributes: true, attributeFilter: ["aria-current", "data-selected", "data-active"] });
    return () => observer.disconnect();
  }, [roll]);
}
