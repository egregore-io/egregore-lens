import { useLayoutEffect, useRef, type HTMLAttributes, type RefObject } from "react";
import { canMove, WEIGHT } from "./movement";

const GLIDES = 320;

/** One of several is chosen: its mark, the ground and the edge that it has, glides there from the last one.
 * Nothing is measured until then. Where many can be chosen nothing glides. */
function useGlidingMark(box: RefObject<HTMLElement | null>) {
  useLayoutEffect(() => {
    const within = box.current;
    if (!within || typeof MutationObserver === "undefined") return;
    const find = () => within.querySelector<HTMLElement>('[role="radio"][aria-checked="true"]');
    let last = find();
    let settle = () => {};
    const observer = new MutationObserver(() => {
      const next = find();
      if (next === last) return;
      const from = last;
      last = next;
      settle();
      if (!from?.isConnected || !next || !canMove(next)) return;
      const [was, now, home] = [from, next, within].map((element) => element.getBoundingClientRect());
      if (!was.width || !now.width) return;
      const look = getComputedStyle(next);
      const mark = document.createElement("i");
      mark.setAttribute("aria-hidden", "true");
      Object.assign(mark.style, {
        position: "absolute", zIndex: "-1", boxSizing: "border-box", pointerEvents: "none", left: `${now.left - home.left - within.clientLeft}px`, top: `${now.top - home.top - within.clientTop}px`,
        width: `${now.width}px`, height: `${now.height}px`, background: look.background, border: look.border, borderRadius: look.borderRadius, boxShadow: look.boxShadow,
      });
      const kept = [within.style.cssText, next.style.cssText] as const;
      // Behind the words, and over the ground they stand on.
      within.style.isolation = "isolate";
      if (getComputedStyle(within).position === "static") within.style.position = "relative";
      Object.assign(next.style, { background: "none", borderColor: "transparent", boxShadow: "none", transition: "none" });
      within.append(mark);
      const move = mark.animate([{ translate: `${was.left - now.left}px ${was.top - now.top}px` }, { translate: "0px 0px" }], { duration: GLIDES, easing: WEIGHT });
      settle = () => {
        settle = () => {};
        move.cancel();
        mark.remove();
        within.style.cssText = kept[0];
        next.style.cssText = kept[1];
      };
      move.onfinish = () => settle();
    });
    observer.observe(within, { subtree: true, attributes: true, attributeFilter: ["aria-checked"] });
    return () => {
      observer.disconnect();
      settle();
    };
  }, [box]);
}

/** Holds a few things of which one is chosen (`role="radio"`). */
export function Choices(props: HTMLAttributes<HTMLDivElement>) {
  const box = useRef<HTMLDivElement>(null);
  useGlidingMark(box);
  return <div ref={box} {...props} />;
}
