import { createRequire } from "node:module";
import { beforeEach, describe, expect, it, vi } from "vitest";

const listen = vi.fn();
const send = vi.fn();

vi.mock("../transports/nativeEvents", () => ({
  nativeListen: (...args: unknown[]) => listen(...args),
}));
vi.mock("../transports/nativeBackend", () => ({
  invokeBackend: (...args: unknown[]) => send(...args),
}));

import { BackendTimeoutError } from "@/lib/backendTimeout";
import { decodeLaneFrame, subscribeLane } from "./laneChannel";

const encoded = (value: unknown) => `data: ${JSON.stringify({ type: "CUSTOM", name: "lane", value })}\n\n`;
const envelope = (seq: number) => ({
  id: `ev_${seq}`, lane: "lens.board/items", type: "item.changed", seq,
  origin: { device: "dev_x", seq, plugin: "lens.board", actor: { kind: "plugin", id: "lens.board" } },
  hlc: "1", at: "t", payload: { n: seq },
});

describe("lane channel", () => {
  beforeEach(() => {
    listen.mockReset();
    send.mockReset();
  });

  it("decodes AG-UI lane frames and ignores anything else", () => {
    expect(decodeLaneFrame(encoded({ t: "gap", reason: "evicted" }))).toEqual({ t: "gap", reason: "evicted" });
    expect(decodeLaneFrame(encoded({ t: "event", event: envelope(1) }))?.t).toBe("event");
    expect(decodeLaneFrame("data: {\"type\":\"CUSTOM\",\"name\":\"other\"}")).toBeNull();
    expect(decodeLaneFrame("garbage")).toBeNull();
  });

  it("listens before subscribing, drops repeated seqs, reports gaps, and unsubscribes on close", async () => {
    let native: ((event: { payload: unknown }) => void) | undefined;
    const unlisten = vi.fn();
    listen.mockImplementation(async (_channel: string, handler: typeof native) => {
      native = handler;
      return unlisten;
    });
    send.mockResolvedValue({ ok: true, kind: "event", headSeq: 0, resync: false });
    const events: number[] = [];
    const gaps: string[] = [];

    const sub = await subscribeLane("lens.board/items", (e) => events.push(e.seq), {
      pluginId: "lens.viewer",
      onGap: (r) => gaps.push(r),
      createChannelId: () => "c1",
    });

    expect(listen).toHaveBeenCalledWith("lanes:c1", expect.any(Function));
    expect(send).toHaveBeenCalledWith("lanes.subscribe", {
      channel_id: "c1", lane: "lens.board/items", plugin_id: "lens.viewer", after_seq: null, epoch: null,
    });
    native?.({ payload: encoded({ t: "event", event: envelope(1) }) });
    native?.({ payload: encoded({ t: "event", event: envelope(1) }) });
    native?.({ payload: encoded({ t: "event", event: envelope(2) }) });
    native?.({ payload: encoded({ t: "gap", reason: "evicted" }) });
    expect(events).toEqual([1, 2]);
    expect(gaps).toEqual(["evicted"]);
    native?.({ payload: encoded({ t: "gap", reason: "reset" }) });
    native?.({ payload: encoded({ t: "event", event: envelope(1) }) });
    expect(events).toEqual([1, 2, 1]);

    sub.close();
    expect(unlisten).toHaveBeenCalledTimes(1);
    await Promise.resolve();
    expect(send).toHaveBeenCalledWith("lanes.unsubscribe", { channel_id: "c1" });
  });

  it("closes the listener when the bus refuses the subscription", async () => {
    const unlisten = vi.fn();
    listen.mockResolvedValue(unlisten);
    send.mockResolvedValueOnce({ ok: false, refused: "undeclared_use", detail: "x" });
    const sub = await subscribeLane("lens.board/items", () => undefined, { pluginId: "lens.stranger", createChannelId: () => "c2" });
    expect(sub.ack.refused).toBe("undeclared_use");
    expect(unlisten).toHaveBeenCalledTimes(1);
  });

  it("releases the backend channel when aborted while subscribing", async () => {
    const unlisten = vi.fn();
    listen.mockResolvedValue(unlisten);
    const controller = new AbortController();
    send.mockImplementationOnce(async () => {
      controller.abort();
      return { ok: true, kind: "event", headSeq: 0, resync: false };
    });
    send.mockResolvedValue({ ok: true });
    await subscribeLane("lens.board/items", () => undefined, {
      pluginId: "lens.viewer", signal: controller.signal, createChannelId: () => "c3",
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(unlisten).toHaveBeenCalledTimes(1);
    const unsubscribes = send.mock.calls.filter(([name]) => name === "lanes.unsubscribe");
    expect(unsubscribes.length).toBeGreaterThanOrEqual(2); // once on abort, once after the late subscribe
    expect(send.mock.calls.at(-1)).toEqual(["lanes.unsubscribe", { channel_id: "c3" }]);
  });

  it("releases every open channel when the page goes away (a reload never leaves stale subscribers)", async () => {
    const page = new EventTarget();
    vi.stubGlobal("window", page);
    try {
      listen.mockResolvedValue(vi.fn());
      send.mockResolvedValue({ ok: true, kind: "event", headSeq: 0, resync: false });
      await subscribeLane("lens.board/items", () => undefined, { pluginId: "lens.viewer", createChannelId: () => "c4" });
      await subscribeLane("lens.board/items", () => undefined, { pluginId: "lens.viewer", createChannelId: () => "c5" });
      const closed = await subscribeLane("lens.board/items", () => undefined, { pluginId: "lens.viewer", createChannelId: () => "c6" });
      closed.close();
      await Promise.resolve();
      await Promise.resolve();
      send.mockClear();
      page.dispatchEvent(Object.assign(new Event("pagehide"), { persisted: true }));
      expect(send).not.toHaveBeenCalled();
      page.dispatchEvent(new Event("pagehide"));
      const released = send.mock.calls.filter(([name]) => name === "lanes.unsubscribe").map(([, args]) => args);
      expect(released).toEqual([{ channel_id: "c4" }, { channel_id: "c5" }]);   // sent at once, not deferred
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("resubscribes active lanes after lens:bridge-restarted, retries undeclared_lane, resets seq, and skips closed channels", async () => {
    let triggerRestart: ((info: { epoch?: number; signal?: string | null }) => void) | undefined;
    const onBridgeRestarted = vi.fn((cb: (info: { epoch?: number; signal?: string | null }) => void) => {
      triggerRestart = cb;
      return () => { triggerRestart = undefined; };
    });
    const page = Object.assign(new EventTarget(), {
      lensElectron: { onBridgeRestarted },
    });
    vi.stubGlobal("window", page);
    vi.useFakeTimers();
    try {
      let nativeOpen: ((event: { payload: unknown }) => void) | undefined;
      listen.mockImplementation(async (channel: string, handler: typeof nativeOpen) => {
        if (channel === "lanes:c-live") nativeOpen = handler;
        return vi.fn();
      });
      send.mockResolvedValue({ ok: true, kind: "event", headSeq: 0, resync: false });

      const events: number[] = [];
      const gaps: string[] = [];
      const openSub = await subscribeLane("lens.nexus/agents", (e) => events.push(e.seq), {
        pluginId: "lens.nexus",
        onGap: (r) => gaps.push(r),
        createChannelId: () => "c-live",
      });
      const closedSub = await subscribeLane("lens.board/items", () => undefined, {
        pluginId: "lens.board",
        createChannelId: () => "c-closed",
      });
      nativeOpen?.({ payload: encoded({ t: "event", event: envelope(5) }) });
      expect(events).toEqual([5]);

      closedSub.close();
      await Promise.resolve();
      send.mockClear();

      // First resubscribe hits transient undeclared_lane while replacement bridge finishes plugin warmup;
      // second attempt succeeds.
      send
        .mockResolvedValueOnce({ ok: false, refused: "undeclared_lane", detail: "warming up" })
        .mockResolvedValueOnce({ ok: true, kind: "event", headSeq: 0, resync: true });

      triggerRestart?.({ epoch: 1, signal: "SIGBUS" });
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(250);

      const resubCalls = send.mock.calls.filter(([name]) => name === "lanes.subscribe");
      expect(resubCalls).toHaveLength(2);
      expect(resubCalls[0]?.[1]).toEqual({
        channel_id: "c-live",
        lane: "lens.nexus/agents",
        plugin_id: "lens.nexus",
        after_seq: null,
        epoch: null,
      });
      // Closed channel must NOT be resubscribed.
      expect(resubCalls.some(([, args]) => (args as { channel_id?: string })?.channel_id === "c-closed")).toBe(false);
      // Reset gap notifies view to resync and allows seq=1 from the fresh bridge without non-monotonic drop.
      expect(gaps).toEqual(["reset"]);
      nativeOpen?.({ payload: encoded({ t: "event", event: envelope(1) }) });
      expect(events).toEqual([5, 1]);

      openSub.close();
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("retries initial undeclared_lane with bounded pauses until declared and notifies delayed_subscribe once", async () => {
    vi.useFakeTimers();
    try {
      let native: ((event: { payload: unknown }) => void) | undefined;
      const unlisten = vi.fn();
      listen.mockImplementation(async (_channel: string, handler: typeof native) => {
        native = handler;
        return unlisten;
      });
      send
        .mockResolvedValueOnce({ ok: false, refused: "undeclared_lane", detail: "warming" })
        .mockResolvedValueOnce({ ok: false, refused: "undeclared_lane", detail: "still warming" })
        .mockResolvedValueOnce({ ok: true, kind: "event", headSeq: 4, resync: false });

      const events: number[] = [];
      const gaps: string[] = [];
      const subPromise = subscribeLane("lens.board/items", (e) => events.push(e.seq), {
        pluginId: "lens.core",
        onGap: (r) => gaps.push(r),
        createChannelId: () => "c-cold-retry",
      });

      await vi.advanceTimersByTimeAsync(150);
      await vi.advanceTimersByTimeAsync(350);
      const sub = await subPromise;

      const subCalls = send.mock.calls.filter(([name]) => name === "lanes.subscribe");
      expect(subCalls).toHaveLength(3);
      expect(sub.ack.ok).toBe(true);
      expect(unlisten).not.toHaveBeenCalled();
      expect(gaps).toEqual(["delayed_subscribe"]);

      native?.({ payload: encoded({ t: "event", event: envelope(5) }) });
      expect(events).toEqual([5]);

      sub.close();
      expect(unlisten).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops initial undeclared_lane retries cleanly when aborted before the lane appears", async () => {
    vi.useFakeTimers();
    try {
      const unlisten = vi.fn();
      listen.mockResolvedValue(unlisten);
      send.mockResolvedValue({ ok: false, refused: "undeclared_lane", detail: "warming" });

      const controller = new AbortController();
      const gaps: string[] = [];
      const subPromise = subscribeLane("lens.board/items", () => undefined, {
        pluginId: "lens.core",
        signal: controller.signal,
        onGap: (r) => gaps.push(r),
        createChannelId: () => "c-cold-abort",
      });

      await vi.advanceTimersByTimeAsync(50);
      controller.abort();
      await vi.advanceTimersByTimeAsync(5_000);
      const sub = await subPromise;

      const subCalls = send.mock.calls.filter(([name]) => name === "lanes.subscribe");
      expect(subCalls).toHaveLength(1);
      expect(sub.ack.ok).toBe(false);
      expect(gaps).toEqual([]);
      expect(unlisten).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("asks again as soon as the backend answers, after the first request ran into its timeout", async () => {
    // The registry of the main process itself: its deadline, its error and its word that answers come again.
    const { PendingInvokeRegistry } = createRequire(import.meta.url)("../../../electron/pendingInvokes.cjs");
    const heard = new Set<() => void>();
    const registry = new PendingInvokeRegistry({ timeoutMs: 35_000, onAnswersAgain: () => [...heard].forEach(tell => tell()) });
    vi.stubGlobal("window", Object.assign(new EventTarget(), { lensElectron: { onBridgeAnswers: (tell: () => void) => { heard.add(tell); return () => heard.delete(tell); } } }));
    vi.useFakeTimers();
    try {
      let native: ((event: { payload: unknown }) => void) | undefined;
      const unlisten = vi.fn();
      listen.mockImplementation(async (_channel: string, handler: typeof native) => { native = handler; return unlisten; });
      const asked: number[] = [];
      send.mockImplementation((command: string) => new Promise((resolve, reject) => {
        if (command !== "lanes.subscribe") return resolve(undefined);
        asked.push(asked.length + 1);
        registry.register(asked.length, command, resolve, reject);
      }));

      const events: number[] = [], gaps: string[] = [];
      const opening = subscribeLane("lens.action-board/items", (e) => events.push(e.seq), { pluginId: "lens.core", onGap: (reason) => gaps.push(reason) });
      await vi.advanceTimersByTimeAsync(35_000);
      expect(asked).toEqual([1]);
      // Not by the clock: nothing is asked until the backend says something, here its late first answer.
      await vi.advanceTimersByTimeAsync(4000);
      expect(asked).toEqual([1]);
      registry.resolve(1, { ok: true, kind: "event", headSeq: 3 });
      await vi.advanceTimersByTimeAsync(0);
      expect(asked).toEqual([1, 2]);
      registry.resolve(2, { ok: true, kind: "event", headSeq: 4 });

      const sub = await opening;
      expect(sub.ack).toMatchObject({ ok: true, headSeq: 4 });
      expect(unlisten).not.toHaveBeenCalled();
      expect(gaps).toEqual(["delayed_subscribe"]);
      expect(heard.size).toBe(0);
      native?.({ payload: encoded({ t: "event", event: envelope(5) }) });
      expect(events).toEqual([5]);
      sub.close();
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("asks again after growing pauses where nobody reports the backend, also when it ended", async () => {
    vi.useFakeTimers();
    try {
      listen.mockResolvedValue(vi.fn());
      const late = () => new BackendTimeoutError("lanes.subscribe", 35_000);
      for (let time = 0; time < 4; time += 1) send.mockRejectedValueOnce(late());
      send.mockRejectedValueOnce(new Error("Python bridge exited (1)")).mockResolvedValueOnce({ ok: true, kind: "event", headSeq: 9 });
      const gaps: string[] = [];
      const opening = subscribeLane("lens.board/items", () => undefined, { pluginId: "lens.core", onGap: (reason) => gaps.push(reason) });
      const asked = () => send.mock.calls.filter(([name]) => name === "lanes.subscribe").length;
      const seen: number[] = [];
      for (const ms of [14_999, 1, 30_000, 60_000, 60_000, 60_000]) { await vi.advanceTimersByTimeAsync(ms); seen.push(asked()); }
      expect(seen).toEqual([1, 2, 3, 4, 5, 6]);
      expect((await opening).ack.ok).toBe(true);
      expect(gaps).toEqual(["delayed_subscribe"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops trying when the view goes away, and never repeats a final error", async () => {
    vi.useFakeTimers();
    try {
      const unlisten = vi.fn();
      listen.mockResolvedValue(unlisten);
      const subscribes = () => send.mock.calls.filter(([name]) => name === "lanes.subscribe").length;
      send.mockRejectedValue(new BackendTimeoutError("lanes.subscribe", 35_000));
      const controller = new AbortController();
      const opening = subscribeLane("lens.board/items", () => undefined, { pluginId: "lens.core", signal: controller.signal });
      await vi.advanceTimersByTimeAsync(500);
      controller.abort();
      await vi.advanceTimersByTimeAsync(120_000);
      expect((await opening).ack.ok).toBe(false);
      expect(subscribes()).toBe(1);
      expect(unlisten).toHaveBeenCalledTimes(1);

      send.mockReset();
      send.mockRejectedValue(new Error("The app backend is unavailable right now."));
      await expect(subscribeLane("lens.board/items", () => undefined, { pluginId: "lens.core" })).rejects.toThrow("unavailable");
      expect(subscribes()).toBe(1);
      expect(unlisten).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  describe("with events of more than one computer", () => {
    const from = (device: string, seq: number) => encoded({ t: "event", event: { ...envelope(seq), id: `${device}-${seq}`, origin: { ...envelope(seq).origin, device } } });
    const opened = async (ack: object) => {
      let native: ((event: { payload: unknown }) => void) | undefined;
      listen.mockImplementation(async (_channel: string, handler: typeof native) => { native = handler; return vi.fn(); });
      send.mockResolvedValue(ack);
      const seen: string[] = [];
      const sub = await subscribeLane("lens.board/items", (event) => seen.push(event.id), { pluginId: "lens.core" });
      return { seen, sub, hears: (payload: unknown) => native?.({ payload }) };
    };

    it("counts each one by itself, in either order, and drops what comes again", async () => {
      const { seen, sub, hears } = await opened({ ok: true, kind: "event", headSeq: 99, resync: false });
      for (const [device, seq] of [["here", 100], ["there", 1], ["here", 100], ["there", 100], ["here", 101], ["there", 100], ["there", 101], ["here", 7]] as const) hears(from(device, seq));
      expect(seen).toEqual(["here-100", "there-1", "there-100", "here-101", "there-101"]);
      sub.close();
    });

    it("begins again for all of them after a reset", async () => {
      const { seen, sub, hears } = await opened({ ok: true, kind: "event", headSeq: 0, resync: false });
      hears(from("here", 50));
      hears(from("there", 60));
      hears(encoded({ t: "gap", reason: "evicted" }));
      hears(from("there", 60));
      hears(encoded({ t: "gap", reason: "reset" }));
      hears(from("there", 1));
      hears(from("here", 1));
      expect(seen).toEqual(["here-50", "there-60", "there-1", "here-1"]);
      sub.close();
    });

    it("keeps one count for a lane that only says how things are now", async () => {
      const { seen, sub, hears } = await opened({ ok: true, kind: "now", headSeq: 10, snapshot: [] });
      hears(from("there", 10));
      hears(from("there", 11));
      hears(from("here", 11));
      hears(from("here", 12));
      expect(seen).toEqual(["there-11", "here-12"]);
      sub.close();
    });
  });
});
