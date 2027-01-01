// The lane inbox's read state in the renderer (card): asked once per
// agent chat and source, opens shown at once and stored through the plugin
// backend (inbox_marks / inbox_seen, kept beside the rail marks), so what the
// viewer opened survives a restart. An unproved operator gets an inbox that
// works for this run and stores nothing.
import { describe, expect, it, vi } from "vitest";
import { INBOX_TIMES_TIMEOUT_MS, LaneInboxReads } from "./laneInboxReads";
import type { NexusSnapshot } from "./store";

const A = "http://localhost:19999";

function snapshot(patch: Partial<NonNullable<NexusSnapshot["status"]>> = {}, epoch = 1): NexusSnapshot {
  return {
    sourceEpoch: epoch,
    status: { connected: true, gatewayUrl: A, localOperatorName: "Principal One", localOperatorProject: "default", ...patch },
  } as unknown as NexusSnapshot;
}

function fakeStore(initial: NexusSnapshot) {
  let current = initial;
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => current,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    set(next: NexusSnapshot) {
      current = next;
      for (const listener of listeners) listener();
    },
  };
}

/** The backend's store: survives a "restart" (a new tracker). */
function fakeBackend(now = 1_500) {
  const views = new Map<string, number>();
  const anchors = new Map<string, string>();
  const items = new Map<string, Map<string, "read" | "dismissed">>();
  const calls: Array<[string, Record<string, unknown>]> = [];
  const invoke = vi.fn(async (command: string, args: Record<string, unknown> = {}) => {
    calls.push([command, args]);
    const key = `${args.agentId}/${args.sessionId}`;
    if (command === "inbox_marks") {
      if (!views.has(key)) views.set(key, now);
      const marks = items.get(key) ?? new Map();
      return {
        gatewayUrl: A, state: "known", since: views.get(key), anchor: anchors.get(key) ?? null,
        read: [...marks].filter(([, state]) => state === "read").map(([id]) => id),
        dismissed: [...marks].filter(([, state]) => state === "dismissed").map(([id]) => id),
      };
    }
    if (command === "inbox_times") {
      const items = args.items as Array<{ id: string }>;
      return { gatewayUrl: A, times: Object.fromEntries(items.filter((item) => item.id.startsWith("m_dated")).map((item) => [item.id, 7_777])) };
    }
    if (command === "inbox_seen" && args.state === "anchor") {
      if (!anchors.has(key)) anchors.set(key, (args.items as string[])[0]!);
      return { recorded: true };
    }
    if (command === "inbox_seen") {
      const marks = items.get(key) ?? new Map();
      for (const id of args.items as string[]) {
        if (marks.get(id) !== "dismissed") marks.set(id, args.state as "read" | "dismissed");
      }
      items.set(key, marks);
      return { recorded: true };
    }
    throw new Error(`unexpected ${command}`);
  });
  return { invoke: invoke as never, calls };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("lane inbox read state", () => {
  it("is unknown until asked, then holds the first sight and what was opened", async () => {
    const backend = fakeBackend();
    const reads = new LaneInboxReads({ invoke: backend.invoke, store: fakeStore(snapshot()) });
    expect(reads.get("a1", "s1")).toBeNull();
    reads.ensure("a1", "s1");
    reads.ensure("a1", "s1");
    await settle();
    expect(backend.calls.filter(([command]) => command === "inbox_marks")).toHaveLength(1);
    expect(reads.get("a1", "s1")).toMatchObject({ since: 1_500 });
  });

  it("an open shows at once and survives a restart", async () => {
    const backend = fakeBackend();
    const first = new LaneInboxReads({ invoke: backend.invoke, store: fakeStore(snapshot()) });
    first.ensure("a1", "s1");
    await settle();
    const listener = vi.fn();
    first.subscribe(listener);
    first.markRead("a1", "s1", ["m_1"]);
    expect(listener).toHaveBeenCalled();
    expect(first.get("a1", "s1")!.read.has("m_1")).toBe(true);
    first.dismiss("a1", "s1", "m_fail");
    await settle();
    const restarted = new LaneInboxReads({ invoke: backend.invoke, store: fakeStore(snapshot()) });
    restarted.ensure("a1", "s1");
    await settle();
    const after = restarted.get("a1", "s1")!;
    expect([...after.read].sort()).toEqual(["m_1"]);
    expect([...after.dismissed]).toEqual(["m_fail"]);
    expect(after.since).toBe(1_500);
  });

  it("the first sight's anchor is placed once, kept across a restart, never moved", async () => {
    const backend = fakeBackend();
    const first = new LaneInboxReads({ invoke: backend.invoke, store: fakeStore(snapshot()) });
    first.ensure("a1", "s1");
    await settle();
    expect(first.get("a1", "s1")!.anchor).toBeNull();
    first.placeAnchor("a1", "s1", "m_newest");
    first.placeAnchor("a1", "s1", "m_later");
    expect(first.get("a1", "s1")!.anchor).toBe("m_newest");
    await settle();
    const restarted = new LaneInboxReads({ invoke: backend.invoke, store: fakeStore(snapshot()) });
    restarted.ensure("a1", "s1");
    await settle();
    expect(restarted.get("a1", "s1")!.anchor).toBe("m_newest");
  });

  it("dates items once from the Gateway: a dated id is kept, an undated one is not asked again this run", async () => {
    const backend = fakeBackend();
    const reads = new LaneInboxReads({ invoke: backend.invoke, store: fakeStore(snapshot()) });
    const items = [{ id: "m_dated1", sender: "inspector", thread: null }, { id: "m_undated", sender: "ghost", thread: null }];
    reads.resolveTimes("coordinator", items);
    reads.resolveTimes("coordinator", items);
    await settle();
    expect(reads.timeOf("m_dated1")).toBe(7_777);
    expect(reads.timeOf("m_undated")).toBeNull();
    expect(reads.timeOf("m_never")).toBeUndefined();
    reads.resolveTimes("coordinator", [...items, { id: "m_dated2", sender: "inspector", thread: "Nexus" }]);
    await settle();
    const asked = backend.calls.filter(([command]) => command === "inbox_times").map(([, args]) => (args.items as Array<{ id: string }>).map((item) => item.id));
    // Newest first (the later item in the list is asked first).
    expect(asked).toEqual([["m_undated", "m_dated1"], ["m_dated2"]]);
    expect(backend.calls.find(([command]) => command === "inbox_times")![1]).toMatchObject({ owner: "coordinator", expectedGatewayUrl: A });
  });

  it("dates the newest items first, one batch in flight at a time (never a burst at lane start)", async () => {
    const releases: Array<() => void> = [];
    const asked: string[][] = [];
    const invoke = vi.fn((command: string, args: Record<string, unknown> = {}) => {
      if (command !== "inbox_times") return Promise.resolve({});
      const items = (args.items as Array<{ id: string }>).map((item) => item.id);
      asked.push(items);
      return new Promise((resolve) => releases.push(() => resolve({ gatewayUrl: A, times: {} })));
    });
    const reads = new LaneInboxReads({ invoke: invoke as never, store: fakeStore(snapshot()) });
    const items = Array.from({ length: 600 }, (_, index) => ({ id: `m_${index}`, sender: "inspector", thread: null }));
    reads.resolveTimes("coordinator", items);
    reads.resolveTimes("coordinator", items);
    expect(asked).toHaveLength(1);
    expect(asked[0]![0]).toBe("m_599");
    expect(asked[0]).toHaveLength(256);
    releases.shift()!();
    await settle();
    expect(asked).toHaveLength(2);
    expect(asked[1]![0]).toBe("m_343");
    releases.shift()!();
    await settle();
    releases.shift()!();
    await settle();
    expect(asked).toHaveLength(3);
    expect(asked.flat()).toHaveLength(600);
  });

  it("a failed dating request marks its items undatable and tells the lane, so nothing waits on it forever", async () => {
    const invoke = vi.fn(async (command: string) => {
      if (command === "inbox_times") throw new Error("IPC refused");
      return {};
    });
    const reads = new LaneInboxReads({ invoke: invoke as never, store: fakeStore(snapshot()) });
    const listener = vi.fn();
    reads.subscribe(listener);
    const before = reads.timesVersion;
    reads.resolveTimes("coordinator", [{ id: "m_1", sender: "inspector", thread: null }]);
    await settle();
    expect(reads.timeOf("m_1")).toBeNull();
    expect(reads.timesVersion).toBeGreaterThan(before);
    expect(listener).toHaveBeenCalled();
  });

  it("a dating request that never answers is given up after a bounded wait", async () => {
    vi.useFakeTimers();
    try {
      const invoke = vi.fn((command: string) => (command === "inbox_times" ? new Promise(() => {}) : Promise.resolve({})));
      const reads = new LaneInboxReads({ invoke: invoke as never, store: fakeStore(snapshot()) });
      reads.resolveTimes("coordinator", [{ id: "m_1", sender: "inspector", thread: null }]);
      await vi.advanceTimersByTimeAsync(INBOX_TIMES_TIMEOUT_MS + 10);
      expect(reads.timeOf("m_1")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("opens made before the stored state arrives are kept and stored", async () => {
    const backend = fakeBackend();
    const reads = new LaneInboxReads({ invoke: backend.invoke, store: fakeStore(snapshot()) });
    reads.ensure("a1", "s1");
    reads.markRead("a1", "s1", ["m_early"]);
    await settle();
    expect(reads.get("a1", "s1")!.read.has("m_early")).toBe(true);
    expect(backend.calls).toContainEqual(["inbox_seen", expect.objectContaining({ items: ["m_early"], state: "read" })]);
  });

  it("an item already read is not recorded again", async () => {
    const backend = fakeBackend();
    const reads = new LaneInboxReads({ invoke: backend.invoke, store: fakeStore(snapshot()) });
    reads.ensure("a1", "s1");
    await settle();
    reads.markRead("a1", "s1", ["m_1"]);
    reads.markRead("a1", "s1", ["m_1"]);
    expect(backend.calls.filter(([command]) => command === "inbox_seen")).toHaveLength(1);
  });

  it("another Gateway, operator or epoch never shows the last one's state", async () => {
    const backend = fakeBackend();
    const store = fakeStore(snapshot());
    const reads = new LaneInboxReads({ invoke: backend.invoke, store });
    reads.ensure("a1", "s1");
    await settle();
    reads.markRead("a1", "s1", ["m_1"]);
    store.set(snapshot({ localOperatorName: "Relayer" }, 2));
    expect(reads.get("a1", "s1")).toBeNull();
  });

  it("a late answer for a source that has since moved is dropped", async () => {
    let release!: (value: unknown) => void;
    const invoke = vi.fn(() => new Promise((resolve) => { release = resolve; }));
    const store = fakeStore(snapshot());
    const reads = new LaneInboxReads({ invoke: invoke as never, store });
    reads.ensure("a1", "s1");
    store.set(snapshot({}, 2));
    release({ gatewayUrl: A, state: "known", since: 1, read: ["m_1"], dismissed: [] });
    await settle();
    expect(reads.get("a1", "s1")).toBeNull();
  });

  it("asks under the source in force now, even before the tracker's own listener has run (a lane seen in the live copy)", async () => {
    const backend = fakeBackend();
    let current = snapshot({ connected: false, gatewayUrl: null } as never, 0);
    const listeners = new Set<() => void>();
    const store = { getSnapshot: () => current, subscribe: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); } };
    const reads = new LaneInboxReads({ invoke: backend.invoke, store });
    // The store has moved; a lane renders and asks before listeners fire.
    current = snapshot({}, 1);
    reads.ensure("a1", "s1");
    for (const listener of listeners) listener();
    await settle();
    expect(reads.get("a1", "s1")).toMatchObject({ since: 1_500 });
  });

  it("before any Gateway is connected nothing is known yet: no first sight is taken, it is asked once connected", async () => {
    const backend = fakeBackend();
    const store = fakeStore(snapshot({ connected: false, gatewayUrl: null } as never, 0));
    const reads = new LaneInboxReads({ invoke: backend.invoke, store, now: () => 7_000 });
    reads.ensure("a1", "s1");
    expect(reads.get("a1", "s1")).toBeNull();
    store.set(snapshot({}, 1));
    reads.ensure("a1", "s1");
    await settle();
    expect(reads.get("a1", "s1")).toMatchObject({ since: 1_500 });
  });

  it("an unproved operator gets an inbox for this run that stores nothing", async () => {
    const backend = fakeBackend();
    const reads = new LaneInboxReads({
      invoke: backend.invoke, store: fakeStore(snapshot({ localOperatorName: null })), now: () => 7_000,
    });
    reads.ensure("a1", "s1");
    expect(reads.get("a1", "s1")).toMatchObject({ since: 7_000 });
    reads.markRead("a1", "s1", ["m_1"]);
    expect(reads.get("a1", "s1")!.read.has("m_1")).toBe(true);
    expect(backend.calls).toEqual([]);
  });

  it("an answer of unknown falls back to this run only", async () => {
    const invoke = vi.fn(async () => ({ gatewayUrl: A, state: "unknown", reason: "operator identity not proved" }));
    const reads = new LaneInboxReads({ invoke: invoke as never, store: fakeStore(snapshot()), now: () => 9_000 });
    reads.ensure("a1", "s1");
    await settle();
    reads.markRead("a1", "s1", ["m_1"]);
    expect(reads.get("a1", "s1")).toMatchObject({ since: 9_000 });
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("makes no Gateway call while it is unsettled whether the agent is on this computer", async () => {
    const backend = fakeBackend();
    const store = fakeStore(snapshot({ connected: false, gatewayUrl: null } as never, 0));
    const reads = new LaneInboxReads({ invoke: backend.invoke, store, now: () => 7_000 });
    reads.ensure("a1", "s1");
    reads.resolveTimes("owner", [{ id: "m_dated", sender: null, thread: null }]);
    await settle();
    expect(backend.calls).toEqual([]);
    expect(reads.get("a1", "s1")).toBeNull();
    store.set(snapshot());
    reads.ensure("a1", "s1");
    await settle();
    expect(backend.calls.filter(([command]) => command === "inbox_marks")).toHaveLength(1);
    expect(reads.get("a1", "s1")).toMatchObject({ since: 1_500 });
  });

  it("keeps inbox reads local in bridge mode without asking the Gateway", async () => {
    const backend = fakeBackend();
    const reads = new LaneInboxReads({
      invoke: backend.invoke,
      store: fakeStore(snapshot({ recordingMode: "bridge", gatewayUrl: A })),
      now: () => 7_000,
    });
    reads.ensure("a1", "s1");
    reads.resolveTimes("owner", [{ id: "m_dated", sender: null, thread: null }]);
    reads.markRead("a1", "s1", ["m_dated"]);
    await settle();
    expect(backend.calls).toEqual([]);
    expect(reads.get("a1", "s1")).toMatchObject({ since: 7_000 });
    expect(reads.get("a1", "s1")!.read.has("m_dated")).toBe(true);
  });
});
