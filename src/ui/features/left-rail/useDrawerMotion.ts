import { useCallback, useLayoutEffect, useRef, useState } from "react";

export type DrawerView = "shut" | "names" | "all";
const TIME = { duration: 280, easing: "cubic-bezier(0.2, 0, 0, 1)" };

/** The drawer goes up over the list, and only when it stands does the list give way: everything is laid out once,
 * and what moves is only pushed along. On the way down the list has its room back first. */
export function useDrawerMotion(view: DrawerView) {
  const drawer = useRef<HTMLElement>(null);
  const window_ = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  /** What the panel holds; on the way down that is still the last view. */
  const [drawn, setDrawn] = useState<DrawerView>(view);
  const [stands, setStands] = useState(view !== "shut");
  const seen = useRef(view === "shut" ? 0 : null as number | null);
  const last = useRef(view);
  const moving = useRef<Animation | null>(null);
  if (view !== "shut" && drawn !== view) setDrawn(view);

  /** Asked just before a change: how much of the panel is in sight now. */
  const leave = useCallback(() => {
    const [box, base] = [panel.current, drawer.current?.lastElementChild];
    seen.current = box && base && last.current !== "shut" || moving.current
      ? Math.max(0, base!.getBoundingClientRect().top - box!.getBoundingClientRect().top) : 0;
  }, []);

  useLayoutEffect(() => {
    if (last.current === view) return;
    const was = last.current;
    last.current = view;
    const box = panel.current;
    moving.current?.cancel();
    moving.current = null;
    const settle = () => {
      moving.current = null;
      if (view === "shut") setDrawn("shut");
      setStands(view !== "shut");
    };
    const calm = !box || typeof box.animate !== "function" || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    if (calm) return settle();
    const tall = box.offsetHeight;
    const from = Math.min(tall, seen.current ?? (was === "shut" ? 0 : tall));
    seen.current = null;
    const to = view === "shut" ? 0 : tall;
    if (Math.abs(to - from) < 1) return settle();
    setStands(false);
    const move = box.animate([{ transform: `translateY(${tall - from}px)` }, { transform: `translateY(${tall - to}px)` }], { ...TIME, fill: "forwards" });
    moving.current = move;
    move.onfinish = () => {
      settle();
      // It goes with the frame in which the panel stands by itself.
      requestAnimationFrame(() => move.cancel());
    };
  }, [view]);
  useLayoutEffect(() => () => moving.current?.cancel(), []);

  return { drawer, window: window_, panel, drawn, stands, leave };
}
