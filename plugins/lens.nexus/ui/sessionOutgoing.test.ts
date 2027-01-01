import { afterEach, describe, expect, it, vi } from "vitest";
import { sanitizeRowForLocalCache } from "./chatCacheProjection";
import { SessionOutgoingRows } from "./sessionOutgoing";
import { NexusSessionStreamStore } from "./sessionStreamStore";

const LANE = "session:a_worker:s_worker";
const GATEWAY = "http://127.0.0.1:4100";

function seedUncertainCommand(
  stream: NexusSessionStreamStore,
  clientMessageId: string,
  text: string,
  when: number,
  error?: string,
) {
  stream.apply({
    session: LANE,
    runtimeSessionId: "s_worker",
    op: "queue_transition",
    correlationCurrent: true,
    command: {
      commandId: `cmd_${clientMessageId}`,
      clientMessageId,
      sessionId: "s_worker",
      text,
      state: "saving",
      createdAt: when,
      correlationOwned: true,
      deliveryEvidence: "ack_pending_uncertain",
      ...(error !== undefined ? { error } : {}),
    },
  });
}

function emitDeliveryStage(
  stream: NexusSessionStreamStore,
  delivery: Partial<NonNullable<Parameters<NexusSessionStreamStore["apply"]>[0]["delivery"]>>,
  sessionId = "s_worker",
) {
  stream.apply({
    session: LANE,
    runtimeSessionId: sessionId,
    agentId: "a_worker",
    op: "delivery_status",
    delivery: {
      sessionId,
      agentId: "a_worker",
      ts: Date.now(),
      ...delivery,
    },
  });
}

describe("SessionOutgoingRows exact-ID and exchangeId delivery settlement", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps consumed inputs sent during a recording delay and cancels a retry on late confirmation", async () => {
    vi.useFakeTimers();
    const stream = new NexusSessionStreamStore();
    stream.bindRuntimeSession(LANE, "s_worker");
    const outgoing = new SessionOutgoingRows({ settleTimeoutMs: 30_000 });
    const retry = vi.fn(async () => {});
    const text = "same prompt";
    for (const clientMessageId of ["hook", "native", "unproved"]) {
      outgoing.begin(LANE, {
        clientMessageId, gateway: GATEWAY, agentId: "a_worker", sessionId: "s_worker",
        text, canonical: [], isCurrent: () => true, retry,
        checkDelivered: async () => ({ delivered: false as const }),
      });
      stream.apply({
        session: LANE, runtimeSessionId: "s_worker", op: "queue_transition", correlationCurrent: true,
        command: {
          commandId: "cmd_" + clientMessageId, clientMessageId, sessionId: "s_worker",
          text, state: "completed", nativeQueued: true, createdAt: Date.now(), correlationOwned: true,
        },
      });
    }
    outgoing.observe(stream);
    const hook = (clientMessageId: string) => emitDeliveryStage(stream, {
      clientMessageId, kind: "hook_seen", confirmed: true, tier: "hook", state: "sent",
    });
    hook("hook");
    stream.recordNativeSubmissions(LANE, "s_worker", [{ commandId: "cmd_native", clientMessageId: "native", text }]);
    outgoing.observe(stream);
    const bubble = (id: string) => outgoing.project(LANE, [], "operator").find(row => row.clientMessageId === id);
    expect(outgoing.lateRecordings(LANE)).toEqual([]);
    vi.advanceTimersByTime(31_000);
    for (const id of ["hook", "native"]) {
      expect(bubble(id)).toMatchObject({ outgoingStatus: "sent", outgoingRetryable: false });
      expect(bubble(id)?.outgoingReason).toBeUndefined();
    }
    expect(outgoing.lateRecordings(LANE).sort()).toEqual(["hook", "native"]);
    expect(outgoing.lateRecordings("other")).toEqual([]);
    expect(bubble("unproved")).toMatchObject({ outgoingStatus: "failed", outgoingRetryable: true });
    const checking = outgoing.retry(LANE, "outgoing:unproved");
    hook("unproved");
    outgoing.observe(stream);
    await checking;
    expect(retry).not.toHaveBeenCalled();
    expect(bubble("unproved")).toMatchObject({ outgoingStatus: "sent", outgoingRetryable: false });
    outgoing.observeBridgeTurnRecorded(LANE, { sessionId: "s_worker", clientMessageIds: ["hook", "native", "unproved"] });
    expect(outgoing.lateRecordings(LANE)).toEqual([]);
  });

  it("keeps a native queued prompt before the next steer and two further sends until its own input arrives", () => {
    vi.useFakeTimers();
    const start = Date.now();
    const stream = new NexusSessionStreamStore();
    stream.bindRuntimeSession(LANE, "s_worker");
    const outgoing = new SessionOutgoingRows();
    const numbered = (key: string, stepNumber: number, offset: number, mine = false) => ({
      key, stepNumber, when: start + offset, mine, sessionId: "s_worker",
      author: mine ? "operator" : "worker", body: key, rowSource: "pact" as const,
      authorKind: mine ? "human" as const : "agent" as const,
      ...(mine ? { clientMessageId: key } : {}),
    });
    outgoing.begin(LANE, {
      clientMessageId: "queued", gateway: GATEWAY, agentId: "a_worker", sessionId: "s_worker",
      text: "queued", canonical: [numbered("prior", 1, -1000)],
      isCurrent: () => true, activityState: () => "busy", retry: async () => {},
    });
    const command = {
      commandId: "prompt", clientMessageId: "queued", sessionId: "s_worker", text: "queued",
      createdAt: start, correlationOwned: true, state: "completed" as const, nativeQueued: true,
    };
    // Send now interrupted and started a separate turn before the first receipt returned.
    vi.advanceTimersByTime(12_000);
    emitDeliveryStage(stream, { clientMessageId: "steer", stage: "answered" });
    vi.advanceTimersByTime(18_000);
    stream.apply({ session: LANE, runtimeSessionId: "s_worker", op: "queue_transition",
      correlationCurrent: true, command });
    outgoing.observe(stream);
    const newer = [
      numbered("steer", 3, 8000, true), numbered("answer", 4, 16000),
      numbered("next", 5, 32000, true), numbered("last", 6, 41000, true),
      numbered("reply", 7, 48000),
    ];
    vi.advanceTimersByTime(31_000);
    const project = () => outgoing.project(LANE, newer, "operator");
    const waiting = project();
    expect(waiting.map(row => row.body)).toEqual(["queued", ...newer.map(row => row.body)]);
    expect(waiting[0]?.outgoingWaiting).toBe("busy");
    expect(sanitizeRowForLocalCache(waiting[0]!)).toBeNull();

    emitDeliveryStage(stream, { clientMessageId: "queued", kind: "hook_seen", confirmed: true, tier: "hook" });
    outgoing.observe(stream);
    vi.advanceTimersByTime(31_000);
    expect(project()[0]).toMatchObject({ body: "queued", outgoingStatus: "sent", outgoingRetryable: false });
    expect(project()[0]?.outgoingWaiting).toBeUndefined();
    const saved = [numbered("queued", 2, 0, true), ...newer];
    outgoing.clear();
    const reloaded = new SessionOutgoingRows();
    reloaded.observe(stream);
    expect(reloaded.project(LANE, saved, "operator")).toEqual(saved);
  });

  it("tracks queued -> in_request(exchangeId) -> answered -> recorded strictly per clientMessageId without settling siblings", () => {
    vi.useFakeTimers();
    const now = 1_700_000_000_000;
    vi.setSystemTime(now);

    const stream = new NexusSessionStreamStore();
    stream.bindRuntimeSession(LANE, "s_worker");
    const outgoing = new SessionOutgoingRows({ settleTimeoutMs: 30_000, now: () => Date.now() });

    outgoing.begin(LANE, {
      clientMessageId: "cm_first",
      gateway: GATEWAY,
      agentId: "a_worker",
      sessionId: "s_worker",
      text: "first prompt",
      canonical: [],
      isCurrent: () => true,
      retry: async () => {},
    });
    outgoing.begin(LANE, {
      clientMessageId: "cm_second",
      gateway: GATEWAY,
      agentId: "a_worker",
      sessionId: "s_worker",
      text: "second prompt still queued",
      canonical: [],
      isCurrent: () => true,
      retry: async () => {},
    });

    // Both enter queued stage; neither is settled.
    emitDeliveryStage(stream, {
      stage: "queued",
      clientMessageIds: ["cm_first", "cm_second"],
      sentAtMs: now,
    });
    outgoing.observe(stream);
    expect(outgoing.hasProjected(LANE, "cm_first")).toBe(true);
    expect(outgoing.hasProjected(LANE, "cm_second")).toBe(true);

    // Only cm_first enters upstream request ex_1; cm_second stays open/queued.
    emitDeliveryStage(stream, {
      stage: "in_request",
      exchangeId: "ex_1",
      clientMessageIds: ["cm_first"],
      confirmed: true,
      confirmedBy: "proxy",
      seenByProxyAtMs: now + 50,
    });
    outgoing.observe(stream);
    let rows = outgoing.project(LANE, [], "operator");
    const firstInReq = rows.find((r) => r.clientMessageId === "cm_first");
    expect(firstInReq?.outgoingStatus).toBe("sent");
    expect(firstInReq?.outgoingExchangeId).toBe("ex_1");
    expect(firstInReq?.outgoingDeliveryStage).toBe("in_request");
    expect(rows.find((r) => r.clientMessageId === "cm_second")).toBeUndefined();

    // Answer event keyed ONLY by exchangeId resolves to cm_first and leaves cm_second untouched.
    emitDeliveryStage(stream, {
      stage: "answered",
      exchangeId: "ex_1",
      answerBegunAtMs: now + 100,
      answerEndedAtMs: now + 400,
    });
    outgoing.observe(stream);
    rows = outgoing.project(LANE, [], "operator");
    const firstAnswered = rows.find((r) => r.clientMessageId === "cm_first");
    expect(firstAnswered?.outgoingStatus).toBe("sent");
    expect(firstAnswered?.outgoingDeliveryStage).toBe("answered");
    expect(firstAnswered?.outgoingExchangeId).toBe("ex_1");

    // Advancing past 30s does NOT fail the answered row.
    vi.advanceTimersByTime(35_000);
    outgoing.observe(stream);
    expect(
      outgoing.project(LANE, [], "operator").find((r) => r.clientMessageId === "cm_first")?.outgoingStatus,
    ).toBe("sent");

    // Recorded via live.turn_recorded with explicit clientMessageIds settles ONLY cm_first.
    const settledCount = outgoing.observeBridgeTurnRecorded(LANE, {
      sessionId: "s_worker",
      clientMessageIds: ["cm_first"],
      exchangeId: "ex_1",
    });
    expect(settledCount).toBe(1);

    const projectedWithEchoes = outgoing.project(
      LANE,
      [
        {
          key: "echo:cm_first",
          author: "operator",
          authorKind: "human",
          sessionId: "s_worker",
          mine: true,
          body: "first prompt",
          when: now,
          clientMessageId: "cm_first",
        },
      ],
      "operator",
    );
    expect(projectedWithEchoes[0]?.outgoingStatus).toBe("in_context");
    expect(projectedWithEchoes[0]?.outgoingDeliveryStage).toBe("recorded");

    // cm_second is still open in outgoing pending aux messages (never settled by cm_first's reply/record).
    expect(outgoing.pendingAuxMessages(LANE).map((m) => m.clientMessageId)).toEqual(["cm_second"]);

    outgoing.clear();
  });

  it("never settles, replies, or fails open rows from unkeyed replies, unkeyed turn_recorded, or unkeyed __turn_latest__ errors (0.3.9 fallback)", () => {
    vi.useFakeTimers();
    const now = 1_700_000_000_000;
    vi.setSystemTime(now);

    const stream = new NexusSessionStreamStore();
    stream.bindRuntimeSession(LANE, "s_worker");
    const outgoing = new SessionOutgoingRows({ settleTimeoutMs: 30_000, now: () => Date.now() });

    outgoing.begin(LANE, {
      clientMessageId: "cm_open_1",
      gateway: GATEWAY,
      agentId: "a_worker",
      sessionId: "s_worker",
      text: "sent on 0.3.9 without ids",
      canonical: [],
      isCurrent: () => true,
      retry: async () => {},
    });
    seedUncertainCommand(stream, "cm_open_1", "sent on 0.3.9 without ids", now);
    outgoing.observe(stream);
    expect(outgoing.project(LANE, [], "operator")[0]?.outgoingStatus).toBe("unconfirmed");

    // Unkeyed assistant row arriving after send (newer wall-clock timestamp) must NOT settle or confirm cm_open_1.
    stream.apply({
      session: LANE,
      runtimeSessionId: "s_worker",
      op: "upsert",
      row: {
        id: "asst_unkeyed_1",
        role: "assistant",
        text: "Some reply in the lane",
        when: now + 500,
      },
    });
    outgoing.observe(stream);
    expect(outgoing.project(LANE, [], "operator")[0]?.outgoingStatus).toBe("unconfirmed");

    // Unkeyed live.turn_recorded (no clientMessageIds, no exchangeId) must settle 0 rows.
    expect(outgoing.observeBridgeTurnRecorded(LANE, { sessionId: "s_worker" })).toBe(0);
    expect(outgoing.project(LANE, [], "operator")[0]?.outgoingStatus).toBe("unconfirmed");

    // Unkeyed session-wide failure without clientMessageId or exchangeId must NOT fail cm_open_1.
    emitDeliveryStage(stream, {
      kind: "turn_error",
      stage: "failed",
      reason: "some other turn failed",
      ts: now + 1000,
    });
    outgoing.observe(stream);
    expect(outgoing.project(LANE, [], "operator")[0]?.outgoingStatus).toBe("unconfirmed");

    outgoing.clear();
  });

  it("scopes exchangeId-bound failures strictly to IDs proven in that exchange and leaves siblings open", () => {
    vi.useFakeTimers();
    const now = 1_700_000_000_000;
    vi.setSystemTime(now);

    const stream = new NexusSessionStreamStore();
    stream.bindRuntimeSession(LANE, "s_worker");
    const outgoing = new SessionOutgoingRows({ settleTimeoutMs: 30_000, now: () => Date.now() });

    outgoing.begin(LANE, {
      clientMessageId: "cm_in_ex",
      gateway: GATEWAY,
      agentId: "a_worker",
      sessionId: "s_worker",
      text: "in failing request",
      canonical: [],
      isCurrent: () => true,
      retry: async () => {},
    });
    outgoing.begin(LANE, {
      clientMessageId: "cm_sibling",
      gateway: GATEWAY,
      agentId: "a_worker",
      sessionId: "s_worker",
      text: "untouched sibling",
      canonical: [],
      isCurrent: () => true,
      retry: async () => {},
    });

    emitDeliveryStage(stream, {
      stage: "in_request",
      exchangeId: "ex_fail",
      clientMessageIds: ["cm_in_ex"],
      confirmed: true,
      confirmedBy: "proxy",
    });
    outgoing.observe(stream);

    emitDeliveryStage(stream, {
      stage: "failed",
      exchangeId: "ex_fail",
      reason: "provider returned 500",
    });
    outgoing.observe(stream);

    const rows = outgoing.project(LANE, [], "operator");
    const failed = rows.find((r) => r.clientMessageId === "cm_in_ex");
    expect(failed?.outgoingStatus).toBe("failed");
    expect(failed?.outgoingReason).toBe("provider returned 500");
    expect(outgoing.pendingAuxMessages(LANE).map((m) => m.clientMessageId)).toEqual(["cm_sibling"]);

    outgoing.clear();
  });

  it("matches markRuntimeRestarted strictly by explicit clientMessageIds or exact previousSessionId with no clock comparison", () => {
    vi.useFakeTimers();
    const now = 1_700_000_000_000;
    vi.setSystemTime(now);

    const outgoing = new SessionOutgoingRows({ settleTimeoutMs: 30_000, now: () => Date.now() });
    outgoing.begin(LANE, {
      clientMessageId: "cm_old_sess",
      gateway: GATEWAY,
      agentId: "a_worker",
      sessionId: "s_old",
      text: "old session prompt",
      canonical: [],
      isCurrent: () => true,
      retryAfterRestart: async () => {},
    });
    outgoing.begin(LANE, {
      clientMessageId: "cm_new_sess",
      gateway: GATEWAY,
      agentId: "a_worker",
      sessionId: "s_new",
      text: "new session prompt",
      canonical: [],
      isCurrent: () => true,
      retry: async () => {},
    });

    // Neither explicit IDs nor previousSessionId -> refuses to sweep the lane.
    expect(outgoing.markRuntimeRestarted(LANE, {})).toBe(0);

    // Exact previousSessionId marks ONLY s_old and never touches s_new.
    expect(outgoing.markRuntimeRestarted(LANE, { previousSessionId: "s_old" })).toBe(1);
    const rows = outgoing.project(LANE, [], "operator");
    expect(rows.find((r) => r.clientMessageId === "cm_old_sess")?.outgoingStatus).toBe("failed");
    expect(outgoing.pendingAuxMessages(LANE).map((m) => m.clientMessageId)).toEqual(["cm_new_sess"]);

    outgoing.clear();
  });

  it("does not revert an exact-ID answered row back to unconfirmed on stale ack_pending_uncertain or -32011 terminal_uncertain, but still fails on definitive failure", () => {
    vi.useFakeTimers();
    const now = 1_700_000_000_000;
    vi.setSystemTime(now);

    const stream = new NexusSessionStreamStore();
    stream.bindRuntimeSession(LANE, "s_worker");
    const outgoing = new SessionOutgoingRows({ settleTimeoutMs: 30_000, now: () => Date.now() });

    outgoing.begin(LANE, {
      clientMessageId: "cm_reply_1",
      gateway: GATEWAY,
      agentId: "a_worker",
      sessionId: "s_worker",
      text: "status check",
      canonical: [],
      isCurrent: () => true,
      retry: async () => {},
    });

    seedUncertainCommand(stream, "cm_reply_1", "status check", now);
    outgoing.observe(stream);
    expect(outgoing.project(LANE, [], "operator")[0]?.outgoingStatus).toBe("unconfirmed");

    // Exact-ID answered event proves cm_reply_1 was answered.
    emitDeliveryStage(stream, {
      stage: "answered",
      exchangeId: "ex_ans_1",
      clientMessageIds: ["cm_reply_1"],
    });
    outgoing.observe(stream);
    expect(outgoing.project(LANE, [], "operator")[0]?.outgoingStatus).toBe("sent");
    expect(outgoing.project(LANE, [], "operator")[0]?.outgoingReason).toBeUndefined();

    // Re-observing stale ack_pending_uncertain or -32011 terminal_uncertain keeps it sent.
    stream.apply({
      session: LANE,
      runtimeSessionId: "s_worker",
      op: "queue_snapshot",
      correlationCurrent: true,
      queueRevision: 1,
      queueSequence: 1,
      commands: [{
        commandId: "cmd_cm_reply_1",
        clientMessageId: "cm_reply_1",
        sessionId: "s_worker",
        text: "status check",
        state: "failed",
        errorCode: -32011,
        error: "delivery outcome unknown",
        deliveryEvidence: "terminal_uncertain",
        sequence: 1,
        revision: 1,
        createdAt: now,
        correlationOwned: true,
      }],
    });
    outgoing.observe(stream);
    expect(outgoing.project(LANE, [], "operator")[0]?.outgoingStatus).toBe("sent");

    // Definitive failure without uncertain deliveryEvidence still fails this exact row.
    outgoing.begin(LANE, {
      clientMessageId: "cm_def_fail_1",
      gateway: GATEWAY,
      agentId: "a_worker",
      sessionId: "s_worker",
      text: "rejected prompt",
      canonical: [],
      isCurrent: () => true,
      retry: async () => {},
    });
    emitDeliveryStage(stream, {
      stage: "answered",
      exchangeId: "ex_ans_2",
      clientMessageIds: ["cm_def_fail_1"],
    });
    outgoing.observe(stream);
    stream.apply({
      session: LANE,
      runtimeSessionId: "s_worker",
      op: "queue_snapshot",
      correlationCurrent: true,
      queueRevision: 2,
      queueSequence: 2,
      commands: [{
        commandId: "cmd_def_fail_1",
        clientMessageId: "cm_def_fail_1",
        sessionId: "s_worker",
        text: "rejected prompt",
        state: "failed",
        errorCode: -32001,
        error: "session rejected prompt",
        sequence: 2,
        revision: 2,
        createdAt: now,
        correlationOwned: true,
      }],
    });
    outgoing.observe(stream);
    const failed = outgoing.project(LANE, [], "operator").find((r) => r.clientMessageId === "cm_def_fail_1");
    expect(failed?.outgoingStatus).toBe("failed");
    expect(failed?.outgoingReason).toBe("session rejected prompt");

    outgoing.clear();
  });

  it("rejects wrong-lane and stale/replayed in_request packets before binding exchangeId and never unions explicit turn_recorded IDs with prior exchange bindings", () => {
    vi.useFakeTimers();
    const now = 1_700_000_000_000;
    vi.setSystemTime(now);

    const stream = new NexusSessionStreamStore();
    stream.bindRuntimeSession(LANE, "s_worker");
    const outgoing = new SessionOutgoingRows({ settleTimeoutMs: 30_000, now: () => Date.now() });

    outgoing.begin(LANE, {
      clientMessageId: "cm_local",
      gateway: GATEWAY,
      agentId: "a_worker",
      sessionId: "s_worker",
      text: "local prompt",
      canonical: [],
      isCurrent: () => true,
      retry: async () => {},
    });

    // Advance stream cursor to deliveredSeq 10 in epoch ep_1.
    emitDeliveryStage(stream, {
      stage: "queued",
      clientMessageIds: ["cm_local"],
      deliveryEpoch: "ep_1",
      deliveredSeq: 10,
      ts: now,
    });
    outgoing.observe(stream);

    // 1. Wrong-session and wrong-agent in_request packets must NOT seed exchangeClientIds.
    stream.apply({
      session: LANE,
      runtimeSessionId: "s_worker",
      agentId: "a_worker",
      op: "delivery_status",
      delivery: {
        stage: "in_request",
        sessionId: "s_other",
        agentId: "a_worker",
        exchangeId: "ex_poison_sess",
        clientMessageIds: ["cm_local"],
        deliveryEpoch: "ep_1",
        deliveredSeq: 11,
        ts: now + 10,
      },
    });
    stream.apply({
      session: LANE,
      runtimeSessionId: "s_worker",
      agentId: "a_worker",
      op: "delivery_status",
      delivery: {
        stage: "in_request",
        sessionId: "s_worker",
        agentId: "a_other",
        exchangeId: "ex_poison_agent",
        clientMessageIds: ["cm_local"],
        deliveryEpoch: "ep_1",
        deliveredSeq: 12,
        ts: now + 20,
      },
    });
    // Stale/replayed in_request (deliveredSeq <= 10) must also NOT seed exchangeClientIds.
    emitDeliveryStage(stream, {
      stage: "in_request",
      exchangeId: "ex_poison_stale",
      clientMessageIds: ["cm_local"],
      deliveryEpoch: "ep_1",
      deliveredSeq: 10,
      ts: now + 30,
    });

    expect(stream.clientIdsForExchange(LANE, "s_worker", "ex_poison_sess")).toEqual([]);
    expect(stream.clientIdsForExchange(LANE, "s_worker", "ex_poison_agent")).toEqual([]);
    expect(stream.clientIdsForExchange(LANE, "s_worker", "ex_poison_stale")).toEqual([]);

    // Later local exchange-only answered events for those poisoned exchanges must settle nothing.
    for (const [idx, exId] of ["ex_poison_sess", "ex_poison_agent", "ex_poison_stale"].entries()) {
      emitDeliveryStage(stream, {
        stage: "answered",
        exchangeId: exId,
        deliveryEpoch: "ep_1",
        deliveredSeq: 13 + idx,
        ts: now + 40 + idx,
      });
    }
    outgoing.observe(stream);
    expect(outgoing.pendingAuxMessages(LANE).map((m) => m.clientMessageId)).toEqual(["cm_local"]);

    // 2. When [cm_a, cm_b] are bound to ex_pair, explicit clientMessageIds: ["cm_a"] on
    //    live.turn_recorded settles ONLY cm_a (explicit IDs win; never unioned with ex_pair).
    outgoing.begin(LANE, {
      clientMessageId: "cm_a",
      gateway: GATEWAY,
      agentId: "a_worker",
      sessionId: "s_worker",
      text: "prompt A",
      canonical: [],
      isCurrent: () => true,
      retry: async () => {},
    });
    outgoing.begin(LANE, {
      clientMessageId: "cm_b",
      gateway: GATEWAY,
      agentId: "a_worker",
      sessionId: "s_worker",
      text: "prompt B",
      canonical: [],
      isCurrent: () => true,
      retry: async () => {},
    });
    emitDeliveryStage(stream, {
      stage: "in_request",
      exchangeId: "ex_pair",
      clientMessageIds: ["cm_a", "cm_b"],
      confirmed: true,
      confirmedBy: "proxy",
      deliveryEpoch: "ep_1",
      deliveredSeq: 20,
      ts: now + 100,
    });
    outgoing.observe(stream);

    // Explicit receipt lists ONLY cm_a alongside exchangeId: "ex_pair" -> cm_b must NOT be settled!
    expect(
      outgoing.observeBridgeTurnRecorded(LANE, {
        sessionId: "s_worker",
        clientMessageIds: ["cm_a"],
        exchangeId: "ex_pair",
      }),
    ).toBe(1);
    const remaining = outgoing.project(LANE, [], "operator");
    expect(remaining.some((r) => r.clientMessageId === "cm_a")).toBe(false);
    expect(remaining.find((r) => r.clientMessageId === "cm_b")?.outgoingStatus).toBe("sent");

    // Exchange-only fallback (no explicit clientMessageIds) settles remaining bound cm_b.
    expect(
      outgoing.observeBridgeTurnRecorded(LANE, {
        sessionId: "s_worker",
        exchangeId: "ex_pair",
      }),
    ).toBe(1);
    expect(outgoing.project(LANE, [], "operator").some((r) => r.clientMessageId === "cm_b")).toBe(false);

    outgoing.clear();
  });
});

it("draws each starter and mid-turn input once across replay, reload and opposite arrival orders", () => {
  const outgoing = new SessionOutgoingRows();
  const make = (seq: number, saved: boolean) => {
    const turn = saved ? "seen-turn-exchange" : "turn_runtime";
    return {
      key: `bridge:turn:${turn}:seq:${seq}:user_input`, author: "operator", authorKind: "human",
      sessionId: "s_worker", mine: true, body: "repeat", when: seq,
      bridgeTurnId: turn, bridgePieceSeq: seq, rowSource: saved ? "pact" as const : "live" as const,
      clientMessageId: "lens:nexus:worker:input:" + seq,
      messageId: saved ? "pact_u_" + seq + "_0" : null,
    };
  };
  const live = [make(1, false), make(4, false)];
  const saved = [make(1, true), make(4, true)];
  const draw = (rows: Array<typeof live[number] & { helperId?: string; bridgeHelperId?: string }>) => outgoing.project(LANE, rows, "operator");
  for (const row of live) outgoing.begin(LANE, {
    clientMessageId: row.clientMessageId, gateway: GATEWAY, agentId: "a_worker", sessionId: "s_worker",
    text: row.body, canonical: [], isCurrent: () => true,
  });
  try {
    for (const row of live) outgoing.confirmTier(LANE, row.clientMessageId, "hook");
    expect(draw([...live, ...saved])).toHaveLength(2);
    const helper = { ...live[0]!, key: "helper", helperId: "h1" };
    const other = { ...helper, key: "other", helperId: "h2" };
    const recorded = { ...saved[0]!, key: "recorded", bridgeHelperId: "h1" };
    expect(draw([helper, ...live, other, recorded])).toHaveLength(4);
    outgoing.clear();
    expect(draw([helper, ...live, other, recorded]).map(row => row.key).sort())
      .toEqual([...live.map(row => row.key), "other", "recorded"].sort());
    for (const rows of [[...saved, ...live], [...live, ...saved], saved]) {
      expect(draw(rows).map(row => row.key)).toEqual(saved.map(row => row.key));
    }
    const replay = { ...live[0]!, clientMessageId: "", messageId: saved[0]!.messageId };
    expect(draw([replay, ...saved])).toHaveLength(2);
    expect(draw([{ ...replay, sessionId: "s_other" }, ...saved])).toHaveLength(3);
    expect(draw([{ ...replay, messageId: null }, ...saved])).toHaveLength(3);
  } finally {
    outgoing.clear();
  }
});
