import { useCallback, useEffect, useRef, type MutableRefObject } from "react";

export const ease = (x: number) => { const k = Math.max(0, Math.min(1, x)); return k * k * (3 - 2 * k); };
/** How far a moment is between two others, softly. */
export const part = (at: number, from: number, to: number) => ease((at - from) / (to - from));
export const between = (a: number, b: number, k: number) => a + (b - a) * k;

type Numbers = Readonly<Record<string, number>>;
/** Numbers that ease to where they are sent. There are frames only until they have arrived. `still` says when they go there at once. */
export function useEased(start: Numbers, pace: number, draws: MutableRefObject<(() => void) | null>, still: () => boolean) {
  const now = useRef<Record<string, number>>({ ...start }), goal = useRef<Record<string, number>>({ ...start });
  const frame = useRef(0), last = useRef(0), quiet = useRef(still);
  quiet.current = still;
  const step = useCallback((time: number) => {
    frame.current = 0;
    const soft = quiet.current() ? 1 : 1 - Math.exp(-Math.min(.05, (time - last.current) / 1000) * pace);
    last.current = time;
    let more = false;
    for (const [name, to] of Object.entries(goal.current)) {
      const left = to - now.current[name];
      if (Math.abs(left) > .002 && soft < 1) { now.current[name] += left * soft; more = true; } else now.current[name] = to;
    }
    draws.current?.();
    if (more) frame.current = requestAnimationFrame(step);
  }, [draws, pace]);
  const to = useCallback((next: Numbers, atOnce = false) => {
    Object.assign(goal.current, next);
    if (atOnce || quiet.current()) { Object.assign(now.current, atOnce ? next : goal.current); draws.current?.(); }
    else if (!frame.current) { last.current = performance.now(); frame.current = requestAnimationFrame(step); }
  }, [draws, step]);
  useEffect(() => () => cancelAnimationFrame(frame.current), []);
  return { now, goal, to };
}
