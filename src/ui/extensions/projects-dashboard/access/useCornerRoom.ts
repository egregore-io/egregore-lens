import { useLayoutEffect, type RefObject } from "react";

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
    const page = document.documentElement;
    let told = 0;
    const tell = () => {
      const room = Math.ceil((element.offsetHeight + AROUND) / STEP) * STEP;
      if (room === told) return;
      told = room;
      page.style.setProperty("--lens-corner-room", `${room}px`);
    };
    tell();
    const grown = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(tell);
    grown?.observe(element);
    return () => {
      grown?.disconnect();
      page.style.removeProperty("--lens-corner-room");
    };
  }, [body, open]);
}
