// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { AwaitedAnswers, nexusReportsTurn, useAwaitedAnswer } from "./awaitedAnswers";
import { FREE_LIMIT, ownedTurn } from "./refusal.fixtures";
import { NexusSessionStreamStore } from "./sessionStreamStore";
import { SessionOutgoingRows } from "./sessionOutgoing";
import type { NexusConversationRow } from "./chatContract";

it("counts no turn after a failure, though the roster still says so, and waits for no answer to it", () => {
  const stream = new NexusSessionStreamStore();
  const member = { presence: "busy", sessionId: "session", turnActive: true } as const;
  const answers = new AwaitedAnswers();
  const { opens, ends } = ownedTurn("lane", FREE_LIMIT);
  answers.begin("lane", "message", 0, false);
  stream.applyBatch(opens);
  answers.observe(stream);
  expect(nexusReportsTurn(stream.getSnapshot("lane"), member)).toBe(true);
  expect(answers.get("lane")).toBeTruthy();
  stream.applyBatch(ends);
  answers.observe(stream);
  expect(stream.getSnapshot("lane").observation?.state).toBe("unknown");
  expect(nexusReportsTurn(stream.getSnapshot("lane"), member)).toBe(false);
  expect(answers.get("lane")).toBeUndefined();
  stream.applyBatch(ownedTurn("lane").opens);
  expect(nexusReportsTurn(stream.getSnapshot("lane"), member)).toBe(true);
});

afterEach(() => { vi.useRealTimers(); });

function waiting() {
  vi.useFakeTimers();
  const stream = new NexusSessionStreamStore();
  stream.bindRuntimeSession("lane", "session");
  const answers = new AwaitedAnswers();
  answers.begin("lane", "message", 0, false);
  const hook = renderHook(() => useAwaitedAnswer(answers, "lane", false));
  const command = (state: string) => {
    stream.apply({ session: "lane", runtimeSessionId: "session", op: "queue_transition", queueSequence: 1, correlationCurrent: true, command: {
      commandId: "command", clientMessageId: "message", sessionId: "session", text: "hello", state, sequence: 1, revision: 1,
      createdAt: Date.now(), correlationOwned: true } } as never);
    act(() => answers.observe(stream));
  };
  const later = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
  return { stream, answers, command, later, waits: () => hook.result.current !== null };
}

it.each(["queued", "claimed", "started"])("waits on for an answer to a message Nexus calls %s", (state) => {
  const { command, later, waits } = waiting();
  command(state);
  later(600_000);
  expect(waits()).toBe(true);
});

it("stops waiting for a message that Nexus never took, or that failed", () => {
  const unknown = waiting();
  unknown.later(31_000);
  expect(unknown.waits()).toBe(false);
  const failed = waiting();
  failed.command("failed");
  expect(failed.waits()).toBe(false);
});

it("stops waiting once an answer came, also from a program that reports no turn", () => {
  const { stream, answers, command, later, waits } = waiting();
  command("started");
  later(1_000);
  stream.apply({ session: "lane", runtimeSessionId: "session", op: "upsert", row: {
    id: "answer", key: "answer", role: "assistant", text: "Done.", when: Date.now() } } as never);
  act(() => answers.observe(stream));
  expect(waits()).toBe(true);
  later(4_000);
  expect(waits()).toBe(false);
});

it("fires onEnd when a message sent behind a running turn finishes, and ignores still-idle polls after the next send", () => {
  const stream = new NexusSessionStreamStore();
  stream.bindRuntimeSession("lane", "session");
  const answers = new AwaitedAnswers();
  const ended: Array<{ lane: string; outcome: string; messageId: string }> = [];
  answers.onEnd((lane, outcome, messageId) => ended.push({ lane, outcome, messageId }));
  stream.subscribe(() => answers.observe(stream));

  // Turn 1 is already running when the operator sends the first message behind it.
  stream.apply({
    session: "lane",
    runtimeSessionId: "session",
    op: "queue_snapshot",
    observation: { sessionId: "session", state: "nativeOpen", owner: "boot", revision: 1, steerCapability: "none" },
  });
  answers.begin("lane", "msg-first", stream.getSnapshot("lane").turnEndRevision, true);

  // Turn 1 ends while the first message is still queued: must NOT fire yet.
  stream.apply({
    session: "lane",
    runtimeSessionId: "session",
    op: "queue_snapshot",
    queueSequence: 1,
    observation: { sessionId: "session", state: "verifiedIdle", owner: "boot", revision: 2, steerCapability: "none" },
    commands: [{
      commandId: "cmd-first",
      clientMessageId: "msg-first",
      sessionId: "session",
      text: "First question",
      state: "queued",
      sequence: 1,
      revision: 1,
      createdAt: Date.now(),
      correlationOwned: true,
    }],
  });
  expect(ended).toEqual([]);
  expect(answers.get("lane")).toBeTruthy();

  // First message leaves the queue, enters its own turn, and finishes.
  stream.apply({
    session: "lane",
    runtimeSessionId: "session",
    op: "queue_snapshot",
    queueSequence: 2,
    observation: { sessionId: "session", state: "nativeOpen", owner: "boot", revision: 3, steerCapability: "none" },
    commands: [],
  });
  stream.apply({
    session: "lane",
    runtimeSessionId: "session",
    op: "upsert",
    row: { id: "row-op-1", messageId: "msg-first", role: "operator", text: "First question", when: Date.now() },
  });
  stream.apply({
    session: "lane",
    runtimeSessionId: "session",
    op: "upsert",
    row: { id: "row-asst-1", role: "assistant", text: "First answer.", when: Date.now() },
  });
  stream.apply({
    session: "lane",
    runtimeSessionId: "session",
    op: "queue_snapshot",
    observation: { sessionId: "session", state: "verifiedIdle", owner: "boot", revision: 4, steerCapability: "none" },
  });
  expect(ended).toEqual([{ lane: "lane", outcome: "answered", messageId: "msg-first" }]);
  expect(answers.get("lane")).toBeUndefined();

  // Operator now writes a second message while the lane is idle.
  // A still-idle queue snapshot 200ms later with a higher observation revision must NOT trigger a premature notice.
  const idleEndRev = stream.getSnapshot("lane").turnEndRevision;
  answers.begin("lane", "msg-second", idleEndRev, false);
  stream.apply({
    session: "lane",
    runtimeSessionId: "session",
    op: "queue_snapshot",
    queueSequence: 3,
    observation: { sessionId: "session", state: "verifiedIdle", owner: "boot", revision: 5, steerCapability: "none" },
    commands: [{
      commandId: "cmd-second",
      clientMessageId: "msg-second",
      sessionId: "session",
      text: "Follow up",
      state: "started",
      sequence: 3,
      revision: 1,
      createdAt: Date.now(),
      correlationOwned: true,
    }],
  });
  expect(stream.getSnapshot("lane").turnEndRevision).toBe(idleEndRev);
  expect(ended).toHaveLength(1);
  expect(answers.get("lane")?.id).toBe("msg-second");
});

it.each(["native queue", "dispatch", "dispatch then native queue"])(
  "waits for the following turn when the first ends during %s",
  (handoff) => {
    const stream = new NexusSessionStreamStore();
    stream.bindRuntimeSession("lane", "session");
    const answers = new AwaitedAnswers();
    const ended: Array<{ lane: string; outcome: string; messageId: string }> = [];
    answers.onEnd((lane, outcome, messageId) => ended.push({ lane, outcome, messageId }));
    stream.subscribe(() => answers.observe(stream));

    stream.apply({
      session: "lane",
      runtimeSessionId: "session",
      op: "queue_snapshot",
      observation: { sessionId: "session", state: "nativeOpen", owner: "boot", revision: 1, steerCapability: "none" },
    });
    answers.begin("lane", "msg-tui", stream.getSnapshot("lane").turnEndRevision, true);

    const command = {
      commandId: "cmd-tui", clientMessageId: "msg-tui", sessionId: "session",
      text: "Queued in TUI", sequence: 1, revision: 1, createdAt: Date.now(),
      correlationOwned: true, state: "started" as const,
    };
    if (handoff !== "native queue") {
      stream.apply({
        session: "lane", runtimeSessionId: "session", op: "queue_transition", command,
      });
    }
    if (handoff !== "dispatch") {
      stream.apply({
        session: "lane",
        runtimeSessionId: "session",
        op: "delivery_status",
        delivery: { clientMessageId: "msg-tui", stage: "queued_in_tui", ts: Date.now() },
      });
    }
    stream.apply({
      session: "lane",
      runtimeSessionId: "session",
      op: "queue_snapshot",
      observation: { sessionId: "session", state: "verifiedIdle", owner: "boot", revision: 2, steerCapability: "none" },
      commands: handoff === "dispatch" ? [command] : [{
        ...command, state: "completed", nativeQueued: true, revision: 2,
      }],
    });
    expect(ended).toEqual([]);

    // TUI drains the queued message into the next turn and finishes without another delivery_status event.
    stream.apply({
      session: "lane",
      runtimeSessionId: "session",
      op: "queue_snapshot",
      observation: { sessionId: "session", state: "nativeOpen", owner: "boot", revision: 3, steerCapability: "none" },
    });
    stream.apply({
      session: "lane",
      runtimeSessionId: "session",
      op: "queue_snapshot",
      observation: { sessionId: "session", state: "verifiedIdle", owner: "boot", revision: 4, steerCapability: "none" },
    });
    expect(ended).toEqual([{ lane: "lane", outcome: "answered", messageId: "msg-tui" }]);
    expect(answers.get("lane")).toBeUndefined();
  },
);

it("settles immediately by message id when delivery_status reports stage answered, even while behind a running turn", () => {
  const stream = new NexusSessionStreamStore();
  stream.bindRuntimeSession("lane", "session");
  const answers = new AwaitedAnswers();
  const ended: Array<{ lane: string; outcome: string; messageId: string }> = [];
  answers.onEnd((lane, outcome, messageId) => ended.push({ lane, outcome, messageId }));
  stream.subscribe(() => answers.observe(stream));

  answers.begin("lane", "msg-by-id", 0, true);
  stream.apply({
    session: "lane",
    runtimeSessionId: "session",
    op: "delivery_status",
    delivery: {
      clientMessageId: "msg-by-id",
      clientMessageIds: ["msg-by-id"],
      stage: "answered" as never,
      ts: Date.now(),
    },
  });
  expect(ended).toEqual([{ lane: "lane", outcome: "answered", messageId: "msg-by-id" }]);
  expect(answers.get("lane")).toBeUndefined();
});

it("does not emit answered on a fresh lane's first verifiedIdle snapshot without admission or a turn for the message", () => {
  const stream = new NexusSessionStreamStore();
  stream.bindRuntimeSession("lane", "session");
  const answers = new AwaitedAnswers();
  const ended: Array<{ lane: string; outcome: string; messageId: string }> = [];
  answers.onEnd((lane, outcome, messageId) => ended.push({ lane, outcome, messageId }));
  stream.subscribe(() => answers.observe(stream));

  // Fresh lane has endRevision=0; operator sends B before any verifiedIdle baseline arrived.
  expect(stream.getSnapshot("lane").turnEndRevision).toBe(0);
  answers.begin("lane", "msg-fresh", 0, false, stream.getSnapshot("lane"));

  // First verifiedIdle snapshot arrives with no admission or turn for B: must NOT emit answered.
  stream.apply({
    session: "lane",
    runtimeSessionId: "session",
    op: "queue_snapshot",
    observation: { sessionId: "session", state: "verifiedIdle", owner: "boot", revision: 1, steerCapability: "none" },
  });
  expect(ended).toEqual([]);
  expect(answers.get("lane")?.id).toBe("msg-fresh");

  // Once B's own turn actually runs and ends, it emits answered.
  stream.apply({
    session: "lane",
    runtimeSessionId: "session",
    op: "queue_snapshot",
    observation: { sessionId: "session", state: "nativeOpen", owner: "boot", revision: 2, steerCapability: "none" },
  });
  stream.apply({
    session: "lane",
    runtimeSessionId: "session",
    op: "queue_snapshot",
    observation: { sessionId: "session", state: "verifiedIdle", owner: "boot", revision: 3, steerCapability: "none" },
  });
  expect(ended).toEqual([{ lane: "lane", outcome: "answered", messageId: "msg-fresh" }]);
});

it("does not let an earlier turn's end or unkeyed turn_error settle a waiting message even if its operator row already appeared", () => {
  const stream = new NexusSessionStreamStore();
  stream.bindRuntimeSession("lane", "session");
  const answers = new AwaitedAnswers();
  const ended: Array<{ lane: string; outcome: string; messageId: string }> = [];
  answers.onEnd((lane, outcome, messageId) => ended.push({ lane, outcome, messageId }));
  stream.subscribe(() => answers.observe(stream));

  // Turn A is running; operator writes B behind A.
  stream.apply({
    session: "lane",
    runtimeSessionId: "session",
    op: "queue_snapshot",
    observation: { sessionId: "session", state: "nativeOpen", owner: "boot", revision: 1, steerCapability: "none" },
  });
  answers.begin("lane", "msg-B", stream.getSnapshot("lane").turnEndRevision, true, stream.getSnapshot("lane"));

  // B's operator row appears while Turn A is still running, AND Turn A emits an unkeyed turn_error.
  stream.apply({
    session: "lane",
    runtimeSessionId: "session",
    op: "upsert",
    row: { id: "row-op-B", messageId: "msg-B", role: "operator", text: "Message B", when: Date.now() },
  });
  stream.apply({
    session: "lane",
    runtimeSessionId: "session",
    op: "delivery_status",
    delivery: {
      kind: "turn_error",
      state: "failed",
      sessionId: "session",
      reason: "Turn A failed",
      ts: Date.now() + 1,
    },
  });
  expect(ended).toEqual([]);

  // Turn A ends (verifiedIdle rev 2): must reset behindTurn, NOT answer or fail B.
  stream.apply({
    session: "lane",
    runtimeSessionId: "session",
    op: "queue_snapshot",
    observation: { sessionId: "session", state: "verifiedIdle", owner: "boot", revision: 2, steerCapability: "none" },
  });
  expect(ended).toEqual([]);
  expect(answers.get("lane")?.id).toBe("msg-B");

  // Subsequent idle snapshot (rev 3) must NOT fail B from Turn A's surviving unkeyed turn_error.
  stream.apply({
    session: "lane",
    runtimeSessionId: "session",
    op: "queue_snapshot",
    observation: { sessionId: "session", state: "verifiedIdle", owner: "boot", revision: 3, steerCapability: "none" },
  });
  expect(ended).toEqual([]);
  expect(answers.get("lane")?.id).toBe("msg-B");

  // Turn B finally runs and ends: now B is answered.
  stream.apply({
    session: "lane",
    runtimeSessionId: "session",
    op: "queue_snapshot",
    observation: { sessionId: "session", state: "nativeOpen", owner: "boot", revision: 4, steerCapability: "none" },
  });
  stream.apply({
    session: "lane",
    runtimeSessionId: "session",
    op: "queue_snapshot",
    observation: { sessionId: "session", state: "verifiedIdle", owner: "boot", revision: 5, steerCapability: "none" },
  });
  expect(ended).toEqual([{ lane: "lane", outcome: "answered", messageId: "msg-B" }]);
});

it("ignores a delayed turnFailed from an earlier turn before the waiting message starts, while failing immediately on exact message failure", () => {
  const stream = new NexusSessionStreamStore();
  stream.bindRuntimeSession("lane", "session");
  const answers = new AwaitedAnswers();
  const ended: Array<{ lane: string; outcome: string; messageId: string }> = [];
  answers.onEnd((lane, outcome, messageId) => ended.push({ lane, outcome, messageId }));
  stream.subscribe(() => answers.observe(stream));

  // Turn A is active; operator sends B behind Turn A.
  stream.apply({ session: "lane", runtimeSessionId: "session", op: "turn_active", turnActive: true });
  answers.begin("lane", "msg-B", stream.getSnapshot("lane").turnEndRevision, true, stream.getSnapshot("lane"));

  // Turn A ends (resets behindTurn), then a delayed turnFailed from Turn A arrives before any B activity.
  stream.apply({ session: "lane", runtimeSessionId: "session", op: "turn_active", turnActive: false });
  expect(ended).toEqual([]);
  stream.apply({
    session: "lane",
    runtimeSessionId: "session",
    op: "turn_active",
    turnActive: false,
    turnFailed: true,
    turnError: "Delayed failure from Turn A",
  });
  expect(ended).toEqual([]);
  expect(answers.get("lane")?.id).toBe("msg-B");

  // Exact per-ID failure for B still settles immediately even before B's own turn opens.
  stream.apply({
    session: "lane",
    runtimeSessionId: "session",
    op: "delivery_status",
    delivery: {
      clientMessageId: "msg-B",
      clientMessageIds: ["msg-B"],
      stage: "failed",
      state: "failed",
      reason: "Rejected",
      ts: Date.now(),
    },
  });
  expect(ended).toEqual([{ lane: "lane", outcome: "failed", messageId: "msg-B" }]);
  expect(answers.get("lane")).toBeUndefined();
});

it("ends the wait and keeps a terminal prompt between numbered answers when history arrives", () => {
  const stream = new NexusSessionStreamStore();
  const answers = new AwaitedAnswers();
  const outgoing = new SessionOutgoingRows();
  const lane = "lane";
  const sessionId = "session";
  const scope = { session: lane, runtimeSessionId: sessionId };
  stream.bindRuntimeSession(lane, sessionId);
  stream.subscribe(() => {
    answers.observe(stream);
    outgoing.observe(stream);
  });
  const row = (step: number, body: string, clientMessageId?: string): NexusConversationRow => ({
    key: body, sessionId, body, when: step, order: { kind: "step", step }, rowSource: "pact",
    author: clientMessageId ? "person" : "agent", authorKind: clientMessageId ? "human" : "agent",
    mine: !!clientMessageId, clientMessageId,
  });
  const rows = [row(1, "Earlier answer")];
  for (const [index, clientMessageId] of ["first", "second"].entries()) {
    const step = 2 + index * 2;
    stream.apply({ ...scope, op: "queue_snapshot", observation: {
      sessionId, state: "unknown", owner: "boot", revision: index + 1, steerCapability: "none",
    } });
    answers.begin(lane, clientMessageId, stream.getSnapshot(lane).turnEndRevision, false);
    outgoing.begin(lane, { clientMessageId, sessionId, agentId: "agent", gateway: "bridge://local",
      text: clientMessageId, canonical: rows, isCurrent: () => true });
    const turnId = `turn-${index}`;
    answers.bindBridgeInput(lane, clientMessageId, turnId);
    stream.apply({ ...scope, op: "delivery_status", delivery: {
      sessionId, clientMessageId, kind: "transcript_seen", confirmed: true, confirmedBy: "transcript",
      tier: "transcript", state: "sent", ts: step, orderKey: { source: "transcript", index: step, tsMs: step },
    } });
    stream.apply({ ...scope, op: "turn_active", turnActive: true });
    answers.endBridgeTurn(lane, "earlier");
    expect(answers.get(lane)?.id).toBe(clientMessageId);
    stream.apply({ ...scope, op: "turn_active", turnActive: false, turnEndObserved: true, forceClearIdle: true });
    answers.endBridgeTurn(lane, turnId);
    expect(answers.get(lane)).toBeUndefined();
    rows.push(row(step, clientMessageId, clientMessageId), row(step + 1, index ? "Stopped" : "Reply"));
    if (!index) stream.apply({ ...scope, op: "delivery_status", delivery: {
      sessionId, clientMessageId, kind: "pact_recorded", tier: "pact", state: "in_context", ts: step + 1,
    } });
  }
  expect(outgoing.project(lane, rows, "person").map(item => item.body))
    .toEqual(["Earlier answer", "first", "Reply", "second", "Stopped"]);
});
