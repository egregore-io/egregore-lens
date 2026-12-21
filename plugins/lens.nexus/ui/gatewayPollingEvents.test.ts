/** regression tests: eliminate Gateway polling & roster.changed amplification storms. */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginContext } from "./plugin-api";
import { NexusStore } from "./store";
import { routeRosterChanged } from "./nexusLanes";
import {
  clearPeerLinksCache,
  ensurePeerLinksCached,
  notifyPeerLinksChanged,
} from "./linksApi";

function makeStore(options?: ConstructorParameters<typeof NexusStore>[1]) {
  const calls: string[] = [];
  const invoke = vi.fn(async (verb: string) => {
    calls.push(verb);
    if (verb === "status") {
      return {
        configured: true,
        connected: true,
        gatewayUrl: "http://127.0.0.1:4100",
        writeAuthenticated: true,
        localOperatorName: "Supervisor",
        localOperatorProject: "egregore",
      };
    }
    if (verb === "threads") {
      return { threads: [{ name: "general", members: ["alpha"] }] };
    }
    if (verb === "members") {
      return {
        members: [
          {
            agentId: "a_1",
            identity: "id-1",
            name: "alpha",
            sessionId: "s_1",
            agent: "claude",
            presence: "online",
          },
        ],
      };
    }
    if (verb === "runtimes") {
      return {
        runtimes: [
          {
            agentId: "a_1",
            runtimeId: "s_1",
            harness: "claude",
            active: true,
          },
        ],
        authoritative: true,
      };
    }
    throw new Error(`unexpected verb: ${verb}`);
  });
  const ctx = {
    backend: { invoke },
    events: { on: () => () => {} },
    fail: vi.fn(),
  } as unknown as PluginContext;
  const store = new NexusStore(ctx, options);
  return { store, invoke, calls };
}

describe("event-driven roster coalescing and scoped refresh", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    clearPeerLinksCache();
  });

  afterEach(() => {
    vi.useRealTimers();
    clearPeerLinksCache();
  });

  it("coalesces roster.changed echoes of inline fleet.event status updates and skips status/threads", async () => {
    const { store, calls } = makeStore({
      statusCoalesceMs: 0,
      inlineStatusEchoWindowMs: 2_000,
      rosterStatusEchoCoalesceMs: 15_000,
      rosterStructuralDebounceMs: 350,
      statusFallbackRevalidateMs: 60_000,
      threadsFallbackRevalidateMs: 60_000,
    });

    await store.refresh();
    calls.length = 0;

    // Simulate 10 rapid presence.changed + roster.changed pairs over 10 seconds
    // (the exact Gateway handleRawLiveSignal storm from logs.db).
    for (let i = 0; i < 10; i += 1) {
      store.applyBusEvent({
        kind: "agent_lifecycle",
        lifecycle: "status",
        sessionId: "s_1",
        data: { presence: i % 2 === 0 ? "busy" : "online" },
      });
      routeRosterChanged(
        { kind: "roster_changed", keys: ["fleet-roster", "runtimes"] },
        {
          refreshFleet: (details) => store.refreshFromRosterEvent(details),
          peerLinksChanged: () => {},
        },
      );
      await vi.advanceTimersByTimeAsync(1_000);
    }

    // Inline presence already updated with ZERO Gateway calls in the first 10s!
    expect(store.getSnapshot().members[0]?.presence).toBe("online");
    expect(calls).toEqual([]);

    // At 15s, one single scoped reconciliation fires — skipping status and threads!
    await vi.advanceTimersByTimeAsync(5_000);
    expect(calls).toEqual(["members", "runtimes"]);
    expect(calls).not.toContain("status");
    expect(calls).not.toContain("threads");
    store.dispose();
  });

  it("short-circuits a pending echo timer when a structural roster.changed arrives", async () => {
    const { store, calls } = makeStore({
      statusCoalesceMs: 0,
      inlineStatusEchoWindowMs: 2_000,
      rosterStatusEchoCoalesceMs: 15_000,
      rosterStructuralDebounceMs: 350,
      statusFallbackRevalidateMs: 60_000,
      threadsFallbackRevalidateMs: 60_000,
    });

    await store.refresh();
    calls.length = 0;

    // Start a 15s echo timer after an inline status patch.
    store.applyBusEvent({
      kind: "agent_lifecycle",
      lifecycle: "status",
      sessionId: "s_1",
      data: { presence: "busy" },
    });
    store.refreshFromRosterEvent({ keys: ["fleet-roster", "runtimes"], resync: false });

    // 3s later (outside echo window), a structural threads/roster change arrives -> fires in 350ms.
    await vi.advanceTimersByTimeAsync(3_000);
    expect(calls).toEqual([]);
    store.refreshFromRosterEvent({ keys: ["threads"], resync: false });

    await vi.advanceTimersByTimeAsync(350);
    expect(calls).toEqual(["threads", "members", "runtimes"]);
    expect(calls).not.toContain("status");
    store.dispose();
  });

  it("resync: true forces an immediate full refresh including status and threads", async () => {
    const { store, calls } = makeStore({
      statusCoalesceMs: 0,
      rosterStatusEchoCoalesceMs: 15_000,
      rosterStructuralDebounceMs: 350,
    });

    await store.refresh();
    calls.length = 0;

    store.refreshFromRosterEvent({ keys: ["fleet-roster", "runtimes"], resync: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toEqual(["status", "threads", "members", "runtimes"]);
    store.dispose();
  });

  it("throttles repeated fleet.event status ticks for an unknown sessionId", async () => {
    const { store, calls } = makeStore({
      statusCoalesceMs: 0,
      unknownSessionRefreshCooldownMs: 30_000,
    });

    await store.refresh();
    calls.length = 0;

    // First sighting of unknown s_ephemeral triggers 1 refresh.
    store.applyBusEvent({
      kind: "agent_lifecycle",
      lifecycle: "status",
      sessionId: "s_ephemeral",
      data: { presence: "busy" },
    });
    await vi.advanceTimersByTimeAsync(0);
    const afterFirst = calls.length;
    expect(afterFirst).toBe(4);

    // 20 more status ticks for the same non-member session within 25s trigger 0 extra refreshes!
    for (let i = 0; i < 20; i += 1) {
      await vi.advanceTimersByTimeAsync(1_000);
      store.applyBusEvent({
        kind: "agent_lifecycle",
        lifecycle: "status",
        sessionId: "s_ephemeral",
        data: { presence: i % 2 === 0 ? "online" : "busy" },
      });
    }
    expect(calls.length).toBe(afterFirst);
    store.dispose();
  });

  it("ensurePeerLinksCached uses slow fallback TTL instead of 15s polling and refreshes immediately on peer-links.changed", async () => {
    const invoke = vi.fn(async () => ({ node: "workstation", links: [] }));
    const backend = { invoke: invoke as <T = unknown>(verb: string, args?: Record<string, unknown>) => Promise<T> };

    ensurePeerLinksCached(backend, "http://127.0.0.1:4100", "scope-1");
    await vi.advanceTimersByTimeAsync(0);
    expect(invoke).toHaveBeenCalledTimes(1);

    // 60 seconds later (previously polled every 15s!): still cached, 0 calls!
    await vi.advanceTimersByTimeAsync(60_000);
    ensurePeerLinksCached(backend, "http://127.0.0.1:4100", "scope-1");
    await vi.advanceTimersByTimeAsync(0);
    expect(invoke).toHaveBeenCalledTimes(1);

    // Gateway pushes peer-links.changed via lens.nexus/link -> immediately invalidates cache!
    notifyPeerLinksChanged();
    ensurePeerLinksCached(backend, "http://127.0.0.1:4100", "scope-1");
    await vi.advanceTimersByTimeAsync(0);
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it("coalesces repeated bare fleet-roster/runtimes projection ticks without inline status echo", async () => {
    const { store, calls } = makeStore({
      statusCoalesceMs: 0,
      inlineStatusEchoWindowMs: 2_000,
      rosterStatusEchoCoalesceMs: 15_000,
      rosterRuntimeCoalesceMs: 10_000,
      rosterStructuralDebounceMs: 350,
      statusFallbackRevalidateMs: 60_000,
      threadsFallbackRevalidateMs: 60_000,
    });

    await store.refresh();
    calls.length = 0;

    // 5 bare ["fleet-roster", "runtimes"] ticks spaced 1.5s apart (no inline status patch):
    // must NOT fire every 350ms; coalesce within the 10s runtime window!
    for (let i = 0; i < 5; i += 1) {
      await vi.advanceTimersByTimeAsync(1_500);
      store.refreshFromRosterEvent({ keys: ["fleet-roster", "runtimes"], resync: false });
    }
    expect(calls).toEqual([]);

    // At 10s from the initial refresh, one single scoped refresh fires.
    await vi.advanceTimersByTimeAsync(2_500);
    expect(calls).toEqual(["members", "runtimes"]);

    // A specific agent-metadata:<id> key short-circuits the 10s window and fires in 350ms.
    calls.length = 0;
    store.refreshFromRosterEvent({ keys: ["agent-metadata:a_1"], resync: false });
    await vi.advanceTimersByTimeAsync(350);
    expect(calls).toEqual(["members"]);
    store.dispose();
  });
});
