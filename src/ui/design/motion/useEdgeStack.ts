import { useLayoutEffect, useRef, type RefObject } from "react";
import { comesFromTheRight, glidesFrom, leavesToTheRight } from "./movement";

/** A stack at the right edge: what is new comes from the edge, what is taken away
 * leaves over it, and the others glide together. */
export function useEdgeStack(stack: RefObject<HTMLElement | null>, item: string, off = false): void {
  const stood = useRef(new Map<Element, DOMRect>());
  useLayoutEffect(() => {
    const now = new Map([...(stack.current?.querySelectorAll(item) ?? [])].map((element) => [element, element.getBoundingClientRect()] as const));
    if (!off) {
      for (const [element, box] of stood.current) if (!now.has(element)) leavesToTheRight(element, box);
      for (const element of now.keys()) {
        const before = stood.current.get(element);
        if (before) glidesFrom(element, before);
        else comesFromTheRight(element);
      }
    }
    stood.current = now;
  });
}
