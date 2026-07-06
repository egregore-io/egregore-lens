import { describe, expect, it, vi } from "vitest";
import type { PluginContext } from "./plugin-api";
import { NexusStore } from "./store";

function contextWith(
  responses: Record<string, unknown>,
  failing: string[] = [],
): { ctx: PluginContext; fail: ReturnType<typeof vi.fn> } {
  const fail = vi.fn();
  const ctx = {
    manifest: { id: "lens.nexus", name: "Nexus", version: "0.0.1" },
    backend: {
      invoke: vi.fn(async (verb: string) => {
        if (failing.includes(verb)) throw new Error(`${verb} boom`);
        return responses[verb];
      }),
    },
    fail,
  } as unknown as PluginContext;
  return { ctx, fail };
}

const CONNECTED = { configured: true, connected: true, gatewayUrl: "http://g" };

describe("NexusStore.refresh", () => {
  it("loads status then reads in parallel", async () => {
    const { ctx } = contextWith({
      status: CONNECTED,
      threads: { threads: [{ name: "t", members: [], lastAt: null }] },
      members: { members: [] },
      runtimes: { runtimes: [] },
    });
    const store = new NexusStore(ctx);
    await store.refresh();
    const snapshot = store.getSnapshot();
    expect(snapshot.status?.connected).toBe(true);
    expect(snapshot.threads).toHaveLength(1);
    expect(snapshot.loading).toBe(false);
  });

  it("maps avatars by the Nexus identity, not agentId", async () => {
    const { ctx } = contextWith({
      status: CONNECTED,
      threads: { threads: [] },
      members: {
        members: [
          {
            agentId: "agent-id-should-not-key-avatar",
            identity: "nexus-identity-liv",
            name: "liv",
            sessionId: "s_liv",
            agent: "claude",
            role: null,
            presence: "online",
            currentWork: null,
          },
        ],
      },
    });
    const store = new NexusStore(ctx);

    await store.refresh();

    expect(store.getSnapshot().avatars.get("nexus-identity-liv")).toEqual({
      kind: "identicon",
      identity: "nexus-identity-liv",
      seed: "nexus-identity-liv",
    });
    expect(
      store.getSnapshot().avatars.has("agent-id-should-not-key-avatar"),
    ).toBe(false);
  });

  it("gateway-down short-circuits and is a first-class state", async () => {
    const { ctx } = contextWith({
      status: { configured: true, connected: false, error: "unreachable" },
    });
    const store = new NexusStore(ctx);
    await store.refresh();
    const snapshot = store.getSnapshot();
    expect(snapshot.status?.connected).toBe(false);
    // no data reads attempted past status
    expect(
      (ctx.backend.invoke as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0]),
    ).toEqual(["status"]);
  });

  it("a failing read surfaces via ctx.fail and lands in errors", async () => {
    const { ctx, fail } = contextWith(
      {
        status: CONNECTED,
        threads: { threads: [] },
        runtimes: { runtimes: [] },
      },
      ["members"],
    );
    const store = new NexusStore(ctx);
    await store.refresh();
    expect(store.getSnapshot().errors.members).toContain("boom");
    expect(fail).toHaveBeenCalledWith("nexus.members", expect.anything());
  });

  it("notifies subscribers on every commit", async () => {
    const { ctx } = contextWith({
      status: CONNECTED,
      threads: { threads: [] },
      members: { members: [] },
      runtimes: { runtimes: [] },
    });
    const store = new NexusStore(ctx);
    const seen: boolean[] = [];
    store.subscribe(() => seen.push(store.getSnapshot().loading));
    await store.refresh();
    expect(seen[0]).toBe(true);            // loading commit
    expect(seen[seen.length - 1]).toBe(false); // settle commit
  });
});
