// @vitest-environment jsdom
// Part 2 RED->GREEN tests:
// Wire Lens to Gateway push events (agent.lifecycle, session.transcript.updated,
// session.model) and remove the last three fallback polling timers.
import { fleetLanesFrom } from "./nexusLanes.testShim";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PluginContext } from "./plugin-api";
import {
  AgentLifecycleTracker,
  type LifecycleAuthorityContext,
  type LifecycleTransport,
} from "./agentLifecycle";
import { NexusUi } from "./runtime";

const GATEWAY = "http://gateway";
const OTHER_GATEWAY = "http://other-gateway";
const LANE = { agentId: "a_integrator", sessionId: "s_integrator" };
const CONTEXT: LifecycleAuthorityContext = {
  authorityKey: `${GATEWAY}\0op@default\0gen-1`,
  gatewayUrl: GATEWAY,
};

const instances: NexusUi[] = [];

afterEach(() => {
  instances.splice(0).forEach((ui) => ui.dispose());
  vi.useRealTimers();
});

function createRuntimeHarness(overrides: Record<string, unknown | ((args: Record<string, unknown>) => unknown)> = {}) {
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  const invoke = vi.fn(async (verb: string, args: Record<string, unknown> = {}): Promise<unknown> => {
    if (Object.prototype.hasOwnProperty.call(overrides, verb)) {
      const entry = overrides[verb];
      return typeof entry === "function" ? (entry as (a: Record<string, unknown>) => unknown)(args) : entry;
    }
    if (verb === "status") {
      return {
        configured: true,
        connected: true,
        gatewayUrl: GATEWAY,
        recordingMode: "gateway",
        agentLifecycleAuthorized: true,
        localOperatorName: "op",
        localOperatorProject: "default",
      };
    }
    if (verb === "members") {
      return {
        members: [
          {
            name: "integrator",
            agentId: LANE.agentId,
            sessionId: LANE.sessionId,
            agent: "claude",
            presence: "online",
          },
        ],
      };
    }
    if (verb === "threads") return { threads: [] };
    if (verb === "queue_snapshot") return { sessionId: args.sessionId, commands: [] };
    if (verb === "observe_tail") return { events: [], live: true, turnActive: false };
    if (verb === "session_transcript") {
      return {
        events: [],
        head: { root_id: "file", revision: 1 },
        cursors: {},
        has_before: false,
        has_after: false,
        recording_warning: null,
      };
    }
    return {};
  });
  const fail = vi.fn();
  const events = {
    on: (stream: string, listener: (payload: unknown) => void) => {
      let bucket = listeners.get(stream);
      if (!bucket) {
        bucket = new Set();
        listeners.set(stream, bucket);
      }
      bucket.add(listener);
      return () => {
        bucket?.delete(listener);
      };
    },
  };
  const ctx = {
    backend: { invoke },
    fail,
    events,
    lanes: fleetLanesFrom(events),
    storage: { get: (_key: string, fallback: unknown) => fallback, set: async () => {} },
  } as unknown as PluginContext;
  const ui = new NexusUi(ctx);
  instances.push(ui);
  const emit = (stream: string, payload: unknown) => {
    for (const listener of [...(listeners.get(stream) ?? [])]) {
      listener(payload);
    }
  };
  return { ui, invoke, fail, emit };
}

describe("push-driven lifecycle, transcript, and model updates (zero fallback timers)", () => {
  it("1. agent.lifecycle: removes 1s/2s poll timer and refreshes status immediately on pushed agent.lifecycle", async () => {
    vi.useFakeTimers();
    let reads = 0;
    const responses = [
      {
        commandId: "cmd_1",
        agentId: "a_integrator",
        sessionId: "s_integrator",
        action: "restart",
        phase: "waiting_for_idle",
        reason: "busy",
        revision: 1,
      },
      {
        commandId: "cmd_1",
        agentId: "a_integrator",
        sessionId: "s_integrator",
        action: "restart",
        phase: "resumed",
        reboundIncarnation: { id: `ri_${"b".repeat(64)}`, startedAt: 2000 },
        revision: 2,
      },
    ];
    const transport: LifecycleTransport = {
      submit: vi.fn(async () => ({
        commandId: "cmd_1",
        status: "pending",
        createdAt: 100,
        revision: 1,
        seq: 1,
      })),
      readStatus: vi.fn(async () => responses[Math.min(reads++, responses.length - 1)]!),
    };
    const tracker = new AgentLifecycleTracker(transport);
    tracker.syncAuthority(CONTEXT.authorityKey);

    await tracker.submit({ gatewayUrl: GATEWAY, ...LANE }, "restart", CONTEXT);
    await vi.advanceTimersByTimeAsync(0);
    expect(transport.readStatus).toHaveBeenCalledTimes(1);
    expect(tracker.getOperation(GATEWAY, LANE.agentId, LANE.sessionId)?.phase).toBe("waiting_for_idle");

    // No 1s/2s fallback timer should poll while waiting.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(transport.readStatus).toHaveBeenCalledTimes(1);

    // Foreign gateway or foreign commandId push is ignored.
    const applyPush = (tracker as unknown as {
      applyPushedLifecycleEvent?: (gatewayUrl: string, frame: unknown) => boolean;
    }).applyPushedLifecycleEvent;
    expect(typeof applyPush).toBe("function");

    expect(
      applyPush!.call(tracker, OTHER_GATEWAY, {
        t: "agent.lifecycle",
        commandId: "cmd_1",
        agentId: "a_integrator",
        sessionId: "s_integrator",
        action: "restart",
        phase: "ready",
        revision: 1,
        detail: null,
        error: null,
        incarnation: { id: "inc_new", startedAt: 2000 },
        incarnationRevision: 2,
        ts: "2026-12-08T14:00:00.000Z",
      }),
    ).toBe(false);
    expect(
      applyPush!.call(tracker, GATEWAY, {
        t: "agent.lifecycle",
        commandId: "cmd_other",
        agentId: "a_integrator",
        sessionId: "s_integrator",
        action: "restart",
        phase: "ready",
        revision: 1,
        detail: null,
        error: null,
        incarnation: null,
        incarnationRevision: null,
        ts: "2026-12-08T14:00:00.000Z",
      }),
    ).toBe(false);
    expect(transport.readStatus).toHaveBeenCalledTimes(1);

    // Matching pushed agent.lifecycle triggers immediate coalesced status refresh -> terminal resumed.
    expect(
      applyPush!.call(tracker, GATEWAY, {
        t: "agent.lifecycle",
        commandId: "cmd_1",
        agentId: "a_integrator",
        sessionId: "s_integrator",
        action: "restart",
        phase: "ready",
        revision: 2,
        detail: "ready",
        error: null,
        incarnation: { id: `ri_${"b".repeat(64)}`, startedAt: 2000 },
        incarnationRevision: 3,
        ts: "2026-12-08T14:00:01.000Z",
      }),
    ).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(transport.readStatus).toHaveBeenCalledTimes(2);
    expect(tracker.getOperation(GATEWAY, LANE.agentId, LANE.sessionId)?.phase).toBe("resumed");
  });

  it("1b. runtime routes sys.agent.lifecycle fleet events without triggering a full roster refresh", async () => {
    vi.useFakeTimers();
    let reads = 0;
    const { ui, invoke, emit } = createRuntimeHarness({
      agent_lifecycle_submit: async () => ({
        commandId: "cmd_fleet",
        status: "pending",
        createdAt: 100,
        revision: 1,
        seq: 1,
      }),
      agent_lifecycle_status: async () =>
        ++reads === 1
          ? {
              commandId: "cmd_fleet",
              agentId: "a_integrator",
              sessionId: "s_integrator",
              action: "stop",
              phase: "stopping",
              revision: 1,
            }
          : {
              commandId: "cmd_fleet",
              agentId: "a_integrator",
              sessionId: "s_integrator",
              action: "stop",
              phase: "stopped",
              revision: 2,
            },
    });
    await ui.store.refresh();
    await ui.runAgentLifecycleAction(
      { name: "integrator", agent: "claude", kind: "agent", ...LANE },
      "stop",
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(ui.agentLifecycle.getOperation(GATEWAY, LANE.agentId, LANE.sessionId)?.phase).toBe("stopping");
    const membersBefore = invoke.mock.calls.filter(([verb]) => verb === "members").length;

    // Non-terminal sys.agent.lifecycle push must NOT trigger a full roster refresh.
    emit("fleet", {
      kind: "agent_lifecycle",
      topic: "sys.agent.lifecycle",
      seq: 1,
      gatewayUrl: GATEWAY,
      sessionId: "s_integrator",
      lifecycle: "stopping",
      data: {
        t: "agent.lifecycle",
        commandId: "cmd_fleet",
        agentId: "a_integrator",
        sessionId: "s_integrator",
        action: "stop",
        phase: "stopping",
        revision: 1,
        detail: "stopping",
        error: null,
        incarnation: null,
        incarnationRevision: null,
        ts: "2026-12-08T14:00:01.000Z",
      },
    });
    // Still stopping on first read, zero members refresh triggered by sys.agent.lifecycle.
    expect(invoke.mock.calls.filter(([verb]) => verb === "members").length).toBe(membersBefore);

    // Terminal push triggers status refresh -> stopped.
    emit("fleet", {
      kind: "agent_lifecycle",
      topic: "sys.agent.lifecycle",
      seq: 2,
      gatewayUrl: GATEWAY,
      sessionId: "s_integrator",
      lifecycle: "stopped",
      data: {
        t: "agent.lifecycle",
        commandId: "cmd_fleet",
        agentId: "a_integrator",
        sessionId: "s_integrator",
        action: "stop",
        phase: "stopped",
        revision: 2,
        detail: "stopped",
        error: null,
        incarnation: null,
        incarnationRevision: null,
        ts: "2026-12-08T14:00:02.000Z",
      },
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(ui.agentLifecycle.getOperation(GATEWAY, LANE.agentId, LANE.sessionId)?.phase).toBe("stopped");
  });

  it("2. session.transcript.updated: removes 2s gatewayHistoryTimer and fetches delta strictly on push", async () => {
    vi.useFakeTimers();
    const { ui, invoke, emit } = createRuntimeHarness();
    await ui.store.refresh();
    const release = ui.retainSessionObserver("integrator", LANE.sessionId, LANE);
    const historyReads = () => invoke.mock.calls.filter(([verb]) => verb === "session_transcript");

    // Advancing 30s with no pushed transcript_updated must trigger ZERO periodic history polls.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(historyReads()).toHaveLength(0);

    // Foreign gateway push is ignored.
    emit("session-stream", {
      session: "integrator",
      gateway: OTHER_GATEWAY,
      agentId: LANE.agentId,
      runtimeSessionId: LANE.sessionId,
      op: "transcript_updated",
      latestSeq: 1,
    });
    await vi.advanceTimersByTimeAsync(32);
    expect(historyReads()).toHaveLength(0);

    // Matching session.transcript.updated push triggers immediate delta hydration.
    emit("session-stream", {
      session: "integrator",
      gateway: GATEWAY,
      agentId: LANE.agentId,
      runtimeSessionId: LANE.sessionId,
      op: "transcript_updated",
      latestSeq: 1,
    });
    await vi.advanceTimersByTimeAsync(32);
    expect(historyReads()).toHaveLength(1);

    // No further polling after the push-driven read completes.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(historyReads()).toHaveLength(1);
    release();
  });

  it("reads a new head within two seconds even if an earlier observation never settles", async () => {
    vi.useFakeTimers();
    let first = true;
    const { ui, invoke, emit } = createRuntimeHarness({
      observe_tail: () => {
        if (!first) return { events: [], live: true };
        first = false;
        return new Promise(() => {});
      },
    });
    await ui.store.refresh();
    const release = ui.retainSessionObserver("integrator", LANE.sessionId, LANE);
    const push = (latestSeq: number) => emit("session-stream", {
      session: "integrator", gateway: GATEWAY, agentId: LANE.agentId,
      runtimeSessionId: LANE.sessionId, op: "transcript_updated", latestSeq,
    });
    push(1);
    await vi.advanceTimersByTimeAsync(50);
    push(2);
    await vi.advanceTimersByTimeAsync(1000);
    push(3);
    await vi.advanceTimersByTimeAsync(1000);
    expect(invoke.mock.calls.filter(([verb]) => verb === "session_transcript")).toHaveLength(2);
    release();
  });

  it("publishes slow saved pages in order under sustained pushes without overlapping reads", async () => {
    vi.useFakeTimers();
    let started = 0;
    let active = 0;
    let peak = 0;
    const { ui, emit } = createRuntimeHarness({
      session_transcript: async () => {
        const revision = ++started;
        peak = Math.max(peak, ++active);
        await new Promise(resolve => setTimeout(resolve, 2200));
        active--;
        return { events: [], head: { root_id: "file", revision }, cursors: {}, has_before: false, has_after: false };
      },
    });
    await ui.store.refresh();
    const release = ui.retainSessionObserver("integrator", LANE.sessionId, LANE);
    const key = ui.sessionLaneKey("integrator", LANE);
    for (let i = 0; i < 10; i++) {
      emit("session-stream", { session: "integrator", gateway: GATEWAY, agentId: LANE.agentId,
        runtimeSessionId: LANE.sessionId, op: "transcript_updated", latestSeq: i + 1 });
      await vi.advanceTimersByTimeAsync(500);
      if (i === 4) expect(ui.sessionStream.getSnapshot(key).pactRevision).toBe(1);
    }
    expect(peak).toBe(1);
    expect(ui.sessionStream.getSnapshot(key).pactRevision).toBe(2);
    release();
  });

  it("3. session.model: removes 1s/5s confirmation setInterval and settles nativeSwitch on pushed session.model", async () => {
    vi.useFakeTimers();
    const requested = { bindingId: "native-owner", requestId: 1, modelId: "opus", observedAt: 100 };
    const initialCatalog = {
      version: 1,
      binding: { agentId: LANE.agentId, runtimeId: "runtime-native", sessionId: LANE.sessionId },
      backend: "headed",
      revision: 7,
      availability: "available",
      effortAvailability: "available",
      reason: null,
      modelCatalog: {
        source: "claude.cli.initialize",
        effortAvailability: "available",
        options: [{ modelId: "opus", name: "Opus", efforts: ["high"], effortAvailability: "available" }],
      },
      modelSwitch: { bindingId: "native-owner", requested, reason: "waiting_for_turn" },
      configOptions: [],
      selectors: [],
      configured: [],
      reportedActive: null,
      methods: ["_nexus/session/queue_model_switch"],
    };

    const { ui, invoke, emit } = createRuntimeHarness({
      models: initialCatalog,
      configure_model: {
        status: "acknowledged",
        method: "_nexus/session/queue_model_switch",
        nativeRequest: requested,
      },
    });
    await ui.store.refresh();
    await ui.refreshSessionModelCatalog("integrator", LANE);
    const snapshot = () => ui.sessionModelSnapshot("integrator", LANE);
    await ui.configureSessionModel("integrator", snapshot().acpCatalog!.choices[0]!, undefined, LANE);
    expect(snapshot().nativeSwitch?.wait).toBe("waiting_for_turn");

    const modelReads = () => invoke.mock.calls.filter(([verb]) => verb === "models");
    expect(modelReads()).toHaveLength(1);

    const release = ui.watchNativeModelConfirmation("integrator", snapshot().nativeSwitch!.id, LANE);
    // Advancing 125s must NOT run any 1s/5s polling timer.
    await vi.advanceTimersByTimeAsync(125_000);
    expect(modelReads()).toHaveLength(1);
    expect(snapshot().nativeSwitch?.wait).toBe("waiting_for_turn");

    // Stale lower revision push on same runtimeId is ignored.
    emit("session-stream", {
      session: "integrator",
      gateway: GATEWAY,
      agentId: LANE.agentId,
      runtimeSessionId: LANE.sessionId,
      op: "session_model",
      runtimeId: "runtime-native",
      catalog: {
        ...initialCatalog,
        t: "session.model",
        agentId: LANE.agentId,
        sessionId: LANE.sessionId,
        runtimeId: "runtime-native",
        revision: 6,
        modelSwitch: {
          bindingId: "native-owner",
          requested,
          confirmed: { ...requested, source: "claude.native.model", observedAt: 101 },
        },
        ts: "2026-12-08T14:00:00.000Z",
      },
    });
    await vi.advanceTimersByTimeAsync(32);
    expect(snapshot().nativeSwitch?.wait).toBe("waiting_for_turn");

    // Authoritative pushed session.model with confirmed switch settles immediately with zero extra GET /models.
    emit("session-stream", {
      session: "integrator",
      gateway: GATEWAY,
      agentId: LANE.agentId,
      runtimeSessionId: LANE.sessionId,
      op: "session_model",
      runtimeId: "runtime-native",
      catalog: {
        ...initialCatalog,
        t: "session.model",
        agentId: LANE.agentId,
        sessionId: LANE.sessionId,
        runtimeId: "runtime-native",
        revision: 8,
        modelSwitch: {
          bindingId: "native-owner",
          requested,
          reason: null,
          confirmed: { ...requested, source: "claude.native.model", observedAt: 102 },
        },
        reportedActive: {
          kind: "configured",
          modelId: "opus",
          source: "claude.native.model",
          observedAt: 102,
        },
        ts: "2026-12-08T14:00:01.000Z",
      },
    });
    await vi.advanceTimersByTimeAsync(32);
    expect(snapshot().nativeSwitch).toBeUndefined();
    expect(snapshot().acpCatalog?.reported?.modelId).toBe("opus");
    expect(modelReads()).toHaveLength(1);
    release();
  });

  it("4. gateway_push_capability: surfaces unsupported notice for active Gateway, ignores foreign Gateways, and clears on support or disconnect", async () => {
    const { ui, invoke, emit } = createRuntimeHarness();
    await ui.store.refresh();
    const memberReadsBefore = invoke.mock.calls.filter(([verb]) => verb === "members").length;
    expect(ui.store.getSnapshot().gatewayPushUnsupported).toBeFalsy();

    // Foreign gateway capability event is ignored.
    emit("fleet", {
      kind: "gateway_push_capability",
      gatewayUrl: OTHER_GATEWAY,
      topic: "sys.agent.lifecycle",
      supported: false,
      error: "sys.agent.lifecycle is not a Gateway message topic",
    });
    expect(ui.store.getSnapshot().gatewayPushUnsupported).toBeFalsy();

    // Active gateway unsupported notice surfaces without triggering roster refresh.
    emit("fleet", {
      kind: "gateway_push_capability",
      gatewayUrl: GATEWAY,
      topic: "sys.agent.lifecycle",
      supported: false,
      error: "sys.agent.lifecycle is not a Gateway message topic",
    });
    expect(ui.store.getSnapshot().gatewayPushUnsupported).toBe(true);
    expect(invoke.mock.calls.filter(([verb]) => verb === "members")).toHaveLength(memberReadsBefore);

    // Upgraded gateway ack clears the notice without triggering roster refresh.
    emit("fleet", {
      kind: "gateway_push_capability",
      gatewayUrl: GATEWAY,
      topic: "sys.agent.lifecycle",
      supported: true,
    });
    expect(ui.store.getSnapshot().gatewayPushUnsupported).toBe(false);
    expect(invoke.mock.calls.filter(([verb]) => verb === "members")).toHaveLength(memberReadsBefore);

    // Authority change also clears any prior unsupported flag.
    emit("fleet", {
      kind: "gateway_push_capability",
      gatewayUrl: GATEWAY,
      topic: "sys.agent.lifecycle",
      supported: false,
      error: "sys.agent.lifecycle is not a Gateway message topic",
    });
    expect(ui.store.getSnapshot().gatewayPushUnsupported).toBe(true);
    ui.store.noteAuthorityChange();
    expect(ui.store.getSnapshot().gatewayPushUnsupported).toBe(false);
  });

  it("4b. gateway_push_capability survives UI reload via status() and cold-boot pre-connected arrival race (H1)", async () => {
    // 1. Reload / second window: status() reports latched gatewayPushUnsupported=true on first refresh.
    const reloaded = createRuntimeHarness({
      status: async () => ({
        configured: true,
        connected: true,
        gatewayUrl: GATEWAY,
        recordingMode: "gateway",
        writeAuthenticated: true,
        gatewayPushUnsupported: true,
        gatewayPushUnsupportedError: "sys.agent.lifecycle is not a Gateway message topic",
      }),
    });
    await reloaded.ui.store.refresh();
    expect(reloaded.ui.store.getSnapshot().gatewayPushUnsupported).toBe(true);
    expect(reloaded.ui.store.getSnapshot().gatewayPushUnsupportedError).toContain(
      "not a Gateway message topic",
    );

    // 2. Cold-boot race: gateway_push_capability(supported=false) arrives BEFORE status.connected === true commits.
    const cold = createRuntimeHarness();
    expect(cold.ui.store.getSnapshot().status).toBeNull();
    cold.emit("fleet", {
      kind: "gateway_push_capability",
      gatewayUrl: GATEWAY,
      topic: "sys.agent.lifecycle",
      supported: false,
      error: "sys.agent.lifecycle is not a Gateway message topic",
    });
    await cold.ui.store.refresh();
    expect(cold.ui.store.getSnapshot().gatewayPushUnsupported).toBe(true);

    // 3. Cold-boot foreign-gateway push event is discarded once connected to active GATEWAY.
    const foreign = createRuntimeHarness();
    foreign.emit("fleet", {
      kind: "gateway_push_capability",
      gatewayUrl: OTHER_GATEWAY,
      topic: "sys.agent.lifecycle",
      supported: false,
      error: "sys.agent.lifecycle is not a Gateway message topic",
    });
    await foreign.ui.store.refresh();
    expect(foreign.ui.store.getSnapshot().gatewayPushUnsupported).toBeFalsy();
  });

  it("coalesces sustained streaming transcript_updated bursts while keeping gap recovery immediate", async () => {
    vi.useFakeTimers();
    const { ui, invoke, emit } = createRuntimeHarness();
    await ui.store.refresh();
    const release = ui.retainSessionObserver("integrator", LANE.sessionId, LANE);
    const historyReads = () => invoke.mock.calls.filter(([verb]) => verb === "session_transcript");

    // 10 rapid streaming pushes (100ms apart = 10/s): first 2 run immediately,
    // remaining 8 coalesce into a single trailing hydrate at 1,000ms.
    for (let seq = 1; seq <= 10; seq += 1) {
      emit("session-stream", {
        session: "integrator",
        gateway: GATEWAY,
        agentId: LANE.agentId,
        runtimeSessionId: LANE.sessionId,
        op: "transcript_updated",
        latestSeq: seq,
      });
      await vi.advanceTimersByTimeAsync(100);
    }
    // Before the 1,000ms coalescing window elapses: only the 2 initial pushes ran!
    expect(historyReads()).toHaveLength(2);

    // Once the trailing window fires, all coalesced pushes drain in 1 hydrate.
    await vi.advanceTimersByTimeAsync(200);
    expect(historyReads()).toHaveLength(3);

    // Immediate gap recovery (cursor_reset -> latestSeq === 0) bypasses coalescing even inside the window!
    emit("session-stream", {
      session: "integrator",
      gateway: GATEWAY,
      agentId: LANE.agentId,
      runtimeSessionId: LANE.sessionId,
      op: "cursor_reset",
    });
    await vi.advanceTimersByTimeAsync(20);
    expect(historyReads()).toHaveLength(4);

    release();
  });
});
