import { useLayoutEffect, type RefObject } from "react";
import { tellCornerRoom } from "@/stores/workbench/cornerRoom";

const STEP = 48;
/** The gap under the corner and a little air above it. */
const AROUND = 38;

/**
 * Says how much of the page's lower right an open card covers, so that a list
 * under it can be scrolled clear of it. In steps: a chat that grows by a line
 * does not lay the page out again.
 */
export function useCornerRoom(body: RefObject<HTMLElement | null>, open: boolean) {
  useLayoutEffect(() => {
    const element = body.current;
    if (!element || !open) return;
    const tell = () => tellCornerRoom(Math.ceil((element.offsetHeight + AROUND) / STEP) * STEP);
    tell();
    const grown = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(tell);
    grown?.observe(element);
    return () => {
      grown?.disconnect();
      tellCornerRoom(0);
    };
  }, [body, open]);
}
