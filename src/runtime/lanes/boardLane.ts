/**
 * B3: the Action Board's change feed, `lens.action-board/items`, into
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
import { reportRendererFailure } from "@/lib/rendererLog";

export const BOARD_LANE = "lens.action-board/items";

const REFRESH_BY_TYPE: Record<string, string> = {
  "board.changed": LENS_ACTION_ITEMS_REFRESH_EVENT,
  "thread.changed": LENS_COMMENT_THREADS_REFRESH_EVENT,
  "item.created": LENS_ACTION_ITEMS_REFRESH_EVENT,
  "item.updated": LENS_ACTION_ITEMS_REFRESH_EVENT,
  "item.assigned": LENS_ACTION_ITEMS_REFRESH_EVENT,
  "item.reassigned": LENS_ACTION_ITEMS_REFRESH_EVENT,
  "item.status_changed": LENS_ACTION_ITEMS_REFRESH_EVENT,
  "item.planning_moved": LENS_ACTION_ITEMS_REFRESH_EVENT,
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
  "close_policy.updated": LENS_ACTION_ITEMS_REFRESH_EVENT,
  "ticket.switch_requested": LENS_ACTION_ITEMS_REFRESH_EVENT,
  "inbox.changed": LENS_ACTION_ITEMS_REFRESH_EVENT,
};

const boardLaneEventMeta = new WeakMap<Event, { eventType: string; laneSeq: number }>();

export function getBoardLaneEventMeta(
  event?: Event,
): { eventType: string; laneSeq: number } | undefined {
  return event ? boardLaneEventMeta.get(event) : undefined;
}

function dispatch(
  name: string,
  detail: unknown,
  meta?: { eventType: string; laneSeq: number },
): void {
  const customEvent = new CustomEvent(name, { detail });
  if (meta) boardLaneEventMeta.set(customEvent, meta);
  window.dispatchEvent(customEvent);
}

/** Subscribe as Lens core (kernel views may read any lane). Returns a stop. */
export function subscribeBoardLane(): () => void {
  let stopped = false;
  let subscription: { close(): void } | undefined;
  void subscribeLane(
    BOARD_LANE,
    (event) => {
      const name = REFRESH_BY_TYPE[event.type];
      if (!name) return;
      dispatch(name, event.payload, { eventType: event.type, laneSeq: event.seq });
    },
    {
      pluginId: "lens.core",
      onGap: (reason) => {
        if (reason === "delayed_subscribe") {
          // Cold-start delayed subscription catch-up: allow delta-capable stores
          // to catch up from their last known head instead of forcing a full list reload.
          dispatch(LENS_ACTION_ITEMS_REFRESH_EVENT, { catchUp: true, reason });
          dispatch(LENS_COMMENT_THREADS_REFRESH_EVENT, { catchUp: true, reason });
          return;
        }
        dispatch(LENS_ACTION_ITEMS_REFRESH_EVENT, { resync: true, reason });
        dispatch(LENS_COMMENT_THREADS_REFRESH_EVENT, { resync: true, reason });
      },
    },
  )
    .then((opened) => {
      if (stopped) opened.close();
      else subscription = opened;
    })
    .catch((error: unknown) => {
      /* a host without the bus (tests, previews): the stores' own reads still work */
      reportRendererFailure(
        "runtime.lane.subscribe_failed",
        "lens.runtime.lanes",
        `board lane subscription failed (${BOARD_LANE})`,
        { level: "error", error, details: { lane: BOARD_LANE } },
      );
    });
  return () => {
    stopped = true;
    subscription?.close();
    subscription = undefined;
  };
}
