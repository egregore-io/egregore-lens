// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PluginContext } from "./plugin-api";
import { NexusUi } from "./runtime";

const authority = { agentId: "a_1", sessionId: "s_1" };
const gateway = "http://127.0.0.1:4100";
const open: NexusUi[] = [];
afterEach(() => open.splice(0).forEach((ui) => ui.dispose()));

function hookRecord(revision: number, kind: string, data: object, when = revision * 10) {
  const id = `nexus-hook:v1:${revision}`;
  const binding = { gateway, ...authority };
  return {
    id,
    occurrenceId: id,
    messageId: null,
    role: "evidence",
    when,
    text: "Saved",
    tool: null,
    evidence: {
      binding,
      recordingId: "rec",
      nativeVersion: { fileIdentity: "file", branchId: "main", revision: 9 },
      kind,
      label: "hook",
      entry: {
        revision,
        ordinal: 0,
        branch_id: "main",
        record: {
          schema: "nexus.recording.hook.v1",
          kind: "nexus.recording.hook.v1",
          record_id: `h${revision}`,
          payload: { version: 1, binding, event: { document: { kind, data } } },
        },
      },
    },
  };
}

async function createUi(saved: object[], live: object[]) {
  const answers: Record<string, unknown> = {
    status: { configured: true, connected: true, gatewayUrl: gateway, recordingMode: "gateway" },
    members: { members: [{ name: "worker", ...authority, agent: "claude", presence: "online" }] },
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
  ui.sessionStream.seed(
    ui.sessionLaneKey("worker", authority),
    [...saved, ...live] as never,
    false,
    0,
    {
      canonicalRowIds: saved.map((row) => (row as { id: string }).id),
      canonicalContent: saved as never,
      liveRowIds: live.map((row) => (row as { id: string }).id),
      hasBefore: false,
      hasAfter: false,
      beforeCursor: null,
      headRootId: "file",
      headRevision: saved.length,
    },
  );
  return ui.sessionConversationRows("worker", "Operator", authority);
}

describe("user_input sender attribution", () => {
  it("preserves non-human sender metadata while keeping human/absent kinds mine", async () => {
    const saved = [
      hookRecord(1, "user_input", { text: "hello", kind: "local.human" }),
      hookRecord(2, "user_input", { text: "check status" }),
      hookRecord(3, "user_input", { text: "ping", kind: "agent", name: "notifier" }),
      hookRecord(4, "user_input", { text: "idle alert", kind: "system", source: "watchdog" }),
      hookRecord(5, "user_input", { text: "done", kind: "notification" }),
    ];
    const rows = await createUi(saved, []);
    expect(rows.map((r) => ({ author: r.author, authorKind: r.authorKind, mine: r.mine }))).toEqual([
      { author: "Operator", authorKind: "human", mine: true },
      { author: "Operator", authorKind: "human", mine: true },
      { author: "notifier", authorKind: "agent", mine: false },
      { author: "watchdog", authorKind: "system", mine: false },
      { author: "notification", authorKind: "notification", mine: false },
    ]);
  });
});

describe("unique producer anchor occurrence mismatch fallback", () => {
  it("collapses matching saved and live text sharing itemId despite differing occurrenceIds", async () => {
    const saved = [
      hookRecord(1, "text", { itemId: "msg_same", occurrenceId: "occ_boot_1", text: "Done." }, 10),
    ];
    const live = [
      {
        id: "live-1",
        messageId: "msg_same",
        occurrenceId: "occ_boot_2",
        role: "agent",
        when: 12,
        text: "Done.",
        sourceSeq: 12,
        settled: true,
      },
    ];
    const rows = await createUi(saved, live);
    expect(rows.filter((r) => r.body === "Done.")).toHaveLength(1);
  });

  it("keeps differing text with the same itemId and differing occurrenceIds separate", async () => {
    const saved = [
      hookRecord(1, "text", { itemId: "msg_reused", occurrenceId: "occ_turn_1", text: "First." }, 10),
    ];
    const live = [
      {
        id: "live-1",
        messageId: "msg_reused",
        occurrenceId: "occ_turn_2",
        role: "agent",
        when: 20,
        text: "Second.",
        sourceSeq: 20,
        settled: true,
      },
    ];
    const rows = await createUi(saved, live);
    expect(rows.map((r) => r.body)).toEqual(["First.", "Second."]);
  });

  it("collapses matching saved and live tool calls sharing tool.id despite differing occurrenceIds", async () => {
    const saved = [
      hookRecord(
        1,
        "tool_call",
        {
          id: "tool_same",
          occurrenceId: "occ_boot_1",
          tool: "read",
          status: "done",
          input: { path: "a.ts" },
          content: "contents",
        },
        10,
      ),
    ];
    const live = [
      {
        id: "live-tool-1",
        occurrenceId: "occ_boot_2",
        role: "tool",
        when: 12,
        text: "",
        sourceSeq: 12,
        tool: {
          id: "tool_same",
          name: "read",
          status: "done",
          args: JSON.stringify({ path: "a.ts" }),
          result: "contents",
        },
      },
    ];
    const rows = await createUi(saved, live);
    expect(rows.filter((r) => r.tool?.id === "tool_same")).toHaveLength(1);
  });

  it("keeps tool calls with the same tool.id and differing occurrenceIds separate when results differ", async () => {
    const saved = [
      hookRecord(
        1,
        "tool_call",
        {
          id: "tool_repeat",
          occurrenceId: "occ_turn_1",
          tool: "exec",
          status: "done",
          input: { cmd: "date" },
          content: "10:00",
        },
        10,
      ),
    ];
    const live = [
      {
        id: "live-tool-2",
        occurrenceId: "occ_turn_2",
        role: "tool",
        when: 20,
        text: "",
        sourceSeq: 20,
        tool: {
          id: "tool_repeat",
          name: "exec",
          status: "done",
          args: JSON.stringify({ cmd: "date" }),
          result: "10:05",
        },
      },
    ];
    const rows = await createUi(saved, live);
    expect(rows.filter((r) => r.tool?.id === "tool_repeat")).toHaveLength(2);
  });

  it("keeps identical tool calls with differing occurrenceIds separate across distinct turnIds", async () => {
    const saved = [
      hookRecord(
        1,
        "tool_call",
        {
          id: "tool_turn_reuse",
          turnId: "turn_a",
          occurrenceId: "occ_turn_a",
          tool: "read",
          status: "done",
          input: { path: "a.ts" },
          content: "contents",
        },
        10,
      ),
    ];
    const live = [
      {
        id: "live-tool-turn-b",
        turnId: "turn_b",
        occurrenceId: "occ_turn_b",
        role: "tool",
        when: 20,
        text: "",
        sourceSeq: 20,
        tool: {
          id: "tool_turn_reuse",
          name: "read",
          status: "done",
          args: JSON.stringify({ path: "a.ts" }),
          result: "contents",
        },
      },
    ];
    const rows = await createUi(saved, live);
    expect(rows.filter((r) => r.tool?.id === "tool_turn_reuse")).toHaveLength(2);
  });

  it("collapses identical tool calls with differing occurrenceIds within the same turnId", async () => {
    const saved = [
      hookRecord(
        1,
        "tool_call",
        {
          id: "tool_same_turn",
          turnId: "turn_a",
          occurrenceId: "occ_boot_1",
          tool: "read",
          status: "done",
          input: { path: "a.ts" },
          content: "contents",
        },
        10,
      ),
    ];
    const live = [
      {
        id: "live-tool-same-turn",
        turnId: "turn_a",
        occurrenceId: "occ_boot_2",
        role: "tool",
        when: 12,
        text: "",
        sourceSeq: 12,
        tool: {
          id: "tool_same_turn",
          name: "read",
          status: "done",
          args: JSON.stringify({ path: "a.ts" }),
          result: "contents",
        },
      },
    ];
    const rows = await createUi(saved, live);
    expect(rows.filter((r) => r.tool?.id === "tool_same_turn")).toHaveLength(1);
  });

  it("keeps distinct saved tool_call turns separate and applies later completions to the matching turn", async () => {
    const saved = [
      hookRecord(
        1,
        "tool_call",
        {
          id: "tool_saved_reuse",
          turnId: "turn_a",
          tool: "read",
          status: "running",
          input: { path: "a.ts" },
        },
        10,
      ),
      hookRecord(
        2,
        "tool_call",
        {
          id: "tool_saved_reuse",
          turnId: "turn_b",
          tool: "read",
          status: "done",
          input: { path: "b.ts" },
          content: "result-b",
        },
        20,
      ),
      hookRecord(
        3,
        "tool_call",
        {
          id: "tool_saved_reuse",
          turnId: "turn_a",
          tool: "read",
          status: "done",
          input: { path: "a.ts" },
          content: "result-a",
        },
        30,
      ),
    ];
    const rows = await createUi(saved, []);
    const toolRows = rows.filter((r) => r.tool?.id === "tool_saved_reuse");
    expect(toolRows).toHaveLength(2);
    expect(toolRows.map((r) => ({
      turnId: r.nativeTurnId,
      status: r.tool?.status,
      result: r.tool?.result,
    }))).toEqual([
      { turnId: "turn_a", status: "done", result: "result-a" },
      { turnId: "turn_b", status: "done", result: "result-b" },
    ]);
  });
});
