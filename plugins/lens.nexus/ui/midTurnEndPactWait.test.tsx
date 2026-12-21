import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionOutgoingRows } from "./sessionOutgoing";
import { NexusSessionStreamStore } from "./sessionStreamStore";
import type { NexusConversationRow } from "./chatContract";

const GATEWAY = "http://127.0.0.1:4720";
const LANE = "session:s_planner";

function makeCanonicalRow(overrides: Partial<NexusConversationRow> = {}): NexusConversationRow {
  return {
    key: "canonical:1",
    sessionId: "s_planner",
    author: "planner",
    authorKind: "agent",
    mine: false,
    body: "Working on it",
    when: 1_700_000_000_000,
    ...overrides,
  };
}

describe("mid-turn message waits for PACT instead of failing on turn end", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps a mid-turn sent message as sent when the running turn ends, then settles to in_context when PACT arrives", () => {
    vi.useFakeTimers();
    let busy = true;
    const outgoing = new SessionOutgoingRows({ settleTimeoutMs: 30_000 });
    const stream = new NexusSessionStreamStore();

    // Agent is mid-turn (turnActive = true -> turnEndRevision = 0)
    stream.applyBatch([{ session: LANE, op: "turn_active", turnActive: true }]);

    outgoing.begin(LANE, {
      clientMessageId: "cmsg_midturn_1",
      gateway: GATEWAY,
      agentId: "a_planner",
      sessionId: "s_planner",
      text: "for now just attached this as notes to the ticket",
      canonical: [makeCanonicalRow()],
      isCurrent: () => true,
      activityState: () => (busy ? "busy" : "idle"),
      retry: async () => {},
    });

    // Mid-turn message is dispatched / confirmed by hook while turnActive is still true
    outgoing.confirmTier(LANE, "cmsg_midturn_1", "hook", {
      turnEndRevision: stream.getSnapshot(LANE).turnEndRevision,
    });
    expect(outgoing.project(LANE, [makeCanonicalRow()], "Supervisor")[1]?.outgoingStatus).toBe("sent");

    // Running turn finishes before PACT records the mid-turn input (turnEndRevision 0 -> >0)
    busy = false;
    stream.applyBatch([{ session: LANE, op: "turn_active", turnActive: false }]);
    expect(stream.getSnapshot(LANE).turnEndRevision).toBeGreaterThan(0);

    outgoing.observe(stream);

    // Must NOT immediately flip to failed ("Turn ended before input was recorded")
    const afterTurnEnd = outgoing.project(LANE, [makeCanonicalRow()], "Supervisor")[1];
    expect(afterTurnEnd?.outgoingStatus).toBe("sent");
    expect(afterTurnEnd?.outgoingReason).toBeUndefined();

    // 3s later, PACT recorder emits pact_recorded -> settles cleanly to in_context
    vi.advanceTimersByTime(3_000);
    stream.applyBatch([
      {
        session: LANE,
        op: "delivery_status",
        delivery: {
          kind: "pact_recorded",
          tier: "pact",
          state: "in_context",
          sessionId: "s_planner",
          clientMessageId: "cmsg_midturn_1",
          ts: Date.now(),
        },
      },
    ]);
    outgoing.observe(stream);
    const settled = outgoing.project(LANE, [makeCanonicalRow()], "Supervisor")[1];
    expect(settled?.outgoingStatus).toBe("in_context");
    expect(settled?.outgoingTier).toBe("pact");
    expect(settled?.outgoingRetryable).toBe(false);
  });

  it("still fails via the bounded 30s PACT watchdog if the agent goes idle and PACT never records the input", () => {
    vi.useFakeTimers();
    let busy = true;
    const outgoing = new SessionOutgoingRows({ settleTimeoutMs: 30_000 });
    const stream = new NexusSessionStreamStore();

    stream.applyBatch([{ session: LANE, op: "turn_active", turnActive: true }]);
    outgoing.begin(LANE, {
      clientMessageId: "cmsg_midturn_lost",
      gateway: GATEWAY,
      agentId: "a_planner",
      sessionId: "s_planner",
      text: "lost message",
      canonical: [makeCanonicalRow()],
      isCurrent: () => true,
      activityState: () => (busy ? "busy" : "idle"),
      retry: async () => {},
    });
    outgoing.confirmTier(LANE, "cmsg_midturn_lost", "hook", {
      turnEndRevision: stream.getSnapshot(LANE).turnEndRevision,
    });

    // Turn ends -> agent is now idle, still stays sent while waiting for PACT
    busy = false;
    stream.applyBatch([{ session: LANE, op: "turn_active", turnActive: false }]);
    outgoing.observe(stream);
    expect(outgoing.project(LANE, [makeCanonicalRow()], "Supervisor")[1]?.outgoingStatus).toBe("sent");

    // After 30s idle with no PACT record, watchdog fails cleanly with Retry
    vi.advanceTimersByTime(30_000);
    const failed = outgoing.project(LANE, [makeCanonicalRow()], "Supervisor")[1];
    expect(failed?.outgoingStatus).toBe("failed");
    expect(failed?.outgoingReason).toBe("Not recorded in agent context after 30s");
    expect(failed?.outgoingRetryable).toBe(true);
  });
});
