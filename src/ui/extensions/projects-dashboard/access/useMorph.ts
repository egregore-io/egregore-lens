import { useLayoutEffect, useRef, type RefObject } from "react";

const EASE = "cubic-bezier(.2,0,0,1)";
const calm = () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * One body that takes another shape: the plate grows or shrinks out of the
 * size it had, from the corner it sits in, and what stands on it comes a
 * moment later. Only transform and opacity move.
 */
export function useMorph(body: RefObject<HTMLElement | null>, face: string) {
  const last = useRef<{ face: string; width: number; height: number } | null>(null);
  useLayoutEffect(() => {
    const element = body.current;
    if (!element) {
      last.current = null;
      return;
    }
    const size = () => ({ face, width: element.offsetWidth, height: element.offsetHeight });
    const before = last.current;
    last.current = size();
    if (before && before.face !== face && !calm() && "animate" in element) {
      const { width, height } = last.current;
      const [plate, content] = element.children;
      if (width && height && (width !== before.width || height !== before.height)) {
        plate?.animate([{ transform: `scale(${before.width / width}, ${before.height / height})` }, { transform: "none" }], { duration: 340, easing: EASE });
      }
      content?.animate([{ opacity: 0, transform: "translateY(6px)" }, { opacity: 1, transform: "none" }], { duration: 230, delay: 140, easing: EASE, fill: "backwards" });
    }
    if (typeof ResizeObserver === "undefined") return;
    // It grows while words are written: the next change starts from there.
    const grown = new ResizeObserver(() => { last.current = size(); });
    grown.observe(element);
    return () => grown.disconnect();
  }, [body, face]);
}
