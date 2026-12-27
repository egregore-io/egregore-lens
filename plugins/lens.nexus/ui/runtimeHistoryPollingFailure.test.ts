// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { PluginContext } from "./plugin-api";
import { NexusUi } from "./runtime";

const gateway = "http://gateway";
const one = { agentId: "a_one", sessionId: "s_one" };
const two = { agentId: "a_two", sessionId: "s_two" };
const unavailable = new Error("Gateway recording unavailable: scoped authentication required");
const page = { events: [], head: { root_id: "file", revision: 1 }, cursors: {},
  has_before: false, has_after: false, recording_warning: null };
const instances: NexusUi[] = [];

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  instances.splice(0).forEach(ui => ui.dispose());
  vi.useRealTimers();
});

function setup(withLanes = false) {
  const gaps = new Map<string, (reason: string) => void>();
  let sourceGeneration: string | undefined;
  let readHistory: (args: Record<string, unknown>) => Promise<unknown> = async () => { throw unavailable; };
  const listeners = new Map<string, (payload: unknown) => void>();
  const invoke = vi.fn(async (verb: string, args: Record<string, unknown> = {}): Promise<unknown> => {
    if (verb === "status") return { configured: true, connected: true, gatewayUrl: gateway, recordingMode: "gateway" };
    if (verb === "members") return { members: [
      { name: "one", ...one, agent: "codex", presence: "online" },
      { name: "two", ...two, agent: "codex", presence: "online" },
    ] };
    if (verb === "threads") return { threads: [] };
    if (verb === "queue_snapshot") return { sessionId: args.sessionId, commands: [], sourceGeneration };
    if (verb === "observe_tail") return { events: [
      { id: `live-${args.sessionId}`, role: "agent", text: `Live ${args.name}`, when: 1 },
    ], turnActive: true, activityLive: true, sourceGeneration };
    if (verb === "session_transcript") return readHistory(args);
    if (verb === "login") return { sourceGeneration: "replacement-auth" };
    return {};
  });
  const fail = vi.fn();
  const ctx = { backend: { invoke }, fail,
    lanes: withLanes ? {
      async subscribe(lane: string, _listener: unknown, options: { onGap(reason: string): void }) {
        gaps.set(lane, options.onGap);
        return { ack: { ok: true }, close: () => gaps.delete(lane) };
      },
    } : undefined,
    events: { on: (stream: string, listener: (payload: unknown) => void) => {
      listeners.set(stream, listener);
      return () => { listeners.delete(stream); };
    } },
    storage: { get: (_key: string, fallback: unknown) => fallback, set: async () => {} },
  } as unknown as PluginContext;
  const ui = new NexusUi(ctx);
  instances.push(ui);
  const historyReads = (sessionId = one.sessionId) => invoke.mock.calls
    .filter(([verb, args]) => verb === "session_transcript" && args?.sessionId === sessionId);
  let pushSeq = 0;
  const emit = (payload: unknown) => listeners.get("session-stream")?.(payload);
  const pushTranscript = async (session = "one", target = one) => {
    emit({
      session,
      gateway,
      agentId: target.agentId,
      runtimeSessionId: target.sessionId,
      op: "transcript_updated",
      latestSeq: ++pushSeq,
    });
    await vi.advanceTimersByTimeAsync(1_050);
  };
  return { ui, invoke, fail, historyReads, gaps,
    setHistory: (read: typeof readHistory) => { readHistory = read; },
    setSourceGeneration: (value: string) => { sourceGeneration = value; },
    emit,
    pushTranscript,
  };
}

it("recovers a dropped phone history read on lane reset without Retry or new messages", async () => {
  const { ui, fail, historyReads, gaps, setHistory } = setup(true);
  const errors: Array<string | null> = [];
  await ui.store.refresh();
  ui.retainSessionObserver("one", one.sessionId, one);
  ui.subscribeSessionHistory(ui.sessionLaneKey("one", one), error => errors.push(error));
  setHistory(async () => { throw Object.assign(new Error("transport lost"), { code: "LENS_DISCONNECTED" }); });
  await ui.bootstrapSession("one", one.sessionId, true, one).catch(fail);
  expect(historyReads()).toHaveLength(1);
  setHistory(async () => page);
  gaps.get("lens.nexus/transcripts")!("reset");
  await vi.advanceTimersByTimeAsync(20);
  expect(historyReads()).toHaveLength(2);
  expect(errors.filter(Boolean)).toEqual([]);
  expect(fail).not.toHaveBeenCalled();
  expect(ui.sessionConversationRows("one", "me", one).some(row => row.body === "Live one")).toBe(true);
});

it("reports a permanent push-driven read failure once and bounds reads while retaining inline and live state", async () => {
  const { ui, fail, historyReads, emit, pushTranscript, invoke } = setup();
  await ui.store.refresh();
  const errors: Array<string | null> = [];
  ui.subscribeSessionHistory(ui.sessionLaneKey("one", one), error => errors.push(error));
  ui.retainSessionObserver("one", one.sessionId, one);
  await pushTranscript();
  await pushTranscript();
  await pushTranscript();
  expect(historyReads()).toHaveLength(1);
  expect(fail).toHaveBeenCalledExactlyOnceWith("nexus.session_transcript(one)", unavailable);
  expect(errors).toEqual([unavailable.message]);
  expect(ui.sessionConversationRows("one", "me", one).some(row => row.body === "Live one")).toBe(true);
  emit({ session: "one", gateway, ...one, runtimeSessionId: one.sessionId, op: "upsert",
    row: { id: "later-live", role: "agent", text: "Still observing", when: 2 } });
  await vi.advanceTimersByTimeAsync(16);
  expect(ui.sessionConversationRows("one", "me", one).some(row => row.body === "Still observing")).toBe(true);
  expect(ui.turnActive("one", one)).toBe(true);
  expect(invoke.mock.calls.some(([verb]) => verb === "observe_stop")).toBe(false);
});

it("pauses automatic reads after failed explicit hydration without duplicating the caller's failure", async () => {
  const { ui, fail, historyReads, pushTranscript } = setup();
  await ui.store.refresh();
  ui.retainSessionObserver("one", one.sessionId, one);
  await expect(ui.bootstrapSession("one", one.sessionId, true, one)).rejects.toThrow(unavailable.message);
  await pushTranscript();
  await pushTranscript();
  expect(historyReads()).toHaveLength(1);
  expect(fail).not.toHaveBeenCalled();
});

it("does not attach a second failure notification to an explicit read still pending when a push arrives", async () => {
  const { ui, fail, historyReads, setHistory, pushTranscript } = setup();
  let reject!: (reason: unknown) => void;
  setHistory(() => new Promise((_resolve, failRead) => { reject = failRead; }));
  await ui.store.refresh();
  ui.retainSessionObserver("one", one.sessionId, one);
  const pending = ui.bootstrapSession("one", one.sessionId, true, one);
  const rejected = expect(pending).rejects.toThrow(unavailable.message);
  await pushTranscript();
  reject(unavailable);
  await rejected;
  await pushTranscript();
  expect(historyReads()).toHaveLength(1);
  expect(fail).not.toHaveBeenCalled();
});

it.each(["retry", "earlier"])("hands failure notification to explicit %s that joins an already pending push read", async read => {
  const { ui, invoke, fail, historyReads, setHistory, pushTranscript } = setup();
  setHistory(async () => page);
  await ui.store.refresh();
  await ui.bootstrapSession("one", one.sessionId, true, one);
  invoke.mockClear();
  let reject!: (reason: unknown) => void;
  setHistory(() => new Promise((_resolve, failRead) => { reject = failRead; }));
  const errors: Array<string | null> = [];
  ui.subscribeSessionHistory(ui.sessionLaneKey("one", one), error => errors.push(error));
  ui.retainSessionObserver("one", one.sessionId, one);
  await pushTranscript();
  expect(historyReads()).toHaveLength(1);
  const pending = read === "retry"
    ? ui.bootstrapSession("one", one.sessionId, true, one)
    : ui.loadEarlierSessionPage("one", one);
  const rejected = expect(pending).rejects.toBe(unavailable);
  await vi.advanceTimersByTimeAsync(0);
  expect(historyReads()).toHaveLength(1);
  reject(unavailable);
  await rejected;
  await pushTranscript();
  expect(historyReads()).toHaveLength(1);
  expect(errors).toEqual([unavailable.message]);
  expect(fail).not.toHaveBeenCalled();
  expect(ui.sessionConversationRows("one", "me", one).some(row => row.body === "Live one")).toBe(true);
});

it("keeps a failed earlier-page read inline-retryable without a duplicate push notice", async () => {
  const { ui, invoke, fail, historyReads, setHistory, pushTranscript } = setup();
  setHistory(async () => ({ ...page, has_before: true, cursors: { before: { row_id: "before" } } }));
  await ui.store.refresh();
  await ui.bootstrapSession("one", one.sessionId, true, one);
  invoke.mockClear();
  let reject!: (reason: unknown) => void;
  setHistory(() => new Promise((_resolve, failRead) => { reject = failRead; }));
  ui.retainSessionObserver("one", one.sessionId, one);
  const errors: Array<string | null> = [];
  ui.subscribeSessionHistory(ui.sessionLaneKey("one", one), error => errors.push(error));
  const pending = ui.loadEarlierSessionPage("one", one);
  const rejected = expect(pending).rejects.toBe(unavailable);
  await pushTranscript();
  expect(historyReads()).toHaveLength(1);
  reject(unavailable);
  await rejected;
  await pushTranscript();
  expect(historyReads()).toHaveLength(1);
  expect(fail).not.toHaveBeenCalled();
  expect(errors).toEqual([unavailable.message]);
  expect(ui.sessionStream.getSnapshot(ui.sessionLaneKey("one", one)).loadingBefore).toBe(false);
  setHistory(async () => page);
  await expect(ui.bootstrapSession("one", one.sessionId, true, one)).resolves.toBeUndefined();
  expect(errors.at(-1)).toBeNull();
  await pushTranscript();
  await pushTranscript();
  expect(historyReads()).toHaveLength(4);
});

it("keeps failed retries paused and resumes exact-lane push reads only after a successful revalidated retry", async () => {
  const { ui, invoke, fail, historyReads, setHistory, pushTranscript } = setup();
  await ui.store.refresh();
  const errors: Array<string | null> = [];
  ui.subscribeSessionHistory(ui.sessionLaneKey("one", one), error => errors.push(error));
  ui.retainSessionObserver("one", one.sessionId, one);
  await pushTranscript();
  await pushTranscript();
  expect(historyReads()).toHaveLength(1);
  await expect(ui.bootstrapSession("one", one.sessionId, true, one)).rejects.toThrow(unavailable.message);
  await pushTranscript();
  expect(historyReads()).toHaveLength(2);
  setHistory(async () => page);
  invoke.mockClear();
  await expect(ui.bootstrapSession("one", one.sessionId, true, one)).resolves.toBeUndefined();
  expect(invoke.mock.calls[0]?.[0]).toBe("status");
  expect(invoke).toHaveBeenCalledWith("queue_snapshot", { name: "one", ...one }, { read: true });
  expect(errors.at(-1)).toBeNull();
  await pushTranscript();
  await pushTranscript();
  await pushTranscript();
  expect(historyReads()).toHaveLength(4);
  expect(historyReads().every(([, args]) => args?.expectedGatewayUrl === gateway && args.agentId === one.agentId)).toBe(true);
  expect(invoke.mock.calls.filter(([verb]) => verb === "status")).toHaveLength(1);
  expect(fail).toHaveBeenCalledTimes(1);
});

it("continues push reads on another mounted exact lane while the failing lane is paused", async () => {
  const { ui, fail, historyReads, setHistory, pushTranscript } = setup();
  setHistory(async args => {
    if (args.sessionId === one.sessionId) throw unavailable;
    return page;
  });
  await ui.store.refresh();
  ui.retainSessionObserver("one", one.sessionId, one);
  ui.retainSessionObserver("two", two.sessionId, two);
  for (let i = 0; i < 5; i += 1) {
    await pushTranscript("one", one);
    await pushTranscript("two", two);
  }
  expect(historyReads()).toHaveLength(1);
  expect(historyReads(two.sessionId)).toHaveLength(5);
  expect(fail).toHaveBeenCalledTimes(1);
  expect(ui.sessionConversationRows("two", "me", two).some(row => row.body === "Live two")).toBe(true);
});

it("invalidates a paused incident when authentication is replaced", async () => {
  const { ui, fail, historyReads, setHistory, pushTranscript } = setup();
  await ui.store.refresh();
  ui.retainSessionObserver("one", one.sessionId, one);
  await pushTranscript();
  await pushTranscript();
  expect(historyReads()).toHaveLength(1);
  setHistory(async () => page);
  await expect(ui.completeFirstBoot("operator", "test-only")).resolves.toBeNull();
  await pushTranscript();
  await pushTranscript();
  expect(historyReads()).toHaveLength(3);
  expect(fail).toHaveBeenCalledTimes(1);
});

it("resumes push reads when retry revalidation discovers a new backend authentication source", async () => {
  const { ui, fail, historyReads, setHistory, setSourceGeneration, pushTranscript } = setup();
  setSourceGeneration("original-auth");
  await ui.store.refresh();
  ui.retainSessionObserver("one", one.sessionId, one);
  await pushTranscript();
  await pushTranscript();
  expect(historyReads()).toHaveLength(1);
  setSourceGeneration("replacement-auth");
  setHistory(async () => page);
  await expect(ui.bootstrapSession("one", one.sessionId, true, one)).resolves.toBeUndefined();
  await pushTranscript();
  await pushTranscript();
  expect(historyReads()).toHaveLength(4);
  expect(fail).toHaveBeenCalledTimes(1);
});

it("does not let a late rejected read pause the replacement authentication epoch", async () => {
  const { ui, fail, historyReads, setHistory, pushTranscript } = setup();
  let reject!: (reason: unknown) => void;
  setHistory(() => new Promise((_resolve, failRead) => { reject = failRead; }));
  await ui.store.refresh();
  ui.retainSessionObserver("one", one.sessionId, one);
  await pushTranscript();
  await expect(ui.completeFirstBoot("operator", "test-only")).resolves.toBeNull();
  setHistory(async () => page);
  reject(unavailable);
  await pushTranscript();
  await pushTranscript();
  expect(historyReads()).toHaveLength(3);
  expect(fail).not.toHaveBeenCalled();
});

it("does not let a released mount's pending failure pause or notify its successor", async () => {
  const { ui, fail, historyReads, setHistory, pushTranscript } = setup();
  let reject!: (reason: unknown) => void;
  setHistory(() => new Promise((_resolve, failRead) => { reject = failRead; }));
  await ui.store.refresh();
  const release = ui.retainSessionObserver("one", one.sessionId, one);
  await pushTranscript();
  release();
  await Promise.resolve();
  ui.retainSessionObserver("one", one.sessionId, one);
  setHistory(async () => page);
  reject(unavailable);
  await pushTranscript();
  await pushTranscript();
  expect(historyReads()).toHaveLength(3);
  expect(fail).not.toHaveBeenCalled();
});

it("drops paused mount state on release and stops all reads after disposal", async () => {
  const { ui, fail, historyReads, setHistory, pushTranscript } = setup();
  await ui.store.refresh();
  const release = ui.retainSessionObserver("one", one.sessionId, one);
  await pushTranscript();
  await pushTranscript();
  expect(historyReads()).toHaveLength(1);
  release();
  await Promise.resolve();
  await pushTranscript();
  expect(historyReads()).toHaveLength(1);
  setHistory(async () => page);
  ui.retainSessionObserver("one", one.sessionId, one);
  await pushTranscript();
  await pushTranscript();
  expect(historyReads()).toHaveLength(3);
  ui.dispose();
  await pushTranscript();
  expect(historyReads()).toHaveLength(3);
  expect(fail).toHaveBeenCalledTimes(1);
});
