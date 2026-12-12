/**
 * T-1170 B3: the Action Board's change feed, `lens.action-board/items`, into
 * the window. It feeds the EXISTING board refresh events (C38): one shared
 * listener per store still does one coalesced re-read, so nothing else in the
 * window changes. The old agui `action_items_changed` / `comment_threads_changed`
 * notices for the board are gone; this lane replaces them.
 *
 * A gap (the bus no longer holds what this window missed) refreshes both: the
 * board's tables are the truth and the stores re-read them.
 */
import { LENS_ACTION_ITEMS_REFRESH_EVENT, LENS_COMMENT_THREADS_REFRESH_EVENT } from "@/lib/protocol";
import { subscribeLane } from "./laneChannel";

export const BOARD_LANE = "lens.action-board/items";

/** The one slow safety poll, only for writers outside the app that write the
 * board's SQLite directly (lens_links.py, lens_update.py, lens_thread.py) and
 * so publish nothing. In-app writes arrive on the lane. Retire it with T-1133,
 * when every write goes through the host. */
export const OUT_OF_PROCESS_SAFETY_POLL_MS = 30_000;

const REFRESH_BY_TYPE: Record<string, string> = {
  "board.changed": LENS_ACTION_ITEMS_REFRESH_EVENT,
  "thread.changed": LENS_COMMENT_THREADS_REFRESH_EVENT,
  "item.created": LENS_ACTION_ITEMS_REFRESH_EVENT,
  "item.updated": LENS_ACTION_ITEMS_REFRESH_EVENT,
  "item.assigned": LENS_ACTION_ITEMS_REFRESH_EVENT,
  "item.reassigned": LENS_ACTION_ITEMS_REFRESH_EVENT,
  "item.status_changed": LENS_ACTION_ITEMS_REFRESH_EVENT,
  "item.priority_changed": LENS_ACTION_ITEMS_REFRESH_EVENT,
  "item.commented": LENS_ACTION_ITEMS_REFRESH_EVENT,
  "item.deleted": LENS_ACTION_ITEMS_REFRESH_EVENT,
  "link.added": LENS_ACTION_ITEMS_REFRESH_EVENT,
  "link.removed": LENS_ACTION_ITEMS_REFRESH_EVENT,
  "review.started": LENS_ACTION_ITEMS_REFRESH_EVENT,
  "review.verdict": LENS_ACTION_ITEMS_REFRESH_EVENT,
  "decision.answered": LENS_ACTION_ITEMS_REFRESH_EVENT,
  "decision.reopened": LENS_ACTION_ITEMS_REFRESH_EVENT,
  "decision.withdrawn": LENS_ACTION_ITEMS_REFRESH_EVENT,
};

function dispatch(name: string, detail: unknown): void {
  window.dispatchEvent(new CustomEvent(name, { detail }));
}

/** Subscribe as Lens core (kernel views may read any lane). Returns a stop. */
export function subscribeBoardLane(): () => void {
  let stopped = false;
  let subscription: { close(): void } | undefined;
  void subscribeLane(
    BOARD_LANE,
    (event) => {
      const name = REFRESH_BY_TYPE[event.type];
      if (name) dispatch(name, event.payload);
    },
    {
      pluginId: "lens.core",
      onGap: (reason) => {
        dispatch(LENS_ACTION_ITEMS_REFRESH_EVENT, { resync: true, reason });
        dispatch(LENS_COMMENT_THREADS_REFRESH_EVENT, { resync: true, reason });
      },
    },
  )
    .then((opened) => {
      if (stopped) opened.close();
      else subscription = opened;
    })
    .catch(() => {
      /* a host without the bus (tests, previews): the stores' own reads still work */
    });
  return () => {
    stopped = true;
    subscription?.close();
    subscription = undefined;
  };
}
