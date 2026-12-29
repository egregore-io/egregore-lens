import { useLayoutEffect, useRef, type RefObject } from "react";
import { canMove } from "@/ui/design/motion/movement";
import { beginMovement } from "@/ui/workbench/routing/panelDragSignals";

/** A list whose end is never told, as when its rail is taken away, holds nobody up for longer. */
const LONGEST_MS = 260;

/** Says that the list glides in, so that what is heavy waits. The list a window starts with holds nothing up. */
export function useListGlide(list: RefObject<HTMLElement | null>, shown: boolean, stoodFromTheStart = false): void {
  const quiet = useRef(stoodFromTheStart);
  useLayoutEffect(() => {
    const box = list.current;
    const starts = quiet.current;
    quiet.current = false;
    if (!shown || starts || !canMove(box)) return;
    const release = beginMovement();
    const longest = window.setTimeout(release, LONGEST_MS);
    const over = (event: AnimationEvent) => { if (event.target === box) release(); };
    box.addEventListener("animationend", over);
    box.addEventListener("animationcancel", over);
    return () => {
      window.clearTimeout(longest);
      box.removeEventListener("animationend", over);
      box.removeEventListener("animationcancel", over);
      release();
    };
  }, [list, shown]);
}
