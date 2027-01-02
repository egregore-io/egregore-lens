import type { TicketReader } from "@/ui/extensions/host";
import { readActionBoardItems, readTicketUpdatesAhead, subscribeActionBoardItems } from "./actionBoardStore";
import { readTicketHistoryAhead } from "./ticketHistory";

/**
 * One ticket after another, each only when Lens has nothing else to do. Only its data: nothing is drawn.
 * A ticket the board has not loaded yet is read once it has.
 */
export const readTicketsAhead: TicketReader = (refs, { actionItems }) => {
  if (!actionItems) return () => {};
  const left = new Set(refs);
  let over = false;
  let reading = false;
  let idle = 0;
  const next = () => {
    if (over || reading) return;
    cancelIdleCallback(idle);
    idle = requestIdleCallback(() => void read());
  };
  const read = async () => {
    const ids = new Map(readActionBoardItems().map((item) => [item.ref, item.id]));
    const ref = [...left].find((named) => ids.has(named));
    if (!ref) return;
    const id = ids.get(ref)!;
    left.delete(ref);
    reading = true;
    await Promise.allSettled([
      readTicketHistoryAhead(actionItems, id),
      actionItems.listUpdates ? readTicketUpdatesAhead(actionItems.listUpdates, id) : undefined,
    ]);
    reading = false;
    if (left.size) next();
    else stop();
  };
  const unsubscribe = subscribeActionBoardItems(next);
  const stop = () => {
    over = true;
    cancelIdleCallback(idle);
    unsubscribe();
  };
  next();
  return stop;
};
