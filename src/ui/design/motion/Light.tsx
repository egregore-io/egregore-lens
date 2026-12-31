import { useLayoutEffect, useRef, type HTMLAttributes } from "react";
import { onBeat } from "./beat";
import { canMove } from "./movement";
import "./light.css";

const PASSES = 1000;
/** From the start of one pass to the next one at least; between them it rests. */
const EVERY = 4000;
const WIDE = 72;

/** Words of something at work. Now and then a light goes over them, at a step of the shared beat. */
export function Light({ children, ...rest }: Omit<HTMLAttributes<HTMLSpanElement>, "children"> & { children: string }) {
  const place = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    let last = -Infinity;
    let moves: Animation[] = [];
    const forget = onBeat(() => {
      const words = place.current;
      const light = words?.lastElementChild;
      const now = performance.now();
      if (!light?.firstElementChild || !canMove(words) || now - last < EVERY) return;
      last = now;
      const far = words.offsetWidth;
      const timing = { duration: PASSES, easing: "linear" };
      // The window goes over the words, and the words in it stand still.
      moves = [
        light.animate([{ translate: `${-WIDE}px 0`, visibility: "visible" }, { translate: `${far}px 0`, visibility: "visible" }], timing),
        light.firstElementChild.animate([{ translate: `${WIDE}px 0` }, { translate: `${-far}px 0` }], timing),
      ];
    });
    return () => {
      forget();
      for (const move of moves) move.cancel();
    };
  }, []);
  return <span {...rest}><span ref={place} className="lens-light">{children}<span aria-hidden="true"><i data-words={children} /></span></span></span>;
}
