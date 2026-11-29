// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useRuntimeSnapshot } from "./useRuntimeSnapshot";
import type { PluginContext } from "./plugin-api";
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
    expect(f.invoke).toHaveBeenCalledWith("runtime_unwatch", { watchId });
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
  it("starts only after actual listener registration and seats canonical empty snapshots", async () => {
    const f = fixture();
    const hook = renderHook(() => useRuntimeSnapshot(f.ctx, binding));
    expect(f.ctx.events.on).toHaveBeenCalledWith("runtime-snapshot", expect.any(Function));
    expect(f.invoke).not.toHaveBeenCalled();
    await act(async () => f.register());
    await waitFor(() => expect(f.invoke).toHaveBeenCalledWith("runtime_watch", expect.objectContaining(bindingWithoutRuntime())));
    const watchId = f.invoke.mock.calls[0][1].watchId;
    act(() => {
      f.emit({ ...binding, watchId, kind: "connecting", connectionGeneration: 1, subscriptionId: "one" });
      f.emit({ ...binding, watchId, kind: "frame", connectionGeneration: 1, subscriptionId: "one", frame: {
        t: "runtime.snapshot", subscriptionId: "one", agentId: "a", sequence: 1, runtimes: [],
      } });
    });
    expect(hook.result.current?.phase).toBe("ready");
    hook.unmount();
    expect(f.stop).toHaveBeenCalledOnce();
    expect(f.invoke).toHaveBeenCalledWith("runtime_unwatch", { watchId });
  });
  it("unmount before readiness starts nothing; unmount during command cleans after completion", async () => {
    const f = fixture();
    const early = renderHook(() => useRuntimeSnapshot(f.ctx, binding));
    early.unmount();
    await act(async () => f.register());
    expect(f.invoke).not.toHaveBeenCalled();
    const g = fixture();
    let finish!: () => void;
    g.invoke.mockImplementation((verb) => verb === "runtime_watch" ? new Promise<void>(resolve => { finish = resolve; }) : Promise.resolve({}));
    const pending = renderHook(() => useRuntimeSnapshot(g.ctx, binding));
    await act(async () => g.register());
    await waitFor(() => expect(finish).toBeTypeOf("function"));
    const watchId = g.invoke.mock.calls[0][1].watchId;
    pending.unmount();
    expect(g.invoke).not.toHaveBeenCalledWith("runtime_unwatch", expect.anything());
    await act(async () => finish());
    expect(g.invoke).toHaveBeenCalledWith("runtime_unwatch", { watchId });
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
    act(() => f.emit({ ...binding, watchId: oldId, kind: "closed" }));
    expect(hook.result.current?.closed).not.toBe(true);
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
      })),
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
    await waitFor(() => expect(f.invoke).toHaveBeenCalledWith("runtime_watch", expect.anything()));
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
    expect(f.invoke).toHaveBeenCalledWith("runtime_unwatch", { watchId: watch1 });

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
function bindingWithoutRuntime() { return { gatewayUrl: binding.gatewayUrl, agentId: binding.agentId }; }
