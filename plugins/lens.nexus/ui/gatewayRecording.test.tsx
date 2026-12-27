// @vitest-environment jsdom
import { fleetLanesFrom } from "./nexusLanes.testShim";
import { afterEach, expect, it, vi } from "vitest";
import { render, waitFor } from "@testing-library/react";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import type { PluginContext } from "./plugin-api";
import { NexusUi } from "./runtime";
import { buildNexusChatContract } from "./chatContract";
import { SESSION_STREAM_ROW_LIMIT } from "./sessionStreamStore";

afterEach(() => vi.useRealTimers());

const binding = { gateway: "http://gateway", agentId: "a_one", sessionId: "s_one" };
const evidence = { binding, recordingId: "recording", nativeVersion: { fileIdentity: "file", branchId: "main", revision: 1 },
  kind: "tool_call", label: "source observation; outcome not inferred",
  entry: { revision: 1, ordinal: 0, branch_id: "main", record: { record_id: "event", payload: {
    source: { value: { daemonBootId: "boot" } }, envelope: { cursor: "opaque", event: { kind: "tool_call", data: { output: "", value: null } } },
  } } } };
const row = { id: "nexus-evidence:v1:one", occurrenceId: "nexus-evidence:v1:one", role: "evidence", when: 0,
  text: "Saved evidence · tool_call · source observation; outcome not inferred", messageId: null, tool: null, evidence };

function setup(mode: string | null = "gateway", rejectPact = false) {
  let gateway = binding.gateway;
  let counter = 0;
  const invoke = vi.fn(async (verb: string, _args?: unknown): Promise<unknown> => {
    if (verb === "status") return { configured: true, connected: true, gatewayUrl: gateway, ...(mode === null ? {} : { recordingMode: mode }) };
    if (verb === "members") return { members: [{ name: "one", agentId: binding.agentId, sessionId: binding.sessionId, presence: "online", agent: "claude" }] };
    if (verb === "threads") return { threads: [] };
    if (verb === "runtimes") return { runtimes: [] };
    if (verb === "observe_tail") return { events: [{ id: "live", occurrenceId: "live-aggregate", messageId: "native", role: "agent", when: 1, text: "live" }], live: true, activityLive: true, turnActive: true };
    if (verb === "session_transcript") return { events: [{ ...row, id: `e${++counter}`, occurrenceId: `e${counter}` }],
      head: { root_id: "file", revision: counter }, cursors: { before: { row_id: `b${counter}` }, after: { row_id: `a${counter}` } },
      has_before: true, has_after: false, recording_warning: counter > 1 ? "Gateway recording gap: source_gap" : null };
    return {};
  });
  const listeners = new Map<string, (payload: unknown) => void>();
  const on = vi.fn((stream: string, listener: (payload: unknown) => void) => {
    if (rejectPact && stream === "pact") throw new Error("events:pact capability is not declared");
    listeners.set(stream, listener);
    return () => { listeners.delete(stream); };
  });
  const ctx = { backend: { invoke }, events: { on }, lanes: fleetLanesFrom({ on }), storage: { get: (_key: string, fallback: unknown) => fallback, set: async () => {} }, fail: vi.fn() } as unknown as PluginContext;
  return {
    ui: new NexusUi(ctx),
    invoke,
    on,
    emit: (stream: string, payload: unknown) => listeners.get(stream)?.(payload),
    setGateway: (value: string) => { gateway = value; },
    setMode: (value: string | null) => { mode = value; },
  };
}

it("mounts with no local PACT event capability and keeps live subscriptions", () => {
  const { ui, on } = setup("gateway", true);
  // B1: fleet arrives through ctx.lanes (the shim feeds the agents lane from "fleet").
  expect(on.mock.calls.map(([stream]) => stream)).toEqual(["hook-requests", "session-stream", "fleet"]);
  ui.dispose();
});

it("keeps evidence out of user/tool-success rows and preserves exact source data", async () => {
  const contract = buildNexusChatContract({ chatPlane: createChatPlaneContract(), mode: "session", target: "one", operatorName: "me",
    inFlight: false, onSubmit: async () => {}, rows: [{ key: "evidence", author: "evidence", authorKind: "evidence", sessionId: "s_one",
      mine: false, when: 0, body: row.text, evidence }] });
  expect(contract.core.transcript.messages).toEqual([]);
  expect(contract.core.transcript.rows).toEqual([]);
  const rendererPath = "./recordingEvidence";
  const { RecordingEvidenceTurn } = await import(/* @vite-ignore */ rendererPath);
  const view = render(<RecordingEvidenceTurn content={row.text} role="system" metadata={{ recordingEvidence: evidence }} />);
  expect(view.container.innerHTML).toBe("");
  expect(evidence.entry.record.payload.envelope.event.data).toEqual({ output: "", value: null });
  view.unmount();
});

function processingEvidence(chunked: boolean) {
  const lane = { agentId: binding.agentId, runtimeId: "r_one", sessionId: binding.sessionId };
  const document = { kind: "tool_call", data: { id: "tool", tool: "read", status: "failed", input: {}, output: "", optional: null,
    image: { mimeType: "image/png", data: "AA==" }, plan: [] } };
  const prepared = { protocol: "nexus.processing/v1", invocationId: "work", generation: "program", event: "agent.output", binding: lane,
    originalDocument: document, resolution: { action: "continue", document: { ...document, data: { ...document.data, output: "processed:🦀" } } },
    handlerApplied: true, preparedDigest: "a".repeat(64) };
  const handoff = { protocol: "nexus.processing.handoff/v1", handoffId: "handoff", invocationId: "work", generation: "program",
    event: "agent.output", binding: lane, preparedDigest: prepared.preparedDigest, prepared,
    core: { kind: "stored", receipt: { workId: "work", checkpoint: null } }, destination: { identity: "pact", generation: "destination" } };
  const payload = chunked
    ? { version: 1, binding, encoding: "json-text", byteLength: 1024, sha256: "b".repeat(64), chunkIds: ["chunk_0", "chunk_1"] }
    : { version: 1, binding, handoff };
  return { ...evidence, label: "processing observation; outcome not inferred", entry: {
    revision: 1, ordinal: 3, branch_id: "main", record: { schema: "nexus.recording.processing.v1", kind: "nexus.recording.processing.v1",
      record_id: "processing", payload }, ...(chunked ? { processing: handoff } : {}) } };
}

it.each([false, true])("retains processing records without projecting them into chat (chunked=%s)", async (chunked) => {
  const direct = processingEvidence(chunked);
  const before = JSON.stringify(direct);
  const contract = buildNexusChatContract({ chatPlane: createChatPlaneContract(), mode: "session", target: "one", operatorName: "me",
    inFlight: false, onSubmit: async () => {}, rows: [{ key: "nexus-processing:v1:one", author: "evidence", authorKind: "evidence",
      sessionId: "s_one", mine: false, when: 0, body: "Saved evidence", evidence: direct }] });
  expect(contract.core.transcript.messages).toEqual([]);
  expect(contract.core.transcript.rows).toEqual([]);
  const rendererPath = "./recordingEvidence";
  const { RecordingEvidenceTurn } = await import(/* @vite-ignore */ rendererPath);
  const view = render(<RecordingEvidenceTurn content="Saved evidence" role="system" metadata={{ recordingEvidence: direct }} />);
  try {
    expect(view.container.innerHTML).toBe("");
    if (chunked) {
      expect(direct.entry.processing).toBeTruthy();
      expect(direct.entry.record.payload.chunkIds).toEqual(["chunk_0", "chunk_1"]);
      expect(direct.entry.record.payload).not.toHaveProperty("handoff");
    }
    expect(JSON.stringify(direct)).toBe(before);
  } finally { view.unmount(); }
});

it("keeps processing records immutable and does not apply their Core disposition to live state", async () => {
  const { ui, invoke } = setup();
  const direct = processingEvidence(true);
  const original = invoke.getMockImplementation()!;
  let reads = 0;
  invoke.mockImplementation((verb, args) => verb === "session_transcript" ? Promise.resolve({ events: [{ ...row,
    id: "nexus-processing:v1:one", occurrenceId: "nexus-processing:v1:one", evidence: reads++ === 0 ? direct : {
      ...direct, entry: { ...direct.entry, processing: { ...direct.entry.processing, handoffId: "conflicting" } } },
  }], head: { root_id: "file", revision: 1 }, cursors: { before: { row_id: "before" }, after: { row_id: "after" } },
    has_before: true, has_after: false }) : original(verb, args));
  try {
    await ui.store.refresh();
    await ui.refreshSessionDelta("one");
    expect(ui.turnActive("one")).toBe(true);
    expect(ui.sessionConversationRows("one").find(row => row.evidence)?.evidence).toEqual(direct);
    await expect(ui.refreshSessionDelta("one")).rejects.toThrow(/evidence identity conflict/);
    expect(ui.sessionConversationRows("one").find(row => row.evidence)?.evidence).toEqual(direct);
    expect(ui.turnActive("one")).toBe(true);
  } finally { ui.dispose(); }
});

it("fetches durable changes and recording health for retained exact lanes on transcript_updated push; stops on release", async () => {
  vi.useFakeTimers();
  const { ui, invoke, emit } = setup();
  await ui.store.refresh();
  const authority = { agentId: binding.agentId, sessionId: binding.sessionId };
  const release = ui.retainSessionObserver("one", "s_one", authority);
  await ui.refreshSessionDelta("one", authority);
  expect(invoke).toHaveBeenCalledWith("session_transcript", expect.objectContaining({ name: "one", ...authority, expectedGatewayUrl: binding.gateway }), { read: true });
  const before = invoke.mock.calls.filter(([verb]) => verb === "session_transcript").length;
  // No periodic polling timer fires while idle.
  await vi.advanceTimersByTimeAsync(8000);
  expect(invoke.mock.calls.filter(([verb]) => verb === "session_transcript")).toHaveLength(before);
  // Pushed session.transcript.updated triggers immediate delta hydration.
  emit("session-stream", { session: "one", gateway: binding.gateway, agentId: binding.agentId, runtimeSessionId: binding.sessionId, op: "transcript_updated", latestSeq: 2 });
  await vi.advanceTimersByTimeAsync(32);
  expect(invoke.mock.calls.filter(([verb]) => verb === "session_transcript").length).toBeGreaterThan(before);
  expect(ui.sessionRecordingWarning(ui.sessionLaneKey("one", authority))).toContain("source_gap");
  const rows = ui.sessionConversationRows("one", "me", authority);
  expect(rows.filter(row => row.evidence).length).toBe(2);
  expect(rows.find(row => row.evidence)).toMatchObject({ mine: false, messageId: null, evidence });
  expect(rows.find(row => !row.evidence)).toMatchObject({ projection: "live-aggregate" });
  expect(ui.turnActive("one", authority)).toBe(true);
  release();
  await Promise.resolve();
  const count = invoke.mock.calls.filter(([verb]) => verb === "session_transcript").length;
  emit("session-stream", { session: "one", gateway: binding.gateway, agentId: binding.agentId, runtimeSessionId: binding.sessionId, op: "transcript_updated", latestSeq: 3 });
  await vi.advanceTimersByTimeAsync(8000);
  expect(invoke.mock.calls.filter(([verb]) => verb === "session_transcript")).toHaveLength(count);
  ui.dispose();
});

it.each(["local", null])("rejects unsupported recording mode %s without history reads while preserving live state", async (mode) => {
  vi.useFakeTimers();
  const { ui, invoke } = setup(mode);
  await ui.store.refresh();
  const authority = { agentId: binding.agentId, sessionId: binding.sessionId };
  const key = ui.sessionLaneKey("one", authority);
  const failures: Array<string | null> = [];
  const unsubscribe = ui.subscribeSessionHistory(key, error => failures.push(error));
  const release = ui.retainSessionObserver("one", "s_one", authority);
  await expect(ui.refreshSessionDelta("one", authority)).rejects.toThrow(/Gateway recording unavailable/);
  expect(failures.at(-1)).toMatch(/Gateway recording unavailable/);
  expect(ui.sessionConversationRows("one", "me", authority).some(row => row.body === "live")).toBe(true);
  expect(ui.turnActive("one", authority)).toBe(true);
  await vi.advanceTimersByTimeAsync(8000);
  expect(invoke.mock.calls.some(([verb]) => verb === "session_transcript")).toBe(false);
  unsubscribe(); release(); ui.dispose();
});

it("rejects unresolved history identity rather than sending a name-only request", async () => {
  const { ui, invoke } = setup();
  await ui.store.refresh();
  await expect(ui.refreshSessionDelta("unknown")).rejects.toThrow(/exact Gateway, agentId and sessionId/);
  expect(invoke.mock.calls.some(([verb]) => verb === "session_transcript")).toBe(false);
  ui.dispose();
});

it.each(["local", null])("retains verified history when recording capability becomes %s and rejects older reads", async (mode) => {
  const { ui, invoke, setMode } = setup();
  await ui.store.refresh();
  const authority = { agentId: binding.agentId, sessionId: binding.sessionId };
  const key = ui.sessionLaneKey("one", authority);
  await ui.refreshSessionDelta("one", authority);
  const retained = [...ui.sessionStream.getSnapshot(key).rows.values()];
  const original = invoke.getMockImplementation()!;
  invoke.mockImplementation((verb, args) => verb === "observe_tail"
    ? Promise.resolve({ events: [{ id: "live-new", occurrenceId: "live-new", role: "agent", when: 2, text: "new live fact" }], live: true, activityLive: true, turnActive: false })
    : original(verb, args));
  setMode(mode);
  await ui.store.refresh();
  invoke.mockClear();
  await expect(ui.refreshSessionDelta("one", authority)).rejects.toThrow(/Gateway recording unavailable/);
  await expect(ui.loadEarlierSessionPage("one", authority)).rejects.toThrow(/Gateway recording unavailable/);
  expect(invoke.mock.calls.some(([verb]) => verb === "session_transcript")).toBe(false);
  expect([...ui.sessionStream.getSnapshot(key).rows.values()]).toEqual(expect.arrayContaining(retained));
  expect(ui.sessionConversationRows("one", "me", authority).some(row => row.body === "new live fact")).toBe(true);
  expect(ui.sessionStream.getSnapshot(key).loadingBefore).toBe(false);
  expect(ui.turnActive("one", authority)).toBe(false);
  ui.dispose();
});

it.each([
  ["cold", "local"], ["cold", null], ["warm", "local"], ["warm", null],
] as const)("keeps live text/tool provenance explicit on %s unsupported capability %s", async (phase, mode) => {
  const { ui, invoke, setMode } = setup(phase === "warm" ? "gateway" : mode);
  const authority = { agentId: binding.agentId, sessionId: binding.sessionId };
  try {
    await ui.store.refresh();
    if (phase === "warm") await ui.refreshSessionDelta("one", authority);
    const saved = ui.sessionConversationRows("one", "me", authority).filter(row => row.evidence);
    const original = invoke.getMockImplementation()!;
    invoke.mockImplementation((verb, args) => verb === "observe_tail"
      ? Promise.resolve({ events: [
        { id: "new-text", role: "agent", when: 2, text: "observed reply" },
        { id: "new-tool", role: "agent", when: 3, text: "", tool: { id: "tool", name: "bash", args: "{}", result: "", status: "unknown" } },
      ], turnActive: false })
      : original(verb, args));
    setMode(mode);
    await ui.store.refresh();
    await expect(ui.refreshSessionDelta("one", authority)).rejects.toThrow(/Gateway recording unavailable/);
    const rows = ui.sessionConversationRows("one", "me", authority);
    expect(rows.filter(row => row.evidence)).toEqual(saved);
    expect(rows.filter(row => !row.evidence).every(row => row.projection === "live-aggregate")).toBe(true);
    const contract = buildNexusChatContract({ chatPlane: createChatPlaneContract(), mode: "session", target: "one",
      operatorName: "me", inFlight: false, onSubmit: async () => {}, rows });
    expect(contract.core.transcript.rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ content: "observed reply", metadata: expect.objectContaining({ projection: "live-aggregate" }) }),
      expect.objectContaining({ kind: "tool_call_group", calls: [expect.objectContaining({ name: "bash", status: "unknown", rowSource: "live-aggregate" })] }),
    ]));
  } finally { ui.dispose(); }
});

it("discards a late Gateway history response after Gateway replacement", async () => {
  const { ui, invoke, setGateway } = setup();
  await ui.store.refresh();
  let complete!: (value: unknown) => void;
  const original = invoke.getMockImplementation()!;
  invoke.mockImplementation((verb, args) => verb === "session_transcript" ? new Promise(resolve => { complete = resolve; }) : original(verb, args));
  const pending = ui.refreshSessionDelta("one", { agentId: "a_one", sessionId: "s_one" });
  await waitFor(() => expect(complete).toBeTypeOf("function"));
  setGateway("http://replacement");
  await ui.store.refresh();
  complete({ events: [row] });
  await pending;
  expect(ui.sessionConversationRows("one").some(row => row.evidence)).toBe(false);
  ui.dispose();
});

it("does not accept a conflicting immutable record on an overlapping page", async () => {
  const { ui, invoke } = setup();
  await ui.store.refresh();
  const original = invoke.getMockImplementation()!;
  let reads = 0;
  invoke.mockImplementation((verb, args) => verb === "session_transcript" ? Promise.resolve({ events: [
    reads++ === 0 ? row : { ...row, evidence: { ...evidence, entry: { ...evidence.entry, record: { payload: "changed" } } } },
  ], head: { root_id: "file", revision: 1 }, cursors: { before: { row_id: "b" }, after: { row_id: `a${reads}` } } }) : original(verb, args));
  await ui.refreshSessionDelta("one");
  await expect(ui.refreshSessionDelta("one")).rejects.toThrow(/evidence identity conflict/);
  expect(ui.sessionConversationRows("one").find(row => row.evidence)?.evidence).toEqual(evidence);
  ui.dispose();
});

it("appends newer records while retaining the oldest pinned before cursor", async () => {
  vi.useFakeTimers();
  const { ui, invoke, emit } = setup();
  await ui.store.refresh();
  const original = invoke.getMockImplementation()!;
  const event = (n: number) => ({ ...row, id: `e${n}`, occurrenceId: `e${n}`,
    evidence: { ...evidence, entry: { ...evidence.entry, revision: n, record: { record_id: `event${n}`, payload: { text: `chunk${n}` } } } } });
  const page = (ids: number[], revision: number) => ({ events: ids.map(event), head: { root_id: "file", revision },
    cursors: { before: { row_id: `snapshot${revision}:before${ids[0]}` }, after: { row_id: `snapshot${revision}:after${ids.at(-1)}` } }, has_before: true, has_after: false });
  let latest = 0;
  invoke.mockImplementation((verb, args) => {
    if (verb !== "session_transcript") return original(verb, args);
    const input = args as { anchorRowId?: string; direction?: string };
    if (input.direction === "after") return Promise.resolve({ ...page([7], 7), mode: "append" });
    if (input.anchorRowId) return Promise.resolve(page([3, 4], 6));
    return Promise.resolve(++latest === 1 ? page([5, 6], 6) : page([6, 7], 7));
  });
  const authority = { agentId: "a_one", sessionId: "s_one" };
  const release = ui.retainSessionObserver("one", "s_one", authority);
  await ui.refreshSessionDelta("one", authority);
  await ui.loadEarlierSessionPage("one", authority);
  const key = ui.sessionLaneKey("one", authority);
  const before = ui.sessionStream.getSnapshot(key).beforeCursor;
  emit("session-stream", { session: "one", gateway: binding.gateway, agentId: binding.agentId, runtimeSessionId: binding.sessionId, op: "transcript_updated", latestSeq: 7 });
  await vi.advanceTimersByTimeAsync(32);
  expect(ui.sessionConversationRows("one", "me", authority).filter(row => row.evidence).map(row => row.key)).toEqual(["e3", "e4", "e5", "e6", "e7"]);
  expect(ui.sessionStream.getSnapshot(key).beforeCursor).toEqual(before);
  expect(invoke.mock.calls.filter(([verb]) => verb === "session_transcript").at(-1)?.[1]).toEqual({ name: "one", ...authority, expectedGatewayUrl: binding.gateway, direction: "after", limit: 80, syncLatest: true, anchorRowId: "snapshot6:after6", anchorSeq: 6, anchorRootId: "file" });
  release(); ui.dispose();
});

it("backfills a disjoint latest window in native order without stranding the middle", async () => {
  const { ui, invoke } = setup();
  await ui.store.refresh();
  const original = invoke.getMockImplementation()!;
  const event = (n: number) => ({ ...row, id: `e${n}`, occurrenceId: `e${n}`,
    evidence: { ...evidence, entry: { ...evidence.entry, revision: n, record: { record_id: `event${n}` } } } });
  const page = (ids: number[], snapshot: number) => ({ events: ids.map(event), head: { root_id: "file", revision: snapshot },
    cursors: { before: { row_id: `s${snapshot}:b${ids[0]}` }, after: { row_id: `s${snapshot}:a${ids.at(-1)}` } }, has_before: ids[0] > 1, has_after: false });
  let latest = 0;
  invoke.mockImplementation((verb, args) => {
    if (verb !== "session_transcript") return original(verb, args);
    const input = args as { anchorRowId?: string; direction?: string };
    if (input.direction === "after") return Promise.resolve({ ...page([9, 10], 10), mode: "replace" });
    if (input.anchorRowId === "s10:b9") return Promise.resolve(page([6, 7, 8], 10));
    if (input.anchorRowId === "s10:b6") return Promise.resolve(page([3, 4, 5], 10));
    if (input.anchorRowId === "s10:b3") return Promise.resolve(page([1, 2], 10));
    if (input.anchorRowId) throw new Error(`stranded cursor ${input.anchorRowId}`);
    return Promise.resolve(++latest === 1 ? page([5, 6], 6) : page([9, 10], 10));
  });
  await ui.refreshSessionDelta("one");
  await ui.refreshSessionDelta("one");
  expect(ui.sessionStream.getSnapshot("one").beforeCursor?.rowId).toBe("s10:b9");
  await ui.loadEarlierSessionPage("one");
  await ui.loadEarlierSessionPage("one");
  await ui.loadEarlierSessionPage("one");
  expect(ui.sessionConversationRows("one").filter(row => row.evidence).map(row => row.key)).toEqual(Array.from({length: 10}, (_, i) => `e${i + 1}`));
  expect(ui.sessionStream.getSnapshot("one")).toMatchObject({ hasBefore: false, pactRevision: 10 });
  ui.dispose();
});

it("finishes pinned older traversal before newest refresh, without regressing coverage", async () => {
  const { ui, invoke } = setup();
  await ui.store.refresh();
  const original = invoke.getMockImplementation()!;
  const event = (n: number) => ({ ...row, id: `e${n}`, occurrenceId: `e${n}`,
    evidence: { ...evidence, entry: { ...evidence.entry, revision: n, record: { record_id: `event${n}` } } } });
  const page = (ids: number[], revision: number) => ({ events: ids.map(event), head: { root_id: "file", revision },
    cursors: { before: { row_id: `b${ids[0]}` }, after: { row_id: `a${ids.at(-1)}` } }, has_before: true, has_after: false });
  let latestReads = 0;
  let finishOlder!: (value: unknown) => void;
  invoke.mockImplementation((verb, args) => {
    if (verb !== "session_transcript") return original(verb, args);
    if ((args as { anchorRowId?: string; direction?: string }).anchorRowId && (args as { direction?: string }).direction === "before")
      return new Promise(resolve => { finishOlder = resolve; });
    return Promise.resolve(++latestReads === 1 ? page([5, 6], 6) : page([6, 7], 7));
  });
  await ui.refreshSessionDelta("one");
  const older = ui.loadEarlierSessionPage("one");
  const latest = ui.refreshSessionDelta("one");
  await Promise.resolve();
  expect(latestReads).toBe(1);
  finishOlder(page([3, 4], 6));
  await Promise.all([older, latest]);
  expect(latestReads).toBe(2);
  expect(ui.sessionStream.getSnapshot("one")).toMatchObject({ pactRevision: 7, beforeCursor: { rowId: "b3" } });
  expect(ui.sessionConversationRows("one").filter(row => row.evidence).map(row => row.key)).toEqual(["e3", "e4", "e5", "e6", "e7"]);
  ui.dispose();
});

it("keeps evicted earlier evidence reachable and visible through bounded before traversal", async () => {
  const { ui, invoke, emit } = setup();
  await ui.store.refresh();
  const original = invoke.getMockImplementation()!;
  const cap = SESSION_STREAM_ROW_LIMIT;
  let total = cap + 60;
  const tailBeforeStart = total - 79;
  const event = (n: number) => ({ ...row, id: `e${n}`, occurrenceId: `e${n}`,
    evidence: { ...evidence, entry: { ...evidence.entry, revision: n, record: { record_id: `event${n}` } } } });
  invoke.mockImplementation((verb, args) => {
    if (verb === "observe_tail") return Promise.resolve({ events: [] });
    if (verb !== "session_transcript") return original(verb, args);
    const anchor = (args as { anchorRowId?: string }).anchorRowId;
    const end = anchor && (args as { direction?: string }).direction === "before" ? Number(anchor.slice(1)) - 1 : total;
    const start = Math.max(1, end - 79);
    const events = Array.from({ length: end - start + 1 }, (_, i) => event(start + i));
    return Promise.resolve({ events, head: { root_id: "file", revision: total },
      cursors: { before: { row_id: `b${start}` }, after: { row_id: `a${end}` } }, has_before: start > 1, has_after: false });
  });
  const authority = { agentId: "a_one", sessionId: "s_one" };
  const key = ui.sessionLaneKey("one", authority);
  const loaded = Array.from({ length: cap }, (_, i) => event(i + 1));
  ui.sessionStream.seed(key, loaded, false, 0, { canonicalRowIds: loaded.map(r => r.id), canonicalContent: loaded,
    headRootId: "file", headRevision: cap, beforeCursor: { rowId: "b1" }, afterCursor: { rowId: `a${cap}` }, hasBefore: false, hasAfter: false });
  await ui.refreshSessionDelta("one", authority);
  expect(ui.sessionStream.getSnapshot(key).rows.size).toBe(cap);
  expect(ui.sessionStream.getSnapshot(key).rows.has("e1")).toBe(false);
  expect(ui.sessionStream.getSnapshot(key)).toMatchObject({ hasBefore: true, beforeCursor: { rowId: `b${tailBeforeStart}` } });
  // Opaque cursors are supplied by the fake Gateway; Lens must not fabricate
  // one for e61 or infer that eviction means the durable beginning is gone.
  for (let count = 0; count < Math.ceil(total / 80) + 2 && ui.sessionStream.getSnapshot(key).hasBefore; count++) {
    await ui.loadEarlierSessionPage("one", authority);
    expect(ui.sessionStream.getSnapshot(key).rows.size).toBeLessThanOrEqual(cap);
  }
  const state = ui.sessionStream.getSnapshot(key);
  expect(state.hasBefore).toBe(false);
  for (let n = 1; n <= 60; n++) expect(state.rows.has(`e${n}`)).toBe(true);
  expect(state.rows.size).toBe(cap);
  // The rows up to the cap stay, so reading on starts right behind the last of them, not behind the oldest page.
  expect(state).toMatchObject({ hasAfter: true, afterCursor: { rowId: `a${cap}` } });
  const release = ui.retainSessionObserver("one", authority.sessionId, authority);
  vi.useFakeTimers();
  const reads = () => invoke.mock.calls.filter(([verb]) => verb === "session_transcript").length;
  const count = reads();
  total++;
  emit("session-stream", { session: "one", gateway: binding.gateway, agentId: authority.agentId,
    runtimeSessionId: authority.sessionId, op: "transcript_updated", latestSeq: total });
  await vi.advanceTimersByTimeAsync(2000);
  expect(reads()).toBe(count + 1);
  expect(ui.sessionStream.getSnapshot(key).rows.has("e1")).toBe(true);
  vi.useRealTimers();
  // The reader returns to the bottom after a saved turn arrived.
  await ui.refreshSessionDelta("one", authority);
  expect(ui.sessionStream.getSnapshot(key)).toMatchObject({ hasBefore: true, hasAfter: false, beforeCursor: { rowId: `b${tailBeforeStart + 1}` } });
  expect(ui.sessionStream.getSnapshot(key).rows.has(`e${total}`)).toBe(true);
  expect(ui.sessionStream.getSnapshot(key).rows.has("e1")).toBe(false);
  expect(ui.sessionStream.getSnapshot(key).rows.size).toBe(cap);
  release();
  ui.dispose();
}, 20000);

it("counts incoming live rows at the cap and retains live/open rows during older evidence paging", async () => {
  const { ui, invoke } = setup();
  await ui.store.refresh();
  const original = invoke.getMockImplementation()!;
  const cap = SESSION_STREAM_ROW_LIMIT;
  const seedCount = cap - 2;
  const pageStart = seedCount - 79;
  const event = (n: number) => ({ ...row, id: `e${n}`, occurrenceId: `e${n}`,
    evidence: { ...evidence, entry: { ...evidence.entry, revision: n, record: { record_id: `event${n}` } } } });
  const open = { id: "open", role: "agent", text: "", when: 1,
    tool: { id: "open", name: "tool", args: "", result: "", status: "running" } };
  const live = { id: "live-old", role: "agent", text: "live", when: 1 };
  invoke.mockImplementation((verb, args) => {
    if (verb === "observe_tail") return Promise.resolve({ events: [{ id: "live-new", role: "agent", text: "new live", when: 2 }] });
    if (verb !== "session_transcript") return original(verb, args);
    return Promise.resolve({ events: Array.from({ length: 80 }, (_, i) => event(pageStart + i)), head: { root_id: "file", revision: seedCount },
      cursors: { before: { row_id: `b${pageStart}` }, after: { row_id: `a${seedCount}` } }, has_before: true, has_after: false });
  });
  const loaded = Array.from({ length: seedCount }, (_, i) => event(i + 1));
  ui.sessionStream.seed("one", [...loaded, open, live], false, 0, { canonicalRowIds: loaded.map(r => r.id), canonicalContent: loaded,
    headRootId: "file", headRevision: seedCount, beforeCursor: { rowId: "b1" }, afterCursor: { rowId: `a${seedCount}` }, hasBefore: false });
  await ui.refreshSessionDelta("one");
  expect(ui.sessionStream.getSnapshot("one")).toMatchObject({ hasBefore: true, beforeCursor: { rowId: `b${pageStart}` } });
  expect(ui.sessionStream.getSnapshot("one").rows.has("e1")).toBe(false);
  // Exercise directional trimming with the actual store and a returned page.
  ui.sessionStream.prependPage("one", [event(1)], { headRootId: "file", headRevision: seedCount,
    beforeCursor: { rowId: "b1" }, afterCursor: { rowId: "a1" }, hasBefore: false });
  const current = ui.sessionStream.getSnapshot("one");
  expect(current.rows.has("e1")).toBe(true);
  expect(current.rows.has(`e${seedCount}`)).toBe(false);
  for (const id of ["tool:open", "live-old", "live-new"]) expect(current.rows.has(id)).toBe(true);
  // The nearest known boundary in front of the rows that left: some are read twice, none is skipped.
  expect(current).toMatchObject({ hasBefore: false, hasAfter: true, afterCursor: { rowId: `b${pageStart}` } });
  expect(current.rows.size).toBe(cap);
  ui.dispose();
});

it("does not acknowledge a live tail deferred at the cap when saved evidence conflicts; the retry installs it", async () => {
  // Combined control from the source hold (Reviewer, 54212441).
  const { ui, invoke } = setup();
  await ui.store.refresh();
  const original = invoke.getMockImplementation()!;
  const cap = SESSION_STREAM_ROW_LIMIT;
  const event = (n: number) => ({ ...row, id: `e${n}`, occurrenceId: `e${n}`,
    evidence: { ...evidence, entry: { ...evidence.entry, revision: n, record: { record_id: `event${n}` } } } });
  const loaded = Array.from({ length: cap }, (_, i) => event(i + 1));
  ui.sessionStream.seed("one", loaded, false, 0, { canonicalRowIds: loaded.map(r => r.id), canonicalContent: loaded,
    headRootId: "file", headRevision: cap, beforeCursor: { rowId: "b1" }, afterCursor: { rowId: `a${cap}` }, hasBefore: false });
  const saved = event(cap);
  const conflicting = { ...saved, evidence: { ...saved.evidence, entry: { ...saved.evidence, record: { record_id: `event${cap}`, payload: "changed" } } } };
  let repaired = false;
  const tailArgs: Array<Record<string, unknown>> = [];
  invoke.mockImplementation((verb, args) => {
    if (verb === "observe_tail") {
      const request = (args ?? {}) as Record<string, unknown>;
      tailArgs.push(request);
      // The backend omits rows the caller says it already holds (lane_history.py).
      if (request.ifTailUnchanged === "t1") return Promise.resolve({ events: [], tailUnchanged: true, tailRevision: "t1" });
      return Promise.resolve({ events: [{ id: "live-new", role: "agent", text: "deferred live reply", when: 2 }], tailRevision: "t1" });
    }
    if (verb !== "session_transcript") return original(verb, args);
    return Promise.resolve({ events: [repaired ? saved : conflicting], head: { root_id: "file", revision: cap },
      cursors: { before: { row_id: `b${cap}` }, after: { row_id: `a${cap}` } }, has_before: true, has_after: false });
  });
  try {
    await expect(ui.refreshSessionDelta("one")).rejects.toThrow(/evidence identity conflict/);
    expect(ui.sessionStream.getSnapshot("one").rows.get(`e${cap}`)?.evidence).toEqual(saved.evidence);
    expect(ui.sessionStream.getSnapshot("one").rows.has("live-new")).toBe(false);
    repaired = true;
    await ui.refreshSessionDelta("one");
    expect(tailArgs[1]?.ifTailUnchanged).not.toBe("t1");
    expect(ui.sessionStream.getSnapshot("one").rows.has("live-new")).toBe(true);
    expect(ui.sessionStream.getSnapshot("one").rows.get(`e${cap}`)?.evidence).toEqual(saved.evidence);
  } finally { ui.dispose(); }
});

it("releases the stale earlier-read loading flag after same-lane authentication rotation", async () => {
  const { ui, invoke } = setup();
  await ui.store.refresh();
  const authority = { agentId: "a_one", sessionId: "s_one" };
  await ui.refreshSessionDelta("one", authority);
  const original = invoke.getMockImplementation()!;
  let rejectOld!: (error: Error) => void;
  let reads = 0;
  invoke.mockImplementation((verb, args) => {
    if (verb !== "session_transcript") return original(verb, args);
    if (++reads === 1) return new Promise((_resolve, reject) => { rejectOld = reject; });
    return Promise.resolve({ events: [], has_before: false, cursors: { before: null }, head: { root_id: "file", revision: 1 } });
  });
  const old = ui.loadEarlierSessionPage("one", authority);
  const key = ui.sessionLaneKey("one", authority);
  expect(ui.sessionStream.getSnapshot(key).loadingBefore).toBe(true);
  await ui.completeFirstBoot("human", "fake-password");
  rejectOld(new Error("Gateway history scope changed; discard stale read"));
  await old;
  expect(ui.sessionStream.getSnapshot(key).loadingBefore).toBe(false);
  await ui.loadEarlierSessionPage("one", authority);
  // A replacement operator must hydrate its own cursor before paging backward.
  expect(reads).toBe(1);
  expect(ui.sessionStream.getSnapshot(key).beforeCursor).toBeNull();
  expect(ui.sessionStream.getSnapshot(key).loadingBefore).toBe(false);
  ui.dispose();
});

it.each(["resolve", "reject"])("a stale earlier-read %s cannot clear a newer request's loading flag", async (outcome) => {
  const { ui, invoke } = setup();
  await ui.store.refresh();
  const authority = { agentId: "a_one", sessionId: "s_one" };
  await ui.refreshSessionDelta("one", authority);
  const original = invoke.getMockImplementation()!;
  const settlements: { resolve: (value: unknown) => void; reject: (error: Error) => void }[] = [];
  invoke.mockImplementation((verb, args) => verb === "session_transcript" && (args as { anchorRowId?: string }).anchorRowId
    ? new Promise((resolve, reject) => { settlements.push({ resolve, reject }); }) : original(verb, args));
  const old = ui.loadEarlierSessionPage("one", authority);
  // Bind the lane's initial runtime after its unbound read: the normal public
  // bootstrap invalidates the old request generation, then hydrates the lane.
  await ui.bootstrapSession("one", "s_one", false, authority);
  const current = ui.loadEarlierSessionPage("one", authority);
  expect(settlements).toHaveLength(2);
  if (outcome === "resolve") settlements[0].resolve({ events: [], has_before: false });
  else settlements[0].reject(new Error("old request failed"));
  await old;
  const key = ui.sessionLaneKey("one", authority);
  expect(ui.sessionStream.getSnapshot(key).loadingBefore).toBe(true);
  settlements[1].resolve({ events: [], has_before: false, head: { root_id: "file", revision: 2 } });
  await current;
  expect(ui.sessionStream.getSnapshot(key).loadingBefore).toBe(false);
  ui.dispose();
});
