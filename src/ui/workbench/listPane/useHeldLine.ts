import { useLayoutEffect, type RefObject } from "react";

type Held = { scroller: HTMLElement; line: Element; part: number };

/** The first line that reaches below the scroller's top edge. Lines are in reading order. */
function topLine(scroller: HTMLElement, lines: string): Held | null {
  if (scroller.scrollTop < 4) return null;
  const top = scroller.getBoundingClientRect().top;
  const all = scroller.querySelectorAll(lines);
  let from = 0;
  let to = all.length;
  while (from < to) {
    const middle = (from + to) >> 1;
    if (all[middle]!.getBoundingClientRect().bottom > top + 4) to = middle;
    else from = middle + 1;
  }
  const line = all[from];
  if (!line) return null;
  const box = line.getBoundingClientRect();
  return { scroller, line, part: box.height ? (top - box.top) / box.height : 0 };
}

/**
 * The line at the top stays at the top while the pane changes its width: pulled,
 * growing, or with a list coming in beside it. Kept by the line, not by pixels.
 */
export function useHeldLine(root: RefObject<HTMLElement | null>, scrollers: string, lines: string) {
  useLayoutEffect(() => {
    const host = root.current;
    if (!host || typeof ResizeObserver === "undefined") return;
    let held: Held | null = null;
    let width = host.clientWidth;
    let timer: number | undefined;
    let own = false;
    const remember = (scroller: HTMLElement) => { held = topLine(scroller, lines); };
    const onScroll = (event: Event) => {
      const scroller = event.target;
      if (!(scroller instanceof HTMLElement) || !scroller.matches(scrollers)) return;
      if (own) {
        own = false;
        return;
      }
      window.clearTimeout(timer);
      timer = window.setTimeout(() => remember(scroller), 60);
    };
    const put = () => {
      if (!held?.line.isConnected || !held.scroller.clientHeight) return;
      const box = held.line.getBoundingClientRect();
      const by = box.top + held.part * box.height - held.scroller.getBoundingClientRect().top;
      if (Math.abs(by) < 1) return;
      own = true;
      held.scroller.scrollTop += by;
    };
    const observer = new ResizeObserver(() => {
      const next = host.clientWidth;
      if (!next || next === width) return;
      width = next;
      put();
    });
    observer.observe(host);
    host.addEventListener("scroll", onScroll, { capture: true, passive: true });
    return () => {
      window.clearTimeout(timer);
      observer.disconnect();
      host.removeEventListener("scroll", onScroll, true);
    };
  }, [lines, root, scrollers]);
}
