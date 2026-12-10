// @vitest-environment jsdom
//
// T-910 r2.3 (Timber, review of cfd6b9d76, finding 3 and the node precision
// point): the owners of a backend watch (the shared runtime watch hub and the
// hook-request store) keep their release obligation through the real plugin
// invoke seam until it is sent. A failed or refused unwatch is retried, not
// forgotten, and a new watch is not started ahead of an owed unwatch (the
// backend's watch registries hold 64 entries, with no TTL). Observer cleanup
// keys carry the lane's node, so two nodes' cleanups never supersede each other.
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/runtime/transports/nativeBackend", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/runtime/transports/nativeBackend")>()),
  invokeBackend: vi.fn(),
}));

import { invokeBackend } from "@/runtime/transports/nativeBackend";
import { createPluginBackendInvoke, PLUGIN_BACKEND_MAX_CLEANUP } from "@/plugin/runtime/backendInvoke";
import { acquireRuntimeWatch, retireIdleRuntimeWatchesForTests } from "./runtimeWatchHub";
import { HookRequestStore } from "./hookRequests";
import { observerCleanupKey } from "./runtime";
import type { PluginContext } from "./plugin-api";
import type { NexusSnapshot } from "./store";

const gateway = "http://127.0.0.1:7777";
const busy = () => new Error("Python bridge is busy (pending invoke capacity 96 exceeded)");

afterEach(() => {
  vi.mocked(invokeBackend).mockReset();
  vi.useRealTimers();
});

function seamCtx() {
  const backend = createPluginBackendInvoke({
    manifest: { id: "lens.nexus", name: "Nexus", version: "0", contributes: {}, capabilities: [] },
    fail: () => {},
  });
  const handlers = new Map<string, (event: unknown) => void>();
  const ctx = {
    backend,
    events: {
      on: (stream: string, handler: (event: unknown) => void) => {
        handlers.set(stream, handler);
        return Object.assign(() => {}, { ready: Promise.resolve() });
      },
    },
    fail: vi.fn(),
  } as unknown as PluginContext;
  return { ctx, handlers };
}

const sent = (verb: string) =>
  vi.mocked(invokeBackend).mock.calls.filter(([wire]) => wire === `nexus.${verb}`).map(([, args]) => args as Record<string, unknown>);
const order = () => vi.mocked(invokeBackend).mock.calls.map(([wire]) => String(wire).replace(/^nexus\./, ""));
const flush = async () => { await vi.advanceTimersByTimeAsync(0); };
const subscriber = (runtimeId: string) => ({
  binding: { gatewayUrl: gateway, agentId: "a", runtimeId },
  onSeed: () => {}, onEvent: () => {}, onRestart: () => {}, onFailed: () => {},
});

/** Hold every cleanup slot of the seam with observe_stop calls that never answer. */
function fillCleanupLane(ctx: PluginContext, hold: Set<string>) {
  for (let index = 0; index < PLUGIN_BACKEND_MAX_CLEANUP; index += 1) {
    hold.add(`held-${index}`);
    void ctx.backend.invoke("observe_stop", { name: `held-${index}` }, { cleanup: `held-${index}` });
  }
}

describe("the runtime watch hub keeps an owed unwatch", () => {
  it("a refused runtime_unwatch is retried until it is sent, not forgotten", async () => {
    vi.useFakeTimers();
    let refusals = 1;
    vi.mocked(invokeBackend).mockImplementation((async (wire: string) => {
      if (wire === "nexus.runtime_unwatch" && refusals-- > 0) throw busy();
      return { ok: true };
    }) as never);
    const { ctx } = seamCtx();
    const release = acquireRuntimeWatch(ctx, { gatewayUrl: gateway, agentId: "a" }, 1, subscriber("s"));
    await flush();
    const [watch] = sent("runtime_watch");
    release!();
    retireIdleRuntimeWatchesForTests(ctx);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent("runtime_unwatch").map((args) => args.watchId)).toEqual([watch!.watchId, watch!.watchId]);
  });

  it("a new watch is not started ahead of an owed unwatch", async () => {
    vi.useFakeTimers();
    const hold = new Set<string>();
    const answers: Array<() => void> = [];
    vi.mocked(invokeBackend).mockImplementation(((wire: string, args: Record<string, unknown>) => {
      if (wire === "nexus.observe_stop" && hold.has(String(args.name))) {
        return new Promise((resolve) => { answers.push(() => resolve({ ok: true })); });
      }
      return Promise.resolve({ ok: true });
    }) as never);
    const { ctx } = seamCtx();
    const first = acquireRuntimeWatch(ctx, { gatewayUrl: gateway, agentId: "a1" }, 1, subscriber("s"));
    await flush();
    fillCleanupLane(ctx, hold);
    await flush();
    first!();
    retireIdleRuntimeWatchesForTests(ctx);
    await flush();
    expect(sent("runtime_unwatch")).toHaveLength(0);
    const second = acquireRuntimeWatch(ctx, { gatewayUrl: gateway, agentId: "a2" }, 1, subscriber("s"));
    await flush();
    expect(sent("runtime_watch").map((args) => args.agentId)).toEqual(["a1"]);
    answers.shift()!();
    await vi.advanceTimersByTimeAsync(100);
    const sequence = order().filter((verb) => verb === "runtime_watch" || verb === "runtime_unwatch");
    expect(sequence).toEqual(["runtime_watch", "runtime_unwatch", "runtime_watch"]);
    second!();
  });
});

function connected(epoch = 1): NexusSnapshot {
  return {
    sourceEpoch: epoch,
    rosterEpoch: epoch,
    status: { configured: true, connected: true, gatewayUrl: gateway, writeAuthenticated: true },
    members: [],
    threads: [],
    runtimes: [],
    avatars: new Map(),
    conversationRevisions: {},
    errors: {},
    loading: false,
  } as unknown as NexusSnapshot;
}

describe("the hook-request store keeps an owed unwatch", () => {
  it("a refused hook_requests_unwatch is retried, and the next watch waits for it", async () => {
    vi.useFakeTimers();
    let refusals = 1;
    vi.mocked(invokeBackend).mockImplementation((async (wire: string) => {
      if (wire === "nexus.hook_requests_unwatch" && refusals-- > 0) throw busy();
      return { ok: true };
    }) as never);
    const { ctx } = seamCtx();
    const store = new HookRequestStore(ctx);
    try {
      store.reconcile(connected());
      const one = { gatewayUrl: gateway, agentId: "a_one", sessionId: "s_one" };
      const two = { gatewayUrl: gateway, agentId: "a_two", sessionId: "s_two" };
      const releaseOne = store.watchLane(one);
      await flush();
      const [watchOne] = sent("hook_requests_watch");
      expect(watchOne?.sessionId).toBe("s_one");
      releaseOne();
      await flush();
      const releaseTwo = store.watchLane(two);
      await flush();
      // The first unwatch was refused: it is still owed, so lane two waits.
      expect(sent("hook_requests_watch").map((args) => args.sessionId)).toEqual(["s_one"]);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(sent("hook_requests_unwatch").map((args) => args.watchId)).toEqual([watchOne!.watchId, watchOne!.watchId]);
      expect(sent("hook_requests_watch").map((args) => args.sessionId)).toEqual(["s_one", "s_two"]);
      releaseTwo();
    } finally {
      store.dispose();
    }
  });
});

describe("observer cleanup keys carry the node", () => {
  it("two nodes with the same session id: their cleanups do not supersede each other", async () => {
    vi.useFakeTimers();
    const hold = new Set<string>();
    const answers: Array<() => void> = [];
    vi.mocked(invokeBackend).mockImplementation(((_wire: string, args: Record<string, unknown>) => {
      if (hold.has(String(args.name))) return new Promise((resolve) => { answers.push(() => resolve({ ok: true })); });
      return Promise.resolve({ ok: true });
    }) as never);
    const { ctx } = seamCtx();
    fillCleanupLane(ctx, hold);
    await flush();
    const identity = { name: "vertex", agentId: "a_vertex", sessionId: "s_same", gateway };
    const keyA = observerCleanupKey({ ...identity, node: "box-a" });
    const keyB = observerCleanupKey({ ...identity, node: "box-b" });
    expect(keyA).not.toBe(keyB);
    const parkA = ctx.backend.invoke("observe_park", { ...identity, node: "box-a" }, { cleanup: keyA });
    const parkB = ctx.backend.invoke("observe_park", { ...identity, node: "box-b" }, { cleanup: keyB });
    while (answers.length > 0) { answers.shift()!(); await flush(); }
    await parkA; await parkB;
    expect(sent("observe_park").map((args) => args.node)).toEqual(["box-a", "box-b"]);
    // Without a node (a local lane) the key is unchanged in shape: one lane, one key.
    expect(observerCleanupKey(identity)).toBe(observerCleanupKey({ ...identity, node: undefined }));
  });
});
