import { beginMovement } from "@/ui/workbench/routing/panelDragSignals";

/** Says that something moves until this one is over, whichever way it ends: what is heavy waits so long. */
export function moving<Move extends Animation>(move: Move): Move {
  const over = beginMovement();
  if (move.finished) move.finished.then(over, over);
  else over();
  return move;
}

/** Nothing moves, but the first picture should not wait for what is heavy either: that comes right after it. */
export function firstPicture(): void {
  const over = beginMovement();
  // After the second one begins the first has been seen. A window nobody sees draws none.
  const late = setTimeout(done, 100);
  const next = requestAnimationFrame(() => requestAnimationFrame(done));
  function done() {
    clearTimeout(late);
    cancelAnimationFrame(next);
    over();
  }
}
