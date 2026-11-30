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
      memberRow("s_indigo", "online"),
      memberRow("s_osprey", "online"),
    ]);
    store.applyBusEvent({
      kind: "agent_lifecycle",
      lifecycle: "status",
      sessionId: "s_indigo",
      data: { presence: "offline" },
    });
    const members = store.getSnapshot().members;
    expect(members.find((m) => m.sessionId === "s_indigo")?.presence).toBe(
      "offline",
    );
    expect(members.find((m) => m.sessionId === "s_osprey")?.presence).toBe(
      "online",
    );
  });

  it("patches presence and top-level current work on a live status event", async () => {
    const { store } = await loadedStore([memberRow("s_indigo", "online")]);
    store.applyBusEvent({
      kind: "agent_lifecycle",
      lifecycle: "status",
      sessionId: "s_indigo",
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
        return { members: [memberRow("s_bravo", "online")] };
      }
      throw new Error(`unexpected ${verb}`);
    });
    invoke.mockClear();

    store.applyBusEvent({
      kind: "agent_lifecycle",
      lifecycle: "status",
      sessionId: "s_bravo",
      data: { presence: "online" },
    });

    await vi.waitFor(() => {
      expect(
        store.getSnapshot().members.map((member) => member.sessionId),
      ).toEqual(["s_bravo"]);
    });
    expect(
      invoke.mock.calls.filter(([verb]) => verb === "status"),
    ).toHaveLength(1);
  });

  it("invalidates only the thread or DM named by a pushed message fact", async () => {
    const { store } = await loadedStore([]);

    store.applyBusEvent({ kind: "message", thread: "core-leads" });
    store.applyBusEvent({ kind: "message", dm: "prism" });
    store.applyBusEvent({ kind: "message", thread: "core-leads" });
    store.applyBusEvent({ kind: "message", thread: "ticket-updates" });

    expect(store.getSnapshot().conversationRevisions).toEqual({
      "thread:core-leads": 2,
      "dm:prism": 1,
    });
  });

  it("singleflights ordered resync lifecycle refreshes", async () => {
    const { store, ctx } = await loadedStore([memberRow("s_indigo", "online")]);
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
    const { store, ctx } = await loadedStore([memberRow("s_indigo", "online")]);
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
      sessionId: "s_indigo",
      currentWork: "new live work",
      data: { presence: "busy" },
    });
    resolveMembers({ members: [memberRow("s_indigo", "offline")] });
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
        agentId: "a_s_indigo",
        runtimeId: "s_indigo",
        active: true,
        presence: "online",
        harness: "claude",
        subagents: [child],
      },
    ];
    let serverMembers = [{ ...memberRow("s_indigo", "online"), subagents: [child] }];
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
      sessionId: "s_indigo",
      data: { subagents: [child] },
    });

    // Next refresh observes empty subagents (child finished), while a presence-only event arrives in flight.
    serverMembers = [{ ...memberRow("s_indigo", "online"), subagents: [] }];
    serverRuntimes = [{ ...serverRuntimes[0]!, subagents: [] }];
    holdMembers = true;
    const pending = store.refresh();
    await vi.waitFor(() => expect(typeof releaseMembers).toBe("function"));

    store.applyBusEvent({
      kind: "agent_lifecycle",
      lifecycle: "status",
      sessionId: "s_indigo",
      data: { presence: "busy" },
    });
    releaseMembers();
    await pending;

    expect(store.getSnapshot().members[0]?.presence).toBe("busy");
    expect(store.getSnapshot().members[0]?.subagents).toEqual([]);
    expect(store.getSnapshot().runtimes[0]?.subagents).toEqual([]);
  });

  it("does not commit when a known member status is unchanged", async () => {
    const { store } = await loadedStore([memberRow("s_indigo", "online")]);
    const listener = vi.fn();
    store.subscribe(listener);
    store.applyBusEvent({
      kind: "agent_lifecycle",
      lifecycle: "status",
      sessionId: "s_indigo",
      data: { presence: "online" },
    });
    expect(listener).not.toHaveBeenCalled();
  });

  it("re-reads the roster on spawned/removed (shape changes)", async () => {
    const { store, ctx } = await loadedStore([memberRow("s_indigo", "online")]);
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
        memberRow("s_indigo", "offline"),
      ]);
      const invoke = ctx.backend.invoke as ReturnType<typeof vi.fn>;
      invoke.mockClear();
      store.applyBusEvent({
        kind: "agent_lifecycle",
        lifecycle,
        sessionId: "s_indigo",
      });
      await Promise.resolve();
      expect(
        invoke,
        `lifecycle=${lifecycle} must trigger a roster re-read`,
      ).toHaveBeenCalledWith("status");
    }
  });

  it("ignores malformed events", async () => {
    const { store } = await loadedStore([memberRow("s_indigo", "online")]);
    store.applyBusEvent({});
    store.applyBusEvent({ kind: "agent_lifecycle", lifecycle: "status" });
    store.applyBusEvent({
      kind: "agent_lifecycle",
      lifecycle: "status",
      sessionId: "s_indigo",
    });
    expect(
      store.getSnapshot().members.find((m) => m.sessionId === "s_indigo")
        ?.presence,
    ).toBe("online");
  });
});

// Owner 2026-11-25: "weird flickering here in the nexus dashboard". A refresh
// that brings back what is already shown must change nothing a view can see:
// no loading flash, no new snapshot, no new list or row identities.
describe("NexusStore.refresh with unchanged data", () => {
  const STATUS = {
    configured: true, connected: true, gatewayUrl: "http://g", writeAuthenticated: true,
    localOperatorName: "Operator", localOperatorProject: "default",
  };
  const THREADS = [
    { name: "Nexus", members: ["Operator", "triage"], lastAt: 10 },
    { name: "nexus-team", members: ["Operator"], lastAt: 20 },
  ];
  const MEMBERS = [
    { agentId: "a_triage", identity: "id-triage", name: "triage", sessionId: "s_1", agent: "claude", role: null, presence: "online", currentWork: null },
    { agentId: "a_prism", identity: "id-prism", name: "prism", sessionId: "s_2", agent: "codex", role: null, presence: "busy", currentWork: "T-241" },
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
