// @vitest-environment jsdom
import { expect, it } from "vitest";
import { render } from "@testing-library/react";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { buildNexusChatContract } from "./chatContract";
import { RecordingEvidenceTurn, type RecordingEvidence } from "./recordingEvidence";

it.each([false, true])("keeps plain hook evidence lossless and neutral (chunked=%s)", (chunked) => {
  const binding = { gateway: "http://gateway", agentId: "a", sessionId: "s" };
  const event = { protocol: "nexus.agent-hook/v1", invocationId: "hook-one",
    binding: { agentId: "a", runtimeId: "r", sessionId: "s" },
    document: { kind: "tool_call", data: { id: "tool-one", status: "failed", output: "", optional: null,
      image: { mimeType: "image/png", data: "AA==" } } } };
  const evidence: RecordingEvidence = { binding, recordingId: "hook-recording",
    nativeVersion: { fileIdentity: "hook-file", branchId: "main", revision: 7 },
    kind: "tool_call", label: "agent hook observation; Core storage and outcome not inferred",
    entry: { revision: 7, ordinal: chunked ? 2 : 0, branch_id: "main",
      record: { schema: "nexus.recording.hook.v1", kind: "nexus.recording.hook.v1", record_id: "hook-one",
        payload: { version: 1, binding, generation: "callback-one", ...(chunked
          ? { encoding: "json-text", byteLength: 1024, sha256: "a".repeat(64), chunkIds: ["part-0", "part-1"] }
          : { event }) } }, ...(chunked ? { hook: event } : {}) } };
  const before = JSON.stringify(evidence);
  const contract = buildNexusChatContract({ chatPlane: createChatPlaneContract(), mode: "session", target: "one",
    operatorName: "me", inFlight: false, onSubmit: async () => {}, rows: [{ key: "nexus-hook:v1:one",
      author: "evidence", authorKind: "evidence", sessionId: "s", mine: false, when: 0, body: "Saved evidence", evidence }] });
  expect(contract.core.transcript.messages).toEqual([]);
  expect(contract.core.transcript.rows).toEqual([]);
  const view = render(<RecordingEvidenceTurn content="Saved evidence" role="system" metadata={{ recordingEvidence: evidence }} />);
  try {
    expect(view.container.innerHTML).toBe("");
    expect(event.document.data.output).toBe("");
    expect(event.document.data.optional).toBeNull();
    expect(JSON.stringify(evidence)).toBe(before);
  } finally { view.unmount(); }
});
