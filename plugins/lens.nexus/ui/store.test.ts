import { describe, expect, it, vi } from "vitest";
import type { PluginContext } from "./plugin-api";
import {
  NexusStore,
  isAgentAlreadyGoneError,
  isRosterCurrentForAuthority,
} from "./store";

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
  it("singleflights concurrent refresh callers", async () => {
    const { ctx } = contextWith({
      status: CONNECTED,
      threads: { threads: [] },
      members: { members: [] },
    });
    const store = new NexusStore(ctx);

    const first = store.refresh();
    const second = store.refresh();

    expect(second).toBe(first);
    await Promise.all([first, second]);
    expect(
      (ctx.backend.invoke as ReturnType<typeof vi.fn>).mock.calls.filter(
        ([verb]) => verb === "status",
      ),
    ).toHaveLength(1);
  });

  it("clears a rejected refresh so a later call can retry", async () => {
    const { ctx } = contextWith({
      status: CONNECTED,
      threads: { threads: [] },
      members: { members: [] },
    });
    const store = new NexusStore(ctx);
    const unsubscribe = store.subscribe(() => {
      throw new Error("render listener failed");
    });

    await expect(store.refresh()).rejects.toThrow("render listener failed");
    unsubscribe();
    await expect(store.refresh()).resolves.toBeUndefined();
    expect(
      (ctx.backend.invoke as ReturnType<typeof vi.fn>).mock.calls.filter(
        ([verb]) => verb === "status",
      ),
    ).toHaveLength(1);
  });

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

  it("reads bounded runtime rows from the same Gateway with the roster", async () => {
    const codex = { agentId: "a_app", sessionId: "s_app", name: "app", agent: "codex", role: null, presence: "online", currentWork: null };
    const rows = Array.from({ length: 600 }, (_, i) => ({
      agentId: `a_${i}`, runtimeId: `s_${i}`, active: true, presence: "online", harness: "codex", transport: "acp",
    }));
    const { ctx } = contextWith({
      status: CONNECTED,
      threads: { threads: [] },
      members: { members: [codex] },
      runtimes: { runtimes: [null, "bad", ...rows] },
    });
    const store = new NexusStore(ctx);
    await store.refresh();
    const snapshot = store.getSnapshot();
    const invoke = ctx.backend.invoke as ReturnType<typeof vi.fn>;
    expect(invoke.mock.calls.filter(([verb]) => verb === "runtimes")).toEqual([
      ["runtimes", { expectedGatewayUrl: "http://g" }],
    ]);
    expect(snapshot.runtimes).toHaveLength(512);
    expect(snapshot.runtimes[0]).toEqual(rows[0]);
    expect(snapshot.rosterEpoch).toBe(snapshot.sourceEpoch);
  });

  it("fails closed to no runtime rows without a roster error when the runtime read fails", async () => {
    const responses: Record<string, unknown> = {
      status: CONNECTED,
      threads: { threads: [] },
      members: { members: [] },
      runtimes: { runtimes: [{ agentId: "a_app", runtimeId: "s_app", active: true, presence: "online", harness: "codex", transport: "codex-appserver" }] },
    };
    const failing: string[] = [];
    const fail = vi.fn();
    const ctx = {
      backend: {
        invoke: vi.fn(async (verb: string) => {
          if (failing.includes(verb)) throw new Error(`${verb} boom`);
          return responses[verb];
        }),
      },
      fail,
    } as unknown as PluginContext;
    const store = new NexusStore(ctx);
    await store.refresh();
    expect(store.getSnapshot().runtimes).toHaveLength(1);

    failing.push("runtimes");
    await store.refresh();
    expect(store.getSnapshot().runtimes).toEqual([]);
    expect(store.getSnapshot().errors).toEqual({});
    expect(store.getSnapshot().rosterEpoch).toBe(store.getSnapshot().sourceEpoch);

    failing.length = 0;
    responses.runtimes = { ok: true };
    await store.refresh();
    expect(store.getSnapshot().runtimes).toEqual([]);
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
      (ctx.backend.invoke as ReturnType<typeof vi.fn>).mock.calls.map(
        (c) => c[0],
      ),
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
    expect(seen[0]).toBe(true); // loading commit
    expect(seen[seen.length - 1]).toBe(false); // settle commit
  });
});

describe("NexusStore.applyBusEvent", () => {
  const memberRow = (sessionId: string, presence: string) => ({
    agentId: `a_${sessionId}`,
    identity: `id-${sessionId}`,
    name: sessionId.replace("s_", ""),
    sessionId,
    agent: "claude",
    role: null,
    presence,
    currentWork: null,
  });

  async function loadedStore(members: unknown[]) {
    const { ctx } = contextWith({
      status: CONNECTED,
      threads: { threads: [] },
      members: { members },
    });
    const store = new NexusStore(ctx);
    await store.refresh();
    return { store, ctx };
  }

  it("patches the matching member's presence on a status event", async () => {
    const { store } = await loadedStore([
      memberRow("s_iris", "online"),
      memberRow("s_otto", "online"),
    ]);
    store.applyBusEvent({
      kind: "agent_lifecycle",
      lifecycle: "status",
      sessionId: "s_iris",
      data: { presence: "offline" },
    });
    const members = store.getSnapshot().members;
    expect(members.find((m) => m.sessionId === "s_iris")?.presence).toBe(
      "offline",
    );
    expect(members.find((m) => m.sessionId === "s_otto")?.presence).toBe(
      "online",
    );
  });

  it("patches presence and top-level current work on a live status event", async () => {
    const { store } = await loadedStore([memberRow("s_iris", "online")]);
    store.applyBusEvent({
      kind: "agent_lifecycle",
      lifecycle: "status",
      sessionId: "s_iris",
      currentWork: "reviewing websocket delivery",
      data: { presence: "busy" },
    });

    expect(store.getSnapshot().members[0]).toEqual(
      expect.objectContaining({
        presence: "busy",
        currentWork: "reviewing websocket delivery",
      }),
    );
  });

  it("re-reads the roster when status introduces an unknown session", async () => {
    const { store, ctx } = await loadedStore([]);
    const invoke = ctx.backend.invoke as ReturnType<typeof vi.fn>;
    invoke.mockImplementation(async (verb: string) => {
      if (verb === "status") return CONNECTED;
      if (verb === "threads") return { threads: [] };
      if (verb === "members") {
        return { members: [memberRow("s_bob", "online")] };
      }
      throw new Error(`unexpected ${verb}`);
    });
    invoke.mockClear();

    store.applyBusEvent({
      kind: "agent_lifecycle",
      lifecycle: "status",
      sessionId: "s_bob",
      data: { presence: "online" },
    });

    await vi.waitFor(() => {
      expect(
        store.getSnapshot().members.map((member) => member.sessionId),
      ).toEqual(["s_bob"]);
    });
    expect(
      invoke.mock.calls.filter(([verb]) => verb === "status"),
    ).toHaveLength(1);
  });

  it("invalidates only the thread or DM named by a pushed message fact", async () => {
    const { store } = await loadedStore([]);

    store.applyBusEvent({ kind: "message", thread: "core-leads" });
    store.applyBusEvent({ kind: "message", dm: "paul" });
    store.applyBusEvent({ kind: "message", thread: "core-leads" });
    store.applyBusEvent({ kind: "message", thread: "ticket-updates" });

    expect(store.getSnapshot().conversationRevisions).toEqual({
      "thread:core-leads": 2,
      "dm:paul": 1,
    });
  });

  it("routes DM bus events to the exact peer key when from differs from dm", async () => {
    const { store } = await loadedStore([]);

    // Self-sent outbound DM (from === dm) increments the dm field key
    store.applyBusEvent({
      kind: "message",
      dm: "earldennison",
      from: "earldennison",
    });
    // Inbound peer DM (from !== dm) increments dm:<from> without touching dm:<dm> or unrelated peers
    store.applyBusEvent({
      kind: "message",
      dm: "earldennison",
      from: "echo@earl-test",
    });
    // Legacy DM event without from still increments dm:<dm>
    store.applyBusEvent({ kind: "message", dm: "paul" });

    expect(store.getSnapshot().conversationRevisions).toEqual({
      "dm:earldennison": 1,
      "dm:echo@earl-test": 1,
      "dm:paul": 1,
    });
    expect(store.getSnapshot().conversationRevisions["dm:other@earl-test"]).toBeUndefined();
  });

  it("singleflights ordered resync lifecycle refreshes", async () => {
    const { store, ctx } = await loadedStore([memberRow("s_iris", "online")]);
    const invoke = ctx.backend.invoke as ReturnType<typeof vi.fn>;
    invoke.mockClear();

    store.applyBusEvent({ kind: "agent_lifecycle", lifecycle: "resync" });
    store.applyBusEvent({ kind: "agent_lifecycle", lifecycle: "resync" });
    await Promise.resolve();
    await Promise.resolve();

    expect(
      invoke.mock.calls.filter(([verb]) => verb === "status"),
    ).toHaveLength(1);
  });

  it("does not let a stale resync response overwrite newer live status", async () => {
    const { store, ctx } = await loadedStore([memberRow("s_iris", "online")]);
    const invoke = ctx.backend.invoke as ReturnType<typeof vi.fn>;
    let resolveMembers!: (value: {
      members: ReturnType<typeof memberRow>[];
    }) => void;
    const pendingMembers = new Promise<{
      members: ReturnType<typeof memberRow>[];
    }>((resolve) => {
      resolveMembers = resolve;
    });
    invoke.mockImplementation(async (verb: string) => {
      if (verb === "status") return CONNECTED;
      if (verb === "threads") return { threads: [] };
      if (verb === "members") return pendingMembers;
      throw new Error(`unexpected ${verb}`);
    });

    store.applyBusEvent({ kind: "agent_lifecycle", lifecycle: "resync" });
    await Promise.resolve();
    await Promise.resolve();
    store.applyBusEvent({
      kind: "agent_lifecycle",
      lifecycle: "status",
      sessionId: "s_iris",
      currentWork: "new live work",
      data: { presence: "busy" },
    });
    resolveMembers({ members: [memberRow("s_iris", "offline")] });
    await Promise.resolve();
    await Promise.resolve();

    expect(store.getSnapshot().members[0]).toEqual(
      expect.objectContaining({
        presence: "busy",
        currentWork: "new live work",
      }),
    );
  });

  it("keeps runtime subagents in sync on lifecycle status and does not resurrect stale subagents on presence-only events during refresh", async () => {
    const child = { id: "sub-1", who: "worker", startedAt: 1_000, live: true };
    let serverRuntimes = [
      {
        agentId: "a_s_iris",
        runtimeId: "s_iris",
        active: true,
        presence: "online",
        harness: "claude",
        subagents: [child],
      },
    ];
    let serverMembers = [{ ...memberRow("s_iris", "online"), subagents: [child] }];
    let holdMembers = false;
    let releaseMembers!: () => void;
    const { ctx } = contextWith({});
    (ctx.backend.invoke as ReturnType<typeof vi.fn>).mockImplementation(async (verb: string) => {
      if (verb === "status") return CONNECTED;
      if (verb === "threads") return { threads: [] };
      if (verb === "members") {
        if (holdMembers) {
          await new Promise<void>((resolve) => {
            releaseMembers = resolve;
          });
        }
        return { members: serverMembers };
      }
      if (verb === "runtimes") return { runtimes: serverRuntimes };
      throw new Error(`unexpected ${verb}`);
    });
    const store = new NexusStore(ctx);
    await store.refresh();

    // Seed an earlier subagents patch before refresh starts.
    store.applyBusEvent({
      kind: "agent_lifecycle",
      lifecycle: "status",
      sessionId: "s_iris",
      data: { subagents: [child] },
    });

    // Next refresh observes empty subagents (child finished), while a presence-only event arrives in flight.
    serverMembers = [{ ...memberRow("s_iris", "online"), subagents: [] }];
    serverRuntimes = [{ ...serverRuntimes[0]!, subagents: [] }];
    holdMembers = true;
    const pending = store.refresh();
    await vi.waitFor(() => expect(typeof releaseMembers).toBe("function"));

    store.applyBusEvent({
      kind: "agent_lifecycle",
      lifecycle: "status",
      sessionId: "s_iris",
      data: { presence: "busy" },
    });
    releaseMembers();
    await pending;

    expect(store.getSnapshot().members[0]?.presence).toBe("busy");
    expect(store.getSnapshot().members[0]?.subagents).toEqual([]);
    expect(store.getSnapshot().runtimes[0]?.subagents).toEqual([]);
  });

  it("does not commit when a known member status is unchanged", async () => {
    const { store } = await loadedStore([memberRow("s_iris", "online")]);
    const listener = vi.fn();
    store.subscribe(listener);
    store.applyBusEvent({
      kind: "agent_lifecycle",
      lifecycle: "status",
      sessionId: "s_iris",
      data: { presence: "online" },
    });
    expect(listener).not.toHaveBeenCalled();
  });

  it("re-reads the roster on spawned/removed (shape changes)", async () => {
    const { store, ctx } = await loadedStore([memberRow("s_iris", "online")]);
    const invoke = ctx.backend.invoke as ReturnType<typeof vi.fn>;
    invoke.mockClear();
    store.applyBusEvent({
      kind: "agent_lifecycle",
      lifecycle: "spawned",
      sessionId: "s_new",
    });
    await Promise.resolve();
    expect(invoke).toHaveBeenCalledWith("status");
  });

  it("re-reads the roster on revive/death/rename transitions", async () => {
    // The daemon's revival path emits `started`/`resume` and its death path
    // `stopped`/`offline` — none carry a presence payload. Ignoring them froze the
    // rail on stale "offline" rows after every daemon restart (2026-07-11) while the
    // REST roster said online.
    for (const lifecycle of [
      "started",
      "resume",
      "stopped",
      "offline",
      "rename",
    ]) {
      const { store, ctx } = await loadedStore([
        memberRow("s_iris", "offline"),
      ]);
      const invoke = ctx.backend.invoke as ReturnType<typeof vi.fn>;
      invoke.mockClear();
      store.applyBusEvent({
        kind: "agent_lifecycle",
        lifecycle,
        sessionId: "s_iris",
      });
      await Promise.resolve();
      expect(
        invoke,
        `lifecycle=${lifecycle} must trigger a roster re-read`,
      ).toHaveBeenCalledWith("status");
    }
  });

  it("ignores malformed events", async () => {
    const { store } = await loadedStore([memberRow("s_iris", "online")]);
    store.applyBusEvent({});
    store.applyBusEvent({ kind: "agent_lifecycle", lifecycle: "status" });
    store.applyBusEvent({
      kind: "agent_lifecycle",
      lifecycle: "status",
      sessionId: "s_iris",
    });
    expect(
      store.getSnapshot().members.find((m) => m.sessionId === "s_iris")
        ?.presence,
    ).toBe("online");
  });
});

// Earl 2026-11-25: "weird flickering here in the nexus dashboard". A refresh
// that brings back what is already shown must change nothing a view can see:
// no loading flash, no new snapshot, no new list or row identities.
describe("NexusStore.refresh with unchanged data", () => {
  const STATUS = {
    configured: true, connected: true, gatewayUrl: "http://g", writeAuthenticated: true,
    localOperatorName: "Earl Tan", localOperatorProject: "default",
  };
  const THREADS = [
    { name: "Nexus", members: ["Earl Tan", "trisha"], lastAt: 10 },
    { name: "nexus-team", members: ["Earl Tan"], lastAt: 20 },
  ];
  const MEMBERS = [
    { agentId: "a_trisha", identity: "id-trisha", name: "trisha", sessionId: "s_1", agent: "claude", role: null, presence: "online", currentWork: null },
    { agentId: "a_paul", identity: "id-paul", name: "paul", sessionId: "s_2", agent: "codex", role: null, presence: "busy", currentWork: "T-241" },
  ];
  // Every answer is a fresh copy, as the bridge delivers it.
  function freshContext(answers: { status: unknown; threads: unknown; members: unknown }) {
    const invoke = vi.fn(async (verb: string) =>
      JSON.parse(JSON.stringify(verb === "status" ? answers.status : verb === "threads" ? { threads: answers.threads } : { members: answers.members })));
    return { manifest: { id: "lens.nexus" }, backend: { invoke }, fail: vi.fn() } as unknown as PluginContext;
  }

  it("publishes nothing and keeps every identity", async () => {
    const store = new NexusStore(freshContext({ status: STATUS, threads: THREADS, members: MEMBERS }));
    await store.refresh();
    const before = store.getSnapshot();
    const listener = vi.fn();
    store.subscribe(listener);
    await store.refresh();
    await store.refresh();
    expect(listener).not.toHaveBeenCalled();
    const after = store.getSnapshot();
    expect(after).toBe(before);
    expect(after.status).toBe(before.status);
    expect(after.threads).toBe(before.threads);
    expect(after.members).toBe(before.members);
    expect(after.avatars).toBe(before.avatars);
  });

  it("never shows a loading state once data is shown", async () => {
    const store = new NexusStore(freshContext({ status: STATUS, threads: THREADS, members: MEMBERS }));
    await store.refresh();
    const loading: boolean[] = [];
    store.subscribe(() => loading.push(store.getSnapshot().loading));
    const answers = { status: STATUS, threads: THREADS, members: [{ ...MEMBERS[0], presence: "busy" }, MEMBERS[1]] };
    const changing = new NexusStore(freshContext(answers));
    await changing.refresh();
    const seen: boolean[] = [];
    changing.subscribe(() => seen.push(changing.getSnapshot().loading));
    answers.members = MEMBERS;
    await changing.refresh();
    expect(seen).toEqual([false]);
    expect(loading).toEqual([]);
  });

  it("keeps the rows that did not change when one row changes", async () => {
    const answers = { status: STATUS, threads: THREADS, members: MEMBERS };
    const store = new NexusStore(freshContext(answers));
    await store.refresh();
    const before = store.getSnapshot();
    answers.members = [MEMBERS[0]!, { ...MEMBERS[1]!, presence: "online", currentWork: null }];
    await store.refresh();
    const after = store.getSnapshot();
    expect(after.members).not.toBe(before.members);
    expect(after.members[0]).toBe(before.members[0]);
    expect(after.members[1]).not.toBe(before.members[1]);
    expect(after.members[1]?.presence).toBe("online");
    expect(after.threads).toBe(before.threads);
    expect(after.status).toBe(before.status);
  });
});


it("confirms topic loss through status and ignores foreign or malformed signals", async () => {
  const {ctx} = contextWith({status:CONNECTED,threads:{threads:[]},members:{members:[]}});
  const store = new NexusStore(ctx);
  await store.refresh();
  const calls = vi.mocked(ctx.backend.invoke).mock.calls.length;
  store.applyBusEvent({kind:"gateway_connection",gatewayUrl:"http://other",state:"disconnected"});
  store.applyBusEvent({kind:"gateway_connection",state:"disconnected"});
  store.applyBusEvent({kind:"gateway_connection",gatewayUrl:CONNECTED.gatewayUrl,state:"connected"});
  expect(vi.mocked(ctx.backend.invoke).mock.calls).toHaveLength(calls);
  store.applyBusEvent({kind:"gateway_connection",gatewayUrl:CONNECTED.gatewayUrl,state:"disconnected"});
  await store.refresh(); // joins the read initiated by the transport event
  expect(store.getSnapshot().status?.connected).toBe(true);
  expect(store.getSnapshot().gatewayOffline).toBe(false);
});

describe("T-601 deleted-agent tombstones and error classification", () => {
  it("immediately removes a retired ghost by exact (agentId, sessionId) and prevents resurrection across stale refreshes", async () => {
    const staleOrbit = {
      agentId: "a_orbit",
      sessionId: "s_bc454e219cda42158e1f6a5d64b4e311",
      name: "orbit",
      agent: "codex",
      role: null,
      presence: "offline",
      currentWork: null,
    };
    const otherAgent = {
      agentId: "a_trisha",
      sessionId: "s_trisha",
      name: "trisha",
      agent: "claude",
      role: null,
      presence: "online",
      currentWork: null,
    };
    let serverMembers = [staleOrbit, otherAgent];
    const ctx = {
      manifest: { id: "lens.nexus", name: "Nexus", version: "0.0.1" },
      backend: {
        invoke: vi.fn(async (verb: string) => {
          if (verb === "status") return CONNECTED;
          if (verb === "threads") return { threads: [] };
          if (verb === "members") return { members: serverMembers };
          if (verb === "runtimes") return { runtimes: [] };
          return undefined;
        }),
      },
      fail: vi.fn(),
    } as unknown as PluginContext;
    const store = new NexusStore(ctx);
    await store.refresh();
    expect(store.getSnapshot().members.map((m) => m.name)).toEqual(["orbit", "trisha"]);

    store.retireDeletedAgent({
      gatewayUrl: "http://g",
      agentId: staleOrbit.agentId,
      sessionId: staleOrbit.sessionId,
    });
    expect(store.getSnapshot().members.map((m) => m.name)).toEqual(["trisha"]);

    // Gateway /api/v1/members?includeOffline=true still returns the stale ghost.
    await store.refresh();
    expect(store.getSnapshot().members.map((m) => m.name)).toEqual(["trisha"]);

    // A brand-new agent reusing the display name "orbit" with new IDs MUST appear.
    const freshOrbit = {
      agentId: "a_orbit_new",
      sessionId: "s_orbit_new",
      name: "orbit",
      agent: "codex",
      role: null,
      presence: "online",
      currentWork: null,
    };
    serverMembers = [staleOrbit, freshOrbit, otherAgent];
    await store.refresh();
    expect(store.getSnapshot().members.map((m) => `${m.name}:${m.sessionId}`)).toEqual([
      "orbit:s_orbit_new",
      "trisha:s_trisha",
    ]);

    // Once Gateway stops returning the stale ghost, its tombstone is pruned.
    serverMembers = [freshOrbit, otherAgent];
    await store.refresh();
    expect(store.getSnapshot().members.map((m) => `${m.name}:${m.sessionId}`)).toEqual([
      "orbit:s_orbit_new",
      "trisha:s_trisha",
    ]);
  });

  it("keeps a durable deleted agent hidden across stale session rollover while keeping replacement visible", async () => {
    const staleHugo = {
      agentId: "a_hugo",
      sessionId: "s_hugo",
      name: "hugo",
      agent: "claude",
      role: null,
      presence: "offline",
      currentWork: null,
    };
    const rolledOverHugo = {
      ...staleHugo,
      sessionId: "s_hugo_new",
    };
    const replacementHugo = {
      agentId: "a_hugo_new",
      sessionId: "s_hugo_rep",
      name: "hugo",
      agent: "claude",
      role: null,
      presence: "online",
      currentWork: null,
    };
    let serverMembers = [staleHugo];
    const ctx = {
      manifest: { id: "lens.nexus", name: "Nexus", version: "0.0.1" },
      backend: {
        invoke: vi.fn(async (verb: string) => {
          if (verb === "status") return CONNECTED;
          if (verb === "threads") return { threads: [] };
          if (verb === "members") return { members: serverMembers };
          if (verb === "runtimes") return { runtimes: [] };
          return undefined;
        }),
      },
      fail: vi.fn(),
    } as unknown as PluginContext;
    const store = new NexusStore(ctx);
    await store.refresh();

    store.retireDeletedAgent({
      gatewayUrl: "http://g",
      agentId: staleHugo.agentId,
      sessionId: staleHugo.sessionId,
    });
    expect(store.getSnapshot().members).toEqual([]);

    // Stale roster advances sessionId while retaining deleted agentId: must stay hidden.
    serverMembers = [rolledOverHugo, replacementHugo];
    await store.refresh();
    expect(store.getSnapshot().members.map((m) => m.agentId)).toEqual(["a_hugo_new"]);

    // Subsequent refresh still hides rolled-over deleted agentId (tombstone was not pruned).
    serverMembers = [rolledOverHugo];
    await store.refresh();
    expect(store.getSnapshot().members).toEqual([]);

    // Once the same deleted durable agent proved the rollover session,
    // a trailing roster row for that session cannot revive it without its ID.
    const ownerlessRollover = {
      ...rolledOverHugo,
      agentId: null,
    } as unknown as typeof rolledOverHugo;
    serverMembers = [ownerlessRollover, replacementHugo];
    await store.refresh();
    expect(store.getSnapshot().members.map((m) => m.agentId)).toEqual(["a_hugo_new"]);
  });

  it("does not allow an ownerless sessionId tombstone to shadow a real agent with a durable agentId", async () => {
    const ownerless = {
      agentId: null,
      sessionId: "s_shared",
      name: "ghost",
      agent: "codex",
      role: null,
      presence: "offline",
      currentWork: null,
    };
    const realAgent = {
      agentId: "a_real",
      sessionId: "s_shared",
      name: "ghost",
      agent: "codex",
      role: null,
      presence: "online",
      currentWork: null,
    };
    let serverMembers: Array<Record<string, unknown>> = [ownerless];
    const ctx = {
      manifest: { id: "lens.nexus", name: "Nexus", version: "0.0.1" },
      backend: {
        invoke: vi.fn(async (verb: string) => {
          if (verb === "status") return CONNECTED;
          if (verb === "threads") return { threads: [] };
          if (verb === "members") return { members: serverMembers };
          if (verb === "runtimes") return { runtimes: [] };
          return undefined;
        }),
      },
      fail: vi.fn(),
    } as unknown as PluginContext;
    const store = new NexusStore(ctx);
    await store.refresh();

    store.retireDeletedAgent({
      gatewayUrl: "http://g",
      agentId: null,
      sessionId: "s_shared",
    });
    expect(store.getSnapshot().members).toEqual([]);

    serverMembers = [realAgent];
    await store.refresh();
    expect(store.getSnapshot().members.map((m) => m.agentId)).toEqual(["a_real"]);
  });

  it("keeps a trailing ownerless row for the exact deleted session hidden without hiding other ownerless sessions", async () => {
    const durableHugo = {
      agentId: "a_hugo",
      sessionId: "s_hugo",
      name: "hugo",
      agent: "claude",
      role: null,
      presence: "offline",
      currentWork: null,
    };
    const trailingOwnerlessSameSession = {
      agentId: null,
      sessionId: "s_hugo",
      name: "hugo",
      agent: "claude",
      role: null,
      presence: "offline",
      currentWork: null,
    };
    const otherOwnerlessSession = {
      agentId: null,
      sessionId: "s_other",
      name: "other",
      agent: "codex",
      role: null,
      presence: "online",
      currentWork: null,
    };
    let serverMembers: Array<Record<string, unknown>> = [durableHugo];
    const ctx = {
      manifest: { id: "lens.nexus", name: "Nexus", version: "0.0.1" },
      backend: {
        invoke: vi.fn(async (verb: string) => {
          if (verb === "status") return CONNECTED;
          if (verb === "threads") return { threads: [] };
          if (verb === "members") return { members: serverMembers };
          if (verb === "runtimes") return { runtimes: [] };
          return undefined;
        }),
      },
      fail: vi.fn(),
    } as unknown as PluginContext;
    const store = new NexusStore(ctx);
    await store.refresh();

    store.retireDeletedAgent({
      gatewayUrl: "http://g",
      agentId: durableHugo.agentId,
      sessionId: durableHugo.sessionId,
    });
    expect(store.getSnapshot().members).toEqual([]);

    // Ownerless row carrying exact deleted sessionId stays hidden; other ownerless session stays visible.
    serverMembers = [trailingOwnerlessSameSession, otherOwnerlessSession];
    await store.refresh();
    expect(store.getSnapshot().members.map((m) => m.sessionId)).toEqual(["s_other"]);

    // Subsequent refresh still suppresses exact deleted session (tombstone was not pruned).
    serverMembers = [trailingOwnerlessSameSession];
    await store.refresh();
    expect(store.getSnapshot().members).toEqual([]);
  });

  it("classifies only positive agent-specific absence errors as idempotent delete success", () => {
    expect(isAgentAlreadyGoneError(new Error("That agent no longer exists"))).toBe(true);
    expect(
      isAgentAlreadyGoneError(
        new Error(
          "Error invoking remote method 'lens:invoke': Error: nexus.delete_agent: That agent no longer exists",
        ),
      ),
    ).toBe(true);
    expect(isAgentAlreadyGoneError(new Error("agent a_orbit no longer exists"))).toBe(true);
    expect(isAgentAlreadyGoneError(new Error("agent not found"))).toBe(true);
    expect(isAgentAlreadyGoneError(new Error("agent_not_found"))).toBe(true);
    expect(
      isAgentAlreadyGoneError(new Error('nexus gateway 404 on /api/v1/agents/orbit: {"error":"agent absent"}')),
    ).toBe(true);
    expect(isAgentAlreadyGoneError(new Error("RPC error -32003: agent not found"))).toBe(true);
    expect(isAgentAlreadyGoneError({ code: "agent_not_found" })).toBe(true);
    expect(isAgentAlreadyGoneError({ status: "not_found", resource: "agent" })).toBe(true);
    expect(isAgentAlreadyGoneError({ code: "not_found", resource: "agent" })).toBe(true);

    // Generic 404 / missing route / bare not_found / RPC method-not-found / auth / 5xx / transport errors MUST stay failures.
    expect(
      isAgentAlreadyGoneError(
        new Error(
          'nexus gateway 404 on /api/v1/agents/a_hugo: {"error":{"code":"not_found","message":"no route for DELETE /api/v1/agents/a_hugo"}}',
        ),
      ),
    ).toBe(false);
    expect(isAgentAlreadyGoneError(new Error("not_found"))).toBe(false);
    expect(isAgentAlreadyGoneError(new Error("404"))).toBe(false);
    expect(isAgentAlreadyGoneError(new Error("RPC error -32601: method not found"))).toBe(false);
    expect(isAgentAlreadyGoneError({ status: 404 })).toBe(false);
    expect(isAgentAlreadyGoneError({ code: "not_found" })).toBe(false);
    expect(isAgentAlreadyGoneError({ code: -32003 })).toBe(false);
    expect(isAgentAlreadyGoneError(new Error("nexus gateway 403 on /api/v1/agents/orbit: forbidden"))).toBe(false);
    expect(isAgentAlreadyGoneError(new Error("nexus gateway 401 on /api/v1/agents/orbit: unauthorized"))).toBe(false);
    expect(isAgentAlreadyGoneError(new Error("nexus gateway 409 on /api/v1/agents/orbit: conflict"))).toBe(false);
    expect(isAgentAlreadyGoneError(new Error("nexus gateway 502 on /api/v1/agents/orbit: bad gateway"))).toBe(false);
    expect(isAgentAlreadyGoneError(new Error("nexus gateway 503 on /api/v1/agents/orbit: unavailable"))).toBe(false);
    expect(
      isAgentAlreadyGoneError(
        new Error("nexus gateway unreachable at http://127.0.0.1:4040: connect ECONNREFUSED"),
      ),
    ).toBe(false);
    expect(isAgentAlreadyGoneError(new Error("Nexus Gateway returned an invalid agent lifecycle result"))).toBe(false);
    expect(isAgentAlreadyGoneError({ status: 403, code: "not_found" })).toBe(false);
  });

  it("advances sourceEpoch and invalidates stale roster when same-Gateway sourceGeneration rotates", async () => {
    let sourceGeneration = "gen-1";
    let holdMembers = false;
    const pendingMembers: { release?: () => void } = {};
    const ctx = {
      manifest: { id: "lens.nexus", name: "Nexus", version: "0.0.1" },
      backend: {
        invoke: vi.fn(async (verb: string) => {
          if (verb === "status") {
            return {
              ...CONNECTED,
              writeAuthenticated: true,
              localOperatorName: "earl",
              localOperatorProject: "default",
              sourceGeneration,
            };
          }
          if (verb === "threads") return { threads: [] };
          if (verb === "members") {
            if (holdMembers) {
              await new Promise<void>((resolve) => {
                pendingMembers.release = resolve;
              });
            }
            return {
              members: [
                {
                  agentId: "a_hugo",
                  sessionId: "s_hugo",
                  name: "hugo",
                  agent: "claude",
                  role: null,
                  presence: "online",
                  currentWork: null,
                },
              ],
            };
          }
          if (verb === "runtimes") return { runtimes: [] };
          return undefined;
        }),
      },
      fail: vi.fn(),
    } as unknown as PluginContext;
    const store = new NexusStore(ctx);
    await store.refresh();
    const epoch1 = store.getSnapshot().sourceEpoch;
    expect(epoch1).toBeGreaterThan(0);
    expect(isRosterCurrentForAuthority(store.getSnapshot())).toBe(true);

    // Same gatewayUrl, writeAuthenticated, localOperatorName, localOperatorProject;
    // ONLY sourceGeneration rotates.
    sourceGeneration = "gen-2";
    holdMembers = true;
    const refreshing = store.refresh();
    await vi.waitFor(() => {
      expect(store.getSnapshot().sourceEpoch).toBeGreaterThan(epoch1!);
    });
    expect(store.getSnapshot().rosterEpoch).toBeNull();
    expect(isRosterCurrentForAuthority(store.getSnapshot())).toBe(false);

    pendingMembers.release?.();
    await refreshing;
    expect(isRosterCurrentForAuthority(store.getSnapshot())).toBe(true);
    expect(store.getSnapshot().status?.sourceGeneration).toBe("gen-2");
    expect(store.getSnapshot().rosterEpoch).toBe(store.getSnapshot().sourceEpoch);
  });

  it("ignores cross-gateway bus events and resets conversationRevisions when gatewayUrl changes", async () => {
    let gatewayUrl = "http://gateway-a";
    const ctx = {
      events: { on: () => () => {} },
      backend: {
        invoke: vi.fn(async (verb: string) => {
          if (verb === "status") {
            return {
              configured: true,
              connected: true,
              writeAuthenticated: true,
              gatewayUrl,
            };
          }
          if (verb === "threads") return { threads: [] };
          if (verb === "members") return { members: [] };
          if (verb === "runtimes") return { runtimes: [] };
          return {};
        }),
      },
      fail: vi.fn(),
    } as unknown as PluginContext;

    const store = new NexusStore(ctx);
    await store.refresh();

    // Matching gateway increments revision; foreign gateway is ignored.
    store.applyBusEvent({
      kind: "message",
      dm: "bob@laptop",
      gatewayUrl: "http://gateway-a/",
    });
    store.applyBusEvent({
      kind: "message",
      dm: "bob@laptop",
      gatewayUrl: "http://gateway-b",
    });
    expect(store.getSnapshot().conversationRevisions).toEqual({
      "dm:bob@laptop": 1,
    });

    // Switching gatewayUrl clears prior conversationRevisions.
    gatewayUrl = "http://gateway-b";
    await store.refresh();
    expect(store.getSnapshot().conversationRevisions).toEqual({});
  });

  it("runs one coalesced follow-up refresh when resync or refresh arrives mid-fetch and picks up Vox@agent-box online", async () => {
    let fetchCount = 0;
    let firstMembersGate: { resolve: (value: { members: unknown[] }) => void } | null = null;
    const staleVox = {
      agentId: "a_vox",
      sessionId: "s_vox",
      name: "Vox@agent-box",
      agent: "claude",
      role: null,
      presence: "offline",
      currentWork: null,
      remote: true,
      node: "agent-box",
      remoteName: "Vox",
    };
    const onlineVox = {
      ...staleVox,
      presence: "online",
    };
    const ctx = {
      manifest: { id: "lens.nexus", name: "Nexus", version: "0.0.1" },
      backend: {
        invoke: vi.fn(async (verb: string) => {
          if (verb === "status") return CONNECTED;
          if (verb === "threads") return { threads: [] };
          if (verb === "runtimes") return { runtimes: [] };
          if (verb === "members") {
            fetchCount += 1;
            if (fetchCount === 1) {
              return new Promise<{ members: unknown[] }>((resolve) => {
                firstMembersGate = { resolve };
              });
            }
            return { members: [onlineVox] };
          }
          throw new Error(`unexpected ${verb}`);
        }),
      },
      fail: vi.fn(),
    } as unknown as PluginContext;

    const store = new NexusStore(ctx);
    const firstRefresh = store.refresh();
    await vi.waitFor(() => expect(firstMembersGate).not.toBeNull());

    // Mid-fetch invalidations: resync + multiple concurrent refresh() calls coalesce into 1 follow-up pass.
    store.applyBusEvent({ kind: "agent_lifecycle", lifecycle: "resync" });
    store.applyBusEvent({ kind: "agent_lifecycle", lifecycle: "resync" });
    const followUpA = store.refresh();
    const followUpB = store.refresh();
    expect(followUpB).toBe(followUpA);

    // Release the first fetch with stale offline Vox@agent-box.
    firstMembersGate!.resolve({ members: [staleVox] });
    await firstRefresh;
    await Promise.all([followUpA, followUpB]);

    expect(fetchCount).toBe(2);
    expect(store.getSnapshot().members).toEqual([
      expect.objectContaining({
        name: "Vox@agent-box",
        presence: "online",
        node: "agent-box",
      }),
    ]);
  });

  it("clears pending follow-up refresh cleanly on dispose", async () => {
    let membersCalls = 0;
    let firstMembersGate: { resolve: (value: { members: unknown[] }) => void } | null = null;
    const ctx = {
      manifest: { id: "lens.nexus", name: "Nexus", version: "0.0.1" },
      backend: {
        invoke: vi.fn(async (verb: string) => {
          if (verb === "status") return CONNECTED;
          if (verb === "threads") return { threads: [] };
          if (verb === "runtimes") return { runtimes: [] };
          if (verb === "members") {
            membersCalls += 1;
            if (membersCalls === 1) {
              return new Promise<{ members: unknown[] }>((resolve) => {
                firstMembersGate = { resolve };
              });
            }
            return { members: [] };
          }
          throw new Error(`unexpected ${verb}`);
        }),
      },
      fail: vi.fn(),
    } as unknown as PluginContext;

    const store = new NexusStore(ctx);
    const first = store.refresh();
    await vi.waitFor(() => expect(firstMembersGate).not.toBeNull());

    const queued = store.refresh();
    store.dispose();
    firstMembersGate!.resolve({ members: [] });
    await Promise.all([first, queued]);

    expect(membersCalls).toBe(1);
  });

  it("ignores non-transport recovery probe rejection after dispose without revoking retained snapshot or notifying listeners", async () => {
    const verifiedStatus = {
      configured: true,
      connected: true,
      writeAuthenticated: true,
      localOperatorName: "Earl",
      localOperatorProject: "default",
      gatewayUrl: "http://g",
    };
    const retainedMember = {
      agentId: "a_vox",
      sessionId: "s_vox",
      name: "vox",
      agent: "claude",
      role: null,
      presence: "online",
      currentWork: null,
    };
    const fail = vi.fn();
    const ctx = {
      manifest: { id: "lens.nexus", name: "Nexus", version: "0.0.1" },
      backend: {
        invoke: vi.fn(async (verb: string) => {
          if (verb === "status") return verifiedStatus;
          if (verb === "threads") return { threads: [] };
          if (verb === "members") return { members: [retainedMember] };
          if (verb === "runtimes") return { runtimes: [] };
          throw new Error(`unexpected ${verb}`);
        }),
      },
      fail,
    } as unknown as PluginContext;

    const store = new NexusStore(ctx);
    await store.refresh();

    let probeStarted = false;
    let rejectProbe!: (error: Error) => void;
    const probePending = new Promise<void>((_resolve, reject) => {
      rejectProbe = reject;
    });
    const epoch = store.getSnapshot().sourceEpoch;
    const held = store.reportGatewayFailure(
      new Error("nexus gateway unreachable at http://g: ECONNREFUSED"),
      "http://g",
      epoch,
      {
        key: "session:s_vox",
        sessionId: "s_vox",
        read: () => {
          probeStarted = true;
          return probePending;
        },
      },
    );
    expect(held).toBe(true);
    expect(store.getSnapshot().gatewayOffline).toBe(true);

    const listener = vi.fn();
    store.subscribe(listener);
    const snapshotBeforeDispose = store.getSnapshot();
    fail.mockClear();

    const recoveryRefresh = store.refresh();
    await vi.waitFor(() => expect(probeStarted).toBe(true));

    store.dispose();
    rejectProbe(new Error("403 forbidden non-transport"));
    await recoveryRefresh;

    expect(listener).not.toHaveBeenCalled();
    expect(fail).not.toHaveBeenCalled();
    expect(store.getSnapshot()).toBe(snapshotBeforeDispose);
    expect(store.getSnapshot().gatewayOffline).toBe(true);
    expect(store.getSnapshot().members).toEqual([retainedMember]);
  });
});

describe("NexusStore live status coalescing (T-1154)", () => {
  const memberRow = (sessionId: string, presence: string) => ({
    agentId: `a_${sessionId}`,
    identity: `id-${sessionId}`,
    name: sessionId.replace("s_", ""),
    sessionId,
    agent: "claude",
    role: null,
    presence,
    currentWork: null,
  });

  it("commits leading edge immediately and coalesces burst status events into one trailing commit", async () => {
    vi.useFakeTimers();
    try {
      const { ctx } = contextWith({
        status: CONNECTED,
        threads: { threads: [] },
        members: { members: [memberRow("s_iris", "online"), memberRow("s_otto", "online")] },
      });
      const store = new NexusStore(ctx, { statusCoalesceMs: 160 });
      await store.refresh();

      const commits = vi.fn();
      store.subscribe(commits);

      // Leading edge commits synchronously.
      store.applyBusEvent({
        kind: "agent_lifecycle",
        lifecycle: "status",
        sessionId: "s_iris",
        currentWork: "step 0",
        data: { presence: "busy" },
      });
      expect(commits).toHaveBeenCalledTimes(1);
      expect(store.getSnapshot().members.find((m) => m.sessionId === "s_iris")?.currentWork).toBe("step 0");

      // Rapid burst within the coalescing window buffers without committing on every event.
      for (let i = 1; i <= 10; i++) {
        store.applyBusEvent({
          kind: "agent_lifecycle",
          lifecycle: "status",
          sessionId: i % 2 === 0 ? "s_iris" : "s_otto",
          currentWork: `step ${i}`,
          data: { presence: i % 2 === 0 ? "busy" : "online" },
        });
      }
      expect(commits).toHaveBeenCalledTimes(1);

      // Trailing edge flushes all latest values in one commit.
      vi.advanceTimersByTime(160);
      expect(commits).toHaveBeenCalledTimes(2);
      expect(store.getSnapshot().members.find((m) => m.sessionId === "s_iris")?.currentWork).toBe("step 10");
      expect(store.getSnapshot().members.find((m) => m.sessionId === "s_otto")?.currentWork).toBe("step 9");
    } finally {
      vi.useRealTimers();
    }
  });

  it("discards buffered status patches when an agent is retired or the store is disposed", async () => {
    vi.useFakeTimers();
    try {
      const { ctx } = contextWith({
        status: CONNECTED,
        threads: { threads: [] },
        members: { members: [memberRow("s_iris", "online"), memberRow("s_otto", "online")] },
      });
      const store = new NexusStore(ctx, { statusCoalesceMs: 160 });
      await store.refresh();

      const commits = vi.fn();
      store.subscribe(commits);

      store.applyBusEvent({
        kind: "agent_lifecycle",
        lifecycle: "status",
        sessionId: "s_iris",
        currentWork: "leading",
        data: { presence: "busy" },
      });
      store.applyBusEvent({
        kind: "agent_lifecycle",
        lifecycle: "status",
        sessionId: "s_iris",
        currentWork: "buffered-before-delete",
        data: { presence: "busy" },
      });
      expect(commits).toHaveBeenCalledTimes(1);

      store.retireDeletedAgent({ agentId: "a_s_iris", sessionId: "s_iris" });
      expect(store.getSnapshot().members.some((m) => m.sessionId === "s_iris")).toBe(false);
      const commitsAfterRetire = commits.mock.calls.length;

      vi.advanceTimersByTime(200);
      expect(commits).toHaveBeenCalledTimes(commitsAfterRetire);
      expect(store.getSnapshot().members.some((m) => m.sessionId === "s_iris")).toBe(false);

      // Buffered patch before dispose must never fire after dispose.
      store.applyBusEvent({
        kind: "agent_lifecycle",
        lifecycle: "status",
        sessionId: "s_otto",
        currentWork: "leading-otto",
        data: { presence: "busy" },
      });
      store.applyBusEvent({
        kind: "agent_lifecycle",
        lifecycle: "status",
        sessionId: "s_otto",
        currentWork: "buffered-before-dispose",
        data: { presence: "busy" },
      });
      const commitsBeforeDispose = commits.mock.calls.length;
      store.dispose();
      vi.advanceTimersByTime(200);
      expect(commits).toHaveBeenCalledTimes(commitsBeforeDispose);
    } finally {
      vi.useRealTimers();
    }
  });

  it("notifies only the changed agent via subscribeAgent and skips subscribeFleetStructure on volatile status patches (T-1154/T-1159)", async () => {
    const { ctx } = contextWith({
      status: CONNECTED,
      threads: { threads: [] },
      members: { members: [memberRow("s_iris", "online"), memberRow("s_otto", "online")] },
    });
    const store = new NexusStore(ctx, { statusCoalesceMs: 0 });
    await store.refresh();

    const onStructure = vi.fn();
    const onIris = vi.fn();
    const onOtto = vi.fn();
    const unsubStructure = store.subscribeFleetStructure(onStructure);
    const unsubIris = store.subscribeAgent({ sessionId: "s_iris", agentId: "a_s_iris", name: "iris" }, onIris);
    const unsubOtto = store.subscribeAgent({ sessionId: "s_otto", agentId: "a_s_otto", name: "otto" }, onOtto);

    // Volatile status patch on iris notifies ONLY iris (not otto, not fleet structure).
    store.applyBusEvent({
      kind: "agent_lifecycle",
      lifecycle: "status",
      sessionId: "s_iris",
      currentWork: "triaging",
      data: { presence: "busy" },
    });
    expect(onIris).toHaveBeenCalledTimes(1);
    expect(onOtto).not.toHaveBeenCalled();
    expect(onStructure).not.toHaveBeenCalled();

    // Conversation revision bump does not notify agent or fleet structure subscribers.
    store.applyBusEvent({ kind: "message", thread: "lens" });
    expect(onIris).toHaveBeenCalledTimes(1);
    expect(onOtto).not.toHaveBeenCalled();
    expect(onStructure).not.toHaveBeenCalled();

    // Structural agent deletion notifies structure + affected agent.
    store.retireDeletedAgent({ agentId: "a_s_iris", sessionId: "s_iris" });
    expect(onStructure).toHaveBeenCalledTimes(1);
    expect(onIris).toHaveBeenCalledTimes(2);
    expect(onOtto).not.toHaveBeenCalled();

    unsubStructure();
    unsubIris();
    unsubOtto();
  });

  it("advances getStructureVersion and getAgentVersion unconditionally even with zero active subscribers (render-to-subscribe race)", async () => {
    const { ctx } = contextWith({
      status: CONNECTED,
      threads: { threads: [] },
      members: { members: [memberRow("s_iris", "online"), memberRow("s_otto", "online")] },
    });
    const store = new NexusStore(ctx, { statusCoalesceMs: 0 });
    await store.refresh();

    const irisSelector = { sessionId: "s_iris", agentId: "a_s_iris", name: "iris" };
    const ottoSelector = { sessionId: "s_otto", agentId: "a_s_otto", name: "otto" };
    const s0 = store.getStructureVersion();
    const i0 = store.getAgentVersion(irisSelector);
    const o0 = store.getAgentVersion(ottoSelector);

    // Mutate iris BEFORE any subscriber attaches (simulates mutation between render & useSyncExternalStore subscribe).
    store.applyBusEvent({
      kind: "agent_lifecycle",
      lifecycle: "status",
      sessionId: "s_iris",
      currentWork: "working",
      data: { presence: "busy" },
    });
    expect(store.getStructureVersion()).toBe(s0);
    expect(store.getAgentVersion(irisSelector)).not.toBe(i0);
    expect(store.getAgentVersion(ottoSelector)).toBe(o0);

    // Structural change advances structure version even with zero listeners attached.
    store.retireDeletedAgent({ agentId: "a_s_iris", sessionId: "s_iris" });
    expect(store.getStructureVersion()).toBeGreaterThan(s0);
    expect(store.getAgentVersion(ottoSelector)).toBe(o0);
  });
});
