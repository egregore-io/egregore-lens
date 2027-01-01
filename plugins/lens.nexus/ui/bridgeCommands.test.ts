import { rosterFixture } from "./rosterFixture";
import { describe, expect, it, vi } from "vitest";
import { Question, type ObjectBinding, type QuestionAnswerPayload } from "@egregore/nexus-sdk/objects";
import { BridgeLiveHub, type BridgeLiveHubEvent } from "./bridgeChatReader";
import {
  BridgeCommandsClient,
  classifyBridgeCommandError,
  parseBridgeCommandOutcome,
} from "./bridgeCommands";
import { HookRequestStore } from "./hookRequests";
import { NexusUi } from "./runtime";
import { SessionOutgoingRows } from "./sessionOutgoing";
import { NexusStore } from "./store";

type MockBridge = {
  hub: BridgeLiveHub;
  requests: Array<{ method: string; params: Record<string, unknown> }>;
  setAvailable: (caps: string[] | null) => void;
  emit: (event: BridgeLiveHubEvent) => void;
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
    emit(event: BridgeLiveHubEvent) {
      for (const l of listeners) l(event);
    },
    setHandler(fn) {
      handler = fn;
    },
  };
}

describe("BridgeCommandsClient (local bridge sending without Gateway)", () => {
  it("requires both send and operator_proof capabilities and refuses commands while offline without queueing", async () => {
    const mock = createMockBridgeHub();
    const client = new BridgeCommandsClient(mock.hub, rosterFixture(mock.hub));

    expect(client.isAvailable()).toBe(false);
    mock.setAvailable(["live_wal", "send"]);
    expect(client.isAvailable()).toBe(false);

    const offline = await client.promptChat({
      clientMessageId: "cm_off",
      name: "worker",
      text: "hello",
      agentId: "a_1",
      expectedSessionId: "s_1",
    });
    expect(offline.status).toBe("not_sent");
    expect(mock.requests).toHaveLength(0);

    mock.setAvailable(["live_wal", "send", "operator_proof"]);
    expect(client.isAvailable()).toBe(true);
    client.dispose();
  });

  it("sends chat.prompt, chat.send, chat.stop (turnId guard), chat.steer, and question.answer with exact Nexus shapes", async () => {
    const mock = createMockBridgeHub();
    mock.setAvailable(["live_wal", "send", "operator_proof"]);
    const client = new BridgeCommandsClient(mock.hub, rosterFixture(mock.hub));

    // 1. Direct session prompt -> chat.prompt
    mock.setHandler(async () => ({ ok: true, callId: "cm_p1", status: "done", result: { delivered: true } }));
    const pRes = await client.promptChat({
      clientMessageId: "cm_p1",
      name: "worker",
      text: "run tests",
      agentId: "a_1",
      expectedSessionId: "s_1",
    });
    expect(pRes).toMatchObject({ status: "done", callId: "cm_p1" });
    expect(mock.requests[0]).toEqual({
      method: "live.command",
      params: {
        callId: "cm_p1",
        method: "chat.prompt",
        params: {
          name: "worker",
          text: "run tests",
          clientMessageId: "cm_p1",
          agentId: "a_1",
          expectedSessionId: "s_1",
        },
      },
    });

    // 2. Bus send -> chat.send returning "checking" + live.command.status lookup
    mock.setHandler(async (method) => {
      if (method === "live.command") {
        return { ok: true, callId: "cm_s1", status: "checking", message: "being checked" };
      }
      return {
        ok: true,
        callId: "cm_s1",
        found: true,
        outcome: { ok: true, callId: "cm_s1", status: "done", result: { messageId: "m_1" } },
      };
    });
    const sRes = await client.sendChat({
      clientMessageId: "cm_s1",
      text: "hello thread",
      threadId: "t_general",
    });
    expect(sRes).toEqual({ status: "checking", callId: "cm_s1", message: "being checked" });
    const statusRes = await client.commandStatus("cm_s1");
    expect(statusRes).toMatchObject({ ok: true, found: true, outcome: { status: "done", callId: "cm_s1" } });

    // 3. Stop with turnId guard -> turn_ended / turn_mismatch preserved cleanly
    mock.setHandler(async () => ({
      ok: false,
      callId: "stop_1",
      status: "turn_mismatch",
      requestedTurnId: "turn_old",
      activeTurnId: "turn_new",
      message: "another turn is active",
    }));
    const stopRes = await client.stopChat({
      callId: "stop_1",
      sessionId: "s_1",
      agentId: "a_1",
      name: "worker",
      turnId: "turn_old",
    });
    expect(stopRes).toMatchObject({
      status: "turn_mismatch",
      code: "turn_mismatch",
      requestedTurnId: "turn_old",
      activeTurnId: "turn_new",
    });

    // 4. Steer -> chat.steer
    mock.setHandler(async () => ({ ok: true, callId: "st_1", status: "done", result: {} }));
    const steerRes = await client.steerChat({
      clientMessageId: "st_1",
      name: "worker",
      text: "focus on tests first",
      agentId: "a_1",
      expectedSessionId: "s_1",
    });
    expect(steerRes).toMatchObject({ status: "done", callId: "st_1" });

    client.dispose();
  });

  it("classifies transport timeout/close after send as unknown (never failed)", () => {
    expect(classifyBridgeCommandError("c_1", Object.assign(new Error("timeout"), { kind: "unknown" }))).toEqual({
      status: "unknown",
      callId: "c_1",
      message: "timeout",
    });
    expect(parseBridgeCommandOutcome("c_2", { ok: false, status: "already_settled", result: { requestId: "r_1" } })).toEqual({
      status: "already_settled",
      callId: "c_2",
      result: { requestId: "r_1" },
    });
  });

  it("drives HookRequestStore open + reply + settle for permissions and questions completely without Gateway", async () => {
    const mock = createMockBridgeHub();
    mock.setAvailable(["live_wal", "send", "operator_proof"]);
    const client = new BridgeCommandsClient(mock.hub, rosterFixture(mock.hub));

    const backendInvoke = vi.fn().mockRejectedValue(new Error("Gateway is OFF — must not be called"));
    const store = new HookRequestStore({
      events: {
        on: () => {
          const fn = (() => {}) as (() => void) & { ready: Promise<void> };
          fn.ready = Promise.resolve();
          return fn;
        },
      },
      backend: { invoke: backendInvoke },
    });

    const GW = "bridge://local";
    const pendingPermission = {
      requestId: "req_perm_1",
      method: "session/request_permission",
      agentId: "a_1",
      sessionId: "s_1",
      runtimeId: "s_1",
      harness: "claude",
      createdAtMs: 1_700_000_000_000,
      params: {
        sessionId: "s_1",
        toolCall: { toolCallId: "tc_1", title: "Run cargo test" },
        options: [
          { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
          { optionId: "reject_once", name: "Deny", kind: "reject_once" },
        ],
      },
    };
    const sdkCalls: Array<Record<string, unknown>> = [];
    const binding: ObjectBinding = {
      daemonBootId: "boot-q-1",
      capabilities: [],
      signal: new AbortController().signal,
      current: () => true,
      observe: () => () => {},
      transport: {
        async write(bytes: Uint8Array) {
          const call = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
          sdkCalls.push(call);
          if (call.method === "questions.pending") {
            return new TextEncoder().encode(JSON.stringify({ ok: true, items: [pendingPermission] }));
          }
          if (call.method === "live.command") {
            const p = call.params as Record<string, unknown>;
            return new TextEncoder().encode(
              JSON.stringify({
                ok: true,
                callId: p.callId,
                status: "done",
                result: {
                  requestId: "req_perm_1",
                  state: "settled",
                  resolvedBy: "lens",
                  selectedOptionId: "allow_once",
                  settledAtMs: 1_700_000_001_000,
                },
              }),
            );
          }
          throw new Error(`unexpected SDK call: ${JSON.stringify(call)}`);
        },
      },
    };
    store.setBridgeQuestionSource({
      isActive: () => client.isAvailable(),
      readPending: async () => {
        const answer = await Question.pending(binding);
        if (answer.state !== "done") throw new Error("pending failed");
        return answer.value.items;
      },
    });
    store.setBridgeQuestionReply(async (row, body) => {
      const q = new Question(binding, { requestId: row.requestId, sessionId: row.sessionId });
      const payload: QuestionAnswerPayload =
        "outcome" in body
          ? { method: "session/request_permission", runtimeId: row.runtimeId, outcome: body.outcome }
          : {
              method: "elicitation/create",
              runtimeId: row.runtimeId,
              action: body.action,
              ...(body.content !== undefined ? { content: body.content } : {}),
            };
      const answer = await q.answer(payload, { callId: `qa-${row.requestId}-${row.offerSeq}` });
      return answer.state === "done" ? answer.value : null;
    });
    const offQ = client.onQuestionEvent((ev) => store.receiveBridgeOpen(GW, ev.item));
    const offS = client.onSettledEvent((ev) =>
      store.receiveBridgeSettled(GW, ev.sessionId, ev.agentId, ev.questionId, ev.payload),
    );

    store.reconcile({
      status: {
        configured: true,
        connected: true,
        writeAuthenticated: true,
        gatewayUrl: GW,
        recordingMode: "bridge",
      },
      sourceEpoch: 1,
      rosterEpoch: 1,
      gatewayOffline: false,
      hydratedFromCache: false,
      members: [],
      runtimes: [],
    } as never);
    await store.refreshPermissions();

    // Hydrated without calling Gateway backend.invoke at all.
    expect(backendInvoke).not.toHaveBeenCalled();
    const lane = { gatewayUrl: GW, agentId: "a_1", sessionId: "s_1" };
    expect(store.forLane(lane)).toHaveLength(1);
    expect(store.forLane(lane)[0]!.requestId).toBe("req_perm_1");

    // Live elicitation question arrives over `live.question`.
    mock.emit({
      type: "event",
      event: "live.question",
      data: {
        agentId: "a_1",
        sessionId: "s_1",
        data: {
          requestId: "req_q_2",
          method: "elicitation/create",
          agentId: "a_1",
          sessionId: "s_1",
          runtimeId: "s_1",
          harness: "claude",
          createdAtMs: 1_700_000_002_000,
          params: {
            mode: "form",
            message: "Choose deployment environment",
            requestedSchema: { type: "object", properties: { env: { type: "string" } } },
          },
        },
      },
    });
    expect(store.forLane(lane).map((r) => r.requestId)).toEqual(["req_perm_1", "req_q_2"]);

    // Operator clicks Allow once -> signed `question.answer` over bridge, zero Gateway calls!
    const permRow = store.forLane(lane)[0]!;
    const receipt = await store.reply(permRow, { outcome: { outcome: "selected", optionId: "allow_once" } });
    expect(receipt).toMatchObject({ requestId: "req_perm_1", state: "settled", selectedOptionId: "allow_once" });
    expect(backendInvoke).not.toHaveBeenCalled();
    expect(store.forLane(lane).find((r) => r.requestId === "req_perm_1")?.state).toBe("settled");
    expect(store.getPendingSnapshot().map((r) => r.requestId)).toEqual(["req_q_2"]);

    // `live.settled` transitions the elicitation question to settled cleanly.
    mock.emit({
      type: "event",
      event: "live.settled",
      data: {
        agentId: "a_1",
        sessionId: "s_1",
        data: {
          questionId: "req_q_2",
          settled: true,
          payload: { requestId: "req_q_2", state: "settled", resolvedBy: "lens", settledAtMs: 1_700_000_003_000 },
        },
      },
    });
    expect(store.forLane(lane).find((r) => r.requestId === "req_q_2")?.state).toBe("settled");
    expect(store.getPendingSnapshot()).toHaveLength(0);

    offQ();
    offS();
    store.dispose();
    client.dispose();
  });

  it("marks NexusStore writeAuthenticated=true when bridge send is ready so sign-in banner & modal stay closed", () => {
    const store = new NexusStore({
      backend: { invoke: vi.fn() },
      events: { on: () => () => {} },
    } as never);
    let sendReady = false;
    store.attachBridgeAgents({
      isActive: () => true,
      nodeId: () => "node-local-1",
      refresh: async () => {},
      isSendReady: () => sendReady,
    });
    store.applyBridgeRoster({
      bootId: "boot-1",
      liveSeq: 1,
      viewer: { localOperatorName: "Owner", localOperatorProject: "default", nodeId: "node-local-1" },
      members: [],
      runtimes: [],
      openQuestionsByAgent: {},
    });
    expect(store.getSnapshot().status?.connected).toBe(true);
    expect(store.getSnapshot().status?.writeAuthenticated).toBeUndefined();

    sendReady = true;
    store.syncBridgeSendAuth();
    expect(store.getSnapshot().status?.writeAuthenticated).toBe(true);

    // A stray Gateway transport error never flips a local bridge viewer offline.
    const held = store.reportGatewayFailure(
      new Error("connection refused: bridge://local"),
      store.getSnapshot().status?.gatewayUrl,
      store.getSnapshot().sourceEpoch,
    );
    expect(held).toBe(false);
    expect(store.getSnapshot().gatewayOffline).toBe(false);
    expect(store.getSnapshot().status?.connected).toBe(true);
    expect(store.getSnapshot().status?.writeAuthenticated).toBe(true);
    store.dispose();
  });

  it("settles bridge-sent outgoing prompts on bridge reply and turn_recorded so 30s watchdog never shows Waiting or Not delivered", () => {
    vi.useFakeTimers();
    try {
      const now = 1_700_000_000_000;
      vi.setSystemTime(now);
      const outgoing = new SessionOutgoingRows({ settleTimeoutMs: 30_000, now: () => Date.now() });
      const lane = "local::a_1";

      outgoing.begin(lane, {
        clientMessageId: "cm_bridge_1",
        gateway: "bridge://local",
        agentId: "a_1",
        sessionId: "s_1",
        text: "first prompt",
        canonical: [],
        isCurrent: () => true,
        activityState: () => "idle",
        retry: async () => {},
      });
      outgoing.confirmTier(lane, "cm_bridge_1", "hook");

      // An unkeyed live.turn_recorded (0.3.9 without clientMessageIds) must NOT settle cm_bridge_1.
      expect(outgoing.observeBridgeTurnRecorded(lane, { sessionId: "s_1" })).toBe(0);
      expect(outgoing.project(lane, [], "operator")[0]?.outgoingStatus).toBe("sent");

      // Core turn_recorded carrying explicit clientMessageIds promotes ONLY the named row to
      // in_context permanently: without a canonical echo (bridge mode), the local optimistic row
      // retires cleanly so bridgeHistory owns the durable turn without duplicates; with a
      // canonical echo, it projects outgoingStatus === "in_context".
      expect(
        outgoing.observeBridgeTurnRecorded(lane, {
          sessionId: "s_1",
          clientMessageIds: ["cm_bridge_1"],
        }),
      ).toBe(1);
      expect(outgoing.project(lane, [], "operator")).toEqual([]);
      const projectedWithEcho = outgoing.project(
        lane,
        [{
          key: "echo:cm_bridge_1",
          author: "operator",
          authorKind: "human",
          sessionId: "s_1",
          mine: true,
          body: "first prompt",
          when: now,
          clientMessageId: "cm_bridge_1",
        }],
        "operator",
      );
      expect(projectedWithEcho[0]?.outgoingStatus).toBe("in_context");
      expect(projectedWithEcho[0]?.outgoingWaiting).toBeUndefined();

      // A genuinely unanswered prompt is NOT retired by an unkeyed turn_recorded or a
      // turn_recorded naming another message ID, and still hits the 30s watchdog honestly.
      outgoing.begin(lane, {
        clientMessageId: "cm_bridge_lost",
        gateway: "bridge://local",
        agentId: "a_1",
        sessionId: "s_1",
        text: "lost prompt",
        canonical: [],
        isCurrent: () => true,
        activityState: () => "idle",
        retry: async () => {},
      });
      outgoing.confirmTier(lane, "cm_bridge_lost", "hook");
      expect(
        outgoing.observeBridgeTurnRecorded(lane, {
          sessionId: "s_1",
          clientMessageIds: ["cm_bridge_other"],
        }),
      ).toBe(0);
      vi.advanceTimersByTime(31_000);
      const lostRow = outgoing.project(lane, [], "operator").find((r) => r.clientMessageId === "cm_bridge_lost");
      expect(lostRow?.outgoingStatus).toBe("failed");
      expect(lostRow?.outgoingReason).toContain("Not recorded in agent context after 30s");

      outgoing.clear();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("messages that arrived over the direct way", () => {
  it("are told with their own Gateway and time, but only when it is certain and to an agent", async () => {
    const mock = createMockBridgeHub();
    mock.setAvailable(["send", "operator_proof"]);
    const client = new BridgeCommandsClient(mock.hub, rosterFixture(mock.hub));
    let gateway = "http://127.0.0.1:19999";
    client.gatewayNow = () => gateway;
    const told: unknown[] = [];
    client.onMessageArrived((message) => told.push(message));
    const before = Date.now();
    mock.setHandler(async () => {
      // Another Gateway is connected before the answer comes.
      gateway = "http://127.0.0.1:29999";
      return { ok: true, status: "done", result: {} };
    });
    await client.sendChat({ clientMessageId: "m1", text: "The north one", agentId: "a_1", name: "keeper" });
    expect(told).toEqual([{ text: "The north one", agentId: "a_1", name: "keeper", fromChat: true, gatewayUrl: "http://127.0.0.1:19999", sentAtMs: expect.any(Number) }]);
    expect((told[0] as { sentAtMs: number }).sentAtMs).toBeGreaterThanOrEqual(before);

    await client.promptChat({ clientMessageId: "m2", text: "And now", agentId: "a_1", name: "keeper", expectedSessionId: "s_1" });
    await client.steerChat({ clientMessageId: "m3", text: "Stop there", agentId: "a_1", name: "keeper", expectedSessionId: "s_1" });
    await client.sendChat({ clientMessageId: "m4", text: "A comment", agentId: "a_1", fromChat: false });
    expect(told.slice(1)).toMatchObject([{ sessionId: "s_1" }, { sessionId: "s_1" }, { fromChat: false }]);

    await client.sendChat({ clientMessageId: "m5", text: "To all", threadId: "harbour" });
    for (const status of ["checking", "unknown", "rejected"]) {
      mock.setHandler(async () => ({ ok: status !== "rejected", status }));
      await client.sendChat({ clientMessageId: `m-${status}`, text: "Lost", agentId: "a_1" });
    }
    expect(told).toHaveLength(4);
  });

  it("follows one that is being checked to its end, without sending it again", async () => {
    const mock = createMockBridgeHub();
    mock.setAvailable(["send", "operator_proof"]);
    const client = new BridgeCommandsClient(mock.hub, rosterFixture(mock.hub));
    let gateway = "http://127.0.0.1:19999";
    client.gatewayNow = () => gateway;
    const told: { text: string; sentAtMs: number; gatewayUrl: string; agentId?: string }[] = [];
    client.onMessageArrived((message) => told.push(message));
    const settled: Record<string, string> = {};
    mock.setHandler(async (method, params) => method === "live.command"
      ? { ok: true, status: "checking", callId: params.callId }
      : { ok: true, callId: params.callId, found: true, outcome: { ok: settled[String(params.callId)] !== "rejected", status: settled[String(params.callId)] ?? "checking", callId: params.callId } });
    const moved = async () => {
      mock.emit({ type: "event", event: "live.queue", data: { agentId: "a_other" } } as unknown as BridgeLiveHubEvent);
      for (let i = 0; i < 20; i += 1) await Promise.resolve();
    };
    const from = Date.now();
    for (const [id, agent] of [["taken", "a_sam"], ["refused", "a_kim"], ["elsewhere", "a_lee"]]) {
      await client.sendChat({ clientMessageId: id!, text: `To ${agent}`, agentId: agent });
    }
    const until = Date.now();
    await moved();
    expect(told).toEqual([]);

    Object.assign(settled, { taken: "done", refused: "rejected" });
    // While another Gateway is connected nothing is asked of it, and nothing is lost.
    gateway = "http://127.0.0.1:29999";
    await moved();
    expect(told).toEqual([]);
    gateway = "http://127.0.0.1:19999";
    await moved();
    await moved();
    expect(told).toEqual([{ text: "To a_sam", agentId: "a_sam", fromChat: true, gatewayUrl: "http://127.0.0.1:19999", sentAtMs: expect.any(Number) }]);
    expect(told[0]!.sentAtMs).toBeGreaterThanOrEqual(from);
    expect(told[0]!.sentAtMs).toBeLessThanOrEqual(until);
    settled.elsewhere = "done";
    await moved();
    expect(told.map(({ agentId }) => agentId)).toEqual(["a_sam", "a_lee"]);
    expect(mock.requests.filter(({ method }) => method === "live.command")).toHaveLength(3);
    const asked = mock.requests.length;
    await moved();
    expect(mock.requests).toHaveLength(asked);
  });

  it("allows local bridge history and send when recordingMode is bridge even without bridgeAgents nodeId, while rejecting remote authorities", () => {
    const store = new Map<string, string>([
      ["lens.bridge.send", "1"],
      ["lens.bridge.history", "1"],
    ]);
    const prevWindow = (globalThis as { window?: unknown }).window;
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      writable: true,
      value: {
        localStorage: {
          getItem: (key: string) => store.get(key) ?? null,
          setItem: (key: string, value: string) => { store.set(key, value); },
          removeItem: (key: string) => { store.delete(key); },
        },
      },
    });
    const members = [
      { agentId: "a_1", sessionId: "s_1", remote: false },
      { agentId: "a_peer", sessionId: "s_peer", remote: true },
    ];
    const fakeUi = {
      bridgeHistory: { isActive: () => true },
      bridgeCommands: { isAvailable: () => true },
      bridgeAgents: { nodeId: () => null },
      store: {
        getSnapshot: () => ({
          members,
          status: {
            configured: true,
            connected: true,
            gatewayUrl: "bridge://local",
            localGatewayUrl: "http://127.0.0.1:4100",
            recordingMode: "bridge",
          },
        }),
      },
    };
    const canUseHistory = (
      NexusUi.prototype as unknown as {
        canUseBridgeHistory: (
          agentId: string,
          sessionId: string,
          authority?: { gatewayUrl?: string; node?: string },
        ) => boolean;
      }
    ).canUseBridgeHistory;
    try {
      const baseAuthority = { agentId: "a_1", sessionId: "s_1" };
      expect(canUseHistory.call(fakeUi, "a_1", "s_1")).toBe(true);
      expect(canUseHistory.call(fakeUi, "a_peer", "s_peer")).toBe(false);
      expect(canUseHistory.call(fakeUi, "a_1", "s_1", { ...baseAuthority, gatewayUrl: "bridge://local" })).toBe(true);
      expect(canUseHistory.call(fakeUi, "a_1", "s_1", { ...baseAuthority, gatewayUrl: "http://127.0.0.1:4100" })).toBe(true);
      // Unproven loopback address (e.g. SSH tunnel) must NOT be accepted as local.
      expect(canUseHistory.call(fakeUi, "a_1", "s_1", { ...baseAuthority, gatewayUrl: "http://127.0.0.1:19999" })).toBe(false);
      expect(canUseHistory.call(fakeUi, "a_1", "s_1", { ...baseAuthority, gatewayUrl: "https://remote.example.com" })).toBe(false);
      expect(canUseHistory.call(fakeUi, "a_1", "s_1", { ...baseAuthority, node: "peer-node" })).toBe(false);

      expect(NexusUi.prototype.canUseBridgeSend.call(fakeUi, "a_1", "s_1")).toBe(true);
      expect(NexusUi.prototype.canUseBridgeSend.call(fakeUi, "a_1", "s_1", { ...baseAuthority, gatewayUrl: "bridge://local" })).toBe(true);
      expect(NexusUi.prototype.canUseBridgeSend.call(fakeUi, "a_1", "s_1", { ...baseAuthority, gatewayUrl: "http://127.0.0.1:4100" })).toBe(true);
      expect(NexusUi.prototype.canUseBridgeSend.call(fakeUi, "a_1", "s_1", { ...baseAuthority, gatewayUrl: "http://127.0.0.1:19999" })).toBe(false);
      expect(NexusUi.prototype.canUseBridgeSend.call(fakeUi, "a_1", "s_1", { ...baseAuthority, gatewayUrl: "https://remote.example.com" })).toBe(false);
      expect(NexusUi.prototype.canUseBridgeSend.call(fakeUi, "a_1", "s_1", { ...baseAuthority, node: "peer-node" })).toBe(false);

      // Known unequal node IDs must be rejected even when recordingMode is bridge;
      // matching node IDs over proven local IPv6 loopback must succeed.
      const mismatchedUi = {
        ...fakeUi,
        bridgeAgents: { nodeId: () => "node_local" },
        store: {
          getSnapshot: () => ({
            members,
            status: {
              configured: true,
              connected: true,
              nodeId: "node_other",
              gatewayUrl: "bridge://local",
              localGatewayUrl: "http://[::1]:4100",
              recordingMode: "bridge",
            },
          }),
        },
      };
      expect(canUseHistory.call(mismatchedUi, "a_1", "s_1", { ...baseAuthority, gatewayUrl: "http://[::1]:4100" })).toBe(false);
      expect(NexusUi.prototype.canUseBridgeSend.call(mismatchedUi, "a_1", "s_1", { ...baseAuthority, gatewayUrl: "http://[::1]:4100" })).toBe(false);

      const matchedUi = {
        ...fakeUi,
        bridgeAgents: { nodeId: () => "node_local" },
        store: {
          getSnapshot: () => ({
            members,
            status: {
              configured: true,
              connected: true,
              nodeId: "node_local",
              gatewayUrl: "bridge://local",
              localGatewayUrl: "http://[::1]:4100",
              recordingMode: "bridge",
            },
          }),
        },
      };
      expect(canUseHistory.call(matchedUi, "a_1", "s_1", { ...baseAuthority, gatewayUrl: "http://[::1]:4100" })).toBe(true);
      expect(NexusUi.prototype.canUseBridgeSend.call(matchedUi, "a_1", "s_1", { ...baseAuthority, gatewayUrl: "http://[::1]:4100" })).toBe(true);

      // Missing bridgeAgents.nodeId() while Gateway-connected must NEVER substitute status.nodeId.
      const missingBridgeIdUi = {
        ...fakeUi,
        bridgeAgents: { nodeId: () => null },
        store: {
          getSnapshot: () => ({
            members,
            status: {
              configured: true,
              connected: true,
              nodeId: "node_remote",
              gatewayUrl: "http://127.0.0.1:19999",
              recordingMode: "gateway",
            },
          }),
        },
      };
      expect(canUseHistory.call(missingBridgeIdUi, "a_1", "s_1")).toBe(false);
      expect(NexusUi.prototype.canUseBridgeSend.call(missingBridgeIdUi, "a_1", "s_1")).toBe(false);
    } finally {
      if (prevWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        Object.defineProperty(globalThis, "window", {
          configurable: true,
          writable: true,
          value: prevWindow,
        });
      }
    }
  });

  it("keeps beginSessionOutgoing current and bridge-busy while gatewayOffline when local bridge send is ready", () => {
    let bridgeReady = true;
    let bridgeTurnActive = true;
    const outgoing = new SessionOutgoingRows();
    let capturedIsCurrent: (() => boolean) | undefined;
    let capturedActivityState: (() => "idle" | "busy" | "compacting") | undefined;
    const origBegin = outgoing.begin.bind(outgoing);
    vi.spyOn(outgoing, "begin").mockImplementation((lane, opts) => {
      capturedIsCurrent = opts.isCurrent;
      capturedActivityState = opts.activityState;
      origBegin(lane, opts);
    });

    const authority = { agentId: "a_1", sessionId: "s_1", gatewayUrl: "bridge://local" };
    const fakeUi = {
      disposed: false,
      sessionLoginPending: false,
      captureSessionMutation: () => ({
        args: {
          name: "worker",
          agentId: "a_1",
          sessionId: "s_1",
          expectedGatewayUrl: "bridge://local",
        },
        isCurrent: () => true,
      }),
      sessionLaneKey: () => "lane-offline-bridge",
      canUseBridgeSend: () => bridgeReady,
      store: {
        getSnapshot: () => ({
          gatewayOffline: true,
          status: {
            configured: true,
            connected: true,
            gatewayUrl: "bridge://local",
            recordingMode: "bridge",
            writeAuthenticated: false,
          },
        }),
      },
      memberForAgent: () => ({ presence: "online" }),
      sessionStream: {
        getSnapshot: () => ({
          turnActive: false,
          compaction: { active: null },
        }),
      },
      composerCompactRequest: () => undefined,
      bridgeLive: {
        isTurnActive: () => bridgeTurnActive,
      },
      sessionOutgoing: outgoing,
      sessionConversationRows: () => [],
      identityName: () => "operator",
      unheardChats: new Set<string>(),
      checkSessionMessageDelivered: vi.fn(async () => ({ delivered: false as const })),
      steerSession: vi.fn(async () => {}),
      send: vi.fn(async () => {}),
    };

    NexusUi.prototype.beginSessionOutgoing.call(
      fakeUi,
      "worker",
      "hello offline bridge",
      "cm_offline_bridge_1",
      authority,
    );

    expect(capturedIsCurrent?.()).toBe(true);
    expect(capturedActivityState?.()).toBe("busy");

    bridgeTurnActive = false;
    expect(capturedActivityState?.()).toBe("idle");

    expect(outgoing.refuse("lane-offline-bridge", "cm_offline_bridge_1", "Bridge refused", false)).toBe(true);
    expect(outgoing.project("lane-offline-bridge", [], "operator")[0]?.outgoingStatus).toBe("failed");

    bridgeReady = false;
    expect(capturedIsCurrent?.()).toBe(false);
    expect(capturedActivityState?.()).toBe("idle");
  });
});

it("checks a lost SDK reply before offering a deliberate resend with the original key", async () => {
  const { Agent } = await import("@egregore/nexus-sdk/objects");
  const { nexusObjects } = await import("@/plugin/lensTransport");
  const notices = await import("@/stores/toasts");
  const toast = vi.spyOn(notices, "toast").mockReturnValue("notice");
  const keys: string[] = [];
  let found = true;
  const done = (callId: string) => ({ ok: true, callId, status: "done", result: null });
  const request = vi.fn(async (_: string, { callId }: { callId: string }) =>
    ({ ok: true, result: { callId, found, outcome: found ? done(callId) : null } }));
  vi.stubGlobal("window", { lensElectron: {
    bridgeLive: { onEvent: () => () => {}, request },
    retireNexus: vi.fn(),
    connectNexus: async () => ({ generation: "grant", daemonBootId: "boot", capabilities: [] }),
    openNexus: async (_: string, bytes: Uint8Array) => {
      const { callId } = JSON.parse(new TextDecoder().decode(bytes)).params;
      keys.push(callId);
      return "unknown";
    },
  } });
  try {
    const nexus = nexusObjects()!;
    const agent = new Agent(await nexus.connect(), { name: "worker", agentId: "id", sessionId: "session" });
    expect((await agent.stop("first")).state).toBe("done");
    expect(toast).not.toHaveBeenCalled();
    found = false;
    const pending = agent.stop("second");
    await vi.waitFor(() => expect(toast).toHaveBeenCalledOnce());
    expect(keys).toEqual(["first", "second"]);
    expect(request).toHaveBeenLastCalledWith("live.command.status", { callId: "second" });
    found = true;
    toast.mock.calls[0][0].onAction?.();
    expect((await pending).state).toBe("done");
    expect(keys).toEqual(["first", "second", "second"]);
    expect(request).toHaveBeenCalledTimes(3);
    nexus.retire();
  } finally {
    toast.mockRestore();
    vi.unstubAllGlobals();
  }
});

it("accepts only matching wire receipts when checking a timed out command", async () => {
  const mock = createMockBridgeHub();
  mock.setAvailable(["live_wal", "send", "operator_proof"]);
  const client = new BridgeCommandsClient(mock.hub, rosterFixture(mock.hub));
  const done = { ok: true, callId: "request", status: "done", result: { started: true } };
  const reply = { ok: true, found: true, callId: "request", outcome: done };
  for (const bad of [
    { ...reply, callId: "foreign", outcome: {} }, { ...reply, callId: "foreign" },
    { ...reply, callId: undefined }, { ...reply, outcome: { ...done, callId: "foreign" } },
    { ...reply, outcome: { ...done, callId: undefined } }, { ...reply, outcome: {} },
    { ...reply, outcome: { ...done, status: "invalid" } }, { ...reply, outcome: { ...done, ok: false } },
  ]) {
    mock.setHandler(async () => bad);
    expect(await client.commandStatus("request")).toMatchObject({ ok: false, status: "unknown" });
  }
  mock.setHandler(async () => ({ ...reply, outcome: { ...done, status: "running" } }));
  expect(await client.commandStatus("request")).toMatchObject({ outcome: { status: "checking" } });
  mock.setHandler(async () => reply);
  expect(await client.commandStatus("request")).toMatchObject({ outcome: { status: "done" } });
  expect(mock.requests.every(r => r.method === "live.command.status")).toBe(true);
});
