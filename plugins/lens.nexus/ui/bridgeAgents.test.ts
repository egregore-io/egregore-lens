// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import {
  BridgeAgentsController,
  LOCAL_BRIDGE_AUTHORITY,
  LOCAL_NODE_ADDRESS_STORAGE_KEY,
  MAX_BUFFERED_AGENT_EVENTS,
  applyBridgeAgentStatusFrame,
  bridgeAgentToMember,
  bridgeAgentToRuntime,
  bridgeRosterToFleet,
  canBridgeTakeOverLocalNode,
  isBridgeOnlyAuthority,
  isLocalGatewayAuthority,
  parseBridgeAgentsRoster,
  parseBridgeWhoami,
  writePersistedLocalNodeAddress,
} from "./bridgeAgents";
import { BridgeLiveHub, type BridgeLiveTransport } from "./bridgeChatReader";
import {
  BRIDGE_SWITCH_KEYS,
  anyBridgeKindEnabled,
  isBridgeFeatureEnabled,
  setBridgeFeatureEnabled,
} from "./bridgeSwitches";
import { isLivePresence, isSignInRequiredPresence, isStartingPresence, presenceBucket, presenceLabel } from "./model";
import { isRosterCurrentForAuthority, NexusStore } from "./store";
import { resolveCurrentAgentOpenAuthority } from "./components/AgentContextMenu";
import { selectAgentWaitingItems } from "./agentSessionSelectors";
import { RailUnreadTracker } from "./railUnread";
import { LaneInboxReads } from "./laneInboxReads";
import { normalizeLocalCacheGateway } from "./localChatCache";
import { acquireRuntimeWatch } from "./runtimeWatchHub";
import { NexusUi } from "./runtime";
import { ComposerDraft, composerDraftRegistry } from "@/ui/features/chat/composer/ComposerDraft";
import type { PluginContext } from "./plugin-api";

type EmitFn = Parameters<BridgeLiveTransport["onEvent"]>[0];

function memoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key: string) => map.get(key) ?? null,
    key: (index: number) => [...map.keys()][index] ?? null,
    removeItem: (key: string) => {
      map.delete(key);
    },
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
  };
}

function createMockTransport(options?: {
  capabilities?: string[];
  onRequest?: (method: string, params?: Record<string, unknown>) => Promise<unknown>;
}) {
  const emitRef: { current: EmitFn | null } = { current: null };
  const capabilities = options?.capabilities ?? ["agents", "history", "live_wal", "send"];
  const onEventSpy = vi.fn((listener: EmitFn) => {
    emitRef.current = listener;
    return () => {
      emitRef.current = null;
    };
  });
  const requestSpy = vi.fn(async (method: string, params?: Record<string, unknown>) => {
    if (!options?.onRequest) return { ok: false as const, error: "not_implemented" };
    try {
      const result = await options.onRequest(method, params);
      return { ok: true as const, result };
    } catch (error) {
      return {
        ok: false as const,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  });
  const transport: BridgeLiveTransport = {
    async status() {
      return { available: false, reason: "connecting" };
    },
    request: requestSpy,
    onEvent: onEventSpy,
  };
  const connect = (bootId = "boot_local_1") => {
    emitRef.current?.({
      type: "status",
      status: {
        available: true,
        daemonBootId: bootId,
        capabilities,
      },
    });
    emitRef.current?.({
      type: "subscribed",
      daemonBootId: bootId,
      snapshot: null,
      replay: [],
    });
  };
  return { transport, emitRef, requestSpy, onEventSpy, connect };
}

function makeCtx(invoke: ReturnType<typeof vi.fn>): PluginContext {
  return {
    backend: { invoke },
    storage: { get: (_: string, fallback: unknown) => fallback, set: () => {} },
    events: { on: () => () => {} },
    fail: vi.fn(),
  } as unknown as PluginContext;
}

function makeStore(invoke: ReturnType<typeof vi.fn>) {
  return new NexusStore(makeCtx(invoke));
}

function makeAgent(overrides: Record<string, unknown> = {}) {
  return {
    agentId: "a_worker",
    sessionId: "s_worker",
    name: "worker",
    harness: "claude",
    mode: "headless",
    computer: "local",
    project: "default",
    avatar: null,
    presence: "online",
    currentWork: null,
    turnActive: false,
    backgroundTasks: 0,
    subagents: [],
    openQuestions: [],
    lastActiveAt: 1700000005000,
    ...overrides,
  };
}

describe("bridgeAgents", () => {
  it.each(["resubscribe", "restart", "disconnect"])("retires pending reads on %s and replays the new live frames", async change => {
    let viewer = "first";
    const mock = createMockTransport({ onRequest: async () => ({ name: viewer, project: "default", nodeId: viewer }) });
    const hub = new BridgeLiveHub(mock.transport);
    const reads: Array<(value: unknown) => void> = [];
    const update = vi.fn(), error = vi.fn();
    const controller = new BridgeAgentsController(hub, () => new Promise(resolve => reads.push(resolve)), update, error);
    controller.start();
    hub.start();
    mock.connect("first");
    viewer = "second";
    if (change === "restart") {
      controller.stop();
      controller.start();
    } else {
      if (change === "disconnect") mock.emitRef.current?.({ type: "status", status: { available: false } });
      mock.connect("second");
    }
    expect(reads).toHaveLength(2);
    const bootId = change === "restart" ? "first" : "second";
    mock.emitRef.current?.({ type: "event", event: "live.agent_status",
      data: { bootId, liveSeq: 2, agentId: "a_worker", sessionId: "s_worker", data: { presence: "busy" } } });
    reads[0]!(change === "disconnect" ? null :
      { livePosition: { bootId: "first", liveSeq: 1 }, agents: [makeAgent({ name: "old" })] });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(update).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    expect(controller.nodeId()).toBeNull();
    reads[1]!({ livePosition: { bootId, liveSeq: 1 }, agents: [makeAgent()] });
    await vi.waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    expect(update.mock.calls[0]![0]).toMatchObject({ viewer: { nodeId: "second" }, liveSeq: 2,
      members: [{ name: "worker", presence: "busy" }] });
    controller.stop();
    hub.stop();
  });

  it("defaults per-kind switches (agents, history, send) on and supports explicit per-kind opt-out", () => {
    const storage = memoryStorage();
    expect(BRIDGE_SWITCH_KEYS).toEqual({
      agents: "lens.bridge.agents",
      history: "lens.bridge.history",
      send: "lens.bridge.send",
    });
    expect(isBridgeFeatureEnabled("agents", storage)).toBe(true);
    expect(isBridgeFeatureEnabled("history", storage)).toBe(true);
    expect(isBridgeFeatureEnabled("send", storage)).toBe(true);
    expect(anyBridgeKindEnabled(storage)).toBe(true);

    // Explicitly disabling all switches prevents connecting to the bridge socket.
    const mock = createMockTransport();
    const prevElectron = window.lensElectron;
    Object.defineProperty(window, "lensElectron", {
      configurable: true,
      value: { bridgeLive: mock.transport },
    });
    const prevLocalAgents = window.localStorage.getItem(BRIDGE_SWITCH_KEYS.agents);
    window.localStorage.setItem(BRIDGE_SWITCH_KEYS.agents, "0");
    window.localStorage.setItem(BRIDGE_SWITCH_KEYS.history, "0");
    window.localStorage.setItem(BRIDGE_SWITCH_KEYS.send, "0");

    const ui = new NexusUi(
      makeCtx(vi.fn(async () => ({ configured: false, connected: false }))),
    );
    try {
      expect(ui.bridgeLive.isStarted()).toBe(false);
      expect(mock.onEventSpy).not.toHaveBeenCalled();
      expect(mock.requestSpy).not.toHaveBeenCalled();

      // Enabling the agents switch connects; disabling it stops cleanly.
      ui.setBridgeFeatureEnabled("agents", true);
      expect(ui.isBridgeFeatureEnabled("agents")).toBe(true);
      expect(ui.bridgeLive.isStarted()).toBe(true);
      expect(mock.onEventSpy).toHaveBeenCalledTimes(1);

      ui.setBridgeFeatureEnabled("agents", false);
      expect(ui.isBridgeFeatureEnabled("agents")).toBe(false);
      expect(ui.bridgeLive.isStarted()).toBe(false);
    } finally {
      ui.dispose();
      if (prevLocalAgents !== null) {
        window.localStorage.setItem(BRIDGE_SWITCH_KEYS.agents, prevLocalAgents);
      } else {
        window.localStorage.removeItem(BRIDGE_SWITCH_KEYS.agents);
      }
      window.localStorage.removeItem(BRIDGE_SWITCH_KEYS.history);
      window.localStorage.removeItem(BRIDGE_SWITCH_KEYS.send);
      Object.defineProperty(window, "lensElectron", {
        configurable: true,
        value: prevElectron,
      });
    }

    // Per-kind switches remain independent of each other.
    setBridgeFeatureEnabled("agents", false, storage);
    setBridgeFeatureEnabled("history", false, storage);
    setBridgeFeatureEnabled("send", false, storage);
    expect(anyBridgeKindEnabled(storage)).toBe(false);
    setBridgeFeatureEnabled("history", true, storage);
    expect(isBridgeFeatureEnabled("agents", storage)).toBe(false);
    expect(isBridgeFeatureEnabled("history", storage)).toBe(true);
    expect(isBridgeFeatureEnabled("send", storage)).toBe(false);
    expect(anyBridgeKindEnabled(storage)).toBe(true);
  });

  it("reads viewer identity from bridge whoami and refuses to invent a viewer when whoami fails or is incomplete", async () => {
    window.localStorage.removeItem(LOCAL_NODE_ADDRESS_STORAGE_KEY);
    expect(parseBridgeWhoami({ name: "owner", project: "workspace", nodeId: "node_1" })).toEqual({
      localOperatorName: "owner",
      localOperatorProject: "workspace",
      nodeId: "node_1",
    });
    expect(parseBridgeWhoami({ name: "owner" })).toBeNull();
    expect(parseBridgeWhoami({})).toBeNull();

    // Case 1: whoami fails -> NEVER invents "operator"/"default" or connected: true.
    const failingMock = createMockTransport({
      onRequest: async (_method, params) => {
        if (params?.method === "agents.roster") {
          return { livePosition: { bootId: "boot_no_who", liveSeq: 1 }, agents: [makeAgent()] };
        }
        throw new Error("whoami refused");
      },
    });
    const failingStore = makeStore(vi.fn());
    const failingHub = new BridgeLiveHub(failingMock.transport);
    const failingController = new BridgeAgentsController(
      failingHub,
      () => failingHub.request("core.query", { method: "agents.roster", params: {} }),
      (u) => failingStore.applyBridgeRoster(u),
      (err) => failingStore.applyBridgeRosterError(err),
    );
    failingController.start();
    failingHub.start();
    failingMock.connect("boot_no_who");

    await vi.waitFor(() => {
      expect(failingStore.getSnapshot().errors.members).toContain("whoami refused");
    });
    expect(failingStore.getSnapshot().status).toBeNull();
    expect(failingStore.getSnapshot().members).toEqual([]);
    expect(isRosterCurrentForAuthority(failingStore.getSnapshot())).toBe(false);
    failingController.stop();
    failingHub.stop();
    failingStore.dispose();

    // Case 2: whoami returns the real viewer -> NexusStore publishes that viewer (never fabricated).
    const okMock = createMockTransport({
      onRequest: async (_method, params) => {
        if (params?.method === "whoami") {
          return { name: "person", project: "main-project", nodeId: "node_local_1" };
        }
        return {
          livePosition: { bootId: "boot_who", liveSeq: 5 },
          agents: [
            makeAgent({
              openQuestions: [
                { decisionId: "dec_ask", kind: "question", title: "Approve plan?", createdAt: 1700000005000 },
              ],
            }),
          ],
        };
      },
    });
    const invoke = vi.fn(async (verb: string) => {
      if (verb === "status") {
        return { configured: true, connected: false, error: "Gateway unreachable" };
      }
      throw new Error(`Unexpected Gateway call: ${verb}`);
    });
    const okStore = makeStore(invoke);
    const okHub = new BridgeLiveHub(okMock.transport);
    const okController = new BridgeAgentsController(
      okHub,
      () => okHub.request("core.query", { method: "agents.roster", params: {} }),
      (u) => okStore.applyBridgeRoster(u),
      (err) => okStore.applyBridgeRosterError(err),
    );
    okStore.attachBridgeAgents(okController);
    okController.start();
    okHub.start();
    okMock.connect("boot_who");

    await vi.waitFor(() => {
      expect(okStore.getSnapshot().members).toHaveLength(1);
    });
    const snap = okStore.getSnapshot();
    expect(snap.status?.connected).toBe(true);
    expect(snap.status?.localOperatorName).toBe("person");
    expect(snap.status?.localOperatorProject).toBe("main-project");
    expect(isRosterCurrentForAuthority(snap)).toBe(true);
    expect(
      resolveCurrentAgentOpenAuthority({
        snapshot: snap,
        capturedGatewayUrl: snap.status?.gatewayUrl,
        capturedSourceEpoch: snap.sourceEpoch,
        member: snap.members[0]!,
      }),
    ).toEqual({
      name: "worker",
      authority: {
        agentId: "a_worker",
        sessionId: "s_worker",
        gatewayUrl: LOCAL_BRIDGE_AUTHORITY,
      },
    });
    expect(selectAgentWaitingItems([], null, snap.bridgeOpenQuestions?.["a_worker"])).toEqual([
      {
        id: "bridge:dec_ask",
        kind: "question",
        summary: "Approve plan?",
        detail: null,
        createdAt: 1700000005000,
      },
    ]);
    okController.stop();
    okHub.stop();
    okStore.dispose();
  });

  it("keeps the same local source authority, open chat, draft, and unread marks when the Gateway stops and returns", async () => {
    const localGateway = "http://127.0.0.1:4100";
    let gatewayUp = true;
    const invoke = vi.fn(async (verb: string) => {
      if (verb === "status") {
        if (gatewayUp) {
          return {
            configured: true,
            connected: true,
            nodeId: "node_local_1",
            gatewayUrl: localGateway,
            localOperatorName: "person",
            localOperatorProject: "main-project",
          };
        }
        return {
          configured: true,
          connected: false,
          nodeId: "node_local_1",
          offlineGatewayUrl: localGateway,
          error: "Gateway stopped",
        };
      }
      if (verb === "threads") return { threads: [] };
      if (verb === "members") {
        return {
          members: [
            {
              agentId: "a_worker",
              sessionId: "s_worker",
              name: "worker",
              agent: "claude",
              role: null,
              presence: "online",
              currentWork: null,
            },
          ],
        };
      }
      if (verb === "runtimes") return { runtimes: [] };
      if (verb === "rail_unread") {
        return {
          gatewayUrl: localGateway,
          marks: [
            { kind: "agent", agentId: "a_worker", sessionId: "s_worker", state: "unread", count: 3 },
          ],
        };
      }
      return {};
    });

    const ui = new NexusUi(makeCtx(invoke));
    const mock = createMockTransport({
      onRequest: async (_method, params) => {
        if (params?.method === "whoami") {
          return { name: "person", project: "main-project", nodeId: "node_local_1" };
        }
        return {
          livePosition: { bootId: "boot_same_source", liveSeq: 2 },
          agents: [makeAgent()],
        };
      },
    });
    const hub = new BridgeLiveHub(mock.transport);
    const controller = new BridgeAgentsController(
      hub,
      () => hub.request("core.query", { method: "agents.roster", params: {} }),
      (u) => ui.store.applyBridgeRoster(u),
      (err) => ui.store.applyBridgeRosterError(err),
    );
    ui.store.attachBridgeAgents(controller);

    // 1. Start on the local Gateway, open chat, save a draft, and establish an unread mark.
    await ui.store.refresh();
    const initialSnap = ui.store.getSnapshot();
    const initialEpoch = initialSnap.sourceEpoch;
    expect(initialSnap.status?.gatewayUrl).toBe(localGateway);

    const authority = { agentId: "a_worker", sessionId: "s_worker", gatewayUrl: localGateway };
    const laneKeyBefore = ui.sessionLaneKey("worker", authority);
    const draft = new ComposerDraft();
    draft.setText("unsent message in progress");
    const drafts = composerDraftRegistry(ui);
    drafts.retained.set(laneKeyBefore, { draft } as never);

    const unread = new RailUnreadTracker({
      invoke: invoke as never,
      store: ui.store,
      attended: () => false,
      flushMs: 0,
    });
    const conversation = { kind: "agent" as const, agentId: "a_worker", sessionId: "s_worker" };
    const stopTracking = unread.track(localGateway, [conversation]);
    await vi.waitFor(() => {
      expect(unread.mark(localGateway, conversation)).toEqual({ kind: "count", count: 3 });
    });

    // 2. Bridge connects, then Gateway STOPS.
    controller.start();
    hub.start();
    mock.connect("boot_same_source");
    await vi.waitFor(() => expect(controller.isActive()).toBe(true));

    gatewayUp = false;
    await ui.store.refresh();

    const duringBridgeSnap = ui.store.getSnapshot();
    expect(duringBridgeSnap.status?.connected).toBe(true);
    expect(duringBridgeSnap.status?.gatewayUrl).toBe(localGateway);
    expect(duringBridgeSnap.sourceEpoch).toBe(initialEpoch);
    expect(ui.sessionLaneKey("worker", authority)).toBe(laneKeyBefore);
    expect((drafts.retained.get(laneKeyBefore) as { draft: ComposerDraft } | undefined)?.draft.getSnapshot().text).toBe(
      "unsent message in progress",
    );
    expect(unread.mark(localGateway, conversation)).toEqual({ kind: "count", count: 3 });

    // 3. Gateway COMES BACK.
    gatewayUp = true;
    await ui.store.refresh();

    const afterReturnSnap = ui.store.getSnapshot();
    expect(afterReturnSnap.status?.gatewayUrl).toBe(localGateway);
    expect(afterReturnSnap.sourceEpoch).toBe(initialEpoch);
    expect(ui.sessionLaneKey("worker", authority)).toBe(laneKeyBefore);
    expect((drafts.retained.get(laneKeyBefore) as { draft: ComposerDraft } | undefined)?.draft.getSnapshot().text).toBe(
      "unsent message in progress",
    );
    expect(unread.mark(localGateway, conversation)).toEqual({ kind: "count", count: 3 });

    stopTracking();
    unread.dispose();
    controller.stop();
    hub.stop();
    ui.dispose();
  });

  it("matches live.agent_status strictly by agentId and sessionId so a late offline from an old session cannot overwrite a newer session", async () => {
    let rosterCalls = 0;
    const mock = createMockTransport({
      onRequest: async (_method, params) => {
        if (params?.method === "whoami") {
          return { name: "person", project: "main-project", nodeId: "node_local_1" };
        }
        rosterCalls += 1;
        return {
          livePosition: { bootId: "boot_sess", liveSeq: 10 },
          agents: [
            makeAgent({
              agentId: "a_1",
              sessionId: "s_new",
              presence: "busy",
              turnActive: true,
              currentWork: "Finishing task",
              compacting: true, compactingSince: 1700000005000,
            }),
          ],
        };
      },
    });
    const store = makeStore(vi.fn());
    const hub = new BridgeLiveHub(mock.transport);
    const controller = new BridgeAgentsController(
      hub,
      () => hub.request("core.query", { method: "agents.roster", params: {} }),
      (u) => store.applyBridgeRoster(u),
      (err) => store.applyBridgeRosterError(err),
    );
    controller.start();
    hub.start();
    mock.connect("boot_sess");

    await vi.waitFor(() => {
      expect(store.getSnapshot().members[0]?.sessionId).toBe("s_new");
    });
    expect(rosterCalls).toBe(1);

    // Late "offline" status arrives for the OLD session (s_old) of the same agentId (a_1).
    mock.emitRef.current?.({
      type: "event",
      event: "live.agent_status",
      data: {
        event: "live.agent_status",
        bootId: "boot_sess",
        liveSeq: 11,
        agentId: "a_1",
        sessionId: "s_old",
        data: { presence: "offline", turnActive: false },
      },
    });

    // Must NOT overwrite s_new to s_old or offline; triggers one authoritative refresh instead.
    expect(store.getSnapshot().members[0]?.sessionId).toBe("s_new");
    expect(store.getSnapshot().members[0]?.presence).toBe("busy");
    await vi.waitFor(() => expect(rosterCalls).toBe(2));
    expect(store.getSnapshot().members[0]?.sessionId).toBe("s_new");
    expect(store.getSnapshot().members[0]?.presence).toBe("busy");

    expect(store.getSnapshot().members[0]?.compactingSince).toBe(1700000005000);
    // Matching agentId + sessionId (s_new) DOES update in place without refetching.
    mock.emitRef.current?.({
      type: "event",
      event: "live.agent_status",
      data: {
        event: "live.agent_status",
        bootId: "boot_sess",
        liveSeq: 12,
        agentId: "a_1",
        sessionId: "s_new",
        data: { presence: "online", turnActive: false, currentWork: null, compacting: false },
      },
    });
    await vi.waitFor(() => {
      expect(store.getSnapshot().members[0]?.presence).toBe("online");
    });
    expect(rosterCalls).toBe(2);
    expect(store.getSnapshot().members[0]?.compacting).toBe(false);
    expect(store.getSnapshot().runtimes[0]?.compactingSince).toBeNull();

    controller.stop();
    hub.stop();
    store.dispose();
  });

  it("surfaces failed roster reads in errors.members without pretending the list is empty, while an empty roster succeeds cleanly", async () => {
    let shouldFail = true;
    const mock = createMockTransport({
      onRequest: async (_method, params) => {
        if (params?.method === "whoami") {
          return { name: "person", project: "main-project", nodeId: "node_local_1" };
        }
        if (shouldFail) {
          throw new Error("bridge core unavailable");
        }
        return {
          livePosition: { bootId: "boot_err", liveSeq: 2 },
          agents: [],
        };
      },
    });
    const store = makeStore(vi.fn());
    const hub = new BridgeLiveHub(mock.transport);
    const controller = new BridgeAgentsController(
      hub,
      () => hub.request("core.query", { method: "agents.roster", params: {} }),
      (u) => store.applyBridgeRoster(u),
      (err) => store.applyBridgeRosterError(err),
    );
    controller.start();
    hub.start();
    mock.connect("boot_err");

    // Failure: errors.members is populated, roster is NOT marked current/empty.
    await vi.waitFor(() => {
      expect(store.getSnapshot().errors.members).toContain("bridge core unavailable");
    });
    expect(isRosterCurrentForAuthority(store.getSnapshot())).toBe(false);

    // Retry succeeds with an honestly empty list: errors.members clears, roster IS current and empty.
    shouldFail = false;
    await controller.refresh();
    expect(store.getSnapshot().errors.members).toBeUndefined();
    expect(store.getSnapshot().members).toEqual([]);
    expect(isRosterCurrentForAuthority(store.getSnapshot())).toBe(true);

    controller.stop();
    hub.stop();
    store.dispose();
  });

  it("re-reads agents.roster once when buffered live events overflow 500 instead of silently dropping changes", async () => {
    let resolveFirst!: (value: unknown) => void;
    let rosterCalls = 0;
    const mock = createMockTransport({
      onRequest: async (_method, params) => {
        if (params?.method === "whoami") {
          return { name: "person", project: "main-project", nodeId: "node_local_1" };
        }
        rosterCalls += 1;
        if (rosterCalls === 1) {
          return new Promise((resolve) => {
            resolveFirst = resolve;
          });
        }
        return {
          livePosition: { bootId: "boot_ovf", liveSeq: 600 },
          agents: [makeAgent({ presence: "busy", currentWork: "Recovered after overflow" })],
        };
      },
    });
    const store = makeStore(vi.fn());
    const hub = new BridgeLiveHub(mock.transport);
    const controller = new BridgeAgentsController(
      hub,
      () => hub.request("core.query", { method: "agents.roster", params: {} }),
      (u) => store.applyBridgeRoster(u),
      (err) => store.applyBridgeRosterError(err),
    );
    controller.start();
    hub.start();
    mock.connect("boot_ovf");

    // Flood more than MAX_BUFFERED_AGENT_EVENTS (500) live frames while the initial read is in flight.
    for (let seq = 1; seq <= MAX_BUFFERED_AGENT_EVENTS + 5; seq += 1) {
      mock.emitRef.current?.({
        type: "event",
        event: "live.agent_status",
        data: {
          event: "live.agent_status",
          bootId: "boot_ovf",
          liveSeq: seq,
          agentId: "a_worker",
          sessionId: "s_worker",
          data: { presence: "busy", currentWork: `step ${seq}` },
        },
      });
    }

    resolveFirst({
      livePosition: { bootId: "boot_ovf", liveSeq: 1 },
      agents: [makeAgent({ presence: "online" })],
    });

    await vi.waitFor(() => {
      expect(store.getSnapshot().members[0]?.currentWork).toBe("Recovered after overflow");
    });
    expect(rosterCalls).toBe(2);

    controller.stop();
    hub.stop();
    store.dispose();
  });

  it("remembers unknown targets missing from a fresh roster so repeated frames do not re-query until the next list", async () => {
    let rosterCalls = 0;
    const mock = createMockTransport({
      onRequest: async (_method, params) => {
        if (params?.method === "whoami") {
          return { name: "person", project: "main-project", nodeId: "node_local_1" };
        }
        rosterCalls += 1;
        return {
          livePosition: { bootId: "boot_unk", liveSeq: rosterCalls * 10 },
          agents: [makeAgent()],
        };
      },
    });
    const store = makeStore(vi.fn());
    const hub = new BridgeLiveHub(mock.transport);
    const controller = new BridgeAgentsController(
      hub,
      () => hub.request("core.query", { method: "agents.roster", params: {} }),
      (u) => store.applyBridgeRoster(u),
      (err) => store.applyBridgeRosterError(err),
    );
    controller.start();
    hub.start();
    mock.connect("boot_unk");

    await vi.waitFor(() => expect(rosterCalls).toBe(1));

    // Frame 1 for an unknown agent triggers ONE roster refresh.
    mock.emitRef.current?.({
      type: "event",
      event: "live.agent_status",
      data: {
        event: "live.agent_status",
        bootId: "boot_unk",
        liveSeq: 11,
        agentId: "a_ghost",
        sessionId: "s_ghost",
        data: { presence: "offline" },
      },
    });
    await vi.waitFor(() => expect(rosterCalls).toBe(2));

    // Frames 2 and 3 for the same absent target must NOT trigger another refresh.
    mock.emitRef.current?.({
      type: "event",
      event: "live.agent_status",
      data: {
        event: "live.agent_status",
        bootId: "boot_unk",
        liveSeq: 21,
        agentId: "a_ghost",
        sessionId: "s_ghost",
        data: { presence: "offline" },
      },
    });
    mock.emitRef.current?.({
      type: "event",
      event: "live.agent_status",
      data: {
        event: "live.agent_status",
        bootId: "boot_unk",
        liveSeq: 22,
        agentId: "a_ghost",
        sessionId: "s_ghost",
        data: { presence: "offline" },
      },
    });
    await Promise.resolve();
    expect(rosterCalls).toBe(2);

    // After the next fresh list arrives (e.g. gap/refresh), the suppression resets cleanly.
    await controller.refresh();
    expect(rosterCalls).toBe(3);
    mock.emitRef.current?.({
      type: "event",
      event: "live.agent_status",
      data: {
        event: "live.agent_status",
        bootId: "boot_unk",
        liveSeq: 35,
        agentId: "a_ghost",
        sessionId: "s_ghost",
        data: { presence: "online" },
      },
    });
    await vi.waitFor(() => expect(rosterCalls).toBe(4));

    controller.stop();
    hub.stop();
    store.dispose();
  });

  it("keeps a good agent list in use while a failed read is repeated, and says so only after the last try", async () => {
    vi.useFakeTimers();
    let reads = 0;
    let broken = false;
    const mock = createMockTransport({
      onRequest: async (_method, params) => {
        if (params?.method === "whoami") return { name: "person", project: "main-project", nodeId: "node_local_1" };
        reads += 1;
        if (broken) throw new Error("no answer");
        return { livePosition: { bootId: "boot_again", liveSeq: 1 }, agents: [makeAgent()] };
      },
    });
    const store = makeStore(vi.fn());
    const hub = new BridgeLiveHub(mock.transport);
    const controller = new BridgeAgentsController(
      hub,
      () => hub.request("core.query", { method: "agents.roster", params: {} }),
      (u) => store.applyBridgeRoster(u),
      (err) => store.applyBridgeRosterError(err),
    );
    store.attachBridgeAgents({
      isActive: () => controller.isActive(),
      nodeId: () => controller.nodeId(),
      refresh: () => controller.refresh(),
    });
    const usable = () => isRosterCurrentForAuthority(store.getSnapshot());
    try {
      controller.start();
      hub.start();
      mock.connect("boot_again");
      await vi.advanceTimersByTimeAsync(0);
      expect(usable()).toBe(true);

      broken = true;
      await controller.refresh();
      expect(usable()).toBe(true);
      broken = false;
      const before = reads;
      await vi.advanceTimersByTimeAsync(250);
      expect(reads).toBe(before + 1);
      expect(usable()).toBe(true);

      broken = true;
      await controller.refresh();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(store.getSnapshot().errors.members).toContain("no answer");
    } finally {
      controller.stop();
      hub.stop();
      store.dispose();
      vi.useRealTimers();
    }
  });

  it("replaces read-only Gateway recording when the local roster takes over after upgrade", async () => {
    const viewer = { localOperatorName: "person", localOperatorProject: "default", nodeId: "local" };
    const store = makeStore(vi.fn(async (verb: string) => verb === "status"
      ? { ...viewer, configured: true, connected: true, gatewayUrl: "http://127.0.0.1:4100",
          recordingMode: "gateway", writeAuthenticated: false, sourceGeneration: "old-gateway" }
      : { members: [], threads: [], runtimes: [] }));
    try {
      await store.refresh();
      expect(store.getSnapshot().status?.recordingMode).toBe("gateway");
      store.attachBridgeAgents({
        isActive: () => true,
        isSendReady: () => true,
        nodeId: () => viewer.nodeId,
        refresh: async () => {},
      });
      store.applyBridgeRoster(bridgeRosterToFleet(parseBridgeAgentsRoster({
        livePosition: { bootId: "boot", liveSeq: 1 }, agents: [makeAgent()],
      })!, viewer));
      expect(store.getSnapshot().status).toMatchObject({ recordingMode: "bridge", writeAuthenticated: true });
      expect(store.getSnapshot().status?.sourceGeneration).not.toBe("old-gateway");
      expect(isRosterCurrentForAuthority(store.getSnapshot())).toBe(true);
    } finally {
      store.dispose();
    }
  });

  it("clears only errors.members on bridge roster updates and preserves unrelated errors such as threads", async () => {
    const invoke = vi.fn(async (verb: string) => {
      if (verb === "status") {
        return {
          configured: true,
          connected: true,
          nodeId: "node_local_1",
          gatewayUrl: "http://127.0.0.1:4100",
          localOperatorName: "person",
          localOperatorProject: "main-project",
        };
      }
      if (verb === "threads") throw new Error("threads backend down");
      if (verb === "members") return { members: [] };
      if (verb === "runtimes") return { runtimes: [] };
      return {};
    });

    const store = makeStore(invoke);
    store.attachBridgeAgents({
      isActive: () => true,
      nodeId: () => "node_local_1",
      refresh: async () => {},
    });
    await store.refresh();
    expect(store.getSnapshot().errors.threads).toContain("threads backend down");

    // Failing bridge roster adds errors.members without touching errors.threads.
    store.applyBridgeRosterError("agents query timed out");
    expect(store.getSnapshot().errors.threads).toContain("threads backend down");
    expect(store.getSnapshot().errors.members).toBe("agents query timed out");

    // Succeeding bridge roster clears ONLY errors.members, keeping errors.threads intact.
    const parsed = parseBridgeAgentsRoster({
      livePosition: { bootId: "boot_err_iso", liveSeq: 1 },
      agents: [makeAgent()],
    })!;
    store.applyBridgeRoster(
      bridgeRosterToFleet(parsed, {
        localOperatorName: "person",
        localOperatorProject: "main-project",
        nodeId: "node_local_1",
      }),
    );
    expect(store.getSnapshot().errors.members).toBeUndefined();
    expect(store.getSnapshot().errors.threads).toContain("threads backend down");

    store.dispose();
  });

  it("compares recorded Gateway member and runtime fields beside bridge agents.roster mapping field by field", () => {
    // Recorded Gateway member + runtime shape (current Lens contract).
    const recordedGatewayMember = {
      agentId: "a_builder",
      identity: "builder-seed",
      kind: "agent",
      name: "builder",
      sessionId: "s_builder",
      agent: "claude",
      role: "UI engineer",
      project: "lens",
      jobRole: "builder",
      tier: "standard",
      avatar: { kind: "identicon" as const, seed: "seed-builder" },
      presence: "busy",
      currentWork: "Running tests",
      remote: false,
      subagents: [{ id: "sub_1", who: "Researcher", startedAt: 1700000001000, live: true }],
      turnActive: true,
      backgroundTasks: 2,
    };
    const recordedGatewayRuntime = {
      name: "builder",
      runtimeId: "s_builder",
      agentId: "a_builder",
      active: true,
      transport: "acp",
      presence: "busy",
      harness: "claude",
      cwd: "/workspace/lens",
      startedAt: 1700000001000,
      stoppedAt: null,
      lastHeartbeat: 1700000002000,
      model: "claude-opus-4-6",
      accountLoginHandle: "person@example.com",
      accountLoginName: "person@example.com",
      remote: false,
      subagents: [{ id: "sub_1", who: "Researcher", startedAt: 1700000001000, live: true }],
      turnActive: true,
      backgroundTasks: 2,
    };

    // Bridge agents.roster carrying extended metadata matches every Gateway field.
    const fullBridgeRoster = parseBridgeAgentsRoster({
      livePosition: { bootId: "boot_parity", liveSeq: 10 },
      agents: [
        {
          agentId: "a_builder",
          sessionId: "s_builder",
          name: "builder",
          identity: "builder-seed",
          kind: "agent",
          harness: "claude",
          mode: "headless",
          computer: "local",
          project: "lens",
          role: "UI engineer",
          jobRole: "builder",
          tier: "standard",
          avatar: "seed-builder",
          presence: "busy",
          currentWork: "Running tests",
          turnActive: true,
          backgroundTasks: 2,
          subagents: [{ id: "sub_1", who: "Researcher", startedAt: 1700000001000, live: true }],
          openQuestions: [],
          lastActiveAt: 1700000002000,
          cwd: "/workspace/lens",
          workingSince: 1700000001000,
          stoppedAt: null,
          runningModel: "claude-opus-4-6",
          accountLoginHandle: "person@example.com",
          accountLoginName: "person@example.com",
        },
      ],
    })!;
    expect(bridgeAgentToMember(fullBridgeRoster.agents[0]!)).toEqual(recordedGatewayMember);
    expect(bridgeAgentToRuntime(fullBridgeRoster.agents[0]!)).toEqual(recordedGatewayRuntime);

    // Minimal bridge agents.roster (without optional metadata) documents exact missing fields vs Gateway.
    const minimalBridgeRoster = parseBridgeAgentsRoster({
      livePosition: { bootId: "boot_parity", liveSeq: 10 },
      agents: [
        {
          agentId: "a_builder",
          sessionId: "s_builder",
          name: "builder",
          harness: "claude",
          mode: "headless",
          computer: "local",
          project: "lens",
          avatar: "seed-builder",
          presence: "busy",
          currentWork: "Running tests",
          turnActive: true,
          backgroundTasks: 2,
          subagents: [{ id: "sub_1", status: "running", label: "Researcher" }],
          openQuestions: [],
          lastActiveAt: 1700000002000,
        },
      ],
    })!;
    const minimalMember = bridgeAgentToMember(minimalBridgeRoster.agents[0]!);
    expect(minimalMember.role).toBeNull();
    expect(minimalMember.jobRole).toBeUndefined();
    expect(minimalMember.tier).toBeUndefined();
    expect(minimalMember.identity).toBe("builder");

    // Existing presence helpers stay untouched on starting/waiting while sign_in maps cleanly.
    expect(isLivePresence("online")).toBe(true);
    expect(isLivePresence("busy")).toBe(true);
    expect(isLivePresence("starting")).toBe(false);
    expect(isLivePresence("waiting")).toBe(false);
    expect(isStartingPresence("starting")).toBe(true);
    expect(isSignInRequiredPresence("sign_in")).toBe(true);
    expect(presenceBucket("sign_in")).toBe("sign_in");
    expect(presenceLabel("sign_in")).toBe("Sign-in required");
    expect(presenceLabel("starting")).toBe("Starting");
    expect(presenceLabel("errored")).toBe("Error");

    // Removal frames match cleanly.
    const removed = applyBridgeAgentStatusFrame(minimalBridgeRoster.agents, {
      agentId: "a_builder",
      sessionId: "s_builder",
      data: { removed: true },
    });
    expect(removed).toEqual({ agents: [], changed: true, needsRefresh: false });
  });

  it("never calls Gateway members/runtimes on a local Gateway, never overwrites a remote Gateway, and stays inert without agents capability", async () => {
    expect(isLocalGatewayAuthority("http://127.0.0.1:4100")).toBe(true);
    expect(isLocalGatewayAuthority("http://localhost:4100")).toBe(true);
    expect(isLocalGatewayAuthority(LOCAL_BRIDGE_AUTHORITY)).toBe(true);
    expect(isLocalGatewayAuthority("https://remote.example.com")).toBe(false);

    // Bridge without "agents" capability stays completely inert.
    const oldMock = createMockTransport({
      capabilities: ["live_wal", "live_events"],
      onRequest: async () => {
        throw new Error("should not be called");
      },
    });
    const oldHub = new BridgeLiveHub(oldMock.transport);
    const oldUpdates: unknown[] = [];
    const oldController = new BridgeAgentsController(oldHub,
      () => oldHub.request("core.query", { method: "agents.roster", params: {} }), (u) => oldUpdates.push(u));
    oldController.start();
    oldHub.start();
    oldMock.connect("boot_old");
    expect(oldController.isActive()).toBe(false);
    expect(oldMock.requestSpy).not.toHaveBeenCalled();
    expect(oldUpdates).toHaveLength(0);
    oldController.stop();
    oldHub.stop();

    // Remote Gateway ignores local bridge roster updates.
    const remoteInvoke = vi.fn(async (verb: string) => {
      if (verb === "status") {
        return {
          configured: true,
          connected: true,
          gatewayUrl: "https://remote.example.com",
          localOperatorName: "person",
          localOperatorProject: "remote-project",
        };
      }
      if (verb === "threads") return { threads: [] };
      if (verb === "members") {
        return {
          members: [
            {
              agentId: "a_rem",
              sessionId: "s_rem",
              name: "remote-only",
              agent: "claude",
              role: null,
              presence: "online",
              currentWork: null,
            },
          ],
        };
      }
      if (verb === "runtimes") return { runtimes: [] };
      return {};
    });
    const remoteStore = makeStore(remoteInvoke);
    await remoteStore.refresh();
    expect(remoteStore.getSnapshot().members.map((m) => m.name)).toEqual(["remote-only"]);
    remoteStore.applyBridgeRoster({
      bootId: "boot_local",
      liveSeq: 2,
      viewer: { localOperatorName: "person", localOperatorProject: "main-project", nodeId: "node_local_1" },
      members: [bridgeAgentToMember(parseBridgeAgentsRoster({ livePosition: { bootId: "b", liveSeq: 1 }, agents: [makeAgent()] })!.agents[0]!)],
      runtimes: [],
      openQuestionsByAgent: {},
    });
    expect(remoteStore.getSnapshot().members.map((m) => m.name)).toEqual(["remote-only"]);
    remoteStore.dispose();
  });

  it.each([true, false])("keeps restored chat state on bridge startup and rollback (existing node mapping %s)", async (mapped) => {
    const savedGateway = "http://127.0.0.1:4100";
    window.localStorage.removeItem(LOCAL_NODE_ADDRESS_STORAGE_KEY);
    if (mapped) writePersistedLocalNodeAddress("node_local_restart", savedGateway);

    let gatewayUp = false;
    const invoke = vi.fn(async (verb: string) => {
      if (verb === "status") {
        if (!gatewayUp && !mapped) return { configured: true, connected: true, recordingMode: "bridge",
          gatewayUrl: LOCAL_BRIDGE_AUTHORITY, localGatewayUrl: savedGateway };
        if (!gatewayUp) {
          return { configured: true, connected: false, error: "Gateway stopped" };
        }
        return {
          configured: true,
          connected: true,
          nodeId: "node_local_restart",
          gatewayUrl: savedGateway,
          localOperatorName: "person",
          localOperatorProject: "main-project",
        };
      }
      if (verb === "threads") return { threads: [] };
      throw new Error(`Unexpected Gateway call: ${verb}`);
    });

    const ctx = makeCtx(invoke);
    const storage = new Map<string, unknown>([["rail-pinned-agents", ["a_worker"]]]);
    ctx.storage.get = <T>(key: string, fallback?: T) => (storage.get(key) ?? fallback) as T;
    ctx.storage.set = async (key, value) => { storage.set(key, value); };
    const ui = new NexusUi(ctx);
    const mock = createMockTransport({
      onRequest: async (_method, params) => {
        if (params?.method === "whoami") {
          return { name: "person", project: "main-project", nodeId: "node_local_restart" };
        }
        return {
          livePosition: { bootId: "boot_cold", liveSeq: 1 },
          agents: [makeAgent()],
        };
      },
    });
    const hub = new BridgeLiveHub(mock.transport);
    const controller = new BridgeAgentsController(
      hub,
      () => hub.request("core.query", { method: "agents.roster", params: {} }),
      (u) => ui.store.applyBridgeRoster(u),
      (err) => ui.store.applyBridgeRosterError(err),
    );
    ui.store.attachBridgeAgents(controller);

    // Restored chat and draft saved under http://127.0.0.1:4100 from before restart.
    const authority = { agentId: "a_worker", sessionId: "s_worker", gatewayUrl: savedGateway };
    const restoredLaneKey = ui.sessionLaneKey("worker", authority);
    const draft = new ComposerDraft();
    draft.setText("draft saved before restart");
    const drafts = composerDraftRegistry(ui);
    drafts.retained.set(restoredLaneKey, { draft } as never);

    // Cold boot with Gateway OFF -> bridge resolves persisted address http://127.0.0.1:4100 (NOT bridge://local).
    controller.start();
    hub.start();
    mock.connect("boot_cold");
    await vi.waitFor(() => expect(ui.store.getSnapshot().members).toHaveLength(1));

    if (!mapped) await ui.store.refresh();
    const coldSnap = ui.store.getSnapshot();
    expect(coldSnap.status?.connected).toBe(true);
    expect(coldSnap.status?.gatewayUrl).toBe(savedGateway);
    expect(coldSnap.status?.nodeId).toBe("node_local_restart");
    const coldEpoch = coldSnap.sourceEpoch;
    const live = { ...authority, gatewayUrl: coldSnap.status!.gatewayUrl! };
    expect(ui.sessionLaneKey("worker", live)).toBe(restoredLaneKey);
    expect(normalizeLocalCacheGateway(live.gatewayUrl)).toBe(savedGateway);
    expect(storage.get("rail-pinned-agents")).toContain(coldSnap.members[0].agentId);
    expect(
      (drafts.retained.get(restoredLaneKey) as { draft: ComposerDraft } | undefined)?.draft.getSnapshot().text,
    ).toBe("draft saved before restart");

    // Gateway comes up afterwards with the same nodeId -> source and epoch stay identical, zero Gateway members/runtimes calls.
    gatewayUp = true;
    await ui.store.refresh();
    const afterGatewaySnap = ui.store.getSnapshot();
    expect(afterGatewaySnap.status?.gatewayUrl).toBe(savedGateway);
    expect(afterGatewaySnap.sourceEpoch).toBe(coldEpoch);
    expect(invoke.mock.calls.filter(([v]) => v === "members" || v === "runtimes")).toHaveLength(0);

    controller.stop();
    hub.stop();
    ui.dispose();
    window.localStorage.removeItem(LOCAL_NODE_ADDRESS_STORAGE_KEY);
  });

  it("refuses bridge takeover on a loopback Gateway whose nodeId differs or is missing", async () => {
    expect(
      canBridgeTakeOverLocalNode({
        bridgeNodeId: "node_this_pc",
        gatewayStatus: { connected: true, nodeId: "node_tunnelled_other_pc" },
      }),
    ).toBe(false);
    expect(
      canBridgeTakeOverLocalNode({
        bridgeNodeId: "node_this_pc",
        gatewayStatus: { connected: true, nodeId: null },
      }),
    ).toBe(false);
    expect(
      canBridgeTakeOverLocalNode({
        bridgeNodeId: null,
        gatewayStatus: { connected: false, nodeId: null },
      }),
    ).toBe(false);

    // Loopback SSH tunnel to another computer (http://127.0.0.1:14100, nodeId = node_other_pc).
    const tunnelInvoke = vi.fn(async (verb: string) => {
      if (verb === "status") {
        return {
          configured: true,
          connected: true,
          nodeId: "node_other_pc",
          gatewayUrl: "http://127.0.0.1:14100",
          localOperatorName: "person",
          localOperatorProject: "other-project",
        };
      }
      if (verb === "threads") return { threads: [] };
      if (verb === "members") {
        return {
          members: [
            {
              agentId: "a_tunnel",
              sessionId: "s_tunnel",
              name: "tunnel-agent",
              agent: "claude",
              role: null,
              presence: "online",
              currentWork: null,
            },
          ],
        };
      }
      if (verb === "runtimes") return { runtimes: [] };
      return {};
    });

    const store = makeStore(tunnelInvoke);
    const mock = createMockTransport({
      onRequest: async (_method, params) => {
        if (params?.method === "whoami") {
          return { name: "person", project: "main-project", nodeId: "node_this_pc" };
        }
        return {
          livePosition: { bootId: "boot_this_pc", liveSeq: 1 },
          agents: [makeAgent({ agentId: "a_local_pc", name: "local-pc-agent" })],
        };
      },
    });
    const hub = new BridgeLiveHub(mock.transport);
    const controller = new BridgeAgentsController(
      hub,
      () => hub.request("core.query", { method: "agents.roster", params: {} }),
      (u) => store.applyBridgeRoster(u),
      (err) => store.applyBridgeRosterError(err),
    );
    store.attachBridgeAgents(controller);

    await store.refresh();
    expect(store.getSnapshot().members.map((m) => m.name)).toEqual(["tunnel-agent"]);

    // Local bridge connects with node_this_pc != node_other_pc -> MUST NOT overwrite tunnelled loopback Gateway!
    controller.start();
    hub.start();
    mock.connect("boot_this_pc");
    await vi.waitFor(() => expect(controller.nodeId()).toBe("node_this_pc"));

    expect(store.getSnapshot().members.map((m) => m.name)).toEqual(["tunnel-agent"]);
    expect(store.getSnapshot().status?.gatewayUrl).toBe("http://127.0.0.1:14100");
    await store.refresh();
    expect(store.getSnapshot().members.map((m) => m.name)).toEqual(["tunnel-agent"]);

    controller.stop();
    hub.stop();
    store.dispose();
    window.localStorage.removeItem(LOCAL_NODE_ADDRESS_STORAGE_KEY);
  });

  it("skips gateway-only cache, runtime watch, inbox marks, and rail unread invokes under bridge://local", async () => {
    expect(isBridgeOnlyAuthority(LOCAL_BRIDGE_AUTHORITY)).toBe(true);
    expect(isBridgeOnlyAuthority("BRIDGE://local")).toBe(true);
    expect(isBridgeOnlyAuthority("http://127.0.0.1:4100")).toBe(false);
    expect(isBridgeOnlyAuthority("")).toBe(false);
    expect(normalizeLocalCacheGateway(LOCAL_BRIDGE_AUTHORITY)).toBe("");
    expect(normalizeLocalCacheGateway("http://127.0.0.1:4100/")).toBe("http://127.0.0.1:4100");

    const invoke = vi.fn(async () => {
      throw new Error("gateway invoke must not be called under bridge://local");
    });
    const ctx = {
      ...makeCtx(invoke),
      events: {
        subscribe: vi.fn(() => Object.assign(() => {}, { ready: Promise.resolve() })),
      },
    } as unknown as Parameters<typeof acquireRuntimeWatch>[0];

    const release = acquireRuntimeWatch(
      ctx,
      { gatewayUrl: LOCAL_BRIDGE_AUTHORITY, agentId: "a_worker" },
      1,
      {
        binding: { gatewayUrl: LOCAL_BRIDGE_AUTHORITY, agentId: "a_worker", runtimeId: "s_worker" },
        onSeed: () => {},
        onEvent: () => {},
        onRestart: () => {},
        onFailed: () => {},
      },
    );
    expect(release).toBeNull();

    const store = makeStore(invoke);
    const mock = createMockTransport({
      onRequest: async (_method, params) => {
        if (params?.method === "whoami") {
          return { name: "person", project: "main-project", nodeId: "node_local_only" };
        }
        return {
          livePosition: { bootId: "boot_local_only", liveSeq: 1 },
          agents: [makeAgent()],
        };
      },
    });
    const hub = new BridgeLiveHub(mock.transport);
    const controller = new BridgeAgentsController(
      hub,
      () => hub.request("core.query", { method: "agents.roster", params: {} }),
      (u) => store.applyBridgeRoster(u),
      (err) => store.applyBridgeRosterError(err),
    );
    store.attachBridgeAgents(controller);
    controller.start();
    hub.start();
    mock.connect("boot_local_only");
    await vi.waitFor(() => expect(store.getSnapshot().status?.gatewayUrl).toBe(LOCAL_BRIDGE_AUTHORITY));

    const inboxReads = new LaneInboxReads({ invoke: invoke as never, store });
    inboxReads.ensure("a_worker", "s_worker");
    expect(inboxReads.get("a_worker", "s_worker")).not.toBeNull();

    const unread = new RailUnreadTracker({
      invoke: invoke as never,
      store,
      attended: () => false,
      flushMs: 0,
    });
    const stopTrack = unread.track(LOCAL_BRIDGE_AUTHORITY, [
      { kind: "agent", agentId: "a_worker", sessionId: "s_worker" },
    ]);
    await new Promise((r) => setTimeout(r, 20));

    expect(invoke).not.toHaveBeenCalled();

    stopTrack();
    unread.dispose();
    controller.stop();
    hub.stop();
    store.dispose();
  });

  it("preserves modelReport from agents.roster and updates it from live.agent_status", () => {
    const initialReport = {
      backend: "claude.acp",
      observerActive: true,
      reportRevision: 2,
      configured: {
        status: "observed",
        capability: "supported",
        observation: { modelId: "standin-default", source: "claude.acp.config_options", observedAt: 100 },
      },
      turnSelected: { status: "unknown", capability: "unverified" },
      responseReported: { status: "unknown", capability: "unverified" },
    };
    const roster = parseBridgeAgentsRoster({
      livePosition: { bootId: "b1", liveSeq: 1 },
      agents: [
        {
          agentId: "a_hl",
          sessionId: "s_hl",
          name: "worker-hl",
          harness: "claude",
          mode: "headless",
          presence: "online",
          model: "standin-default",
          modelReport: initialReport,
        },
      ],
    });
    expect(roster?.agents[0]?.modelReport).toEqual(initialReport);
    const fleet = bridgeRosterToFleet(roster!);
    expect(fleet.runtimes[0]?.modelReport).toEqual(initialReport);

    const updatedReport = {
      ...initialReport,
      reportRevision: 3,
      responseReported: {
        status: "observed",
        capability: "supported",
        observation: { modelId: "standin-claude", source: "claude.transcript.assistant", observedAt: 200 },
      },
    };
    const busy = applyBridgeAgentStatusFrame(roster!.agents, {
      agentId: "a_hl",
      sessionId: "s_hl",
      data: {
        presence: "busy",
      },
    });
    expect(busy.agents[0]?.turnActive).toBe(true);

    const next = applyBridgeAgentStatusFrame(busy.agents, {
      agentId: "a_hl",
      sessionId: "s_hl",
      data: {
        presence: "online",
        runningModel: "standin-claude",
        modelReport: updatedReport,
      },
    });
    expect(next.changed).toBe(true);
    expect(next.agents[0]?.turnActive).toBe(false);
    expect(next.agents[0]?.model).toBe("standin-claude");
    expect(next.agents[0]?.modelReport).toEqual(updatedReport);
  });

  it("awaits set_local_bridge_mode(true) before cold-boot status refresh and serializes toggles", async () => {
    const mock = createMockTransport();
    const prevElectron = window.lensElectron;
    const prevAgents = window.localStorage.getItem(BRIDGE_SWITCH_KEYS.agents);
    window.localStorage.setItem(BRIDGE_SWITCH_KEYS.agents, "1");
    const desktopStatusEmitter: {
      emit: ((status: { state: string; managed?: boolean }) => void) | null;
    } = { emit: null };
    Object.defineProperty(window, "lensElectron", {
      configurable: true,
      value: {
        bridgeLive: mock.transport,
        on: () => () => {},
        invoke: vi.fn(async () => ({})),
        getNexusStatus: vi.fn(async () => ({ state: "healthy", managed: true })),
        onNexusStatus: vi.fn((cb: (status: { state: string; managed?: boolean }) => void) => {
          desktopStatusEmitter.emit = cb;
          return () => {
            if (desktopStatusEmitter.emit === cb) desktopStatusEmitter.emit = null;
          };
        }),
      },
    });

    const callOrder: string[] = [];
    let releaseFirstMode!: () => void;
    const firstModeGate = new Promise<void>((resolve) => {
      releaseFirstMode = resolve;
    });
    let firstModeCalls = 0;

    const invoke = vi.fn(async (verb: string, args?: unknown) => {
      if (verb === "set_local_bridge_mode") {
        const enabled = Boolean((args as { enabled?: boolean } | undefined)?.enabled);
        callOrder.push(`mode:${enabled}`);
        firstModeCalls += 1;
        if (firstModeCalls === 1) await firstModeGate;
        callOrder.push(`mode-done:${enabled}`);
        return { ok: true };
      }
      if (verb === "status") {
        callOrder.push("status");
        return { configured: true, connected: true, gatewayUrl: "bridge://local", recordingMode: "bridge" };
      }
      return {};
    });

    const ui = new NexusUi(makeCtx(invoke));
    try {
      // status must not fire before set_local_bridge_mode(true) settles, even if desktop
      // reports a healthy supervised Nexus status while mode sync is still in flight.
      await Promise.resolve();
      await Promise.resolve();
      desktopStatusEmitter.emit?.({ state: "healthy", managed: true });
      await Promise.resolve();
      await Promise.resolve();
      expect(callOrder).toEqual(["mode:true"]);

      // Queue false -> true while the initial true is still in flight; they must execute strictly in order.
      ui.setBridgeFeatureEnabled("agents", false);
      ui.setBridgeFeatureEnabled("agents", true);
      releaseFirstMode();

      await vi.waitFor(() => expect(callOrder).toContain("status"));
      expect(callOrder.indexOf("mode-done:true")).toBeLessThan(callOrder.indexOf("status"));
      expect(callOrder.slice(0, 2)).toEqual(["mode:true", "mode-done:true"]);
      expect(callOrder.filter((entry) => entry.startsWith("mode-done:"))).toEqual([
        "mode-done:true",
        "mode-done:false",
        "mode-done:true",
      ]);
    } finally {
      ui.dispose();
      if (prevAgents !== null) window.localStorage.setItem(BRIDGE_SWITCH_KEYS.agents, prevAgents);
      else window.localStorage.removeItem(BRIDGE_SWITCH_KEYS.agents);
      Object.defineProperty(window, "lensElectron", {
        configurable: true,
        value: prevElectron,
      });
    }

    // Disposing while initial set_local_bridge_mode(true) is pending skips the mount status call.
    const disposedOrder: string[] = [];
    let releaseDisposedMode!: () => void;
    const disposedGate = new Promise<void>((resolve) => {
      releaseDisposedMode = resolve;
    });
    window.localStorage.setItem(BRIDGE_SWITCH_KEYS.agents, "1");
    const disposedInvoke = vi.fn(async (verb: string, args?: unknown) => {
      if (verb === "set_local_bridge_mode") {
        const enabled = Boolean((args as { enabled?: boolean } | undefined)?.enabled);
        disposedOrder.push(`mode:${enabled}`);
        if (enabled) await disposedGate;
        disposedOrder.push(`mode-done:${enabled}`);
        return { ok: true };
      }
      if (verb === "status") {
        disposedOrder.push("status");
        return { configured: false, connected: false };
      }
      return {};
    });
    const disposedUi = new NexusUi(makeCtx(disposedInvoke));
    try {
      disposedUi.dispose();
      releaseDisposedMode();
      await vi.waitFor(() => expect(disposedOrder).toContain("mode-done:false"));
      expect(disposedOrder).toEqual(["mode:true", "mode-done:true", "mode:false", "mode-done:false"]);
    } finally {
      if (prevAgents !== null) window.localStorage.setItem(BRIDGE_SWITCH_KEYS.agents, prevAgents);
      else window.localStorage.removeItem(BRIDGE_SWITCH_KEYS.agents);
    }
  });
});

it("fences roster rows by the live snapshot and caches the viewer by IPC boot", async () => {
  const mock = createMockTransport({ onRequest: async () => ({ name: "person", project: "default", nodeId: "local" }) });
  const hub = new BridgeLiveHub(mock.transport);
  const store = makeStore(vi.fn());
  let bootId = "stale";
  const controller = new BridgeAgentsController(hub,
    async () => ({ livePosition: { bootId, liveSeq: 1 }, agents: [makeAgent()] }),
    update => store.applyBridgeRoster(update), error => store.applyBridgeRosterError(error));
  try {
    controller.start();
    hub.start();
    mock.emitRef.current?.({ type: "status", status: { available: true, daemonBootId: "ipc", capabilities: ["agents"] } });
    mock.emitRef.current?.({ type: "subscribed", daemonBootId: "ipc", snapshot: { bootId: "live" }, replay: [] });
    await vi.waitFor(() => expect(store.getSnapshot().errors.members).toBeTruthy());
    expect(store.getSnapshot().members).toHaveLength(0);
    bootId = "live";
    await controller.refresh();
    expect(store.getSnapshot().members).toHaveLength(1);
    expect(isRosterCurrentForAuthority(store.getSnapshot())).toBe(true);
    mock.requestSpy.mockClear();
    await controller.refresh();
    expect(mock.requestSpy).not.toHaveBeenCalled();
  } finally {
    controller.stop();
    hub.stop();
    store.dispose();
  }
});

it("reads the roster on the new grant before prompting and starting after local Gateway discovery or a port change", async () => {
  const mock = createMockTransport({
    capabilities: ["agents", "send", "operator_proof", "agent_lifecycle"],
    onRequest: async () => ({ name: "person", project: "default", nodeId: "local" }),
  });
  const previous = window.lensElectron;
  const saved = localStorage.getItem(LOCAL_NODE_ADDRESS_STORAGE_KEY);
  localStorage.removeItem(LOCAL_NODE_ADDRESS_STORAGE_KEY);
  Object.defineProperty(window, "lensElectron", { configurable: true, value: { bridgeLive: mock.transport } });
  let address: string | null = null;
  const ctx = makeCtx(vi.fn(async (verb: string) => verb === "status"
    ? { configured: true, connected: true, recordingMode: "bridge", nodeId: "local", localGatewayUrl: address }
    : {}));
  const sent: string[] = [];
  let grant = 0;
  let rosterGrant = -1;
  Object.assign(ctx, { nexus: {
    retire: () => { grant++; },
    connect: async () => {
      const current = grant;
      return { daemonBootId: "boot", nodeId: "local", signal: new AbortController().signal, current: () => grant === current,
        transport: { write: async (bytes: Uint8Array) => {
          const { method, params } = JSON.parse(new TextDecoder().decode(bytes));
          const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
          if (method === "agents.roster") {
            rosterGrant = current;
            return encode({ daemonBootId: "boot", livePosition: { bootId: "boot", liveSeq: 1 }, agents: [makeAgent()] });
          }
          if (method !== "live.command" || rosterGrant !== current) throw { state: "not_reached" };
          sent.push(params.method);
          return encode({ ok: true, status: "done", callId: params.callId, result: { sessionId: "s_worker" } });
        } } };
    },
  } });
  const ui = new NexusUi(ctx);
  try {
    await vi.waitFor(() => expect(mock.emitRef.current).toBeTruthy());
    mock.connect("boot");
    await vi.waitFor(() => expect(ui.store.getSnapshot().status?.gatewayUrl).toBe(LOCAL_BRIDGE_AUTHORITY));
    for (const url of ["http://127.0.0.1:4100", "http://127.0.0.1:4200"]) {
      const old = grant;
      address = url;
      await ui.store.refresh();
      expect(ui.store.getSnapshot().status?.gatewayUrl).toBe(url);
      expect(grant).toBeGreaterThan(old);
      await vi.waitFor(() => expect(rosterGrant).toBe(grant));
      const prompt = await ui.bridgeCommands.promptChat({ name: "worker", agentId: "a_worker",
        expectedSessionId: "s_worker", text: "hello", clientMessageId: "prompt-" + grant });
      const start = await ui.bridgeCommands.spawnAgent({ kind: "claude", callId: "start-" + grant });
      expect([prompt.status, start.status]).toEqual(["done", "done"]);
      address = null;
      await ui.store.refresh();
      expect(ui.store.getSnapshot().status?.localGatewayUrl).toBeNull();
    }
    expect(sent).toEqual(["chat.prompt", "agent.spawn", "chat.prompt", "agent.spawn"]);
  } finally {
    ui.dispose();
    Object.defineProperty(window, "lensElectron", { configurable: true, value: previous });
    if (saved === null) localStorage.removeItem(LOCAL_NODE_ADDRESS_STORAGE_KEY);
    else localStorage.setItem(LOCAL_NODE_ADDRESS_STORAGE_KEY, saved);
  }
});

it("re-reads status and publishes bridge sourceGeneration after a pre-bridge read loses the boot race", async () => {
  const mock = createMockTransport({
    capabilities: ["agents", "send", "operator_proof", "agent_lifecycle"],
    onRequest: async () => ({ name: "person", project: "default", nodeId: "local" }),
  });
  const previous = window.lensElectron;
  const prevAgents = localStorage.getItem(BRIDGE_SWITCH_KEYS.agents);
  localStorage.setItem(BRIDGE_SWITCH_KEYS.agents, "1");
  let releasePreBridge!: (v: unknown) => void;
  let statusCalls = 0;
  Object.defineProperty(window, "lensElectron", {
    configurable: true,
    value: {
      bridgeLive: mock.transport,
      on: () => () => {},
      invoke: vi.fn(async () => ({})),
      getNexusStatus: vi.fn(async () => ({ state: "healthy", managed: true })),
    },
  });
  const ctx = makeCtx(vi.fn(async (verb: string) => {
    if (verb === "set_local_bridge_mode") return { ok: true };
    if (verb === "status") {
      statusCalls += 1;
      if (statusCalls === 1) {
        return new Promise((resolve) => { releasePreBridge = resolve; });
      }
      return {
        configured: true,
        connected: true,
        recordingMode: "bridge",
        nodeId: "local",
        gatewayUrl: LOCAL_BRIDGE_AUTHORITY,
        localGatewayUrl: "http://127.0.0.1:4100",
        sourceGeneration: "dd28703658b04c54a98ef57d3724afaa",
      };
    }
    return {};
  }));
  let grant = 0;
  Object.assign(ctx, { nexus: {
    retire: () => { grant++; },
    connect: async () => {
      const current = grant;
      return {
        daemonBootId: "boot",
        nodeId: "local",
        signal: new AbortController().signal,
        current: () => grant === current,
        transport: {
          write: async (bytes: Uint8Array) => {
            const { method } = JSON.parse(new TextDecoder().decode(bytes));
            const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
            if (method === "agents.roster") {
              return encode({ daemonBootId: "boot", livePosition: { bootId: "boot", liveSeq: 1 }, agents: [makeAgent()] });
            }
            return encode({});
          },
        },
      };
    },
  } });
  const ui = new NexusUi(ctx);
  try {
    await vi.waitFor(() => expect(mock.emitRef.current).toBeTruthy());
    // 1. Pre-bridge status read starts before the bridge roster arrives.
    const first = ui.store.refresh();
    await vi.waitFor(() => expect(statusCalls).toBe(1));
    // 2. Bridge connects and publishes roster with no sourceGeneration yet, advancing sourceEpoch.
    mock.connect("boot");
    await vi.waitFor(() => {
      const s = ui.store.getSnapshot().status;
      return expect(s?.connected === true && s?.recordingMode === "bridge").toBe(true);
    });
    expect(ui.store.getSnapshot().status?.sourceGeneration).toBeUndefined();
    // 3. Stale pre-bridge status resolves; store must re-read under bridge mode and publish sourceGeneration.
    releasePreBridge({ configured: false, connected: false, error: "pre-bridge" });
    await first;
    await vi.waitFor(() =>
      expect(ui.store.getSnapshot().status?.sourceGeneration).toBe("dd28703658b04c54a98ef57d3724afaa"),
    );
    expect(statusCalls).toBeGreaterThanOrEqual(2);
  } finally {
    ui.dispose();
    Object.defineProperty(window, "lensElectron", { configurable: true, value: previous });
    if (prevAgents === null) localStorage.removeItem(BRIDGE_SWITCH_KEYS.agents);
    else localStorage.setItem(BRIDGE_SWITCH_KEYS.agents, prevAgents);
  }
});

it("holds an early pane status read until desktop bridge mode has settled", async () => {
  const previous = window.lensElectron;
  const saved = localStorage.getItem(BRIDGE_SWITCH_KEYS.agents);
  localStorage.setItem(BRIDGE_SWITCH_KEYS.agents, "1");
  const mock = createMockTransport({ capabilities: ["agents"], onRequest: async () => ({}) });
  Object.defineProperty(window, "lensElectron", { configurable: true, value: {
    bridgeLive: mock.transport, on: () => () => {}, invoke: vi.fn(async () => ({})),
  } });
  let allow!: () => void;
  const pending = new Promise<void>(resolve => { allow = resolve; });
  const events: string[] = [];
  const ui = new NexusUi(makeCtx(vi.fn(async (verb: string) => {
    if (verb === "set_local_bridge_mode") {
      events.push("begin");
      await pending;
      events.push("selected");
      return { ok: true };
    }
    if (verb === "status") {
      events.push("status");
      return { connected: true, recordingMode: "bridge", gatewayUrl: LOCAL_BRIDGE_AUTHORITY };
    }
    return {};
  })));
  try {
    const mount = ui.store.refreshForMount();
    await vi.waitFor(() => expect(events).toContain("begin"));
    expect(events).toEqual(["begin"]);
    allow();
    await mount;
    expect(events.indexOf("status")).toBeGreaterThan(events.indexOf("selected"));
  } finally {
    allow();
    ui.dispose();
    Object.defineProperty(window, "lensElectron", { configurable: true, value: previous });
    if (saved === null) localStorage.removeItem(BRIDGE_SWITCH_KEYS.agents);
    else localStorage.setItem(BRIDGE_SWITCH_KEYS.agents, saved);
  }
});
