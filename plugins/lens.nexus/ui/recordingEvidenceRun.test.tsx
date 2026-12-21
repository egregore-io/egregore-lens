// @vitest-environment jsdom
// recording storage is retained; raw saved records have no chat projection.
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/react";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { buildNexusChatContract, type NexusConversationRow } from "./chatContract";
import {
  RecordingEvidenceRun,
  RecordingEvidenceTurn,
  type RecordingEvidence,
} from "./recordingEvidence";

afterEach(cleanup);

const binding = { gateway: "http://gateway", agentId: "a", sessionId: "s" };

function evidence(revision: number, kind: string): RecordingEvidence {
  return {
    binding, recordingId: "rec", nativeVersion: { fileIdentity: "file", branchId: "main", revision: 20 },
    kind, label: "agent hook observation; Core storage and outcome not inferred",
    entry: { revision, ordinal: 0, branch_id: "main",
      record: { schema: "nexus.recording.hook.v1", kind: "nexus.recording.hook.v1", record_id: `r${revision}`,
        payload: { version: 1, binding } } },
  };
}

function evidenceRow(revision: number, kind = "tool_call"): NexusConversationRow {
  return { key: `nexus-hook:v1:${revision}`, author: "evidence", authorKind: "evidence", sessionId: "s",
    mine: false, when: 0, body: `Saved evidence · ${kind}`, evidence: evidence(revision, kind) } as NexusConversationRow;
}

function messageRow(key: string, body: string, when: number): NexusConversationRow {
  return { key, messageId: key, author: "planner", authorKind: "claude", sessionId: "s", mine: false, when, body };
}

function contract(rows: NexusConversationRow[]) {
  return buildNexusChatContract({ chatPlane: createChatPlaneContract(), mode: "session", target: "planner",
    operatorName: "Supervisor", inFlight: false, onSubmit: async () => {}, rows });
}

const ROWS = [
  messageRow("m1", "Before the restart", 1),
  evidenceRow(1, "user_input"), evidenceRow(2, "thinking"), evidenceRow(3, "tool_call"),
  messageRow("m2", "Back again", 5),
  evidenceRow(4, "tool_call"),
];

describe("saved records stay out of the conversation", () => {
  it("omits raw records and count rows from both transcript collections", () => {
    const result = contract(ROWS).core.transcript;
    expect(result.rows.map(row => row.id)).toEqual(["m1", "m2"]);
    expect(result.messages.map(message => message.id)).toEqual(["m1", "m2"]);
  });

  it("does not change the source records or their order", () => {
    const before = JSON.stringify(ROWS);
    contract(ROWS);
    expect(JSON.stringify(ROWS)).toBe(before);
    expect(ROWS.filter(row => row.evidence).map(row => row.evidence!.entry.revision)).toEqual([1, 2, 3, 4]);
  });

  it("leaves ordinary messages unchanged, including text that mentions saved records", () => {
    const ordinary = [...ROWS.filter(row => !row.evidence), messageRow("quoted", "3 saved records · Saved evidence", 6)];
    const actual = contract([...ROWS, ordinary[2]!]).core.transcript;
    const expected = contract(ordinary).core.transcript;
    expect(actual.rows).toEqual(expected.rows);
    expect(actual.messages).toEqual(expected.messages);
  });

  it.each(["session", "thread", "dm"] as const)("does not leak evidence into %s projections", mode => {
    const options = { chatPlane: createChatPlaneContract(), mode, target: "planner", operatorName: "Supervisor",
      inFlight: false, onSubmit: async () => {} };
    const result = buildNexusChatContract({ ...options, rows: [evidenceRow(1)] }).core.transcript;
    const empty = buildNexusChatContract({ ...options, rows: [] }).core.transcript;
    expect(result.rows).toEqual(empty.rows);
    expect(result.messages).toEqual(empty.messages);
  });

  it("keeps legacy direct/run renderers empty even with missing metadata", () => {
    const source = evidenceRow(1);
    const view = render(<>
      <RecordingEvidenceTurn role="system" content={source.body} metadata={{ recordingEvidence: source.evidence }} />
      <RecordingEvidenceTurn role="system" content="Saved evidence without metadata" />
      <RecordingEvidenceRun role="system" content="3 saved records" metadata={{ evidenceRun: { key: "old-run", records: [
        { id: source.key, content: source.body, metadata: { recordingEvidence: source.evidence } },
      ] } }} />
    </>);
    expect(view.container.innerHTML).toBe("");
  });

  it("does not split ordinary tool groups around invisible source records", () => {
    const tool = (id: string): NexusConversationRow => ({ ...messageRow(id, "", 1),
      tool: { id, name: "read", args: "{}", result: "done", status: "completed" } });
    const result = contract([tool("one"), evidenceRow(1), tool("two")]).core.transcript;
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]).toMatchObject({ kind: "tool_call_group", calls: [{ toolCallId: "one" }, { toolCallId: "two" }] });
  });

  it("retains a real history gap from a hidden record before the next visible turn", () => {
    const result = contract([ROWS[0]!, { ...evidenceRow(1), gapBefore: true }, ROWS[4]!]).core.transcript;
    expect(result.rows.map(row => ("renderKind" in row && row.renderKind) || row.kind)).toEqual([
      "message", "nexus_history_gap", "message",
    ]);
  });

  it("hides classified source records with a missing evidence payload", () => {
    const record = { ...evidenceRow(1), evidence: undefined };
    const result = contract([record]).core.transcript;
    expect(result.rows).toEqual([]);
    expect(result.messages).toEqual([]);
  });
});
