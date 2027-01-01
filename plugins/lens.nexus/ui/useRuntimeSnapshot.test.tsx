// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useRuntimeSnapshot } from "./useRuntimeSnapshot";
import { registerLocalRuntimeWatchSource, RUNTIME_WATCH_LINGER_MS } from "./runtimeWatchHub";
import type { PluginContext } from "./plugin-api";
import telemetry from "../tests/fixtures/runtime.telemetry.json";
const binding = { gatewayUrl: "http://localhost:1", agentId: "a", runtimeId: "s" };

function fixture() {
  let register!: () => void;
  let emit!: (event: unknown) => void;
  const stop = Object.assign(vi.fn(), { ready: new Promise<void>(resolve => { register = resolve; }) });
  const invoke = vi.fn().mockResolvedValue({ ok: true });
  const ctx = { events: { on: vi.fn((_stream, handler) => { emit = handler; return stop; }) },
    backend: { invoke }, fail: vi.fn() } as unknown as Pick<PluginContext, "events" | "backend" | "fail">;
  return { ctx, invoke, stop, register: () => register(), emit: (event: unknown) => emit(event) };
}

describe("runtime watch hook lifetime", () => {
  it("rehydrates with a fresh watch after backend authentication invalidates the reader", async () => {
    vi.useFakeTimers();
    const f = fixture();
    const hook = renderHook(() => useRuntimeSnapshot(f.ctx, binding));
    try {
      await act(async () => f.register());
      const oldId = f.invoke.mock.calls[0][1].watchId;
      act(() => f.emit({ ...binding, watchId: oldId, kind: "closed" }));
      expect(hook.result.current?.phase).toBe("disconnected");
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      const starts = f.invoke.mock.calls.filter(([verb]) => verb === "runtime_watch");
      expect(starts).toHaveLength(2);
      expect(starts[1][1].watchId).not.toBe(oldId);
      act(() => f.emit({ ...binding, watchId: oldId, kind: "closed" }));
      expect(hook.result.current?.phase).toBe("awaitingSnapshot");
    } finally { hook.unmount(); vi.useRealTimers(); }
  });
  it("cleans a rejected start immediately and fences any late frames", async () => {
    const f = fixture();
    f.invoke.mockImplementation((verb) => verb === "runtime_watch" ? Promise.reject(new Error("start result lost")) : Promise.resolve({}));
    const hook = renderHook(() => useRuntimeSnapshot(f.ctx, binding));
    await act(async () => f.register());
    const watchId = f.invoke.mock.calls[0][1].watchId;
    expect(f.invoke).toHaveBeenCalledWith("runtime_unwatch", { watchId }, { cleanup: expect.anything() });
    expect(hook.result.current?.phase).toBe("unavailable");
    act(() => {
      f.emit({ ...binding, watchId, kind: "connecting", connectionGeneration: 1, subscriptionId: "late" });
      f.emit({ ...binding, watchId, kind: "frame", connectionGeneration: 1, subscriptionId: "late", frame: {
        t: "runtime.snapshot", subscriptionId: "late", agentId: "a", sequence: 1, runtimes: [],
      } });
    });
    expect(hook.result.current?.phase).toBe("unavailable");
    hook.unmount();
  });
  // story 2 r2: the watch is the agent lane's shared watch; it outlives
  // its last consumer by a short linger (a tab switch or restore does not
  // churn it), then stops and unwatches.
  it("starts only after actual listener registration and seats canonical empty snapshots", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const f = fixture();
    const hook = renderHook(() => useRuntimeSnapshot(f.ctx, binding));
    expect(f.ctx.events.on).toHaveBeenCalledWith("runtime-snapshot", expect.any(Function));
    expect(f.invoke).not.toHaveBeenCalled();
    await act(async () => f.register());
    await waitFor(() => expect(f.invoke).toHaveBeenCalledWith("runtime_watch", expect.objectContaining(bindingWithoutRuntime()), { read: true }));
    const watchId = f.invoke.mock.calls[0][1].watchId;
    act(() => {
      f.emit({ ...binding, watchId, kind: "connecting", connectionGeneration: 1, subscriptionId: "one" });
      f.emit({ ...binding, watchId, kind: "frame", connectionGeneration: 1, subscriptionId: "one", frame: {
        t: "runtime.snapshot", subscriptionId: "one", agentId: "a", sequence: 1, runtimes: [],
      } });
    });
    expect(hook.result.current?.phase).toBe("ready");
    hook.unmount();
    expect(f.stop).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(RUNTIME_WATCH_LINGER_MS); });
    expect(f.stop).toHaveBeenCalledOnce();
    expect(f.invoke).toHaveBeenCalledWith("runtime_unwatch", { watchId }, { cleanup: expect.anything() });
    vi.useRealTimers();
  });
  it("unmount before readiness starts nothing; unmount during command cleans after completion", async () => {
    const f = fixture();
    const early = renderHook(() => useRuntimeSnapshot(f.ctx, binding));
    early.unmount();
    await act(async () => f.register());
    expect(f.invoke).not.toHaveBeenCalled();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const g = fixture();
    let finish!: () => void;
    g.invoke.mockImplementation((verb) => verb === "runtime_watch" ? new Promise<void>(resolve => { finish = resolve; }) : Promise.resolve({}));
    const pending = renderHook(() => useRuntimeSnapshot(g.ctx, binding));
    await act(async () => g.register());
    await waitFor(() => expect(finish).toBeTypeOf("function"));
    const watchId = g.invoke.mock.calls[0][1].watchId;
    pending.unmount();
    // The started watch lingers for the next consumer, then is retired; an
    // unwatch never races its own start command.
    await act(async () => { await vi.advanceTimersByTimeAsync(RUNTIME_WATCH_LINGER_MS); });
    expect(g.invoke).not.toHaveBeenCalledWith("runtime_unwatch", expect.anything(), { cleanup: expect.anything() });
    await act(async () => finish());
    expect(g.invoke).toHaveBeenCalledWith("runtime_unwatch", { watchId }, { cleanup: expect.anything() });
    vi.useRealTimers();
  });
  it("rejects foreign watch IDs and clears old binding immediately on replacement", async () => {
    const f = fixture();
    const hook = renderHook(({ target }) => useRuntimeSnapshot(f.ctx, target), { initialProps: { target: binding } });
    await act(async () => f.register());
    await waitFor(() => expect(f.invoke).toHaveBeenCalled());
    const oldId = f.invoke.mock.calls[0][1].watchId;
    act(() => f.emit({ ...binding, watchId: "foreign", kind: "closed" }));
    expect(hook.result.current?.closed).toBe(false);
    hook.rerender({ target: { ...binding, runtimeId: "new" } });
    expect(hook.result.current?.runtime).toBeUndefined();
    // story 2 r2: another runtime of the same agent reads the agent's
    // one shared watch; no second watch is started for it.
    await act(async () => {});
    expect(f.invoke.mock.calls.filter(([verb]) => verb === "runtime_watch")).toHaveLength(1);
    expect(f.invoke).not.toHaveBeenCalledWith("runtime_unwatch", { watchId: oldId }, { cleanup: expect.anything() });
    hook.unmount();
  });
  it("normalizes trailing slashes on gatewayUrl across runtime_watch and snapshot events", async () => {
    const f = fixture();
    const slashedBinding = { ...binding, gatewayUrl: "http://localhost:1/" };
    const hook = renderHook(() => useRuntimeSnapshot(f.ctx, slashedBinding));
    await act(async () => f.register());
    await waitFor(() =>
      expect(f.invoke).toHaveBeenCalledWith("runtime_watch", expect.objectContaining({
        gatewayUrl: "http://localhost:1",
        agentId: "a",
      }), { read: true }),
    );
    const watchId = f.invoke.mock.calls[0][1].watchId;
    act(() => {
      f.emit({ gatewayUrl: "http://localhost:1", agentId: "a", watchId, kind: "connecting", connectionGeneration: 1, subscriptionId: "one" });
      f.emit({
        gatewayUrl: "http://localhost:1", agentId: "a", watchId, kind: "frame", connectionGeneration: 1, subscriptionId: "one",
        frame: { t: "runtime.snapshot", subscriptionId: "one", agentId: "a", sequence: 1, runtimes: [] },
      });
    });
    expect(hook.result.current?.phase).toBe("ready");
    // Foreign gateway must still be rejected.
    act(() => {
      f.emit({ gatewayUrl: "http://localhost:2", agentId: "a", watchId, kind: "closed" });
    });
    expect(hook.result.current?.phase).toBe("ready");
    hook.unmount();
  });

  it("retires the active watch immediately when sourceEpoch advances for the same binding", async () => {
    const f = fixture();
    const hook = renderHook(
      ({ epoch }) => useRuntimeSnapshot(f.ctx, binding, epoch),
      { initialProps: { epoch: 1 } },
    );
    await act(async () => f.register());
    await waitFor(() => expect(f.invoke).toHaveBeenCalledWith("runtime_watch", expect.anything(), { read: true }));
    const watch1 = f.invoke.mock.calls[0][1].watchId;
    act(() => {
      f.emit({ ...binding, watchId: watch1, kind: "connecting", connectionGeneration: 1, subscriptionId: "sub-1" });
      f.emit({
        ...binding, watchId: watch1, kind: "frame", connectionGeneration: 1, subscriptionId: "sub-1",
        frame: { t: "runtime.snapshot", subscriptionId: "sub-1", agentId: "a", sequence: 1, runtimes: [{ agentId: "a", runtimeId: "s", harness: "claude", transport: "pty", presence: "online", active: true, startedAt: 1 }] },
      });
    });
    expect(hook.result.current?.phase).toBe("ready");
    expect(hook.result.current?.runtime?.transport).toBe("pty");

    hook.rerender({ epoch: 2 });
    expect(hook.result.current?.phase).toBe("awaitingSnapshot");
    expect(hook.result.current?.runtime).toBeUndefined();
    expect(f.invoke).toHaveBeenCalledWith("runtime_unwatch", { watchId: watch1 }, { cleanup: expect.anything() });

    await act(async () => f.register());
    const starts = f.invoke.mock.calls.filter(([verb]) => verb === "runtime_watch");
    expect(starts).toHaveLength(2);
    const watch2 = starts[1][1].watchId;
    expect(watch2).not.toBe(watch1);

    // Late frame from epoch 1 is ignored.
    act(() => {
      f.emit({
        ...binding, watchId: watch1, kind: "frame", connectionGeneration: 1, subscriptionId: "sub-1",
        frame: { t: "runtime.snapshot", subscriptionId: "sub-1", agentId: "a", sequence: 2, runtimes: [{ agentId: "a", runtimeId: "s", harness: "claude", transport: "pty", presence: "online", active: true, startedAt: 1 }] },
      });
    });
    expect(hook.result.current?.phase).toBe("awaitingSnapshot");

    // Epoch 2 snapshot restores ready state.
    act(() => {
      f.emit({ ...binding, watchId: watch2, kind: "connecting", connectionGeneration: 1, subscriptionId: "sub-2" });
      f.emit({
        ...binding, watchId: watch2, kind: "frame", connectionGeneration: 1, subscriptionId: "sub-2",
        frame: { t: "runtime.snapshot", subscriptionId: "sub-2", agentId: "a", sequence: 1, runtimes: [{ agentId: "a", runtimeId: "s", harness: "claude", transport: "acp", presence: "online", active: true, startedAt: 1 }] },
      });
    });
    expect(hook.result.current?.phase).toBe("ready");
    expect(hook.result.current?.runtime?.transport).toBe("acp");
    hook.unmount();
  });
});

// (Sender): the shared watch's replay keeps 256 events. With more
// frames than that on one socket, a consumer joining later (a second tab on
// the same agent, or a tab back within the linger) must still sync: the
// socket's "connecting" is sent once and must survive the bound.
describe("a late consumer of the shared watch syncs after many frames", () => {
  const row = (transport: string) => ({ agentId: "a", runtimeId: "s", harness: "claude", transport, presence: "online", active: true, startedAt: 1 });
  async function manyFrames() {
    const f = fixture();
    const first = renderHook(() => useRuntimeSnapshot(f.ctx, binding));
    await act(async () => f.register());
    await waitFor(() => expect(f.invoke).toHaveBeenCalledWith("runtime_watch", expect.anything(), { read: true }));
    const watchId = f.invoke.mock.calls[0][1].watchId;
    act(() => {
      f.emit({ ...binding, watchId, kind: "connecting", connectionGeneration: 1, subscriptionId: "sub" });
      for (let sequence = 1; sequence <= 300; sequence += 1) {
        f.emit({
          ...binding, watchId, kind: "frame", connectionGeneration: 1, subscriptionId: "sub",
          frame: { t: "runtime.snapshot", subscriptionId: "sub", agentId: "a", sequence, runtimes: [row(sequence === 300 ? "acp" : "pty")] },
        });
      }
    });
    expect(first.result.current?.phase).toBe("ready");
    expect(first.result.current?.runtime?.transport).toBe("acp");
    return { f, first };
  }

  it("a second tab on the same agent is ready with the latest snapshot", async () => {
    const { f, first } = await manyFrames();
    const second = renderHook(() => useRuntimeSnapshot(f.ctx, binding));
    expect(second.result.current?.phase).toBe("ready");
    expect(second.result.current?.runtime?.transport).toBe("acp");
    expect(f.invoke.mock.calls.filter(([verb]) => verb === "runtime_watch")).toHaveLength(1);
    second.unmount();
    first.unmount();
  });

  it("a tab back within the linger is ready with the latest snapshot", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const { f, first } = await manyFrames();
      first.unmount();
      await act(async () => { await vi.advanceTimersByTimeAsync(RUNTIME_WATCH_LINGER_MS / 2); });
      const back = renderHook(() => useRuntimeSnapshot(f.ctx, binding));
      expect(back.result.current?.phase).toBe("ready");
      expect(back.result.current?.runtime?.transport).toBe("acp");
      expect(f.invoke.mock.calls.filter(([verb]) => verb === "runtime_watch")).toHaveLength(1);
      back.unmount();
    } finally { vi.useRealTimers(); }
  });
});
// (Sender): a late consumer must end in the SAME state as an
// always-on consumer under the existing reducer's acceptance rules, however
// long the stream: an invalid high-water mark, a same-revision conflict, a
// report that drops modelReport, a reconnect mid-stream, and a higher
// revision followed by more than 256 lower-revision snapshots.
describe("a late consumer converges to the always-on consumer's state", () => {
  type Row = Record<string, unknown> & { modelReport?: Record<string, unknown> | null };
  const row = (revision: number, patch: Partial<Row> = {}): Row => ({
    ...structuredClone(telemetry), agentId: "a", runtimeId: "s",
    modelReport: { ...structuredClone(telemetry.modelReport), reportRevision: revision }, ...patch,
  });
  // A report the parser refuses (only its revision): an invalid high-water mark.
  const invalidRow = (revision: number): Row => row(revision, { modelReport: { reportRevision: revision } });
  const stable = (state: unknown) => {
    const { compactionInvalidatedEpoch: _epoch, ...rest } = state as Record<string, unknown>;
    return rest;
  };
  async function stream(build: (emit: (generation: number, sub: string, sequence: number, runtimes: Row[]) => void, connect: (generation: number, sub: string) => void) => void) {
    const f = fixture();
    const always = renderHook(() => useRuntimeSnapshot(f.ctx, binding));
    await act(async () => f.register());
    await waitFor(() => expect(f.invoke).toHaveBeenCalledWith("runtime_watch", expect.anything(), { read: true }));
    const watchId = f.invoke.mock.calls[0][1].watchId;
    act(() => {
      build(
        (generation, sub, sequence, runtimes) => f.emit({
          ...binding, watchId, kind: "frame", connectionGeneration: generation, subscriptionId: sub,
          frame: { t: "runtime.snapshot", subscriptionId: sub, agentId: "a", sequence, runtimes },
        }),
        (generation, sub) => f.emit({ ...binding, watchId, kind: "connecting", connectionGeneration: generation, subscriptionId: sub }),
      );
    });
    const late = renderHook(() => useRuntimeSnapshot(f.ctx, binding));
    const result = { always: always.result.current!, late: late.result.current! };
    late.unmount();
    always.unmount();
    return result;
  }
  const lowerBurst = (emit: (g: number, s: string, q: number, r: Row[]) => void, from: number, revision: number) => {
    for (let sequence = from; sequence < from + 300; sequence += 1) emit(1, "sub", sequence, [row(revision)]);
  };

  it("a higher revision (needs_setup) then more than 256 lower-revision snapshots: the late consumer keeps the higher one, with modelReport on its rows", async () => {
    const { always, late } = await stream((emit, connect) => {
      connect(1, "sub");
      emit(1, "sub", 1, [row(11, { presence: "needs_setup" })]);
      lowerBurst(emit, 2, 10);
    });
    expect(always.runtime?.modelReport?.reportRevision).toBe(11);
    expect(stable(late)).toEqual(stable(always));
    expect(late.runtimes?.every((entry) => entry.modelReport)).toBe(true);
  });

  // The frame parser refuses an invalid report (the frame is refused, the
  // accepted report stays); the report-level invalid high-water mark comes
  // from a dropped modelReport (the case below).
  it("an invalid report at a higher revision, then more than 256 lower-revision snapshots", async () => {
    const { always, late } = await stream((emit, connect) => {
      connect(1, "sub");
      emit(1, "sub", 1, [row(10)]);
      emit(1, "sub", 2, [invalidRow(12)]);
      lowerBurst(emit, 3, 9);
    });
    expect(always.runtime?.modelReport?.reportRevision).toBe(10);
    expect(always.phase).toBe("unavailable");
    expect(stable(late)).toEqual(stable(always));
  });

  // Same reportRevision, different report contents: the reducer keeps the
  // first (a reconnect can re-establish, never replace, a revision).
  it("a same-revision conflict then more than 256 conflicting snapshots of that revision", async () => {
    const conflicting = () => row(10, { modelReport: { ...structuredClone(telemetry.modelReport), reportRevision: 10, backend: "fixture/other" } });
    const { always, late } = await stream((emit, connect) => {
      connect(1, "sub");
      emit(1, "sub", 1, [row(10)]);
      for (let sequence = 2; sequence < 302; sequence += 1) emit(1, "sub", sequence, [conflicting()]);
    });
    expect(always.runtime?.modelReport?.backend).toBe("fixture/native");
    expect(stable(late)).toEqual(stable(always));
  });

  it("a report that drops modelReport (an invalid high-water mark), then more than 256 snapshots without it", async () => {
    const { always, late } = await stream((emit, connect) => {
      connect(1, "sub");
      emit(1, "sub", 1, [row(10)]);
      for (let sequence = 2; sequence < 302; sequence += 1) emit(1, "sub", sequence, [row(0, { modelReport: null })]);
    });
    expect(always.report.invalid).toBe(true);
    expect(stable(late)).toEqual(stable(always));
  });

  it("a reconnect mid-stream (a new connecting resets the generation), then more than 256 snapshots", async () => {
    const { always, late } = await stream((emit, connect) => {
      connect(1, "one");
      emit(1, "one", 1, [row(11)]);
      connect(2, "two");
      for (let sequence = 1; sequence < 301; sequence += 1) emit(2, "two", sequence, [row(10)]);
    });
    expect(stable(late)).toEqual(stable(always));
  });
});

function bindingWithoutRuntime() { return { gatewayUrl: binding.gatewayUrl, agentId: binding.agentId }; }

// (Sender, review of cfd6b9d76): the hub's folded states must follow
// a mounted consumer across an ACTUAL closed reader and a NEW watch, and its
// bound on tracked runtimes must never evict a subscribed runtime nor turn
// lost history into a never-seen (revision 0) seed.
describe("the hub keeps acceptance history across a new watch and its bound", { timeout: 30_000 }, () => {
  type Row = Record<string, unknown> & { modelReport?: Record<string, unknown> | null };
  const row = (runtimeId: string, revision: number, patch: Partial<Row> = {}): Row => ({
    ...structuredClone(telemetry), agentId: "a", runtimeId,
    modelReport: { ...structuredClone(telemetry.modelReport), reportRevision: revision }, ...patch,
  });
  const stable = (state: unknown) => {
    const { compactionInvalidatedEpoch: _epoch, ...rest } = state as Record<string, unknown>;
    return rest;
  };
  const at = (runtimeId: string) => ({ ...binding, runtimeId });
  /** One driver per fixture: frames and connects go to the CURRENT watch. */
  function driver(f: ReturnType<typeof fixture>) {
    const watchIds = () => f.invoke.mock.calls.filter(([verb]) => verb === "runtime_watch").map(([, args]) => args.watchId as string);
    const current = () => watchIds().at(-1)!;
    return {
      watchIds,
      connect: (generation: number, sub: string) => f.emit({ ...binding, watchId: current(), kind: "connecting", connectionGeneration: generation, subscriptionId: sub }),
      frame: (generation: number, sub: string, sequence: number, runtimes: Row[]) => f.emit({
        ...binding, watchId: current(), kind: "frame", connectionGeneration: generation, subscriptionId: sub,
        frame: { t: "runtime.snapshot", subscriptionId: sub, agentId: "a", sequence, runtimes },
      }),
      close: () => f.emit({ ...binding, watchId: current(), kind: "closed" }),
    };
  }
  /** A valid snapshot of 257 runtimes, s0 .. s256 (no frame-level row cap);
   *  the other 256 rows are plain runtimes (no model report), to keep the
   *  per-frame parse cheap. */
  const plain = (runtimeId: string): Row => ({ agentId: "a", runtimeId, harness: "claude", presence: "online", active: true, startedAt: 1 });
  const others = Array.from({ length: 256 }, (_, index) => plain(`s${index + 1}`));
  const many = (s0: Row) => [s0, ...others];

  it("(1) a closed reader then a NEW watch: a late consumer keeps the high-water an always-on consumer keeps (rev11 needs_setup, then rev10 online is refused)", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const f = fixture();
      const always = renderHook(() => useRuntimeSnapshot(f.ctx, binding));
      await act(async () => f.register());
      await waitFor(() => expect(f.invoke).toHaveBeenCalledWith("runtime_watch", expect.anything(), { read: true }));
      const d = driver(f);
      act(() => { d.connect(1, "one"); d.frame(1, "one", 1, [row("s", 11, { presence: "needs_setup" })]); });
      expect(always.result.current?.runtime?.modelReport?.reportRevision).toBe(11);
      act(() => d.close());
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(d.watchIds()).toHaveLength(2);
      act(() => { d.connect(1, "two"); d.frame(1, "two", 1, [row("s", 10, { presence: "online" })]); });
      expect(always.result.current?.phase).toBe("unavailable");
      expect(always.result.current?.runtime?.modelReport?.reportRevision).toBe(11);
      const late = renderHook(() => useRuntimeSnapshot(f.ctx, binding));
      expect(late.result.current?.phase).not.toBe("ready");
      expect(stable(late.result.current)).toEqual(stable(always.result.current));
      late.unmount();
      always.unmount();
    } finally { vi.useRealTimers(); }
  });

  it("(1) a late consumer that joins between the close and the new watch also converges", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const f = fixture();
      const always = renderHook(() => useRuntimeSnapshot(f.ctx, binding));
      await act(async () => f.register());
      await waitFor(() => expect(f.invoke).toHaveBeenCalledWith("runtime_watch", expect.anything(), { read: true }));
      const d = driver(f);
      act(() => { d.connect(1, "one"); d.frame(1, "one", 1, [row("s", 11, { presence: "needs_setup" })]); });
      act(() => d.close());
      const late = renderHook(() => useRuntimeSnapshot(f.ctx, binding));
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      act(() => { d.connect(1, "two"); d.frame(1, "two", 1, [row("s", 10, { presence: "online" })]); });
      expect(stable(late.result.current)).toEqual(stable(always.result.current));
      late.unmount();
      always.unmount();
    } finally { vi.useRealTimers(); }
  });

  it("(2) a 257-row snapshot never evicts a runtime with a live subscriber: a late s0 equals the always-on s0", async () => {
    const f = fixture();
    const always = renderHook(() => useRuntimeSnapshot(f.ctx, at("s0")));
    await act(async () => f.register());
    await waitFor(() => expect(f.invoke).toHaveBeenCalledWith("runtime_watch", expect.anything(), { read: true }));
    const d = driver(f);
    act(() => {
      d.connect(1, "sub");
      d.frame(1, "sub", 1, many(row("s0", 11, { presence: "needs_setup" })));
      d.frame(1, "sub", 2, many(row("s0", 10, { presence: "online" })));
    });
    expect(always.result.current?.runtime?.modelReport?.reportRevision).toBe(11);
    const late = renderHook(() => useRuntimeSnapshot(f.ctx, at("s0")));
    expect(late.result.current?.phase).not.toBe("ready");
    expect(stable(late.result.current)).toEqual(stable(always.result.current));
    late.unmount();
    always.unmount();
  });

  /** The same script against two hosts: `always` holds an s0 consumer the
   *  whole time; `evicting` holds only an s256 consumer, so s0 is evicted. */
  async function evictedVersusAlwaysOn(script: (d: ReturnType<typeof driver>) => Promise<void> | void, after?: (d: ReturnType<typeof driver>) => void) {
    const hosts = [fixture(), fixture()] as const;
    const reference = renderHook(() => useRuntimeSnapshot(hosts[0].ctx, at("s0")));
    const keeper = renderHook(() => useRuntimeSnapshot(hosts[1].ctx, at("s256")));
    for (const host of hosts) {
      await act(async () => host.register());
      await waitFor(() => expect(host.invoke).toHaveBeenCalledWith("runtime_watch", expect.anything(), { read: true }));
    }
    const drivers = hosts.map(driver);
    for (const d of drivers) {
      act(() => {
        d.connect(1, "one");
        d.frame(1, "one", 1, many(row("s0", 11, { presence: "needs_setup" })));
      });
      await script(d);
    }
    const late = renderHook(() => useRuntimeSnapshot(hosts[1].ctx, at("s0")));
    if (after) for (const d of drivers) act(() => after(d));
    return { reference, keeper, late, done: () => { late.unmount(); keeper.unmount(); reference.unmount(); } };
  }

  it("(2) a late join to an evicted, unsubscribed runtime never becomes ready from the never-seen sentinel", async () => {
    const { reference, late, done } = await evictedVersusAlwaysOn(() => {});
    expect(reference.result.current?.runtime?.modelReport?.reportRevision).toBe(11);
    expect(late.result.current?.phase).not.toBe("ready");
    expect(late.result.current?.runtime?.modelReport?.reportRevision).not.toBe(0);
    done();
  });

  it("(2) evicted s0 (rev11), then a reconnect with rev10: a late joiner is not ready on rev10; a valid higher revision re-establishes it as the always-on consumer has it", async () => {
    const { reference, late, done } = await evictedVersusAlwaysOn((d) => {
      act(() => { d.connect(2, "two"); d.frame(2, "two", 1, many(row("s0", 10, { presence: "online" }))); });
    });
    expect(reference.result.current?.phase).toBe("unavailable");
    expect(late.result.current?.phase).not.toBe("ready");
    expect(late.result.current?.runtime?.modelReport?.reportRevision).not.toBe(10);
    done();
  });

  it("(2) evicted s0 (rev11), a reconnect, rev10 refused, then rev12: the late joiner ends in the always-on consumer's state", async () => {
    const { reference, late, done } = await evictedVersusAlwaysOn(
      (d) => { act(() => { d.connect(2, "two"); d.frame(2, "two", 1, many(row("s0", 10, { presence: "online" }))); }); },
      (d) => {
        d.frame(2, "two", 2, many(row("s0", 10, { presence: "online" })));
        d.frame(2, "two", 3, many(row("s0", 12, { presence: "online" })));
      },
    );
    expect(reference.result.current?.runtime?.modelReport?.reportRevision).toBe(12);
    expect(stable(late.result.current)).toEqual(stable(reference.result.current));
    done();
  });

  it("(2) evicted s0 (rev11), then a closed reader and a NEW watch with rev10: the late joiner is not ready on rev10", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const { reference, late, done } = await evictedVersusAlwaysOn(async (d) => {
        act(() => d.close());
        await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
        act(() => { d.connect(1, "fresh"); d.frame(1, "fresh", 1, many(row("s0", 10, { presence: "online" }))); });
      });
      expect(reference.result.current?.phase).toBe("unavailable");
      expect(reference.result.current?.runtime?.modelReport?.reportRevision).toBe(11);
      expect(late.result.current?.phase).not.toBe("ready");
      expect(late.result.current?.runtime?.modelReport?.reportRevision).not.toBe(10);
      done();
    } finally { vi.useRealTimers(); }
  });

  it("holds a pending local target without a Gateway watch, then starts the local SDK watch", async () => {
    const f = fixture();
    let state: "pending" | "local" | "remote" = "pending";
    const targetListeners = new Set<() => void>();
    const localSubscriptions: Array<(update: unknown) => void> = [];
    const unregister = registerLocalRuntimeWatchSource(f.ctx as object, {
      isLocalTarget: () => state === "local",
      localTargetState: () => state,
      subscribeLocalTargetState: (listener) => {
        targetListeners.add(listener);
        return () => { targetListeners.delete(listener); };
      },
      subscribe: (_gatewayUrl, _agentId, listener) => {
        localSubscriptions.push(listener as (update: unknown) => void);
        return () => {};
      },
    });
    try {
      const hook = renderHook(() => useRuntimeSnapshot(f.ctx, binding));
      await act(async () => {
        f.register();
        await Promise.resolve();
      });
      expect(f.invoke).not.toHaveBeenCalled();
      expect(localSubscriptions).toHaveLength(0);
      state = "local";
      await act(async () => {
        for (const listener of [...targetListeners]) listener();
        await Promise.resolve();
      });
      await waitFor(() => expect(localSubscriptions).toHaveLength(1));
      expect(f.invoke).not.toHaveBeenCalledWith("runtime_watch", expect.anything(), expect.anything());
      // Only the hook's own re-render subscription remains; the pending watch
      // listener was released when the decision settled.
      expect(targetListeners.size).toBe(1);
      hook.unmount();
      await waitFor(() => expect(targetListeners.size).toBe(0));
    } finally {
      unregister();
    }
  });
});
