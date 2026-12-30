import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";

export type LineSpan = Readonly<{ start: number; end: number }>;

/** So near the edge of the page a drag scrolls it. */
const EDGE_PX = 8;
const SCROLL_PX = 14;

function scrollerOf(box: HTMLElement): HTMLElement | null {
  for (let el: HTMLElement | null = box.parentElement; el; el = el.parentElement) {
    if (el.scrollHeight > el.clientHeight && /auto|scroll/.test(getComputedStyle(el).overflowY)) return el;
  }
  return null;
}

/** The part of the page where lines of this file are seen: below its name, which stays at the top, and above the end of the page. */
function seenPart(box: HTMLElement, scroller: HTMLElement | null) {
  const own = box.getBoundingClientRect();
  const page = scroller?.getBoundingClientRect();
  const name = box.closest(".chg-fb")?.querySelector(":scope > header")?.getBoundingClientRect();
  return { own, top: Math.max(own.top, page?.top ?? own.top, name?.bottom ?? own.top), bottom: Math.min(own.bottom, page?.bottom ?? own.bottom) - 1 };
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
    const rows = [...box.querySelectorAll<HTMLElement>("[data-line-number]")];
    const start = rows.find((row) => Number(row.dataset.lineNumber) === from);
    const show = () => setRange({ start: Math.min(from, to), end: Math.max(from, to) });
    const look = (under?: EventTarget | null) => {
      const { top, bottom } = seenPart(box, scroller);
      const height = Math.min(Math.max(y, top), bottom);
      const above = start !== undefined && height < start.getBoundingClientRect().top;
      // The rows stand in order: upwards the first that reaches below the pointer, downwards the last that begins above it.
      let low = 0;
      let high = rows.length;
      while (low < high) {
        const middle = (low + high) >> 1;
        const at = rows[middle]!.getBoundingClientRect();
        if (above ? at.bottom <= height : at.top <= height) low = middle + 1;
        else high = middle;
      }
      const row = start?.getBoundingClientRect().height
        ? rows[Math.min(Math.max(above ? low : low - 1, 0), rows.length - 1)]
        : (under as Element | null)?.closest?.<HTMLElement>("[data-line-number]");
      if (!row || !box.contains(row) || Number(row.dataset.lineNumber) === to) return;
      to = Number(row.dataset.lineNumber);
      show();
    };
    const scroll = () => {
      frame = 0;
      if (!scroller) return;
      const { own, top, bottom } = seenPart(box, scroller);
      // Not further than the file goes.
      const by = y < top + EDGE_PX && own.top < top ? -SCROLL_PX : y > bottom - EDGE_PX && own.bottom > bottom + 1 ? SCROLL_PX : 0;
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
