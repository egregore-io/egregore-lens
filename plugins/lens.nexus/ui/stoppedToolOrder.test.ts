import { describe, expect, it } from "vitest";
import { orderConversationRows } from "./conversationOrder";
import type { NexusStreamRow } from "./sessionStreamStore";
import { NexusUi } from "./runtime";

const STOPPED_WHILE_RUNNING_TEXT =
  "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed. Correction to the text above: this call was stopped while running, not refused before it ran.";

function makeSavedHookRow(
  revision: number,
  kind: string,
  data: Record<string, unknown>,
  when: number,
): NexusStreamRow {
  const id = `nexus-hook:v1:rev-${revision}`;
  const hook = {
    protocol: "nexus.agent-hook/v1",
    binding: { agentId: "a_1", runtimeId: "s_1", sessionId: "s_1" },
    document: { kind, data },
  };
  return {
    id,
    occurrenceId: id,
    messageId: null,
    role: "evidence",
    when,
    text: `Saved evidence · ${kind}\n${JSON.stringify(hook)}`,
    tool: null,
    evidence: {
      binding: { gateway: "http://127.0.0.1:4100", agentId: "a_1", sessionId: "s_1" },
      recordingId: "rec_1",
      nativeVersion: { branchId: "main", fileIdentity: "file_1", revision },
      entry: {
        branch_id: "main",
        created_at_ms: when,
        created_at_ns: String(when * 1_000_000),
        ordinal: 0,
        record: { schema: "nexus.recording.hook.v1", payload: { event: hook } },
        revision,
      },
      kind,
      label: "agent hook observation",
    },
  } as unknown as NexusStreamRow;
}

function callHistoryFollowRows(events: NexusStreamRow[]) {
  const fakeUi = {
    memberForAgent: () => ({
      name: "worker",
      agentId: "a_1",
      sessionId: "s_1",
      agent: "claude",
      presence: "online",
      currentWork: null,
    }),
    sessionForAgent: () => "s_1",
  };
  return (NexusUi.prototype as unknown as {
    historyFollowRows: (
      target: string,
      me: string,
      authority: undefined,
      events: readonly NexusStreamRow[],
    ) => ReturnType<typeof orderConversationRows>;
  }).historyFollowRows.call(fakeUi, "worker", "operator", undefined, events);
}

describe("stopped tool ordering and presentation in saved history", () => {
  it("merges a delayed stopped tool result with a mismatched turnId onto its original step and strips boilerplate", () => {
    const events = [
      makeSavedHookRow(
        10,
        "tool_call",
        {
          id: "toolu_stopped_1",
          tool: "Bash",
          status: "in_progress",
          input: { command: "sleep 35" },
          stepNumber: 1000009782,
          stepId: "step_call_1",
          turnId: "turn_original",
        },
        1798525630761,
      ),
      makeSavedHookRow(
        11,
        "text",
        {
          itemId: "msg_later",
          text: "Later reply",
          stepNumber: 1000009786,
          stepId: "step_text_2",
          turnId: "turn_later",
        },
        1798525666677,
      ),
      makeSavedHookRow(
        12,
        "tool_call",
        {
          id: "toolu_stopped_1",
          status: "failed",
          content: STOPPED_WHILE_RUNNING_TEXT,
          stepNumber: 1000009782,
          stepId: "step_call_1",
          turnId: "turn_mismatched_after_stop",
        },
        1798525632627,
      ),
    ];

    const rows = orderConversationRows(callHistoryFollowRows(events));
    expect(rows).toHaveLength(2);
    expect(rows[0]?.tool).toMatchObject({
      id: "toolu_stopped_1",
      name: "Bash",
      status: "stopped",
      args: '{"command":"sleep 35"}',
      result: "",
    });
    expect(rows[0]?.order).toEqual({ kind: "step", step: 1000009782 });
    expect(rows[1]?.body).toBe("Later reply");
  });

  it("places an orphaned stopped tool result at its stepNumber instead of the bottom and hides prompt boilerplate", () => {
    const events = [
      makeSavedHookRow(
        50,
        "text",
        {
          itemId: "msg_newest",
          text: "Newest answer",
          stepNumber: 1000009836,
          stepId: "step_newest",
          turnId: "turn_newest",
        },
        1798528408000,
      ),
      makeSavedHookRow(
        51,
        "tool_call",
        {
          id: "toolu_orphan",
          status: "failed",
          content: STOPPED_WHILE_RUNNING_TEXT,
          stepNumber: 1000009782,
          stepId: "step_call_1",
          turnId: "turn_old",
        },
        1798525632627,
      ),
    ];

    const rows = orderConversationRows(callHistoryFollowRows(events));
    expect(rows).toHaveLength(2);
    expect(rows[0]?.tool).toMatchObject({
      id: "toolu_orphan",
      status: "stopped",
      result: "",
    });
    expect(rows[1]?.body).toBe("Newest answer");
  });

  it("reclassifies running tools as stopped on interrupted turn_end while leaving genuine errors untouched", () => {
    const events = [
      makeSavedHookRow(
        1,
        "tool_call",
        {
          id: "toolu_running",
          tool: "Bash",
          status: "in_progress",
          input: { command: "sleep 60" },
          stepNumber: 10,
          stepId: "st_10",
          turnId: "turn_int",
        },
        1000,
      ),
      makeSavedHookRow(
        2,
        "turn_end",
        {
          status: "interrupted",
          reason: "interrupted",
          turnId: "turn_int",
        },
        2000,
      ),
      makeSavedHookRow(
        3,
        "tool_call",
        {
          id: "toolu_err",
          tool: "Bash",
          status: "failed",
          content: "exit status 1",
          stepNumber: 11,
          stepId: "st_11",
          turnId: "turn_next",
        },
        3000,
      ),
    ];

    const rows = orderConversationRows(callHistoryFollowRows(events));
    expect(rows[0]?.tool).toMatchObject({
      id: "toolu_running",
      name: "Bash",
      status: "stopped",
    });
    expect(rows[1]?.tool).toMatchObject({
      id: "toolu_err",
      name: "Bash",
      status: "failed",
      result: "exit status 1",
    });
  });

  it("does not cross turn boundaries to mark untagged tools from earlier turns as stopped", () => {
    const events = [
      makeSavedHookRow(
        1,
        "tool_call",
        {
          id: "toolu_old_untagged",
          tool: "Bash",
          status: "in_progress",
          input: { command: "tail -f app.log" },
          content: "original output",
          stepNumber: 1,
          stepId: "st_1",
        },
        1000,
      ),
      makeSavedHookRow(2, "user_input", { text: "next prompt" }, 2000),
      makeSavedHookRow(
        3,
        "tool_call",
        {
          id: "toolu_cur_tagged",
          tool: "Bash",
          status: "in_progress",
          input: { command: "sleep 60" },
          stepNumber: 2,
          stepId: "st_2",
          turnId: "turn_2",
        },
        3000,
      ),
      makeSavedHookRow(
        4,
        "turn_end",
        {
          status: "interrupted",
          reason: "interrupted",
          turnId: "turn_2",
        },
        4000,
      ),
    ];

    const rows = callHistoryFollowRows(events);
    const oldTool = rows.find((r) => r.tool?.id === "toolu_old_untagged");
    const curTool = rows.find((r) => r.tool?.id === "toolu_cur_tagged");
    expect(oldTool?.tool?.status).toBe("in_progress");
    expect(oldTool?.tool?.result).toBe("original output");
    expect(curTool?.tool?.status).toBe("stopped");
  });

  it("does not cross a prior turn_end boundary to touch untagged tools when no user prompt separates turns", () => {
    const events = [
      makeSavedHookRow(
        0,
        "text",
        {
          itemId: "msg_prev_turn",
          text: "Preceding assistant text",
          stepNumber: 1,
          stepId: "st_0",
        },
        900,
      ),
      makeSavedHookRow(
        1,
        "tool_call",
        {
          id: "toolu_prev_ended",
          tool: "Bash",
          status: "in_progress",
          input: { command: "watch date" },
          content: "kept output",
          stepNumber: 2,
          stepId: "st_1",
        },
        1000,
      ),
      makeSavedHookRow(2, "turn_end", { status: "completed", turnId: "turn_1" }, 1500),
      makeSavedHookRow(
        3,
        "tool_call",
        {
          id: "toolu_next_turn",
          tool: "Bash",
          status: "in_progress",
          input: { command: "sleep 60" },
          stepNumber: 3,
          stepId: "st_2",
          turnId: "turn_2",
        },
        2000,
      ),
      makeSavedHookRow(4, "turn_end", { status: "interrupted", reason: "interrupted", turnId: "turn_2" }, 2500),
    ];

    const rows = callHistoryFollowRows(events);
    expect(rows.find((r) => r.tool?.id === "toolu_prev_ended")?.tool).toMatchObject({
      status: "in_progress",
      result: "kept output",
    });
    expect(rows.find((r) => r.tool?.id === "toolu_next_turn")?.tool?.status).toBe("stopped");
  });

  it("keeps legacy pre-step saved rows in band 0 pact order", () => {
    const events = [
      makeSavedHookRow(1, "user_input", { text: "hi" }, 1000),
      makeSavedHookRow(2, "text", { itemId: "m1", text: "hello" }, 2000),
    ];
    const rows = callHistoryFollowRows(events);
    expect(rows[0]?.order?.kind).toBe("pact");
    expect(rows[1]?.order?.kind).toBe("pact");
  });
});
