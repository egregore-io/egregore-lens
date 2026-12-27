import { useCallback, useEffect, useRef, useState, type RefObject } from "react";

/** Not looked at for so long, the button gets faint, and after the second time it is gone. */
export const FAINT_AFTER_MS = 10_000;
export const GONE_AFTER_MS = 30_000;
/** So near to its corner the pointer brings it back. */
const NEAR = { x: 190, y: 170 };

export type Looked = "there" | "faint" | "gone";

/**
 * How much of the button is to be seen. These timers change only its look:
 * they read nothing. `stays`: it gets faint and never goes. `news`: whenever
 * this is another value, it is there again.
 */
export function useStepsBack(corner: RefObject<HTMLElement | null>, resting: boolean, stays: boolean, news: string) {
  const [looked, setLooked] = useState<Looked>("there");
  const timers = useRef<number[]>([]);
  const stop = useCallback(() => {
    timers.current.forEach((timer) => window.clearTimeout(timer));
    timers.current = [];
  }, []);
  const wake = useCallback(() => {
    stop();
    setLooked("there");
    if (!resting) return;
    timers.current = [
      window.setTimeout(() => setLooked("faint"), FAINT_AFTER_MS),
      ...(stays ? [] : [window.setTimeout(() => setLooked("gone"), GONE_AFTER_MS)]),
    ];
  }, [resting, stays, stop]);
  useEffect(() => {
    wake();
    return stop;
  }, [news, stop, wake]);
  useEffect(() => {
    if (!resting) return;
    const moved = ({ clientX, clientY }: PointerEvent) => {
      const at = corner.current?.style;
      const x = window.innerWidth - (parseFloat(at?.right ?? "") || 0) - clientX;
      const y = window.innerHeight - (parseFloat(at?.bottom ?? "") || 0) - clientY;
      if (Math.abs(x) < NEAR.x && Math.abs(y) < NEAR.y) wake();
    };
    window.addEventListener("pointermove", moved, { passive: true });
    return () => window.removeEventListener("pointermove", moved);
  }, [corner, resting, wake]);
  return { looked, wake };
}
