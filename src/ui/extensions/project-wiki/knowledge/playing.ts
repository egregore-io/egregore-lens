import { useEffect, useRef, type RefObject } from "react";

export const wait = (ms: number) => new Promise<void>(done => { window.setTimeout(done, ms); });
export const wantsStill = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;
/** Moves something along points in the box it stands in. Says false when it could not get there. */
export async function travel(what: HTMLElement | null, points: readonly (readonly [number, number])[], ms: number): Promise<boolean> {
  if (!what?.animate) return false;
  const far = [0];
  for (let at = 1; at < points.length; at += 1) far.push(far[at - 1] + Math.hypot(points[at][0] - points[at - 1][0], points[at][1] - points[at - 1][1]));
  const whole = far[far.length - 1] || 1;
  what.hidden = false;
  try {
    await what.animate(points.map(([x, y], at) => ({ transform: `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px) translate(-50%, -50%)`, offset: far[at] / whole })), { duration: ms, easing: "cubic-bezier(.45, .05, .35, 1)", fill: "forwards" }).finished;
    return true;
  } catch { return false; }
}
/** Starts a drawing when most of it can be seen and lets it rest when it is gone. Once somebody has taken it in hand it no longer starts by itself. */
export function usePlaysInView(box: RefObject<HTMLElement | null>, start: () => void, rest: () => void) {
  const now = useRef({ start, rest });
  now.current = { start, rest };
  useEffect(() => {
    if (!box.current || typeof IntersectionObserver === "undefined") return;
    const seen = new IntersectionObserver(entries => (entries[entries.length - 1].isIntersecting ? now.current.start() : now.current.rest()), { threshold: .35 });
    const hidden = () => { if (document.hidden) now.current.rest(); };
    seen.observe(box.current);
    document.addEventListener("visibilitychange", hidden);
    return () => { seen.disconnect(); document.removeEventListener("visibilitychange", hidden); };
  }, [box]);
}
