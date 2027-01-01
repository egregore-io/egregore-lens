import type { TicketReader } from "@/ui/extensions/host";
import { readActionBoardItems, readTicketUpdatesAhead } from "./actionBoardStore";
import { readTicketHistoryAhead } from "./ticketHistory";

/** One ticket after another, each only when Lens has nothing else to do. Only its data: nothing is drawn. */
export const readTicketsAhead: TicketReader = (refs, { actionItems }) => {
  let over = false;
  let idle = 0;
  const quiet = () => new Promise<void>((done) => { idle = requestIdleCallback(() => done()); });
  void (async () => {
    if (!actionItems) return;
    const ids = new Map(readActionBoardItems().map((item) => [item.ref, item.id]));
    for (const ref of refs) {
      const id = ids.get(ref);
      if (!id) continue;
      await quiet();
      if (over) return;
      await Promise.allSettled([
        readTicketHistoryAhead(actionItems, id),
        actionItems.listUpdates ? readTicketUpdatesAhead(actionItems.listUpdates, id) : undefined,
      ]);
      if (over) return;
    }
  })();
  return () => {
    over = true;
    cancelIdleCallback(idle);
  };
};
