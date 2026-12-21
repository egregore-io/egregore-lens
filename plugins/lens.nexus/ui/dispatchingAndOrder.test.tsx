// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import type { NexusConversationRow } from "./chatContract";
import { SessionOutgoingRows } from "./sessionOutgoing";
import { NexusSessionStreamStore } from "./sessionStreamStore";

const LANE = "session:http://127.0.0.1:4100:a_planner:s_planner";
const GATEWAY = "http://127.0.0.1:4100";

function toolRow(id: string, when: number): NexusConversationRow {
  return {
    key: id,
    author: "planner",
    authorKind: "claude",
    sessionId: "s_planner",
    mine: false,
    body: "",
    when,
    tool: {
      id,
      name: "Bash",
      status: "done",
      args: "git status",
      result: "ok",
    },
  };
}

function assistantRow(id: string, body: string, when: number): NexusConversationRow {
  return {
    key: id,
    author: "planner",
    authorKind: "claude",
    sessionId: "s_planner",
    mine: false,
    body,
    when,
  };
}

function preDeliveryEchoRow(clientMessageId: string, body: string, when: number): NexusConversationRow {
  return {
    key: clientMessageId,
    messageId: clientMessageId,
    clientMessageId,
    author: "Supervisor",
    authorKind: "human",
    sessionId: "s_planner",
    mine: true,
    body,
    when,
  };
}

describe("Dispatching stays pending and enters timeline in true delivery order", () => {
  it("keeps a Dispatching (started) message out of the timeline even with prior-turn events or pre-delivery echoes, and places it AFTER prior turn output once delivered", () => {
    let clock = 1_000;
    const outgoing = new SessionOutgoingRows({ settleTimeoutMs: 30_000, now: () => clock });
    const stream = new NexusSessionStreamStore();

    // Turn 1 is mid-flight after a tool call.
    const bash = toolRow("tool-bash-1", 1_000);
    stream.applyBatch([
      {
        session: LANE,
        op: "upsert",
        row: {
          id: "tool-bash-1",
          role: "tool",
          when: 1_000,
          text: "",
          tool: { id: "tool-bash-1", name: "Bash", status: "done", args: "git status", result: "ok" },
        },
      },
      { session: LANE, op: "turn_active", turnActive: true },
    ]);

    // Operator submits a follow-up mid-turn at t=1100.
    clock = 1_100;
    const cid = "cmsg-midturn-1";
    outgoing.begin(LANE, {
      clientMessageId: cid,
      gateway: GATEWAY,
      agentId: "a_planner",
      sessionId: "s_planner",
      text: "under the hood we still use nexus",
      canonical: [bash],
      isCurrent: () => true,
    });

    // Command transitions queued -> claimed -> started (Dispatching) and Gateway echoes early.
    clock = 1_200;
    stream.applyBatch([
      {
        session: LANE,
        op: "queue_snapshot",
        turnActive: true,
        queueSequence: 3,
        queueRevision: 3,
        correlationCurrent: true,
        commands: [
          {
            commandId: "cmd-1",
            clientMessageId: cid,
            sessionId: "s_planner",
            text: "under the hood we still use nexus",
            state: "started",
            revision: 3,
            sequence: 3,
            createdAt: 1_100,
            correlationOwned: true,
          },
        ],
      },
      {
        session: LANE,
        op: "upsert",
        row: {
          id: cid,
          messageId: cid,
          role: "operator",
          when: 1_150,
          text: "under the hood we still use nexus",
        },
      },
      // A session-wide delivery event from the still-running prior turn must NOT promote Dispatching.
      {
        session: LANE,
        op: "delivery_status",
        delivery: {
          kind: "input_seen",
          tier: "proxy",
          state: "sent",
          sessionId: "s_planner",
          provider: "anthropic",
          ts: 1_200,
        },
      },
    ]);
    outgoing.observe(stream);

    // Still Dispatching -> stays in pending area ONLY, zero bubbles in timeline.
    const earlyEcho = preDeliveryEchoRow(cid, "under the hood we still use nexus", 1_150);
    expect(outgoing.pendingAuxMessages(LANE).map((r) => r.clientMessageId)).toEqual([cid]);
    expect(
      outgoing
        .project(LANE, [bash, earlyEcho], "Supervisor", undefined, new Set([cid]))
        .map((r) => r.key),
    ).toEqual(["tool-bash-1"]);

    // Turn 1 finishes streaming its reply AFTER the early echo while our message is still Dispatching.
    clock = 2_000;
    const priorTurnReply = assistantRow(
      "reply-mockups",
      "The MCP and skills hub mock-ups are ready to review.",
      2_000,
    );
    stream.applyBatch([
      {
        session: LANE,
        op: "upsert",
        row: {
          id: "reply-mockups",
          role: "agent",
          when: 2_000,
          text: "The MCP and skills hub mock-ups are ready to review.",
        },
      },
    ]);
    outgoing.observe(stream);
    expect(outgoing.pendingAuxMessages(LANE).map((r) => r.clientMessageId)).toEqual([cid]);
    expect(
      outgoing
        .project(LANE, [bash, earlyEcho, priorTurnReply], "Supervisor", undefined, new Set([cid]))
        .map((r) => r.key),
    ).toEqual(["tool-bash-1", "reply-mockups"]);

    // Now Nexus confirms delivery with exact clientMessageId + nativePosition.
    clock = 2_500;
    stream.applyBatch([
      {
        session: LANE,
        op: "delivery_status",
        delivery: {
          kind: "input_seen",
          tier: "proxy",
          state: "sent",
          confirmed: true,
          confirmedBy: "proxy",
          nativePosition: { tsMs: 2_500 },
          sessionId: "s_planner",
          clientMessageId: cid,
          provider: "anthropic",
          ts: 2_500,
        },
      },
    ]);
    outgoing.observe(stream);

    // Leaves pending area immediately on Nexus confirmation without requiring a separate
    // `completed` gate. Uses Nexus `nativePosition.tsMs` (2_500) to place the message AFTER
    // `priorTurnReply` (2_000) even when a stale pre-delivery non-evidence echo (1_150) exists.
    expect(outgoing.pendingAuxMessages(LANE)).toEqual([]);
    const projectedWithStaleEcho = outgoing.project(
      LANE,
      [bash, earlyEcho, priorTurnReply],
      "Supervisor",
    );
    expect(projectedWithStaleEcho.map((r) => r.key)).toEqual([
      "tool-bash-1",
      "reply-mockups",
      `outgoing:${cid}`,
    ]);
    expect(projectedWithStaleEcho[2]?.outgoingStatus).toBe("sent");
    expect(projectedWithStaleEcho[2]?.when).toBe(2_500);

    // Same true delivery order when canonical has no echo yet.
    const projectedNoEcho = outgoing.project(LANE, [bash, priorTurnReply], "Supervisor");
    expect(projectedNoEcho.map((r) => r.key)).toEqual([
      "tool-bash-1",
      "reply-mockups",
      `outgoing:${cid}`,
    ]);
  });

  it("suppresses pre-delivery operator echoes for Dispatching commands even without a local outgoing entry", () => {
    const outgoing = new SessionOutgoingRows();
    const bash = toolRow("tool-bash-1", 1_000);
    const echo = preDeliveryEchoRow("cmsg-other-client", "from phone", 1_100);
    const reply = assistantRow("reply-1", "finishing prior turn", 1_200);

    const projected = outgoing.project(
      LANE,
      [bash, echo, reply],
      "Supervisor",
      undefined,
      new Set(["cmsg-other-client"]),
    );
    expect(projected.map((r) => r.key)).toEqual(["tool-bash-1", "reply-1"]);
  });
});
