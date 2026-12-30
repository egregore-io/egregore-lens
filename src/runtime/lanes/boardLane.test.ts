// @vitest-environment jsdom
/**
 * B3: the Action Board's change feed reaches the window through the
 * bus lane lens.action-board/items and feeds the EXISTING board refresh events
 * (no second store or listener): board.changed -> LENS_ACTION_ITEMS_REFRESH_EVENT,
 * thread.changed -> LENS_COMMENT_THREADS_REFRESH_EVENT, with the same payload
 * the old agui notices carried. A gap (missed events) refreshes both.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const subscribeLane = vi.fn();
vi.mock("./laneChannel", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./laneChannel")>();
  return {
    ...actual,
    subscribeLane: (...args: unknown[]) => subscribeLane(...args),
  };
});

import { LENS_ACTION_ITEMS_REFRESH_EVENT, LENS_COMMENT_THREADS_REFRESH_EVENT } from "@/lib/protocol";
import { BOARD_LANE, subscribeBoardLane } from "./boardLane";
import { missedEvents } from "./laneChannel";

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("board lane -> existing board refresh events", () => {
  afterEach(() => subscribeLane.mockReset());

  it("maps lane events and gaps onto the existing window events, as Lens core, and closes", async () => {
    let onEvent: (event: { type: string; payload: unknown; seq: number }) => void = () => {};
    let onGap: (reason: string) => void = () => {};
    const close = vi.fn();
    subscribeLane.mockImplementation(async (lane: string, handler: typeof onEvent, options: { pluginId: string; onGap: typeof onGap; signal: AbortSignal }) => {
      expect(lane).toBe(BOARD_LANE);
      expect(options.pluginId).toBe("lens.core");
      onEvent = handler;
      onGap = options.onGap;
      options.signal.addEventListener("abort", close);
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
      onEvent({ type: "item.note", seq: 4, payload: { itemId: "a1" } });
      onGap("evicted");
      expect(seen).toEqual([
        [LENS_ACTION_ITEMS_REFRESH_EVENT, { id: "a1", created: true }],
        [LENS_COMMENT_THREADS_REFRESH_EVENT, { threadId: "t1", subjectKind: "task", subjectKey: "a1", change: "opened" }],
        [LENS_ACTION_ITEMS_REFRESH_EVENT, { itemId: "a1", item: { id: "a1", status: "backlog" } }],
        [LENS_ACTION_ITEMS_REFRESH_EVENT, { itemId: "a1" }],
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

  it("maps delayed_subscribe gap to catchUp without blanket resync", async () => {
    let onGap: (reason: string) => void = () => {};
    subscribeLane.mockImplementation(async (_lane: string, _handler: unknown, options: { onGap: typeof onGap }) => {
      onGap = options.onGap;
      return { channelId: "c2", ack: { ok: true }, close: vi.fn() };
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
      onGap("delayed_subscribe");
      expect(seen).toEqual([
        [LENS_ACTION_ITEMS_REFRESH_EVENT, { catchUp: true, reason: "delayed_subscribe" }],
        [LENS_COMMENT_THREADS_REFRESH_EVENT, { catchUp: true, reason: "delayed_subscribe" }],
      ]);
      stop();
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

  it("missedEvents matches both resync and catchUp and no listener checks .resync alone except actionBoardStore", () => {
    expect(missedEvents({ resync: true })).toBe(true);
    expect(missedEvents({ catchUp: true, reason: "delayed_subscribe" })).toBe(true);
    expect(missedEvents({ id: "a1" })).toBe(false);
    expect(missedEvents(null)).toBe(false);
    expect(missedEvents(undefined)).toBe(false);

    const srcRoot = join(process.cwd(), "src");
    const offenders: string[] = [];
    const allowed = new Set([
      "runtime/lanes/laneChannel.ts",
      "ui/extensions/action-board/actionBoardStore.ts",
    ]);
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
          continue;
        }
        if (!/\.(ts|tsx)$/.test(entry.name) || /\.test\.(ts|tsx)$/.test(entry.name)) {
          continue;
        }
        const rel = relative(srcRoot, full).replace(/\\/g, "/");
        if (allowed.has(rel)) continue;
        const content = readFileSync(full, "utf8");
        if (/\.\s*resync\b/.test(content)) {
          offenders.push(rel);
        }
      }
    };
    walk(srcRoot);
    expect(offenders).toEqual([]);
  });
});
