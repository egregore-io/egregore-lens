// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import type { PluginContext } from "./plugin-api";
import { NexusUi } from "./runtime";

const authority = { agentId: "a_one", sessionId: "s_one" };
const initialGateway = "http://gateway";
const instances: NexusUi[] = [];
afterEach(() => { instances.splice(0).forEach(ui => ui.dispose()); vi.useRealTimers(); });

function setup(mode: string | null = null) {
  let gateway = initialGateway;
  let members = [{ name: "one", ...authority, agent: "codex", presence: "online" }];
  const invoke = vi.fn(async (verb: string): Promise<unknown> => {
    if (verb === "status") return { configured: true, connected: true, gatewayUrl: gateway,
      ...(mode === null ? {} : { recordingMode: mode }) };
    if (verb === "members") return { members };
    if (verb === "threads") return { threads: [] };
    if (verb === "queue_snapshot") return { sessionId: authority.sessionId, commands: [] };
    if (verb === "observe_tail") return { events: [{ id: "live", role: "agent", text: "Live reply", when: 1 }], turnActive: true };
    if (verb === "session_transcript") return { events: [], head: { root_id: "file", revision: 1 },
      cursors: {}, has_before: false, has_after: false, recording_warning: null };
    return {};
  });
  const listeners = new Map<string, (payload: unknown) => void>();
  const ctx = {
    backend: { invoke },
    events: {
      on: (stream: string, listener: (payload: unknown) => void) => {
        listeners.set(stream, listener);
        return () => { listeners.delete(stream); };
      },
    },
    storage: { get: (_key: string, fallback: unknown) => fallback, set: async () => {} },
    fail: vi.fn(),
  } as unknown as PluginContext;
  const ui = new NexusUi(ctx);
  instances.push(ui);
  let pushSeq = 0;
  const pushTranscript = async () => {
    listeners.get("session-stream")?.({
      session: "one",
      gateway,
      agentId: authority.agentId,
      runtimeSessionId: authority.sessionId,
      op: "transcript_updated",
      latestSeq: ++pushSeq,
    });
    await vi.advanceTimersByTimeAsync(16);
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
  };
  return { ui, invoke, pushTranscript, setMode: (value: string | null) => { mode = value; },
    setMembers: (value: typeof members) => { members = value; },
    setGateway: (value: string) => { gateway = value; } };
}

it.each(["removed", "replaced"])("rejects an exact lane %s by capability refresh after only its exact retention probe", async change => {
  // Force the refresh branch; gateway recording already verified now has a fast path.
  const { ui, invoke, setMembers, setMode } = setup(null);
  await ui.store.refresh();
  setMode("gateway");
  setMembers(change === "removed" ? [] : [{ name: "one", agentId: "a_other", sessionId: "s_other", agent: "codex", presence: "online" }]);
  invoke.mockClear();
  await expect(ui.bootstrapSession("one", "s_one", true, authority)).rejects.toThrow(/exact selected agent/);
  const sessionReads = invoke.mock.calls.filter(([verb]) =>
    ["queue_snapshot", "observe_tail", "session_transcript"].includes(verb),
  );
  expect(sessionReads).toEqual([["queue_snapshot", { name: "one", ...authority }, { read: true }]]);
});

it.each([null, "local"])("explicit retry refreshes stale capability %s and resumes mounted push-driven history catch-up", async mode => {
  vi.useFakeTimers();
  const { ui, invoke, pushTranscript, setMode } = setup(mode);
  await ui.store.refresh();
  const key = ui.sessionLaneKey("one", authority);
  const errors: Array<string | null> = [];
  ui.subscribeSessionHistory(key, error => errors.push(error));
  const release = ui.retainSessionObserver("one", "s_one", authority);
  await expect(ui.bootstrapSession("one", "s_one", true, authority)).rejects.toThrow(/Gateway recording unavailable/);
  expect(ui.sessionConversationRows("one", "me", authority).some(row => row.body === "Live reply")).toBe(true);
  setMode("gateway");
  invoke.mockClear();
  await expect(ui.bootstrapSession("one", "s_one", true, authority)).resolves.toBeUndefined();
  expect(invoke.mock.calls.map(([verb]) => verb)[0]).toBe("status");
  expect(errors.at(-1)).toBeNull();
  expect(invoke).toHaveBeenCalledWith("session_transcript", expect.objectContaining({ ...authority, expectedGatewayUrl: initialGateway }), { read: true });
  const before = invoke.mock.calls.filter(([verb]) => verb === "session_transcript").length;
  await pushTranscript();
  expect(invoke.mock.calls.filter(([verb]) => verb === "session_transcript").length).toBeGreaterThan(before);
  // Push-driven catch-up refreshes bounded history/live data, not the whole roster/status.
  expect(invoke.mock.calls.filter(([verb]) => verb === "status")).toHaveLength(1);
  release();
});

it("does not redirect an explicit retry to a replacement Gateway", async () => {
  const { ui, invoke, setGateway } = setup(null);
  await ui.store.refresh();
  setGateway("http://replacement");
  invoke.mockClear();
  await expect(ui.bootstrapSession("one", "s_one", true, authority)).rejects.toThrow(/Gateway.*changed/);
  expect(invoke.mock.calls.some(([verb]) => ["queue_snapshot", "observe_tail", "session_transcript"].includes(verb))).toBe(false);
});

it("still reports unsupported recording after a fresh check without local history fallback", async () => {
  const { ui, invoke } = setup();
  await ui.store.refresh();
  invoke.mockClear();
  await expect(ui.bootstrapSession("one", "s_one", true, authority)).rejects.toThrow(/Gateway recording unavailable/);
  expect(invoke.mock.calls.some(([verb]) => verb === "status")).toBe(true);
  expect(invoke.mock.calls.some(([verb]) => verb === "session_transcript")).toBe(false);
  expect(ui.sessionConversationRows("one", "me", authority).some(row => row.body === "Live reply")).toBe(true);
});

it("does not start session reads when disposed during the capability check", async () => {
  const { ui, invoke } = setup(null);
  await ui.store.refresh();
  const original = invoke.getMockImplementation()!;
  let complete!: (value: unknown) => void;
  invoke.mockImplementation(verb => verb === "status"
    ? new Promise(resolve => { complete = resolve; }) : original(verb));
  invoke.mockClear();
  const pending = ui.bootstrapSession("one", "s_one", true, authority);
  ui.dispose();
  complete({ configured: true, connected: true, gatewayUrl: initialGateway, recordingMode: "gateway" });
  await expect(pending).rejects.toThrow(/source changed/);
  expect(invoke.mock.calls.some(([verb]) => ["queue_snapshot", "observe_tail", "session_transcript"].includes(verb))).toBe(false);
});

it("reports failed status refresh instead of reading with stale recording capability", async () => {
  const { ui, invoke } = setup(null);
  await ui.store.refresh();
  const original = invoke.getMockImplementation()!;
  invoke.mockImplementation(verb => verb === "status"
    ? Promise.reject(new Error("Gateway offline")) : original(verb));
  invoke.mockClear();
  await expect(ui.bootstrapSession("one", "s_one", true, authority)).rejects.toThrow();
  expect(invoke.mock.calls.some(([verb]) => ["queue_snapshot", "observe_tail", "session_transcript"].includes(verb))).toBe(false);
});


it("opens durable history for an offline exact lane from a cold roster", async () => {
  const { ui, invoke, setMembers } = setup("gateway");
  setMembers([{ name: "one", ...authority, agent: "codex", presence: "offline" }]);
  const original = invoke.getMockImplementation()!;
  invoke.mockImplementation(verb => {
    if (verb === "observe_tail") return Promise.resolve({ events: [], turnActive: false });
    if (verb === "session_transcript") return Promise.resolve({
      events: [{ id: "saved-offline", role: "agent", text: "Committed before restart", when: 1 }],
      head: { root_id: "file", revision: 1 }, cursors: {}, has_before: false, has_after: false,
      recording_warning: null,
    });
    return original(verb);
  });
  await expect(ui.bootstrapSession("one", "s_one", true, authority)).resolves.toBeUndefined();
  expect(ui.store.getSnapshot().members).toEqual([expect.objectContaining({ ...authority, presence: "offline" })]);
  expect(invoke).toHaveBeenCalledWith("session_transcript", expect.objectContaining({ ...authority, expectedGatewayUrl: initialGateway }), { read: true });
  expect(ui.sessionConversationRows("one", "me", authority).some(row => row.body === "Committed before restart")).toBe(true);
});
