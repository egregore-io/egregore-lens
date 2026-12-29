import { afterEach, describe, expect, it, vi } from "vitest";
import {
  deliveryStatusClientIds,
  deliveryStatusStage,
  isNexusDeliveryConfirmed,
  isNexusDeliveryEditLocked,
  isNexusDeliveryQueuedInHarness,
  nexusConfirmationTier,
} from "./deliveryStatus";
import { SessionOutgoingRows } from "./sessionOutgoing";
import {
  NexusSessionStreamStore,
  type NexusDeliveryStatusEvent,
} from "./sessionStreamStore";
import type { NexusConversationRow } from "./chatContract";

const LANE = "session:a_scout:s_scout";
const GATEWAY = "http://127.0.0.1:4100";

function anchorRow(id = "msg_anchor", when = 1000): NexusConversationRow {
  return {
    key: id,
    author: "scout",
    authorKind: "agent",
    sessionId: "s_scout",
    mine: false,
    when,
    body: "working on it",
    messageId: id,
  };
}

describe("Event-driven DeliveryStatus confirmation without history rescans", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("1. ACP & direct-RPC adapters: immediate accepted_by_harness / accepted leaves Queued without polling", () => {
    const stream = new NexusSessionStreamStore();
    const outgoing = new SessionOutgoingRows({ settleTimeoutMs: 30_000 });
    stream.bindRuntimeSession(LANE, "s_runner");

    const adapters: Array<{ transport: string; stage: "accepted" | "accepted_by_harness"; id: string }> = [
      { transport: "acp", stage: "accepted_by_harness", id: "cm_acp_1" },
      { transport: "app_server", stage: "accepted", id: "cm_codex_1" },
      { transport: "plugin", stage: "accepted_by_harness", id: "cm_opencode_1" },
      { transport: "gateway", stage: "accepted", id: "cm_hermes_1" },
    ];

    stream.apply({
      session: LANE,
      runtimeSessionId: "s_runner",
      op: "queue_snapshot",
      correlationCurrent: true,
      queueRevision: 1,
      queueSequence: 1,
      commands: adapters.map((a, idx) => ({
        commandId: `cmd_${idx}`,
        clientMessageId: a.id,
        sessionId: "s_runner",
        text: `mid-turn ${a.transport}`,
        state: "started",
        revision: 1,
        sequence: idx + 1,
        createdAt: 1000 + idx,
        correlationOwned: true,
      })),
    });

    for (const a of adapters) {
      outgoing.begin(LANE, {
        clientMessageId: a.id,
        gateway: GATEWAY,
        agentId: "a_runner",
        sessionId: "s_runner",
        text: `mid-turn ${a.transport}`,
        canonical: [anchorRow()],
        isCurrent: () => true,
        retry: async () => {},
      });
    }

    expect(stream.getSnapshot(LANE).queueCommands.size).toBe(4);

    for (let i = 0; i < adapters.length; i += 1) {
      const a = adapters[i]!;
      stream.apply({
        session: LANE,
        runtimeSessionId: "s_runner",
        agentId: "a_runner",
        op: "delivery_status",
        delivery: {
          stage: a.stage,
          transport: a.transport,
          sessionId: "s_runner",
          agentId: "a_runner",
          clientMessageIds: [a.id],
          confirmedBy: a.transport === "acp" ? "acp" : "hook",
          deliveredSeq: i + 1,
          cursor: `rev_${i + 1}`,
          ts: 2000 + i,
        },
      });
    }

    outgoing.observe(stream);
    expect(stream.getSnapshot(LANE).queueCommands.size).toBe(0);
    expect(stream.getSnapshot(LANE).lastDeliveredSeq).toBe(4);
    expect(stream.getSnapshot(LANE).deliveryCursor).toBe("rev_4");

    const projected = outgoing.project(LANE, [anchorRow()], "Supervisor");
    const sentRows = projected.filter((r) => r.mine);
    expect(sentRows).toHaveLength(4);
    for (const row of sentRows) {
      expect(row.outgoingStatus).toBe("sent");
    }
    expect(sentRows.find((r) => r.clientMessageId === "cm_acp_1")?.outgoingTier).toBe("acp");
  });

  it("2. PTY mid-turn 3-into-1 coalescing (agy look/at/thi): queued_in_tui suspends Unconfirmed timeout, batch in_context settles all 3 in O(1)", () => {
    vi.useFakeTimers();
    const stream = new NexusSessionStreamStore();
    const outgoing = new SessionOutgoingRows({ settleTimeoutMs: 30_000 });
    stream.bindRuntimeSession(LANE, "s_scout");

    const msgs = [
      { cmdId: "cmd_1", clientId: "lens:nexus:scout:mxvaanoa:1", text: "look" },
      { cmdId: "cmd_2", clientId: "lens:nexus:scout:mxvaanoa:2", text: "at" },
      { cmdId: "cmd_3", clientId: "lens:nexus:scout:mxvaanoa:3", text: "thi" },
    ];

    stream.apply({
      session: LANE,
      runtimeSessionId: "s_scout",
      op: "queue_snapshot",
      correlationCurrent: true,
      queueRevision: 3,
      queueSequence: 3,
      commands: msgs.map((m, idx) => ({
        commandId: m.cmdId,
        clientMessageId: m.clientId,
        sessionId: "s_scout",
        text: m.text,
        state: "completed",
        nativeQueued: true,
        deliveryEvidence: "terminal_uncertain",
        revision: 3,
        sequence: idx + 1,
        createdAt: 1000 + idx,
        correlationOwned: true,
      })),
      nativeQueue: {
        sessionId: "s_scout",
        revision: 3,
        owner: "owner-1",
        trayObservable: true,
        trayCount: 3,
        trayMessageCount: 3,
        trayCapacity: 16,
        autoSendNowThreshold: 10,
        sending: false,
        sendNowAvailable: true,
        tray: msgs.map((m, idx) => ({
          index: idx,
          origin: "operator",
          commandId: m.cmdId,
          clientMessageId: m.clientId,
          messageCount: 1,
          preview: m.text,
          sendNow: false,
          truncated: false,
        })),
        overflowCount: 0,
        overflow: [],
      },
    });

    for (const m of msgs) {
      outgoing.begin(LANE, {
        clientMessageId: m.clientId,
        gateway: GATEWAY,
        agentId: "a_scout",
        sessionId: "s_scout",
        text: m.text,
        canonical: [anchorRow()],
        isCurrent: () => true,
        retry: async () => {},
      });
    }

    // All 3 enter queued_in_tui as agy admits them while Working...
    for (let i = 0; i < msgs.length; i += 1) {
      stream.apply({
        session: LANE,
        runtimeSessionId: "s_scout",
        agentId: "a_scout",
        op: "delivery_status",
        delivery: {
          stage: "queued_in_tui",
          transport: "pty",
          harness: "agy",
          sessionId: "s_scout",
          agentId: "a_scout",
          clientMessageIds: [msgs[i]!.clientId],
          confirmedBy: "pty_region_count",
          tuiQueueCount: i + 1,
          deliveredSeq: 10 + i,
          ts: 2000 + i,
        },
      });
    }

    outgoing.observe(stream);
    // All 3 remain queued in harness (NOT retired yet, NOT unconfirmed).
    expect(stream.getSnapshot(LANE).queueCommands.size).toBe(3);
    expect(stream.getSnapshot(LANE).nativeQueue?.trayCount).toBe(3);

    // Advance well past the 30s settle timeout: 0 items flip to unconfirmed or failed!
    vi.advanceTimersByTime(65_000);
    outgoing.observe(stream);
    const duringWait = outgoing.project(LANE, [anchorRow()], "Supervisor").filter((r) => r.mine);
    for (const row of duringWait) {
      expect(row.outgoingStatus).not.toBe("unconfirmed");
      expect(row.outgoingStatus).not.toBe("failed");
    }

    // agy drains all 3 into 1 <USER_REQUEST> turn -> single batch in_context settles all 3!
    stream.apply({
      session: LANE,
      runtimeSessionId: "s_scout",
      agentId: "a_scout",
      op: "delivery_status",
      delivery: {
        stage: "in_context",
        transport: "pty",
        harness: "agy",
        sessionId: "s_scout",
        agentId: "a_scout",
        clientMessageIds: msgs.map((m) => m.clientId),
        batchSize: 3,
        deliveredSeq: 20,
        cursor: "rev_20",
        ts: 70_000,
      },
    });

    outgoing.observe(stream);
    expect(stream.getSnapshot(LANE).queueCommands.size).toBe(0);
    expect(stream.getSnapshot(LANE).nativeQueue?.trayCount).toBe(0);

    const settled = outgoing.project(LANE, [anchorRow()], "Supervisor").filter((r) => r.mine);
    expect(settled).toHaveLength(3);
    expect(settled.map((r) => r.outgoingStatus)).toEqual([
      "in_context",
      "in_context",
      "in_context",
    ]);
    expect(settled.map((r) => r.outgoingTier)).toEqual(["pact", "pact", "pact"]);
  });

  it("3. Section 11 #5 runtime restart: discards harness-queued items, marks 'not delivered, the agent restarted' with one-click Resend and zero auto-redelivery", async () => {
    const stream = new NexusSessionStreamStore();
    const outgoing = new SessionOutgoingRows({ settleTimeoutMs: 30_000 });
    stream.bindRuntimeSession(LANE, "s_old");

    const resendCalls: string[] = [];
    let sessionAlive = true;

    outgoing.begin(LANE, {
      clientMessageId: "cm_lost_1",
      gateway: GATEWAY,
      agentId: "a_scout",
      sessionId: "s_old",
      text: "queued before restart",
      canonical: [anchorRow()],
      isCurrent: () => sessionAlive,
      retry: async (id) => {
        resendCalls.push(`same:${id}`);
      },
      retryAfterRestart: async (id) => {
        resendCalls.push(`restarted:${id}`);
      },
    });

    stream.apply({
      session: LANE,
      runtimeSessionId: "s_old",
      op: "queue_snapshot",
      correlationCurrent: true,
      queueRevision: 1,
      queueSequence: 1,
      commands: [
        {
          commandId: "cmd_lost_1",
          clientMessageId: "cm_lost_1",
          sessionId: "s_old",
          text: "queued before restart",
          state: "completed",
          nativeQueued: true,
          revision: 1,
          sequence: 1,
          createdAt: 1000,
          correlationOwned: true,
        },
      ],
    });
    stream.apply({
      session: LANE,
      runtimeSessionId: "s_old",
      op: "delivery_status",
      delivery: {
        stage: "queued_in_tui",
        sessionId: "s_old",
        clientMessageIds: ["cm_lost_1"],
        deliveredSeq: 1,
        ts: 1500,
      },
    });
    outgoing.observe(stream);
    expect(stream.getSnapshot(LANE).queueCommands.size).toBe(1);

    // Agent runtime restarts: discard harness queue and mark failed with one-click Resend.
    sessionAlive = false;
    stream.apply({
      session: LANE,
      runtimeSessionId: "s_old",
      op: "delivery_status",
      delivery: {
        kind: "runtime_restarted",
        sessionId: "s_old",
        clientMessageIds: ["cm_lost_1"],
        ts: 3000,
      },
    });
    const marked = outgoing.markRuntimeRestarted(LANE, { previousSessionId: "s_old" });
    expect(marked).toBe(1);
    expect(stream.getSnapshot(LANE).queueCommands.size).toBe(0);
    // Zero automatic redelivery!
    expect(resendCalls).toEqual([]);

    const failedRow = outgoing.project(LANE, [anchorRow()], "Supervisor").find((r) => r.mine);
    expect(failedRow?.outgoingStatus).toBe("failed");
    expect(failedRow?.outgoingReason).toBe("not delivered, the agent restarted");
    expect(failedRow?.outgoingRetryable).toBe(true);

    // Explicit one-click Resend succeeds onto the new restarted session with a fresh ID.
    await outgoing.retry(LANE, failedRow!.key, () => "cm_resent_fresh_1");
    expect(resendCalls).toEqual(["restarted:cm_resent_fresh_1"]);
  });

  it("4. Deferred stage surfaces explicit reason with retry; edit lock respects Section 11 #8", () => {
    const stream = new NexusSessionStreamStore();
    const outgoing = new SessionOutgoingRows({ settleTimeoutMs: 30_000 });
    stream.bindRuntimeSession(LANE, "s_scout");

    outgoing.begin(LANE, {
      clientMessageId: "cm_def_1",
      gateway: GATEWAY,
      agentId: "a_scout",
      sessionId: "s_scout",
      text: "blocked by modal",
      canonical: [anchorRow()],
      isCurrent: () => true,
      retry: async () => {},
    });

    const deferredEv: NexusDeliveryStatusEvent = {
      stage: "deferred",
      sessionId: "s_scout",
      clientMessageIds: ["cm_def_1"],
      reason: "Composer unreadable while approval modal is open",
      ts: 2000,
    };
    stream.apply({
      session: LANE,
      runtimeSessionId: "s_scout",
      op: "delivery_status",
      delivery: deferredEv,
    });
    outgoing.observe(stream);

    const row = outgoing.project(LANE, [anchorRow()], "Supervisor").find((r) => r.mine);
    expect(row?.outgoingStatus).toBe("failed");
    expect(row?.outgoingReason).toBe("Composer unreadable while approval modal is open");
    expect(row?.outgoingRetryable).toBe(true);

    // Edit lock helpers (Section 11 #8):
    expect(isNexusDeliveryEditLocked(deferredEv)).toBe(false);
    expect(isNexusDeliveryEditLocked({ stage: "queued_in_tui", ts: 1 })).toBe(false);
    expect(isNexusDeliveryEditLocked({ stage: "accepted", ts: 1 })).toBe(true);
    expect(isNexusDeliveryEditLocked({ stage: "accepted", locksEdit: false, ts: 1 })).toBe(false);
    expect(isNexusDeliveryEditLocked({ stage: "in_context", locksEdit: false, ts: 1 })).toBe(true);
    expect(deliveryStatusStage({ stage: "accepted_by_harness", ts: 1 })).toBe("accepted");
    expect(isNexusDeliveryQueuedInHarness({ stage: "queued_in_tui", ts: 1 })).toBe(true);
    expect(isNexusDeliveryConfirmed({ stage: "queued_in_tui", ts: 1 })).toBe(false);
    expect(nexusConfirmationTier({ stage: "accepted_by_harness", transport: "acp", ts: 1 })).toBe("acp");
    expect(deliveryStatusClientIds({ clientMessageId: "a", clientMessageIds: ["a", "b", "  ", "b"], ts: 1 })).toEqual(["a", "b"]);
  });

  it("5. Desktop & phone parity: identical DeliveryStatus stream yields identical queue and outgoing states", () => {
    const desktopStream = new NexusSessionStreamStore();
    const phoneStream = new NexusSessionStreamStore();
    const desktopOutgoing = new SessionOutgoingRows({ settleTimeoutMs: 30_000 });
    const phoneOutgoing = new SessionOutgoingRows({ settleTimeoutMs: 30_000 });

    for (const [s, o] of [[desktopStream, desktopOutgoing], [phoneStream, phoneOutgoing]] as const) {
      s.bindRuntimeSession(LANE, "s_scout");
      o.begin(LANE, {
        clientMessageId: "cm_sync_1",
        gateway: GATEWAY,
        agentId: "a_scout",
        sessionId: "s_scout",
        text: "same state on desktop and phone",
        canonical: [anchorRow()],
        isCurrent: () => true,
        retry: async () => {},
      });
      s.apply({
        session: LANE,
        runtimeSessionId: "s_scout",
        op: "queue_snapshot",
        correlationCurrent: true,
        queueRevision: 1,
        queueSequence: 1,
        commands: [
          {
            commandId: "cmd_sync_1",
            clientMessageId: "cm_sync_1",
            sessionId: "s_scout",
            text: "same state on desktop and phone",
            state: "completed",
            nativeQueued: true,
            revision: 1,
            sequence: 1,
            createdAt: 1000,
            correlationOwned: true,
          },
        ],
      });
    }

    const stages: NexusDeliveryStatusEvent[] = [
      { stage: "queued_in_tui", sessionId: "s_scout", clientMessageIds: ["cm_sync_1"], deliveredSeq: 1, ts: 2000 },
      { stage: "in_context", sessionId: "s_scout", clientMessageIds: ["cm_sync_1"], deliveredSeq: 2, ts: 3000 },
    ];

    for (const delivery of stages) {
      for (const [s, o] of [[desktopStream, desktopOutgoing], [phoneStream, phoneOutgoing]] as const) {
        s.apply({ session: LANE, runtimeSessionId: "s_scout", op: "delivery_status", delivery });
        o.observe(s);
      }
      expect(desktopStream.getSnapshot(LANE).queueCommands.size)
        .toBe(phoneStream.getSnapshot(LANE).queueCommands.size);
      expect(desktopOutgoing.project(LANE, [anchorRow()], "Supervisor").map((r) => [r.key, r.outgoingStatus, r.outgoingTier]))
        .toEqual(phoneOutgoing.project(LANE, [anchorRow()], "Supervisor").map((r) => [r.key, r.outgoingStatus, r.outgoingTier]));
    }
  });

  it("6. Older daemon with empty clientMessageId/clientMessageIds never locks or retires queued items on a guess", () => {
    const stream = new NexusSessionStreamStore();
    const outgoing = new SessionOutgoingRows({ settleTimeoutMs: 30_000 });
    stream.bindRuntimeSession(LANE, "s_old_daemon");

    outgoing.begin(LANE, {
      clientMessageId: "cm_keep_safe",
      gateway: GATEWAY,
      agentId: "a_scout",
      sessionId: "s_old_daemon",
      text: "must not retire on empty id",
      canonical: [anchorRow()],
      isCurrent: () => true,
      retry: async () => {},
    });
    stream.apply({
      session: LANE,
      runtimeSessionId: "s_old_daemon",
      op: "queue_snapshot",
      correlationCurrent: true,
      queueRevision: 1,
      queueSequence: 1,
      commands: [
        {
          commandId: "cmd_keep_safe",
          clientMessageId: "cm_keep_safe",
          sessionId: "s_old_daemon",
          text: "must not retire on empty id",
          state: "completed",
          nativeQueued: true,
          revision: 1,
          sequence: 1,
          createdAt: 1000,
          correlationOwned: true,
        },
      ],
    });

    // Empty singular ID and empty array from an older daemon must be ignored (never guess).
    stream.applyBatch([
      {
        session: LANE,
        runtimeSessionId: "s_old_daemon",
        op: "delivery_status",
        delivery: {
          stage: "in_context",
          sessionId: "s_old_daemon",
          clientMessageId: "",
          clientMessageIds: [],
          ts: 2000,
        },
      },
      {
        session: LANE,
        runtimeSessionId: "s_old_daemon",
        op: "delivery_status",
        delivery: {
          kind: "input_seen",
          tier: "proxy",
          state: "sent",
          sessionId: "s_old_daemon",
          clientMessageId: "   ",
          ts: 2001,
        },
      },
    ]);

    outgoing.observe(stream);
    expect(stream.getSnapshot(LANE).deliveryEvents.size).toBe(0);
    expect(stream.getSnapshot(LANE).queueCommands.size).toBe(1);
    const projected = outgoing.project(LANE, [anchorRow()], "Supervisor").find((r) => r.mine);
    expect(projected?.outgoingStatus).not.toBe("in_context");
    expect(projected?.outgoingStatus).not.toBe("delivered");
  });
});
