import { beginMovement } from "@/ui/workbench/routing/panelDragSignals";

/** Says that something moves until this one is over, whichever way it ends: what is heavy waits so long. */
export function moving<Move extends Animation>(move: Move): Move {
  const over = beginMovement();
  if (move.finished) move.finished.then(over, over);
  else over();
  return move;
}

/** Where no picture is painted at all, nothing waits longer than this. */
const LATEST_MS = 250;

/** Runs once the next picture has been painted, or at once where nobody sees one. Gives back a way to call it off. */
export function afterFirstPicture(run: () => void): () => void {
  let next = 0;
  let late: ReturnType<typeof setTimeout> | undefined;
  const hidden = () => { if (document.hidden) done(); };
  const stop = () => {
    clearTimeout(late);
    cancelAnimationFrame(next);
    document.removeEventListener("visibilitychange", hidden);
  };
  function done() {
    stop();
    run();
  }
  if (document.hidden) {
    run();
    return stop;
  }
  document.addEventListener("visibilitychange", hidden);
  late = setTimeout(done, LATEST_MS);
  // After the second one begins the first has been seen.
  next = requestAnimationFrame(() => { next = requestAnimationFrame(done); });
  return stop;
}

/** Nothing moves, but the first picture should not wait for what is heavy either: that comes right after it.
 * Gives back a way to end the wait at once. */
export function firstPicture(): () => void {
  const over = beginMovement();
  const stop = afterFirstPicture(over);
  return () => {
    stop();
    over();
  };
}
