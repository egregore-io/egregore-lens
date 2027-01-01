import { useLayoutEffect, useRef, type HTMLAttributes } from "react";
import { isMovementActive } from "@/ui/workbench/routing/panelDragSignals";
import { canMove } from "./movement";
import "./light.css";

/** It rests a moment before the first pass and between two of them. */
const FIRST = 600;
const PASSES = 1000;
const EVERY = 4000;
/** So soon it looks again when something else moves just now. */
const SOON = 200;
const WIDE = 72;

/** Words of something at work. Now and then a light goes over them, at the same pace also when the words change. */
export function Light({ children, ...rest }: Omit<HTMLAttributes<HTMLSpanElement>, "children"> & { children: string }) {
  const place = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    let moves: Animation[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    const pass = () => {
      const words = place.current;
      const light = words?.lastElementChild;
      if (isMovementActive()) {
        timer = setTimeout(pass, SOON);
        return;
      }
      timer = setTimeout(pass, EVERY);
      if (!light?.firstElementChild || !canMove(words)) return;
      const far = words.offsetWidth;
      const timing = { duration: PASSES, easing: "linear" };
      // The window goes over the words, and the words in it stand still.
      moves = [
        light.animate([{ translate: `${-WIDE}px 0`, visibility: "visible" }, { translate: `${far}px 0`, visibility: "visible" }], timing),
        light.firstElementChild.animate([{ translate: `${WIDE}px 0` }, { translate: `${-far}px 0` }], timing),
      ];
    };
    // Nobody sees it in a hidden window.
    const look = () => {
      clearTimeout(timer);
      if (!document.hidden) timer = setTimeout(pass, FIRST);
    };
    look();
    document.addEventListener("visibilitychange", look);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", look);
      for (const move of moves) move.cancel();
    };
  }, []);
  return <span {...rest}><span ref={place} className="lens-light">{children}<span aria-hidden="true"><i data-words={children} /></span></span></span>;
}
