// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { BridgeChatReader } from "./bridgeChatReader";
import { BridgeTurnTable } from "./bridgeTurnTable";
import type { PluginContext } from "./plugin-api";
import { NexusUi } from "./runtime";
import {
  helperIdOf,
  isHelperLiveFrame,
  isHelperStreamRow,
  operatorInput,
  type NexusStreamRow,
} from "./sessionStreamStore";

const authority = { agentId: "a_main", sessionId: "s_main" };
const gateway = "http://127.0.0.1:4100";
const helperLocator = "claude:subagents/agent-abc123.jsonl@gen-1";
const open: NexusUi[] = [];

afterEach(() => {
  open.splice(0).forEach((ui) => ui.dispose());
});

function hookRecord(
  revision: number,
  kind: string,
  data: Record<string, unknown>,
  entryExtra: Record<string, unknown> = {},
): NexusStreamRow {
  const id = `nexus-hook:v1:${revision}`;
  const binding = { gateway, ...authority };
  return {
    id,
    occurrenceId: id,
    messageId: null,
    role: "evidence",
    when: revision * 1000,
    text: "Saved",
    tool: null,
    evidence: {
      binding,
      recordingId: "rec_1",
      nativeVersion: { fileIdentity: "file_1", branchId: "main", revision: 20 },
      kind,
      label: "hook",
      entry: {
        revision,
        ordinal: 0,
        branch_id: "main",
        ...entryExtra,
        record: {
          schema: "nexus.recording.hook.v1",
          kind: "nexus.recording.hook.v1",
          record_id: `h${revision}`,
          payload: { version: 1, binding, event: { document: { kind, data } } },
        },
      },
    },
  } as unknown as NexusStreamRow;
}

describe("helperId exclusion across saved history, live stream, and operatorInput", () => {
  it("shares one structural helperId rule across hook.v1, evidence.v1, processing.v1, and live rows", () => {
    expect(helperIdOf({ helperId: helperLocator })).toBe(helperLocator);
    expect(helperIdOf({ helper_id: helperLocator })).toBe(helperLocator);
    expect(helperIdOf({ helperId: "   " })).toBeNull();
    expect(helperIdOf({})).toBeNull();

    const mainHook = hookRecord(1, "user_input", { text: "Operator question", clientMessageId: "c_main" });
    const helperHook = hookRecord(2, "user_input", {
      text: "Plain subagent task with no special frame text",
      clientMessageId: "c_sub",
      helperId: helperLocator,
    });
    const entryTaggedHelper = hookRecord(
      3,
      "user_input",
      { text: "Follow-up task", clientMessageId: "c_sub_2" },
      { helperId: helperLocator },
    );

    expect(isHelperStreamRow(mainHook)).toBe(false);
    expect(operatorInput(mainHook)).toEqual({ text: "Operator question", clientMessageId: "c_main" });

    expect(isHelperStreamRow(helperHook)).toBe(true);
    expect(operatorInput(helperHook)).toBeNull();

    expect(isHelperStreamRow(entryTaggedHelper)).toBe(true);
    expect(operatorInput(entryTaggedHelper)).toBeNull();

    const evidenceHelper = {
      id: "ev_1",
      role: "evidence",
      when: 100,
      text: "Saved",
      evidence: {
        binding: { gateway, ...authority },
        entry: {
          revision: 4,
          ordinal: 0,
          branch_id: "main",
          record: {
            schema: "nexus.recording.evidence.v1",
            payload: {
              type: "occurrence",
              envelope: {
                event: {
                  type: "agent.update",
                  sessionId: authority.sessionId,
                  kind: "user_input",
                  data: { text: "Subagent evidence prompt", helperId: helperLocator },
                },
              },
            },
          },
        },
      },
    } as unknown as NexusStreamRow;
    expect(isHelperStreamRow(evidenceHelper)).toBe(true);
    expect(operatorInput(evidenceHelper)).toBeNull();

    const processingHelper = {
      id: "proc_1",
      role: "evidence",
      when: 100,
      text: "Saved",
      evidence: {
        binding: { gateway, ...authority },
        entry: {
          revision: 5,
          ordinal: 0,
          branch_id: "main",
          record: {
            schema: "nexus.recording.processing.v1",
            payload: {
              handoff: {
                event: "agent.output",
                binding: { sessionId: authority.sessionId },
                prepared: {
                  resolution: {
                    action: "continue",
                    document: {
                      kind: "user_input",
                      data: { text: "Subagent processing prompt", helper_id: helperLocator },
                    },
                  },
                },
              },
            },
          },
        },
      },
    } as unknown as NexusStreamRow;
    expect(isHelperStreamRow(processingHelper)).toBe(true);
    expect(operatorInput(processingHelper)).toBeNull();
  });

  it("omits saved helper user_input, text, and tool_call rows from main chat history regardless of text", async () => {
    const answers: Record<string, unknown> = {
      status: { configured: true, connected: true, gatewayUrl: gateway, recordingMode: "gateway" },
      members: { members: [{ name: "planner", ...authority, agent: "claude", presence: "online" }] },
      threads: { threads: [] },
    };
    const ui = new NexusUi({
      backend: { invoke: vi.fn(async (verb: string) => answers[verb] ?? {}) },
      events: { on: () => () => {} },
      storage: { get: (_key: string, fallback: unknown) => fallback, set: async () => {} },
      fail: vi.fn(),
    } as unknown as PluginContext);
    open.push(ui);
    await ui.store.refresh();

    const saved = [
      hookRecord(1, "user_input", { clientMessageId: "c_1", text: "Main prompt" }),
      hookRecord(2, "text", { itemId: "m_1", text: "Main reply before subagent" }),
      hookRecord(3, "user_input", {
        clientMessageId: "claude_user_sub_1",
        text: "Initial subagent prompt",
        helperId: helperLocator,
      }),
      hookRecord(4, "tool_call", {
        id: "call_sub_1",
        name: "Bash",
        status: "completed",
        helperId: helperLocator,
      }),
      hookRecord(5, "user_input", {
        clientMessageId: "claude_user_sub_2",
        text: "Follow-up message sent to running subagent",
        helperId: helperLocator,
      }),
      hookRecord(6, "text", {
        itemId: "m_sub_1",
        text: "Subagent internal answer",
        helperId: helperLocator,
      }),
      hookRecord(7, "text", { itemId: "m_2", text: "Main final reply" }),
      hookRecord(8, "turn_end", { reason: "completed" }),
    ];

    const laneKey = ui.sessionLaneKey("planner", authority);
    ui.sessionStream.seed(laneKey, saved as never, false, 0, {
      canonicalRowIds: saved.map((row) => String(row.id)),
      canonicalContent: saved as never,
      liveRowIds: [],
      hasBefore: false,
      hasAfter: false,
      beforeCursor: null,
      headRootId: "file_1",
      headRevision: 8,
    });

    const rows = ui.sessionConversationRows("planner", "me", authority);
    const bodies = rows.map((row) => row.body);
    expect(bodies).toContain("Main prompt");
    expect(bodies).toContain("Main reply before subagent");
    expect(bodies).toContain("Main final reply");
    expect(bodies).not.toContain("Initial subagent prompt");
    expect(bodies).not.toContain("Follow-up message sent to running subagent");
    expect(bodies).not.toContain("Subagent internal answer");
    expect(rows.some((row) => row.tool?.id === "call_sub_1")).toBe(false);
  });

  it("excludes live helper frames from BridgeChatReader and BridgeTurnTable even when helperId is nested in payload", () => {
    const reader = new BridgeChatReader(authority.agentId, authority.sessionId);
    const table = new BridgeTurnTable({ agentId: authority.agentId, sessionId: authority.sessionId });

    const nestedHelperFrame = {
      event: "live.piece",
      bootId: "boot_1",
      liveSeq: 1,
      agentId: authority.agentId,
      sessionId: authority.sessionId,
      step: 10,
      occurredAt: 1000,
      data: {
        pieceKind: "user_input",
        turnId: "turn_sub_1",
        pieceSeq: 1,
        payload: {
          text: "Nested helper prompt",
          helperId: helperLocator,
        },
      },
    };
    expect(reader.ingest(nestedHelperFrame as never, "live")).toBe(false);
    expect(table.addLiveFrame(nestedHelperFrame as never, "live")).toBe(false);

    const mainFrame = {
      event: "live.piece",
      bootId: "boot_1",
      liveSeq: 2,
      agentId: authority.agentId,
      sessionId: authority.sessionId,
      step: 11,
      occurredAt: 2000,
      data: {
        pieceKind: "user_input",
        turnId: "turn_main_1",
        pieceSeq: 1,
        payload: { text: "Main live prompt" },
      },
    };
    expect(reader.ingest(mainFrame as never, "live")).toBe(true);
    expect(table.addLiveFrame(mainFrame as never, "live")).toBe(true);
    expect(isHelperLiveFrame(nestedHelperFrame, nestedHelperFrame.data, nestedHelperFrame.data.payload)).toBe(true);
    expect(isHelperLiveFrame(mainFrame, mainFrame.data, mainFrame.data.payload)).toBe(false);
  });
});
