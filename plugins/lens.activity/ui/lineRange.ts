import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";

export type LineSpan = Readonly<{ start: number; end: number }>;

/** So near the edge of the page a drag scrolls it. */
const EDGE_PX = 36;
const SCROLL_PX = 14;

function scrollerOf(box: HTMLElement): HTMLElement | null {
  for (let el: HTMLElement | null = box.parentElement; el; el = el.parentElement) {
    if (el.scrollHeight > el.clientHeight && /auto|scroll/.test(getComputedStyle(el).overflowY)) return el;
  }
  return null;
}

/**
 * Marks lines by their numbers. A drag begins on anything with `data-pick`, and then only its height counts:
 * the pointer may be over the code, over removed lines or outside, the range still ends at the line beside it.
 * `held` is the range that is marked now; a press with Shift stretches it.
 */
export function useLineRange(held: LineSpan | null, onPick: ((start: number, end: number) => void) | undefined) {
  const [range, setRange] = useState<LineSpan | null>(null);
  const latest = useRef({ held, onPick });
  latest.current = { held, onPick };
  const stopRef = useRef<(() => void) | null>(null);
  useEffect(() => () => stopRef.current?.(), []);

  const begin = (event: ReactPointerEvent<HTMLElement>) => {
    const key = (event.target as Element).closest<HTMLElement>("[data-pick]");
    if (event.button !== 0 || !key || !latest.current.onPick) return;
    event.preventDefault();
    stopRef.current?.();
    const box = event.currentTarget;
    const line = Number(key.dataset.pick);
    const was = event.shiftKey ? latest.current.held : null;
    const from = was ? (line < was.start ? was.end : was.start) : line;
    const pointer = event.pointerId;
    let to = line;
    let y = event.clientY;
    let frame = 0;
    const scroller = scrollerOf(box);
    const show = () => setRange({ start: Math.min(from, to), end: Math.max(from, to) });
    const look = (under?: EventTarget | null) => {
      const first = box.querySelector("[data-line-number]");
      const hit = first && document.elementFromPoint
        ? document.elementFromPoint(first.getBoundingClientRect().left + 4, y)
        : (under as Element | null);
      const row = hit?.closest?.<HTMLElement>("[data-line-number]");
      if (!row || !box.contains(row) || Number(row.dataset.lineNumber) === to) return;
      to = Number(row.dataset.lineNumber);
      show();
    };
    const scroll = () => {
      frame = 0;
      if (!scroller) return;
      const { top, bottom } = scroller.getBoundingClientRect();
      const by = y < top + EDGE_PX ? -SCROLL_PX : y > bottom - EDGE_PX ? SCROLL_PX : 0;
      const before = scroller.scrollTop;
      if (by) scroller.scrollTop += by;
      if (scroller.scrollTop === before) return;
      look();
      frame = requestAnimationFrame(scroll);
    };
    const move = (next: PointerEvent) => {
      if (next.pointerId !== pointer) return;
      y = next.clientY;
      look(next.target);
      if (!frame) frame = requestAnimationFrame(scroll);
    };
    const stop = () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("keydown", escape, true);
      stopRef.current = null;
      setRange(null);
    };
    const end = (next: PointerEvent) => {
      if (next.pointerId !== pointer) return;
      stop();
      latest.current.onPick?.(Math.min(from, to), Math.max(from, to));
    };
    const cancel = (next: PointerEvent) => {
      if (next.pointerId === pointer) stop();
    };
    const escape = (next: KeyboardEvent) => {
      if (next.key !== "Escape") return;
      next.stopPropagation();
      stop();
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("keydown", escape, true);
    stopRef.current = stop;
    show();
  };

  return { range, begin };
}
