import { afterEach, describe, expect, it, vi } from "vitest";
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

describe("SessionOutgoingRows reply preservation over stale uncertainty", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("does not revert a row back to unconfirmed on subsequent observe() after observeBridgeReply()", () => {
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

    // Queue uncertainty marks the prompt unconfirmed before any reply arrives.
    seedUncertainCommand(stream, "cm_reply_1", "status check", now);
    outgoing.observe(stream);
    let rows = outgoing.project(LANE, [], "operator");
    expect(rows[0]?.outgoingStatus).toBe("unconfirmed");

    // A live bridge reply arrives for this prompt, promoting it to sent.
    vi.advanceTimersByTime(500);
    outgoing.observeBridgeReply(LANE, Date.now());
    rows = outgoing.project(LANE, [], "operator");
    expect(rows[0]?.outgoingStatus).toBe("sent");
    expect(rows[0]?.outgoingReason).toBeUndefined();
    expect(rows[0]?.outgoingWaiting).toBeUndefined();

    // A subsequent stream update carrying the same stale ack_pending_uncertain
    // command must NOT flip the answered row back to unconfirmed.
    outgoing.observe(stream);
    rows = outgoing.project(LANE, [], "operator");
    expect(rows[0]?.outgoingStatus).toBe("sent");
    expect(rows[0]?.outgoingReason).toBeUndefined();
    expect(rows[0]?.outgoingWaiting).toBeUndefined();

    // Even after the settle timeout elapses, the answered row remains sent.
    vi.advanceTimersByTime(35_000);
    outgoing.observe(stream);
    rows = outgoing.project(LANE, [], "operator");
    expect(rows[0]?.outgoingStatus).toBe("sent");

    outgoing.clear();
  });

  it("keeps a replied row at sent when ack_pending_uncertain arrives after observeBridgeReply()", () => {
    vi.useFakeTimers();
    const now = 1_700_000_000_000;
    vi.setSystemTime(now);

    const stream = new NexusSessionStreamStore();
    stream.bindRuntimeSession(LANE, "s_worker");
    const outgoing = new SessionOutgoingRows({ settleTimeoutMs: 30_000, now: () => Date.now() });

    outgoing.begin(LANE, {
      clientMessageId: "cm_reply_2",
      gateway: GATEWAY,
      agentId: "a_worker",
      sessionId: "s_worker",
      text: "follow up",
      canonical: [],
      isCurrent: () => true,
      retry: async () => {},
    });

    outgoing.observeBridgeReply(LANE, now + 200);
    expect(outgoing.project(LANE, [], "operator")[0]?.outgoingStatus).toBe("sent");

    seedUncertainCommand(stream, "cm_reply_2", "follow up", now, "ack timed out");
    outgoing.observe(stream);
    const row = outgoing.project(LANE, [], "operator")[0];
    expect(row?.outgoingStatus).toBe("sent");
    expect(row?.outgoingReason).toBeUndefined();

    outgoing.clear();
  });

  it("still promotes a replied row to in_context when a confirmed in_context event arrives", () => {
    vi.useFakeTimers();
    const now = 1_700_000_000_000;
    vi.setSystemTime(now);

    const stream = new NexusSessionStreamStore();
    stream.bindRuntimeSession(LANE, "s_worker");
    const outgoing = new SessionOutgoingRows({ settleTimeoutMs: 30_000, now: () => Date.now() });

    outgoing.begin(LANE, {
      clientMessageId: "cm_reply_3",
      gateway: GATEWAY,
      agentId: "a_worker",
      sessionId: "s_worker",
      text: "wrap up",
      canonical: [],
      isCurrent: () => true,
      retry: async () => {},
    });

    seedUncertainCommand(stream, "cm_reply_3", "wrap up", now);
    outgoing.observe(stream);
    outgoing.observeBridgeReply(LANE, now + 300);
    outgoing.observe(stream);
    expect(outgoing.project(LANE, [], "operator")[0]?.outgoingStatus).toBe("sent");

    stream.apply({
      session: LANE,
      runtimeSessionId: "s_worker",
      agentId: "a_worker",
      op: "delivery_status",
      delivery: {
        stage: "in_context",
        transport: "pty",
        sessionId: "s_worker",
        agentId: "a_worker",
        clientMessageIds: ["cm_reply_3"],
        confirmedBy: "pact",
        deliveredSeq: 1,
        ts: now + 1000,
      },
    });
    outgoing.observe(stream);
    const projected = outgoing.project(
      LANE,
      [{
        key: "echo:cm_reply_3",
        author: "operator",
        authorKind: "human",
        sessionId: "s_worker",
        mine: true,
        body: "wrap up",
        when: now,
        clientMessageId: "cm_reply_3",
      }],
      "operator",
    );
    expect(projected[0]?.outgoingStatus).toBe("in_context");

    outgoing.clear();
  });
});
