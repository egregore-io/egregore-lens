// @vitest-environment jsdom
// Saved evidence is hidden from the conversation by default: one quiet line
// per run of consecutive evidence rows, opening the same rows in place.
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { buildNexusChatContract, type NexusConversationRow } from "./chatContract";
import {
  RecordingEvidenceRun,
  RecordingEvidenceTurn,
  setRecordingEvidenceRunOpen,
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
  return { key, messageId: key, author: "triage", authorKind: "claude", sessionId: "s", mine: false, when, body };
}

function contract(rows: NexusConversationRow[]) {
  return buildNexusChatContract({ chatPlane: createChatPlaneContract(), mode: "session", target: "triage",
    operatorName: "Owner", inFlight: false, onSubmit: async () => {}, rows });
}

const ROWS = [
  messageRow("m1", "Before the restart", 1),
  evidenceRow(1, "user_input"), evidenceRow(2, "thinking"), evidenceRow(3, "tool_call"),
  messageRow("m2", "Back again", 5),
  evidenceRow(4, "tool_call"),
];

describe("saved evidence in a conversation", () => {
  it("draws one line per run, in the rows' own order", () => {
    const drawn = contract(ROWS).core.transcript.rows;
    expect(drawn.map((row) => ("renderKind" in row && row.renderKind) || row.kind)).toEqual([
      "message", "nexus_recording_evidence_run", "message", "nexus_recording_evidence_run",
    ]);
    const runs = drawn.filter((row) => "renderKind" in row && row.renderKind === "nexus_recording_evidence_run");
    expect(runs.map((row) => (row as unknown as { metadata: { evidenceRun: { records: unknown[] } } }).metadata.evidenceRun.records.length))
      .toEqual([3, 1]);
  });

  it("keeps every evidence row in the transcript's messages, unchanged and in order", () => {
    const messages = contract(ROWS).core.transcript.messages;
    expect(messages.map((message) => message.id)).toEqual(ROWS.map((row) => row.key));
    expect(messages[1]).toMatchObject({ renderKind: "nexus_recording_evidence", metadata: { recordingEvidence: ROWS[1]!.evidence } });
  });

  it("leaves ordinary rows exactly as they were", () => {
    const ordinary = ROWS.filter((row) => !row.evidence);
    const withEvidence = contract(ROWS).core.transcript.rows.filter((row) => row.id === "m1" || row.id === "m2");
    expect(withEvidence).toEqual(contract(ordinary).core.transcript.rows);
  });

  it("is hidden by default, shows the count, and opens the same rows in place", () => {
    const run = contract(ROWS).core.transcript.rows[1] as { metadata: Record<string, unknown> };
    const view = render(<RecordingEvidenceRun role="system" content="" metadata={run.metadata} />);
    const toggle = screen.getByRole("button", { name: "3 saved records" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(view.container.querySelector(".nx-recording-evidence")).toBeNull();

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const opened = [...view.container.querySelectorAll(".nx-recording-evidence")].map((node) => node.outerHTML);
    const direct = ROWS.filter((row) => row.evidence).slice(0, 3).map((row) => {
      const alone = render(<RecordingEvidenceTurn role="system" content={row.body} metadata={{ recordingEvidence: row.evidence }} />);
      const html = alone.container.querySelector(".nx-recording-evidence")!.outerHTML;
      alone.unmount();
      return html;
    });
    expect(opened).toEqual(direct);
  });

  it("remembers an opened run for this conversation, and no other", () => {
    const first = contract(ROWS).core.transcript.rows[1] as unknown as { metadata: { evidenceRun: { key: string } } };
    const other = buildNexusChatContract({ chatPlane: createChatPlaneContract(), mode: "session", target: "beacon",
      operatorName: "Owner", inFlight: false, onSubmit: async () => {}, rows: ROWS }).core.transcript.rows[1] as unknown as typeof first;
    expect(other.metadata.evidenceRun.key).not.toBe(first.metadata.evidenceRun.key);
    setRecordingEvidenceRunOpen(first.metadata.evidenceRun.key, true);
    render(<RecordingEvidenceRun role="system" content="" metadata={first.metadata} />);
    render(<RecordingEvidenceRun role="system" content="" metadata={other.metadata} />);
    const [mine, theirs] = screen.getAllByRole("button", { name: "3 saved records" });
    expect(mine!.getAttribute("aria-expanded")).toBe("true");
    expect(theirs!.getAttribute("aria-expanded")).toBe("false");
    setRecordingEvidenceRunOpen(first.metadata.evidenceRun.key, false);
  });

  it("says 1 saved record for a run of one", () => {
    const run = contract(ROWS).core.transcript.rows[3] as { metadata: Record<string, unknown> };
    render(<RecordingEvidenceRun role="system" content="" metadata={run.metadata} />);
    expect(screen.getByRole("button", { name: "1 saved record" })).toBeTruthy();
  });
});
