// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { buildNexusChatContract, type NexusConversationRow } from "./chatContract";
import { describeSystemNotice } from "./chatRowEvents";
import { BridgeChatReader } from "./bridgeChatReader";
import { bridgeHistoryTurnsToRows, parseBridgeSessionHistory } from "./bridgeHistory";

const chatPlane = createChatPlaneContract();

function makeRow(overrides: Partial<NexusConversationRow>): NexusConversationRow {
  return {
    key: "row-1",
    author: "Supervisor",
    authorKind: "human",
    mine: true,
    presence: null,
    currentWork: null,
    body: "",
    when: 1765200000000,
    sessionId: "s_auditor",
    tool: null,
    ...overrides,
  };
}

function projectSessionRows(rows: NexusConversationRow[]) {
  return buildNexusChatContract({
    chatPlane,
    mode: "session",
    target: "auditor",
    operatorName: "Supervisor",
    rows,
    inFlight: false,
    onSubmit: async () => {},
  }).core.transcript.rows;
}

describe("Claude row origin marks (turnOrigin, isMeta, wakeupSource) never render as the operator", () => {
  it("renders a plain-prose scheduled reminder with claude_user clientMessageId and Claude marks as a system reminder, never an operator bubble", () => {
    const rows = projectSessionRows([
      makeRow({
        key: "sched-1",
        clientMessageId: "claude_user:prompt-sched-1:42",
        body: "Check the job queue and report back",
        turnOrigin: "by_itself",
        isMeta: true,
        wakeupSource: "scheduled",
      }),
    ]);

    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row.kind).toBe("message");
    if (row.kind !== "message") throw new Error("expected message row");
    expect(row.role).toBe("system");
    expect(row.renderKind).toBe("nexus_system_notice");

    const described = describeSystemNotice({
      content: row.content,
      timestamp: row.timestamp,
      metadata: row.metadata,
    });
    expect(described).not.toBeNull();
    expect(described?.[0]?.kind).toBe("reminder");
    expect(described?.[0]?.own).not.toBe(true);
  });

  it("treats isMeta=true or wakeupSource or non-prompt turnOrigin independently as non-operator", () => {
    const cases: Array<[string, Partial<NexusConversationRow>]> = [
      ["isMeta alone", { isMeta: true }],
      ["wakeupSource alone", { wakeupSource: "cron" }],
      ["turnOrigin=by_itself alone", { turnOrigin: "by_itself" }],
    ];
    for (const [label, marks] of cases) {
      const rows = projectSessionRows([
        makeRow({
          key: `case-${label}`,
          clientMessageId: "claude_user:p:1",
          body: "Review pending work now",
          ...marks,
        }),
      ]);
      expect(rows, label).toHaveLength(1);
      const row = rows[0]!;
      if (row.kind !== "message") throw new Error("expected message row");
      expect(row.role, label).toBe("system");
      expect(row.renderKind, label).toBe("nexus_system_notice");
    }
  });

  it("keeps ordinary operator prompts with turnOrigin=prompt or no marks as user bubbles", () => {
    const rows = projectSessionRows([
      makeRow({
        key: "human-1",
        clientMessageId: "claude_user:prompt-human-1:88",
        body: "[check-queue] Verify this status before publishing",
        turnOrigin: "prompt",
      }),
    ]);
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    if (row.kind !== "message") throw new Error("expected message row");
    expect(row.role).toBe("user");
    expect(row.renderKind).toBeUndefined();
  });

  it("knows a program's notice in the middle of a turn the person began, and leaves one the person sent as theirs", () => {
    const body = "<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>\n<summary>Background command finished</summary>\n</task-notification>";
    const kindOf = (more: Partial<NexusConversationRow>) => {
      const row = projectSessionRows([makeRow({ key: "notice", body, turnOrigin: "prompt", ...more })])[0]!;
      return row.kind === "message" ? row.renderKind : row.kind;
    };
    expect(kindOf({ clientMessageId: null })).toBe("nexus_harness_notice");
    expect(kindOf({ clientMessageId: "lens:nexus:operator:input" })).toBeUndefined();
  });

  it("preserves turnOrigin, isMeta, and wakeupSource through BridgeChatReader live pieces into chat projection", () => {
    const reader = new BridgeChatReader("a_auditor", "s_auditor");
    reader.ingest({
      event: "live.piece",
      bootId: "boot-1",
      liveSeq: 1,
      bridgeSeq: 1,
      agentId: "a_auditor",
      sessionId: "s_auditor",
      step: 1,
      stepId: "step-1",
      pieceKind: "user_input",
      clientMessageId: "claude_user:prompt-sched-1:42",
      occurredAt: 1765200000000,
      payload: {
        text: "Check the job queue and report back",
        clientMessageId: "claude_user:prompt-sched-1:42",
        turnOrigin: "by_itself",
        isMeta: true,
        wakeupSource: "scheduled",
      },
    });
    const convRows = reader.rows({ author: "auditor", me: "Supervisor" });
    expect(convRows).toHaveLength(1);
    expect(convRows[0]?.turnOrigin).toBe("by_itself");
    expect(convRows[0]?.isMeta).toBe(true);
    expect(convRows[0]?.wakeupSource).toBe("scheduled");

    const projected = projectSessionRows(convRows);
    expect(projected).toHaveLength(1);
    const row = projected[0]!;
    if (row.kind !== "message") throw new Error("expected message row");
    expect(row.role).toBe("system");
    expect(row.renderKind).toBe("nexus_system_notice");
  });

  it("preserves turnOrigin, isMeta, and wakeupSource through Bridge saved session.history into chat projection", () => {
    const parsed = parseBridgeSessionHistory({
      sessionId: "s_auditor",
      agentId: "a_auditor",
      recordingSource: "pact",
      livePosition: { bootId: "boot-1", liveSeq: 5 },
      contiguousFinishedStep: 1,
      hasMore: false,
      nextBefore: null,
      openTurn: null,
      turns: [
        {
          turnId: "turn_1",
          status: "final",
          firstStep: 1,
          lastStep: 1,
          startedAt: 1765200000000,
          finalizedAt: 1765200005000,
          messages: [
            {
              id: "msg_1",
              ordinal: 0,
              role: "user",
              author: null,
              clientMessageId: "claude_user:prompt-sched-1:42",
              createdAt: 1765200000000,
              finalizedAt: 1765200005000,
              blocks: [
                {
                  blockId: "msg_1:0",
                  type: "text",
                  stepNumber: 1,
                  stepId: "step-1",
                  helperId: null,
                  callId: null,
                  finished: true,
                  truncated: false,
                  text: "Check the job queue and report back",
                  turnOrigin: "by_itself",
                  isMeta: true,
                  wakeupSource: "scheduled",
                  createdAt: 1765200000000,
                },
              ],
            },
          ],
        },
      ],
    });
    expect(parsed).not.toBeNull();
    const convRows = bridgeHistoryTurnsToRows(parsed!.turns, {
      sessionId: "s_auditor",
      agentId: "a_auditor",
      author: "auditor",
      me: "Supervisor",
    });
    expect(convRows).toHaveLength(1);
    expect(convRows[0]?.turnOrigin).toBe("by_itself");
    expect(convRows[0]?.isMeta).toBe(true);
    expect(convRows[0]?.wakeupSource).toBe("scheduled");

    const projected = projectSessionRows(convRows);
    expect(projected).toHaveLength(1);
    const row = projected[0]!;
    if (row.kind !== "message") throw new Error("expected message row");
    expect(row.role).toBe("system");
    expect(row.renderKind).toBe("nexus_system_notice");
  });
});
