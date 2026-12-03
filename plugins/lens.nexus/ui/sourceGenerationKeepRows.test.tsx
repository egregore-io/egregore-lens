// @vitest-environment jsdom
// T-967: a new backend sourceGeneration on the SAME Gateway URL and the SAME viewer
// (the backend re-resolved its auth scope, e.g. after a Gateway restart) must keep an
// already hydrated lane's rows, and the read it discarded is retried quietly. A rotation
// under a different viewer still clears.
import { expect, it, vi } from "vitest";
import type { PluginContext } from "./plugin-api";
import { NexusUi } from "./runtime";

const binding = { gateway: "http://gateway", agentId: "a_one", sessionId: "s_one" };
const authority = { agentId: binding.agentId, sessionId: binding.sessionId };
const evidence = (revision: number) => ({ binding, recordingId: "recording",
  nativeVersion: { fileIdentity: "file", branchId: "main", revision },
  kind: "tool_call", label: "source observation; outcome not inferred",
  entry: { revision, ordinal: 0, branch_id: "main", record: { record_id: `event-${revision}`, payload: {
    source: { value: { daemonBootId: "boot" } }, envelope: { cursor: "opaque", event: { kind: "tool_call", data: { output: "", value: null } } },
  } } } });
const savedRow = (revision: number) => ({ id: `nexus-evidence:v1:${revision}`, occurrenceId: `nexus-evidence:v1:${revision}`,
  role: "evidence", when: 0, messageId: null, tool: null, text: "Saved evidence · tool_call", evidence: evidence(revision) });

function harness() {
  const state = { generation: "g1", scopeChanged: false, operator: "earl" };
  const invoke = vi.fn(async (verb: string): Promise<unknown> => {
    if (verb === "status") return { configured: true, connected: true, gatewayUrl: binding.gateway, recordingMode: "gateway",
      localOperatorName: state.operator, localOperatorProject: "default" };
    if (verb === "members") return { members: [{ name: "one", agentId: binding.agentId, sessionId: binding.sessionId, presence: "online", agent: "claude" }] };
    if (verb === "threads") return { threads: [] };
    if (verb === "runtimes") return { runtimes: [] };
    if (verb === "observe_tail") return { events: [{ id: "live", occurrenceId: "live-aggregate", messageId: "native", role: "agent", when: 1, text: "live reply" }],
      turnActive: false, sourceGeneration: state.generation };
    if (verb === "session_transcript") {
      // backend.py _check_captured_source: the in-flight read fails once the scope rotated.
      if (state.scopeChanged) throw new Error("nexus.session_transcript: Gateway source scope changed; discard stale read");
      return { events: [savedRow(1), savedRow(2), savedRow(3)], head: { root_id: "file", revision: 3 },
        cursors: { before: { row_id: "b" }, after: { row_id: "a" } }, has_before: false, has_after: false, mode: "replace" };
    }
    return {};
  });
  const fail = vi.fn();
  const ctx = { backend: { invoke }, events: { on: vi.fn(() => () => {}) },
    storage: { get: (_key: string, fallback: unknown) => fallback, set: async () => {} }, fail } as unknown as PluginContext;
  return { state, invoke, fail, ui: new NexusUi(ctx) };
}

async function hydrate(ui: NexusUi) {
  await ui.store.refresh();
  const release = ui.retainSessionObserver("one", "s_one", authority);
  await ui.refreshSessionDelta("one", authority);
  const key = ui.sessionLaneKey("one", authority);
  const hydrated = [...ui.sessionStream.getSnapshot(key).rows.keys()];
  expect(hydrated).toEqual(expect.arrayContaining(["nexus-evidence:v1:1", "nexus-evidence:v1:2", "nexus-evidence:v1:3", "live-aggregate"]));
  return { key, hydrated, release };
}

it("a sourceGeneration change on the same Gateway and viewer keeps the hydrated lane's rows, quietly", async () => {
  const { state, fail, ui } = harness();
  try {
    const { key, hydrated, release } = await hydrate(ui);
    const errors: Array<string | null> = [];
    const unsubscribe = ui.subscribeSessionHistory(key, (detail) => errors.push(detail));

    // Same Gateway URL, same viewer: only the backend source generation rotates
    // (backend.py _invalidate_session_sources), as across a Gateway restart.
    state.generation = "g2";
    state.scopeChanged = true;
    await expect(ui.refreshSessionDelta("one", authority)).resolves.toBeUndefined();

    expect(ui.store.getSnapshot().status?.gatewayUrl).toBe(binding.gateway);
    // e2e1c1b0: clearKeptSessions() -> sessionStream.clearTranscriptRows() emptied the lane.
    expect([...ui.sessionStream.getSnapshot(key).rows.keys()]).toEqual(expect.arrayContaining(hydrated));
    // The discarded read is not a lane failure: no "Could not load history" banner.
    expect(errors.filter((detail) => detail !== null)).toEqual([]);
    expect(fail).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      message: expect.stringContaining("discard stale read") }));

    // The re-read after the rotation refills normally.
    state.scopeChanged = false;
    await ui.refreshSessionDelta("one", authority);
    expect([...ui.sessionStream.getSnapshot(key).rows.keys()]).toEqual(expect.arrayContaining(hydrated));
    unsubscribe();
    release();
  } finally { ui.dispose(); }
});

it("a sourceGeneration change under a different viewer still clears the lane", async () => {
  const { state, ui } = harness();
  try {
    const { key, release } = await hydrate(ui);
    state.operator = "someone-else";
    await ui.store.refresh();
    state.generation = "g2";
    state.scopeChanged = true;
    await ui.refreshSessionDelta("one", authority).catch(() => undefined);
    expect([...ui.sessionStream.getSnapshot(key).rows.keys()]).toEqual([]);
    release();
  } finally { ui.dispose(); }
});
