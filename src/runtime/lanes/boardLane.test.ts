// @vitest-environment jsdom
/**
 * B3: the Action Board's change feed reaches the window through the
 * bus lane lens.action-board/items and feeds the EXISTING board refresh events
 * (no second store or listener): board.changed -> LENS_ACTION_ITEMS_REFRESH_EVENT,
 * thread.changed -> LENS_COMMENT_THREADS_REFRESH_EVENT, with the same payload
 * the old agui notices carried. A gap (missed events) refreshes both.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

const subscribeLane = vi.fn();
vi.mock("./laneChannel", () => ({ subscribeLane: (...args: unknown[]) => subscribeLane(...args) }));

import { LENS_ACTION_ITEMS_REFRESH_EVENT, LENS_COMMENT_THREADS_REFRESH_EVENT } from "@/lib/protocol";
import { BOARD_LANE, subscribeBoardLane } from "./boardLane";

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("board lane -> existing board refresh events", () => {
  afterEach(() => subscribeLane.mockReset());

  it("maps lane events and gaps onto the existing window events, as Lens core, and closes", async () => {
    let onEvent: (event: { type: string; payload: unknown; seq: number }) => void = () => {};
    let onGap: (reason: string) => void = () => {};
    const close = vi.fn();
    subscribeLane.mockImplementation(async (lane: string, handler: typeof onEvent, options: { pluginId: string; onGap: typeof onGap }) => {
      expect(lane).toBe(BOARD_LANE);
      expect(options.pluginId).toBe("lens.core");
      onEvent = handler;
      onGap = options.onGap;
      return { channelId: "c1", ack: { ok: true }, close };
    });
    const seen: Array<[string, unknown]> = [];
    const record = (name: string) => (event: Event) => seen.push([name, (event as CustomEvent).detail]);
    const onItems = record(LENS_ACTION_ITEMS_REFRESH_EVENT);
    const onThreads = record(LENS_COMMENT_THREADS_REFRESH_EVENT);
    window.addEventListener(LENS_ACTION_ITEMS_REFRESH_EVENT, onItems);
    window.addEventListener(LENS_COMMENT_THREADS_REFRESH_EVENT, onThreads);
    try {
      const stop = subscribeBoardLane();
      await flush();
      onEvent({ type: "board.changed", seq: 1, payload: { id: "a1", created: true } });
      onEvent({ type: "thread.changed", seq: 2, payload: { threadId: "t1", subjectKind: "task", subjectKey: "a1", change: "opened" } });
      onEvent({ type: "item.planning_moved", seq: 3, payload: { itemId: "a1", item: { id: "a1", status: "backlog" } } });
      onGap("evicted");
      expect(seen).toEqual([
        [LENS_ACTION_ITEMS_REFRESH_EVENT, { id: "a1", created: true }],
        [LENS_COMMENT_THREADS_REFRESH_EVENT, { threadId: "t1", subjectKind: "task", subjectKey: "a1", change: "opened" }],
        [LENS_ACTION_ITEMS_REFRESH_EVENT, { itemId: "a1", item: { id: "a1", status: "backlog" } }],
        [LENS_ACTION_ITEMS_REFRESH_EVENT, { resync: true, reason: "evicted" }],
        [LENS_COMMENT_THREADS_REFRESH_EVENT, { resync: true, reason: "evicted" }],
      ]);
      stop();
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener(LENS_ACTION_ITEMS_REFRESH_EVENT, onItems);
      window.removeEventListener(LENS_COMMENT_THREADS_REFRESH_EVENT, onThreads);
    }
  });

  it("a host without the lane door (tests, previews) is a no-op", async () => {
    subscribeLane.mockRejectedValue(new Error("no backend"));
    const stop = subscribeBoardLane();
    await flush();
    expect(() => stop()).not.toThrow();
  });
});
