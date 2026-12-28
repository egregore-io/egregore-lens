import { beginMovement } from "@/ui/workbench/routing/panelDragSignals";

/** Says that something moves until this one is over, whichever way it ends: what is heavy waits so long. */
export function moving<Move extends Animation>(move: Move): Move {
  const over = beginMovement();
  if (move.finished) move.finished.then(over, over);
  else over();
  return move;
}
