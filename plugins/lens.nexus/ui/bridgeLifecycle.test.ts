import { rosterFixture } from "./rosterFixture";
import { describe, expect, it, vi } from "vitest";
import { AgentLifecycleTracker } from "./agentLifecycle";
import type { BridgeLiveHub, BridgeLiveHubEvent } from "./bridgeChatReader";
import { BridgeCommandsClient } from "./bridgeCommands";
import {
  buildBridgeSpawnInput,
  createBridgeLifecycleTransport,
  parseBridgeSpawnResult,
  projectBridgeAcpStateToModelCatalog,
  projectBridgeAgentDoctor,
  projectBridgeRecentSubagents,
  spawnAgentOverBridge,
} from "./bridgeLifecycle";
import { parseAcpModelCatalog } from "./acpModelCatalog";
import { NexusUi } from "./runtime";
import { NexusStore } from "./store";

type MockBridge = {
  hub: BridgeLiveHub;
  requests: Array<{ method: string; params: Record<string, unknown> }>;
  setAvailable: (caps: string[] | null) => void;
  setHandler: (fn: (method: string, params: Record<string, unknown>) => Promise<unknown>) => void;
};

function createMockBridgeHub(): MockBridge {
  const listeners = new Set<(event: BridgeLiveHubEvent) => void>();
  let available = false;
  let caps: string[] = [];
  const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
  let handler: (method: string, params: Record<string, unknown>) => Promise<unknown> = async () => ({
    ok: true,
    status: "done",
    result: {},
  });

  const hub = {
    isAvailable: () => available,
    hasCapability: (cap: string) => caps.includes(cap),
    onBridgeEvent: (listener: (event: BridgeLiveHubEvent) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    request: async (method: string, params: Record<string, unknown> = {}) => {
      requests.push({ method, params });
      return handler(method, params);
    },
  } as unknown as BridgeLiveHub;

  return {
    hub,
    requests,
    setAvailable(nextCaps: string[] | null) {
      available = nextCaps !== null;
      caps = nextCaps ?? [];
      const status = available
        ? ({ available: true, daemonBootId: "boot-1", capabilities: caps, liveStatus: "connected" } as const)
        : ({ available: false, reason: "offline" } as const);
      for (const l of listeners) l({ type: "status", status });
    },
    setHandler(fn) {
      handler = fn;
    },
  };
}

describe("bridgeLifecycle (spawn, stop, resume, restart, and harness queries over local bridge)", () => {
  it("gates lifecycle commands behind agent_lifecycle + send + operator_proof", async () => {
    const mock = createMockBridgeHub();
    const commands = new BridgeCommandsClient(mock.hub, rosterFixture(mock.hub));

    mock.setAvailable(["live_wal", "agents", "send", "operator_proof"]);
    expect(commands.isAvailable()).toBe(true);
    expect(commands.isLifecycleAvailable()).toBe(false);

    const refused = await commands.stopAgent({
      callId: "stop-no-cap",
      sessionId: "s_1",
      agentId: "a_1",
    });
    expect(refused.status).toBe("not_sent");
    expect(mock.requests).toHaveLength(0);

    mock.setAvailable(["live_wal", "agents", "send", "operator_proof", "agent_lifecycle"]);
    expect(commands.isLifecycleAvailable()).toBe(true);
    commands.dispose();
  });

  it("maps NexusAgentLaunchArgs into signed live.command agent.spawn and parses launch result", async () => {
    const mock = createMockBridgeHub();
    mock.setAvailable(["agents", "send", "operator_proof", "agent_lifecycle"]);
    mock.setHandler(async () => ({
      ok: true,
      callId: "spawn-1",
      status: "done",
      result: {
        name: "scout",
        sessionId: "s_scout_1",
        agentId: "a_scout_1",
        state: "starting",
      },
    }));
    const commands = new BridgeCommandsClient(mock.hub, rosterFixture(mock.hub));

    const input = buildBridgeSpawnInput(
      {
        kind: "claude",
        name: "scout",
        cwd: "/work/app",
        headless: true,
        returnWhenStarting: true,
        model: "standin-fast",
        effort: "medium",
        initialPrompt: "Ready?",
        setup: {
          skills: { verify: true },
          mcpServers: { docs: false },
          instructions: "Keep replies brief.",
        },
      },
      "spawn-1",
    );
    expect(input).toMatchObject({
      callId: "spawn-1",
      kind: "claude",
      name: "scout",
      cwd: "/work/app",
      headless: true,
      returnWhenStarting: true,
      model: "standin-fast",
      effort: "medium",
      launchConfig: {
        skills: { verify: true },
        mcpServers: { docs: false },
        standingInstructions: "Keep replies brief.",
      },
    });

    const launched = await spawnAgentOverBridge(
      commands,
      {
        kind: "claude",
        name: "scout",
        headless: true,
        returnWhenStarting: true,
      },
      "spawn-1",
    );
    expect(launched).toEqual({
      name: "scout",
      sessionId: "s_scout_1",
      agentId: "a_scout_1",
      state: "starting",
    });
    expect(mock.requests[0]).toEqual({
      method: "live.command",
      params: {
        callId: "spawn-1",
        method: "agent.spawn",
        params: {
          kind: "claude",
          name: "scout",
          identityPolicy: "freshName",
          headless: true,
          returnWhenStarting: true,
        },
      },
    });
    expect(() => parseBridgeSpawnResult({})).toThrow(/invalid agent launch response/i);
    commands.dispose();
  });

  it("drives AgentLifecycleTracker stop and resume cleanly over signed live.command without Gateway", async () => {
    const mock = createMockBridgeHub();
    mock.setAvailable(["agents", "send", "operator_proof", "agent_lifecycle"]);
    const commands = new BridgeCommandsClient(mock.hub, rosterFixture(mock.hub));
    const settledCalls = vi.fn();
    const transport = createBridgeLifecycleTransport(commands, {
      now: () => 1_700_000_000_000,
      onSettled: settledCalls,
    });
    const tracker = new AgentLifecycleTracker(transport, {
      now: () => 1_700_000_000_000,
      generateKey: (action) => `lc-${action}-1`,
    });

    const target = {
      gatewayUrl: "bridge://local",
      agentId: "a_worker",
      sessionId: "s_worker",
    };
    const context = {
      authorityKey: "bridge-auth-1",
      gatewayUrl: "bridge://local",
    };

    await tracker.submit(target, "stop", context);
    await vi.waitFor(() => {
      const op = tracker.getOperation("bridge://local", "a_worker", "s_worker");
      expect(op?.phase).toBe("stopped");
      expect(op?.reason).toBe("operator_stopped");
    });
    expect(mock.requests[0]).toEqual({
      method: "live.command",
      params: {
        callId: "lc-stop-1",
        method: "agent.stop",
        params: {
          sessionId: "s_worker",
          agentId: "a_worker",
        },
      },
    });

    mock.setHandler(async () => ({
      ok: true, callId: "lc-resume-1", status: "done", result: { sessionId: "s_worker" },
    }));
    await tracker.submit(target, "resume", context);
    await vi.waitFor(() => {
      const op = tracker.getOperation("bridge://local", "a_worker", "s_worker");
      expect(op?.phase).toBe("resumed");
    });
    expect(mock.requests[1]).toEqual({
      method: "live.command",
      params: {
        callId: "lc-resume-1",
        method: "agent.resume",
        params: {
          sessionId: "s_worker",
        },
      },
    });
    expect(settledCalls).toHaveBeenCalledTimes(2);
    tracker.disposeAll();
    commands.dispose();
  });

  it("queries harness.availability, harness.models, and agent.acp.state via core.query", async () => {
    const mock = createMockBridgeHub();
    mock.setAvailable(["agents"]);
    mock.setHandler(async (_method, params) => {
      if (params.method === "harness.availability") {
        return {
          checkedAtMs: 123,
          harnesses: [
            {
              kind: "claude",
              installed: true,
              launchable: { headed: true, headless: true },
              signedInState: "unknown",
            },
          ],
        };
      }
      if (params.method === "agent.acp.state") {
        return { version: 1, backend: "acp", availability: "available" };
      }
      return { kind: "claude", status: "ok", refreshing: false, models: [] };
    });
    const commands = new BridgeCommandsClient(mock.hub, rosterFixture(mock.hub));

    const avail = await commands.readHarnessAvailability();
    expect(avail).toMatchObject({ checkedAtMs: 123 });
    const models = await commands.readHarnessModels("claude", true);
    expect(models).toMatchObject({ kind: "claude", status: "ok" });
    const acp = await commands.readSessionAcpState("a_1", "s_1");
    expect(acp).toMatchObject({ version: 1, backend: "acp" });

    expect(mock.requests).toEqual([
      { method: "core.query", params: { method: "harness.availability", params: {} } },
      { method: "core.query", params: { method: "harness.models", params: { kind: "claude", refresh: true } } },
      { method: "core.query", params: { method: "agent.acp.state", params: { agentId: "a_1", expectedSessionId: "s_1" } } },
    ]);
    commands.dispose();
  });

  it("authorizes agentLifecycleAuthorized on NexusStore only when bridge lifecycle is ready", () => {
    const ctx = {
      backend: { invoke: vi.fn() },
      fail: vi.fn(),
    } as unknown as import("./plugin-api").PluginContext;
    const store = new NexusStore(ctx);
    let sendReady = true;
    let lifecycleReady = false;
    store.attachBridgeAgents({
      isActive: () => true,
      nodeId: () => "node-local-1",
      refresh: async () => {},
      isSendReady: () => sendReady,
      isLifecycleReady: () => lifecycleReady,
    });

    store.applyBridgeRoster({
      bootId: "boot-1",
      liveSeq: 1,
      viewer: {
        localOperatorName: "operator",
        localOperatorProject: "default",
        nodeId: "node-local-1",
      },
      members: [],
      runtimes: [],
      openQuestionsByAgent: {},
    });
    expect(store.getSnapshot().status?.writeAuthenticated).toBe(true);
    expect(store.getSnapshot().status?.agentLifecycleAuthorized).toBeUndefined();

    lifecycleReady = true;
    store.syncBridgeSendAuth();
    expect(store.getSnapshot().status?.agentLifecycleAuthorized).toBe(true);
    expect(store.getSnapshot().status?.launchModelAvailable).toBe(true);
    expect(store.getSnapshot().status?.returnWhenStartingAvailable).toBe(true);

    sendReady = false;
    lifecycleReady = false;
    store.syncBridgeSendAuth();
    expect(store.getSnapshot().status?.writeAuthenticated).toBeUndefined();
    expect(store.getSnapshot().status?.agentLifecycleAuthorized).toBeUndefined();
    store.dispose();
  });

  it("projects raw Core agent.acp.state into the model catalog shape parsed by parseAcpModelCatalog", () => {
    const rawCoreState = {
      version: 1,
      binding: { agentId: "a_1", runtimeId: "s_1", sessionId: "s_1" },
      backend: "acp",
      revision: 2,
      session: {
        sessionId: "native-1",
        models: {
          currentModelId: "standin-default",
          availableModels: [
            { modelId: "standin-default", name: "Stand-in Default" },
            { modelId: "standin-fast", name: "Stand-in Fast" },
          ],
        },
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "standin-default",
            options: [
              { value: "standin-default", name: "Stand-in Default" },
              { value: "standin-fast", name: "Stand-in Fast" },
            ],
          },
        ],
      },
      methods: ["session/set_config_option", "session/cancel"],
    };

    const projected = projectBridgeAcpStateToModelCatalog(rawCoreState) as Record<string, unknown>;
    const parsed = parseAcpModelCatalog(projected, {
      gateway: "bridge://local",
      agentId: "a_1",
      sessionId: "s_1",
    });
    expect(parsed).not.toBeNull();
    expect(parsed?.current).toEqual({ id: "standin-default", label: "Stand-in Default" });
    expect(parsed?.choices.map((c) => c.id)).toEqual(["standin-default", "standin-fast"]);
    expect(parsed?.choices[1]?.configId).toBe("model");
  });

  it("queries agent.doctor, agent.runtime.list, and local.runtime.subagentsRecent and projects results cleanly", async () => {
    const mock = createMockBridgeHub();
    mock.setAvailable(["agents", "send", "operator_proof", "agent_lifecycle"]);
    mock.setHandler(async (_method, params) => {
      if (params.method === "agent.doctor") {
        return {
          checkedAtMs: 1_700_000_001_000,
          healthy: true,
          agents: [
            {
              sessionId: "s_worker_1",
              agentId: "agt_worker",
              name: "worker",
              harness: "claude",
              transport: "acp",
              healthy: true,
              registryActive: true,
              registryPresence: "online",
              inputHealth: "ok",
              promptReadiness: "ready",
              promptReady: true,
              pendingDeliveries: 0,
              injectingDeliveries: 0,
              deliveryStalled: false,
              discrepancies: [],
            },
          ],
        };
      }
      if (params.method === "agent.runtime.list") {
        return {
          agentId: "agt_worker",
          runtimes: [
            {
              runtimeId: "s_worker_old",
              agentId: "agt_worker",
              active: false,
              startedAt: 1_700_000_000_000,
              stoppedAt: 1_700_000_000_500,
            },
          ],
        };
      }
      if (params.method === "local.runtime.subagentsRecent") {
        return {
          subagents: [
            {
              id: "sub_done",
              who: "researcher",
              kind: "claude_subagent",
              task: "Inspect bridge logs",
              runtimeId: "s_worker_1",
              agentId: "agt_worker",
              startedAt: 1_700_000_000_000,
              finishedAt: 1_700_000_005_000,
              durationMs: 5000,
              status: "completed",
              live: false,
            },
            {
              id: "sub_live",
              who: "helper",
              kind: "claude_subagent",
              runtimeId: "s_worker_1",
              startedAt: 1_700_000_006_000,
              finishedAt: 1_700_000_007_000,
              durationMs: 1000,
              status: "running",
              live: true,
            },
          ],
        };
      }
      return { ok: true, status: "done", result: { status: "evicted" } };
    });

    const commands = new BridgeCommandsClient(mock.hub, rosterFixture(mock.hub));

    const rawDoctor = await commands.readAgentDoctor({ name: "s_worker_1", includeStopped: true });
    const projectedDoctor = projectBridgeAgentDoctor(rawDoctor, { sessionId: "s_worker_1" });
    expect(projectedDoctor).toMatchObject({
      available: true,
      checkedAtMs: 1_700_000_001_000,
      healthy: true,
      agent: {
        sessionId: "s_worker_1",
        agentId: "agt_worker",
        name: "worker",
        harness: "claude",
      },
    });

    const rawRuntimes = await commands.readAgentRuntimes({
      agentId: "agt_worker",
      includeStopped: true,
    });
    expect(rawRuntimes).toMatchObject({
      agentId: "agt_worker",
      runtimes: [{ runtimeId: "s_worker_old", active: false }],
    });

    const rawSubagents = await commands.readRecentSubagents({
      runtimeId: "s_worker_1",
      limit: 20,
    });
    const projectedSubagents = projectBridgeRecentSubagents(rawSubagents, "s_worker_1");
    expect(projectedSubagents).toEqual({
      available: true,
      sessionId: "s_worker_1",
      subagents: [
        {
          id: "sub_done",
          parentSessionId: "s_worker_1",
          parentAgentId: "agt_worker",
          parentRuntimeId: "s_worker_1",
          label: "Inspect bridge logs",
          role: "researcher",
          status: "completed",
          startedAt: new Date(1_700_000_000_000).toISOString(),
          finishedAt: new Date(1_700_000_005_000).toISOString(),
          durationMs: 5000,
          summary: "Inspect bridge logs",
        },
      ],
    });

    const evictOutcome = await commands.evictAgent({
      callId: "evict-1",
      name: "worker",
      agentId: "agt_worker",
    });
    expect(evictOutcome.status).toBe("done");
    expect(mock.requests.at(-1)).toEqual({
      method: "live.command",
      params: {
        callId: "evict-1",
        method: "agent.evict",
        params: {
          agentId: "agt_worker",
          name: "worker",
        },
      },
    });

    const deleteOutcome = await commands.deleteAgent({
      callId: "delete-1",
      name: "worker",
      agentId: "agt_worker",
      confirm: true,
      confirmName: "worker",
    });
    expect(deleteOutcome.status).toBe("done");
    expect(mock.requests.at(-1)).toEqual({
      method: "live.command",
      params: {
        callId: "delete-1",
        method: "agent.delete",
        params: {
          name: "worker",
          confirm: true,
          confirmName: "worker",
          agentId: "agt_worker",
        },
      },
    });

    commands.dispose();
  });
});

it("does not launch on a replacement source, during publication or after a delayed connect", async () => {
  const invoke = vi.fn(), write = vi.fn();
  let generation = "current", replacing = false;
  let gatewayUrl = "bridge://local";
  const status = () => ({ gatewayUrl, sourceGeneration: generation, nodeId: "local" });
  const hub = createMockBridgeHub();
  hub.setAvailable(["agents", "send", "operator_proof", "agent_lifecycle"]);
  let release!: () => void;
  const connection = new Promise<void>(resolve => { release = resolve; });
  const nexus = { async connect() {
    await connection;
    return { ...await rosterFixture(hub.hub).connect(), transport: { write } };
  } };
  const ui = Object.assign(Object.create(NexusUi.prototype), {
    ctx: { nexus, backend: { invoke } },
    store: { getSnapshot: () => ({ status: status(), sourceEpoch: 1 }), get replacingPublishedAuthority() { return replacing; } },
    agentScopeReady: () => true,
  });
  ui.bridgeCommands = new BridgeCommandsClient(hub.hub, nexus, () => ui.captureAgentScope());
  const args = { kind: "claude", name: "worker", expectedGatewayUrl: "bridge://local", expectedSourceGeneration: generation };
  await expect(ui.launchAgent({ ...args, expectedGatewayUrl: "https://remote.example" })).rejects.toThrow();
  await expect(ui.launchAgent({ ...args, expectedSourceGeneration: "old" })).rejects.toThrow();
  replacing = true;
  await expect(ui.launchAgent(args)).rejects.toThrow();
  replacing = false;
  gatewayUrl = "http://127.0.0.1:4100";
  ui.bridgeAgents = { nodeId: () => "local", isActive: () => true };
  ui.agentScopeReady = () => false;
  await expect(ui.launchAgent({ ...args, expectedGatewayUrl: gatewayUrl })).rejects.toThrow();
  gatewayUrl = "bridge://local";
  ui.agentScopeReady = () => true;
  const pending = ui.launchAgent(args);
  generation = "next";
  release();
  await expect(pending).rejects.toThrow();
  expect(write).not.toHaveBeenCalled();
  expect(invoke).not.toHaveBeenCalled();
});
