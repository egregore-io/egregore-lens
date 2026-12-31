import { staysOnPlate } from "@/ui/design/motion/movement";
import { useLayoutEffect, useRef, type RefObject } from "react";

const EASE = "cubic-bezier(.2,0,0,1)";
const calm = () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
type Size = { width: number; height: number };

/** So far around the plate its shadow is seen. */
const SHADOW = 60;

/** The plate from one size to another, at the corner it sits in. Scaled, its edge would get thick and its corners
 * wide: it is drawn as four corners instead, each in its real size and cut in the middle. */
function moveEdges(plate: HTMLElement, from: Size, to: Size, timing: KeyframeAnimationOptions): () => void {
  const { background, boxShadow, borderRadius } = getComputedStyle(plate);
  const [width, height] = [Math.max(from.width, to.width), Math.max(from.height, to.height)];
  const corners = [[false, false], [true, false], [false, true], [true, true]].map(([right, bottom]) => {
    const corner = document.createElement("i");
    Object.assign(corner.style, { position: "absolute", right: "0", bottom: "0", width: `${width}px`, height: `${height}px`, background, boxShadow, borderRadius });
    const at = (size: Size) => {
      // Half a pixel over the middle, or the line between two halves is seen.
      const [x, y] = [width - size.width / 2 - 0.5, height - size.height / 2 - 0.5];
      return {
        translate: `${right ? 0 : width - size.width}px ${bottom ? 0 : height - size.height}px`,
        clipPath: `inset(${bottom ? y : -SHADOW}px ${right ? -SHADOW : x}px ${bottom ? -SHADOW : y}px ${right ? x : -SHADOW}px)`,
      };
    };
    corner.animate([at(from), at(to)], { ...timing, fill: "both" });
    return corner;
  });
  const own = plate.style.cssText;
  Object.assign(plate.style, { background: "none", boxShadow: "none" });
  plate.append(...corners);
  return () => {
    for (const corner of corners) corner.remove();
    plate.style.cssText = own;
  };
}

/**
 * One body that takes another shape: the plate grows or shrinks out of the
 * size it had, from the corner it sits in, and uncovers what stands on it.
 */
export function useMorph(body: RefObject<HTMLElement | null>, face: string) {
  const last = useRef<{ face: string } & Size | null>(null);
  const settle = useRef(() => {});
  useLayoutEffect(() => () => settle.current(), []);
  useLayoutEffect(() => {
    const element = body.current;
    if (!element) {
      last.current = null;
      return;
    }
    const size = () => ({ face, width: element.offsetWidth, height: element.offsetHeight });
    const before = last.current;
    last.current = size();
    if (before && before.face !== face) {
      settle.current();
      settle.current = () => {};
    }
    if (before && before.face !== face && !calm() && "animate" in element) {
      const { width, height } = last.current;
      const [plate, content] = element.children;
      if (width && height && (width !== before.width || height !== before.height)) {
        const timing = { duration: 340, easing: EASE };
        const { right, bottom } = element.getBoundingClientRect();
        if (plate instanceof HTMLElement) {
          const undo = moveEdges(plate, before, last.current, timing);
          const ends = plate.animate([{ opacity: 1 }, { opacity: 1 }], timing);
          settle.current = () => { ends.cancel(); undo(); };
          ends.onfinish = () => settle.current();
        }
        staysOnPlate(content, new DOMRect(right - before.width, bottom - before.height, before.width, before.height), timing);
      }
    }
    if (typeof ResizeObserver === "undefined") return;
    // It grows while words are written: the next change starts from there.
    const grown = new ResizeObserver(() => { last.current = size(); });
    grown.observe(element);
    return () => grown.disconnect();
  }, [body, face]);
}
