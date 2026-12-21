// Operator pressed Stop before the agent answered and his message came back
// later in the wrong place. Nexus now clears that prompt and reports it as a cancelled command
// whose structured reason is "interrupted" (Gateway queue entry `errorReason`). the call:
// "drop it and mark interrupted". Lens marks exactly those prompts, by client message ID, and
// nothing else: the same error code or message without the structured reason is not a mark.
import { afterEach, expect, it, vi } from "vitest";
import type { PluginContext } from "./plugin-api";
import { NexusUi } from "./runtime";
import { buildNexusChatContract } from "./chatContract";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import type { NexusQueueCommand } from "./sessionStreamStore";
import { SESSION_INTERRUPTED_PROMPT_LIMIT, SESSION_QUEUE_COMMAND_LIMIT } from "./sessionStreamStore";

const gateway = "http://127.0.0.1:4100";
const agentSession = { agentId: "a_s_coordinator", sessionId: "s_coordinator" };
const instances: NexusUi[] = [];
afterEach(() => {
  instances.splice(0).forEach((ui) => ui.dispose());
});

function setup() {
  const invoke = vi.fn(async (verb: string, args?: Record<string, unknown>): Promise<unknown> => {
    if (verb === "status") return { configured: true, connected: true, gatewayUrl: gateway, recordingMode: "gateway" };
    if (verb === "members") return { members: [{ name: "coordinator", ...agentSession, agent: "claude", presence: "online" }] };
    if (verb === "threads") return { threads: [] };
    if (verb === "queue_snapshot") return { sessionId: args?.sessionId, commands: [] };
    if (verb === "observe_tail") return { live: true, turnActive: false, events: [] };
    if (verb === "session_transcript") {
      return { events: [], head: null, cursors: { before: null, after: null }, has_before: false, has_after: false };
    }
    if (verb === "submission_recovery") return { sessionId: args?.sessionId, sourceGeneration: "g", entries: [], dismissed: [] };
    return {};
  });
  const ctx = { backend: { invoke }, events: { on: () => () => {} },
    storage: { get: (_key: string, fallback: unknown) => fallback, set: async () => {} }, fail: vi.fn() } as unknown as PluginContext;
  const ui = new NexusUi(ctx);
  instances.push(ui);
  const lane = ui.sessionLaneKey("coordinator", agentSession);
  ui.sessionStream.bindRuntimeSession(lane, agentSession.sessionId);
  return { ui, lane };
}

function command(id: string, overrides: Partial<NexusQueueCommand> = {}): NexusQueueCommand {
  return {
    commandId: `cmd-${id}`,
    clientMessageId: `lens:nexus:coordinator:${id}`,
    sessionId: agentSession.sessionId,
    text: `message ${id}`,
    state: "completed",
    mode: "queue",
    createdAt: 1,
    sequence: 1,
    revision: 1,
    correlationOwned: true,
    ...overrides,
  };
}

const interruptedFields = {
  state: "cancelled" as const,
  error: "prompt interrupted before reply",
  errorCode: -32004,
  errorReason: "interrupted",
};

function snapshot(ui: NexusUi, lane: string, sequence: number, commands: NexusQueueCommand[]) {
  ui.sessionStream.apply({
    session: lane, op: "queue_snapshot", queueSequence: sequence, queueRevision: sequence,
    correlationCurrent: true, runtimeSessionId: agentSession.sessionId, commands,
  });
}

function operatorRow(ui: NexusUi, lane: string, id: string, text: string, when: number) {
  ui.sessionStream.apply({
    session: lane, op: "upsert",
    row: { id: `live-${id}`, messageId: `lens:nexus:coordinator:${id}`, role: "operator", text, when, settled: true },
  });
}

const rows = (ui: NexusUi) => ui.sessionConversationRows("coordinator", "Principal", agentSession);

it.each([0, 10])("does not mark from an unproved outer snapshot clock %i even with a sequenced cancellation", (outerSequence) => {
  const { ui, lane } = setup();
  operatorRow(ui, lane, "a", "no terminal ownership", 10);
  ui.sessionStream.apply({
    session: lane, op: "queue_transition", correlationCurrent: true, queueSequence: 20, queueRevision: 20,
    command: command("unrelated", { sequence: 20, revision: 2 }),
  });
  snapshot(ui, lane, outerSequence, [command("a", { ...interruptedFields, sequence: 10, revision: 2 })]);
  expect(ui.sessionStream.getSnapshot(lane).queueCommands.get("cmd-a")?.correlationOwned).toBe(false);
  expect(rows(ui).find((row) => row.body === "no terminal ownership")?.interrupted).toBeUndefined();
});

it("does not use an older outer snapshot to enrich an already owned cancellation", () => {
  const { ui, lane } = setup();
  operatorRow(ui, lane, "a", "no current terminal proof", 10);
  const exact = command("a", { ...interruptedFields, sequence: 10, revision: 2 });
  const { errorReason: _omitted, ...reasonless } = exact;
  snapshot(ui, lane, 10, [reasonless]);
  ui.sessionStream.apply({
    session: lane, op: "queue_transition", correlationCurrent: true, queueSequence: 20, queueRevision: 20,
    command: command("unrelated", { sequence: 20, revision: 2 }),
  });
  snapshot(ui, lane, 10, [exact]);
  expect(ui.sessionStream.getSnapshot(lane).queueCommands.get("cmd-a")?.correlationOwned).toBe(true);
  expect(rows(ui).find((row) => row.body === "no current terminal proof")?.interrupted).toBeUndefined();
  snapshot(ui, lane, 20, [exact]);
  expect(rows(ui).find((row) => row.body === "no current terminal proof")?.interrupted).toBe(true);
});

it.each([
  { label: "an older", sequence: 9, revision: 1 },
  { label: "a same-clock contradictory", sequence: 10, revision: 2 },
])("does not mark a completed prompt from $label cancelled snapshot", ({ sequence, revision }) => {
  const { ui, lane } = setup();
  operatorRow(ui, lane, "a", "already completed", 10);
  snapshot(ui, lane, 10, [command("a", { sequence: 10, revision: 2 })]);
  snapshot(ui, lane, sequence, [command("a", { ...interruptedFields, sequence, revision })]);
  expect(ui.sessionStream.getSnapshot(lane).queueCommands.get("cmd-a")?.state).toBe("completed");
  expect(rows(ui).find((row) => row.body === "already completed")?.interrupted).toBeUndefined();
});

it("does not mark from a terminal snapshot without a sequenced command and snapshot", () => {
  const { ui, lane } = setup();
  operatorRow(ui, lane, "a", "no queue clock", 10);
  snapshot(ui, lane, 0, [command("a", { ...interruptedFields, sequence: 0, revision: 0 })]);
  expect(rows(ui).find((row) => row.body === "no queue clock")?.interrupted).toBeUndefined();
});

it("learns the reason when the exact reasoned transition follows a reasonless snapshot", () => {
  const { ui, lane } = setup();
  operatorRow(ui, lane, "a", "stopped early", 10);
  const exact = command("a", { ...interruptedFields, sequence: 10, revision: 2 });
  const { errorReason: _omitted, ...reasonless } = exact;
  snapshot(ui, lane, 10, [reasonless]);
  expect(rows(ui).find((row) => row.body === "stopped early")?.interrupted).toBeUndefined();
  ui.sessionStream.apply({
    session: lane, op: "queue_transition", correlationCurrent: true, queueSequence: 10, queueRevision: 10,
    command: exact,
  });
  expect(rows(ui).find((row) => row.body === "stopped early")?.interrupted).toBe(true);
});

it("learns the reason from a same-clock authoritative snapshot after a reasonless transition", () => {
  const { ui, lane } = setup();
  operatorRow(ui, lane, "a", "stopped early", 10);
  const exact = command("a", { ...interruptedFields, sequence: 10, revision: 2 });
  const { errorReason: _omitted, ...live } = exact;
  ui.sessionStream.apply({
    session: lane, op: "queue_transition", correlationCurrent: true, queueSequence: 10, queueRevision: 10,
    command: live,
  });
  expect(ui.sessionStream.getSnapshot(lane).queueCommands.has("cmd-a")).toBe(true);
  expect(rows(ui).find((row) => row.body === "stopped early")?.interrupted).toBeUndefined();
  snapshot(ui, lane, 10, [exact]);
  expect(rows(ui).find((row) => row.body === "stopped early")?.interrupted).toBe(true);
});

it("retains the transcript but revokes an earlier caller's mark when ownership is invalidated", () => {
  const { ui, lane } = setup();
  operatorRow(ui, lane, "a", "stopped early", 10);
  snapshot(ui, lane, 1, [command("a", interruptedFields)]);
  expect(rows(ui).find((row) => row.body === "stopped early")?.interrupted).toBe(true);
  ui.sessionStream.invalidateCallerCorrelations();
  const row = rows(ui).find((row) => row.body === "stopped early");
  expect(row).toBeDefined();
  expect(row?.interrupted).toBeUndefined();
});

it("does not inherit ownership for an explicitly unowned cancellation", () => {
  const { ui, lane } = setup();
  operatorRow(ui, lane, "a", "stopped early", 10);
  snapshot(ui, lane, 1, [command("a", { state: "queued" })]);
  ui.sessionStream.apply({
    session: lane, op: "queue_transition", correlationCurrent: true, queueSequence: 2, queueRevision: 2,
    command: command("a", { ...interruptedFields, sequence: 2, revision: 2, correlationOwned: false }),
  });
  expect(rows(ui).find((row) => row.body === "stopped early")?.interrupted).toBeUndefined();
});

it("marks only the operator prompt the Gateway reports as interrupted", () => {
  const { ui, lane } = setup();
  operatorRow(ui, lane, "a", "is it possible to bake that in?", 10);
  operatorRow(ui, lane, "b", "I mean without explicit declaration", 20);
  snapshot(ui, lane, 1, [command("a", interruptedFields), command("b")]);

  const shown = rows(ui).filter((row) => row.mine);
  expect(shown.map((row) => [row.body, row.interrupted === true])).toEqual([
    ["is it possible to bake that in?", true],
    ["I mean without explicit declaration", false],
  ]);

  // The chat contract carries it as message metadata for the bubble.
  const contract = buildNexusChatContract({
    chatPlane: createChatPlaneContract(), mode: "session", target: "coordinator", operatorName: "Principal",
    inFlight: false, onSubmit: async () => undefined, rows: rows(ui),
  });
  const messages = contract.core.transcript.rows.flatMap((row) =>
    row.kind === "message" && "content" in row ? [row] : []);
  const metadataFor = (content: string) =>
    (messages.find((row) => (row as { content?: string }).content === content) as { metadata?: Record<string, unknown> } | undefined)?.metadata;
  expect(metadataFor("is it possible to bake that in?")?.interrupted).toBe(true);
  expect(metadataFor("I mean without explicit declaration")?.interrupted).toBeUndefined();
});

it("does not mark on the error code or message alone, another session or an unowned command", () => {
  const { ui, lane } = setup();
  for (const id of ["c", "d", "e", "f"]) operatorRow(ui, lane, id, `message ${id}`, 10);
  snapshot(ui, lane, 1, [
    // Same code and message, no structured reason (e.g. an older Gateway or another failure).
    command("c", { state: "cancelled", error: "prompt interrupted before reply", errorCode: -32004 }),
    // The reason on a failed command is not a Stop interruption.
    command("d", { ...interruptedFields, state: "failed" }),
    // Another runtime session's command.
    command("e", { ...interruptedFields, sessionId: "s_other" }),
    // Not this viewer's own correlation.
    command("f", { ...interruptedFields, correlationOwned: false }),
  ]);
  expect(rows(ui).filter((row) => row.interrupted)).toEqual([]);
  expect([...ui.sessionStream.getSnapshot(lane).interruptedPrompts]).toEqual([]);
});

it("keeps the mark after the queue trims the cancelled command, and on a later queue transition", () => {
  const { ui, lane } = setup();
  operatorRow(ui, lane, "a", "stopped early", 10);
  const later = Array.from({ length: SESSION_QUEUE_COMMAND_LIMIT + 5 }, (_, i) =>
    command(`later-${i}`, { createdAt: 2 + i, sequence: 2 + i }));
  snapshot(ui, lane, 1, [command("a", interruptedFields), ...later]);
  const state = ui.sessionStream.getSnapshot(lane);
  expect(state.queueCommands.has("cmd-a")).toBe(false);
  expect(state.interruptedPrompts.has("lens:nexus:coordinator:a")).toBe(true);
  expect(rows(ui).find((row) => row.body === "stopped early")?.interrupted).toBe(true);

  // A live transition to the interrupted state marks too.
  operatorRow(ui, lane, "g", "stopped live", 30);
  ui.sessionStream.apply({
    session: lane, op: "queue_transition", correlationCurrent: true, queueSequence: 500, queueRevision: 500,
    command: command("g", { ...interruptedFields, sequence: 500, revision: 2 }),
  });
  expect(rows(ui).find((row) => row.body === "stopped live")?.interrupted).toBe(true);
  expect(SESSION_INTERRUPTED_PROMPT_LIMIT).toBeGreaterThanOrEqual(SESSION_QUEUE_COMMAND_LIMIT);
});

it("marks the saved user_input record of an interrupted prompt when no live row is held", () => {
  const { ui, lane } = setup();
  const document = { kind: "user_input", data: { clientMessageId: "lens:nexus:coordinator:h", text: "saved and stopped" } };
  const id = "nexus-hook:v1:s_coordinator:7";
  ui.sessionStream.apply({
    session: lane, op: "upsert",
    row: {
      id, occurrenceId: id, messageId: null, role: "evidence", when: 5, tool: null, text: "Saved evidence · user_input",
      evidence: {
        binding: { gateway, ...agentSession }, recordingId: "rec-coordinator",
        nativeVersion: { fileIdentity: "file-coordinator", branchId: "main", revision: 7 },
        kind: "user_input", label: "agent hook observation; Core storage and outcome not inferred",
        entry: { revision: 7, ordinal: 0, branch_id: "main", record: {
          schema: "nexus.recording.hook.v1", kind: "nexus.recording.hook.v1", record_id: "hook_7",
          payload: { version: 1, binding: { gateway, ...agentSession }, event: { document } } } },
      },
    },
  });
  snapshot(ui, lane, 1, [command("h", interruptedFields)]);
  const row = rows(ui).find((candidate) => candidate.body === "saved and stopped");
  expect(row?.mine).toBe(true);
  expect(row?.interrupted).toBe(true);
});

it("keeps the mark when a reasonless transition follows the reasoned snapshot (reverse order)", () => {
  const { ui, lane } = setup();
  operatorRow(ui, lane, "a", "stopped early", 10);
  const exact = command("a", { ...interruptedFields, sequence: 10, revision: 2 });
  snapshot(ui, lane, 10, [exact]);
  const { errorReason: _omitted, ...live } = exact;
  ui.sessionStream.apply({
    session: lane, op: "queue_transition", correlationCurrent: true, queueSequence: 10, queueRevision: 10,
    command: live,
  });
  expect(rows(ui).find((row) => row.body === "stopped early")?.interrupted).toBe(true);
});

it("does not mark from a snapshot whose caller correlation is not current", () => {
  const { ui, lane } = setup();
  operatorRow(ui, lane, "a", "stopped early", 10);
  ui.sessionStream.apply({
    session: lane, op: "queue_snapshot", queueSequence: 1, queueRevision: 1,
    correlationCurrent: false, runtimeSessionId: agentSession.sessionId, commands: [command("a", interruptedFields)],
  });
  expect(rows(ui).find((row) => row.body === "stopped early")?.interrupted).toBeUndefined();
});

it("a replacement viewer replaying the same saved input gets no mark until its own owned evidence", () => {
  const { ui, lane } = setup();
  const document = { kind: "user_input", data: { clientMessageId: "lens:nexus:coordinator:r", text: "replayed and stopped" } };
  const savedRow = {
    id: "nexus-hook:v1:s_coordinator:9", occurrenceId: "nexus-hook:v1:s_coordinator:9", messageId: null, role: "evidence", when: 5,
    tool: null, text: "Saved evidence · user_input",
    evidence: {
      binding: { gateway, ...agentSession }, recordingId: "rec-coordinator",
      nativeVersion: { fileIdentity: "file-coordinator", branchId: "main", revision: 9 },
      kind: "user_input", label: "agent hook observation; Core storage and outcome not inferred",
      entry: { revision: 9, ordinal: 0, branch_id: "main", record: {
        schema: "nexus.recording.hook.v1", kind: "nexus.recording.hook.v1", record_id: "hook_9",
        payload: { version: 1, binding: { gateway, ...agentSession }, event: { document } } } },
    },
  };
  ui.sessionStream.apply({ session: lane, op: "upsert", row: savedRow });
  snapshot(ui, lane, 1, [command("r", interruptedFields)]);
  expect(rows(ui).find((row) => row.body === "replayed and stopped")?.interrupted).toBe(true);

  // Viewer replaced: transcript rows are revoked and the same saved input is replayed.
  ui.sessionStream.invalidateCallerCorrelations();
  ui.sessionStream.clearTranscriptRows();
  ui.sessionStream.apply({ session: lane, op: "upsert", row: savedRow });
  expect(rows(ui).find((row) => row.body === "replayed and stopped")?.interrupted).toBeUndefined();

  // An unowned snapshot for the new viewer does not restore it; its own owned one does.
  snapshot(ui, lane, 2, [command("r", { ...interruptedFields, correlationOwned: false, sequence: 2 })]);
  expect(rows(ui).find((row) => row.body === "replayed and stopped")?.interrupted).toBeUndefined();
  snapshot(ui, lane, 3, [command("r", { ...interruptedFields, sequence: 3 })]);
  expect(rows(ui).find((row) => row.body === "replayed and stopped")?.interrupted).toBe(true);
});

it("ignores interruption evidence supplied by a caller on the mutation", () => {
  const { ui, lane } = setup();
  operatorRow(ui, lane, "a", "stopped early", 10);
  ui.sessionStream.apply({
    session: lane, op: "queue_snapshot", queueSequence: 1, queueRevision: 1, correlationCurrent: true,
    runtimeSessionId: agentSession.sessionId, commands: [command("a", { state: "queued" })],
    interruptionEvidence: [command("a", interruptedFields)],
  });
  expect(rows(ui).find((row) => row.body === "stopped early")?.interrupted).toBeUndefined();
});

it("does not mark when the accepted cancellation carries a different reason", () => {
  const { ui, lane } = setup();
  operatorRow(ui, lane, "a", "cancelled otherwise", 10);
  const other = command("a", { ...interruptedFields, errorReason: "operator_cancelled", sequence: 10, revision: 2 });
  snapshot(ui, lane, 10, [other]);
  // A same-clock record claiming "interrupted" cannot relabel the accepted cancellation.
  snapshot(ui, lane, 10, [{ ...other, errorReason: "interrupted" }]);
  expect(rows(ui).find((row) => row.body === "cancelled otherwise")?.interrupted).toBeUndefined();
});
