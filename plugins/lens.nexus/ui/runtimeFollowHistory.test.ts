// @vitest-environment jsdom
// Live fault 2026-11-25: triage's lane showed none of her replies. Her live
// observe stream loops on 1013 backpressure closes (the Gateway replays
// only her session's user inputs and closes before any agent output), while
// the Gateway REST history holds her text and tool calls. Stopgap: when the
// live stream is stuck behind the history, the lane draws the history's
// records itself (text, tool calls, user inputs, in order), says it is
// following saved history, and returns to live once the stream passes the
// history's position. Fixture: a real capture (redacted) of her history page
// and of the lane reader's stuck tail (tests/support/stuck_lane_fixture.py).
import { afterEach, expect, it, vi } from "vitest";
import type { PluginContext } from "./plugin-api";
import { NexusUi } from "./runtime";
import fixture from "../tests/fixtures/stuck-lane.json";

type Hook = { kind: string; data: Record<string, unknown> };
const authority = { agentId: fixture.binding.agentId, sessionId: fixture.binding.sessionId };
const gateway = "http://127.0.0.1:4100";
const instances: NexusUi[] = [];
afterEach(() => { instances.splice(0).forEach((ui) => ui.dispose()); vi.useRealTimers(); });

/** The hook documents of the fixture page, in record order. */
function hooks(): Hook[] {
  return fixture.transcript.events.map((event) => {
    const record = event.evidence.entry.record as { payload: { event: { document: Hook } } };
    return record.payload.event.document;
  });
}

function setup() {
  let tail: unknown = fixture.stuckTail;
  let transcript: unknown = fixture.transcript;
  const invoke = vi.fn(async (verb: string): Promise<unknown> => {
    if (verb === "status") return { configured: true, connected: true, gatewayUrl: gateway, recordingMode: "gateway" };
    if (verb === "members") return { members: [{ name: "triage", ...authority, agent: "claude", presence: "online" }] };
    if (verb === "threads") return { threads: [] };
    if (verb === "queue_snapshot") return { sessionId: authority.sessionId, commands: [] };
    if (verb === "observe_tail") return tail;
    if (verb === "session_transcript") {
      if (transcript instanceof Error) throw transcript;
      return transcript;
    }
    if (verb === "submission_recovery") return { sessionId: authority.sessionId, sourceGeneration: "g", entries: [], dismissed: [] };
    return {};
  });
  const ctx = { backend: { invoke }, events: { on: () => () => {} },
    storage: { get: (_key: string, fallback: unknown) => fallback, set: async () => {} }, fail: vi.fn() } as unknown as PluginContext;
  const ui = new NexusUi(ctx);
  instances.push(ui);
  return { ui, setTail: (value: unknown) => { tail = value; },
    setTranscript: (value: unknown) => { transcript = value; } };
}

const following = (ui: NexusUi, key: string) =>
  (ui as unknown as { sessionFollowingHistory?: (key: string) => boolean }).sessionFollowingHistory?.(key) ?? false;

async function stuckLane() {
  vi.useFakeTimers();
  const { ui, setTail, setTranscript } = setup();
  await ui.store.refresh();
  const key = ui.sessionLaneKey("triage", authority);
  const release = ui.retainSessionObserver("triage", authority.sessionId, authority);
  await ui.bootstrapSession("triage", authority.sessionId, true, authority);
  return { ui, setTail, setTranscript, key, release };
}

it("does not claim the lane is behind before the stream has had its chance", async () => {
  const { ui, key, release } = await stuckLane();
  await vi.advanceTimersByTimeAsync(4_000);
  expect(following(ui, key)).toBe(false);
  release();
});

it("reads real saved context for an unopened exact lane without starting an observer", async () => {
  const { ui } = setup();
  await ui.store.refresh();
  const invoke = vi.mocked(ui.ctx.backend.invoke);
  const context = await ui.waitingRequestContext("triage", { ...authority, gatewayUrl: gateway }, Date.now());
  const latestText = hooks().filter((row) => row.kind === "text").at(-1);
  expect(latestText).toBeDefined();
  expect(context.lastMessage).toBe(String(latestText!.data.text).trim().slice(0, 1200));
  expect(context.steps).toHaveLength(4);
  expect(context.steps).toContainEqual({ kind: "tool", text: expect.any(String) });
  expect(context.contextTiming).toBe("recent");
  expect(invoke).toHaveBeenCalledWith("session_transcript", {
    name: "triage",
    ...authority,
    gateway,
    expectedGatewayUrl: gateway,
    limit: 32,
  });
  expect(invoke).not.toHaveBeenCalledWith("observe_tail", expect.anything());
});

it("omits saved steps known to follow the offer", async () => {
  const { ui, setTranscript } = setup();
  await ui.store.refresh();
  const textRows = fixture.transcript.events.filter((row) => row.evidence.kind === "text");
  expect(textRows.length).toBeGreaterThan(1);
  setTranscript({ ...fixture.transcript, events: textRows.map((row, i) => ({ ...row, when: 100 + i })) });
  const context = await ui.waitingRequestContext("triage", { ...authority, gatewayUrl: gateway }, 100);
  expect(context.steps).toHaveLength(1);
  expect(context.contextTiming).toBeUndefined();
});

it("draws the history's text, tool calls and user inputs in order once the live stream is stuck", async () => {
  const { ui, key, release } = await stuckLane();
  await vi.advanceTimersByTimeAsync(14_000);
  expect(following(ui, key)).toBe(true);
  const rows = ui.sessionConversationRows("triage", "Owner", authority);
  // No saved-evidence rows and none of the stuck stream's replayed user rows.
  expect(rows.filter((row) => row.evidence)).toEqual([]);
  expect(rows.some((row) => row.body.startsWith("[live "))).toBe(false);
  const documents = hooks();
  const texts = documents.filter((doc) => doc.kind === "text").map((doc) => doc.data.text);
  const inputs = documents.filter((doc) => doc.kind === "user_input").map((doc) => doc.data.text);
  expect(rows.filter((row) => !row.mine && !row.tool && !row.channel).map((row) => row.body)).toEqual(texts);
  expect(rows.filter((row) => row.mine).map((row) => row.body)).toEqual(inputs);
  // One row per tool call, the start and the completion merged.
  const toolIds = [...new Set(documents.filter((doc) => doc.kind === "tool_call").map((doc) => doc.data.id))];
  expect(rows.filter((row) => row.tool).map((row) => row.tool!.id)).toEqual(toolIds);
  expect(new Set(rows.map((row) => row.key)).size).toBe(rows.length);
  release();
});

it("returns to the live stream once it passes the history's newest record", async () => {
  const { ui, setTail, key, release } = await stuckLane();
  await vi.advanceTimersByTimeAsync(14_000);
  expect(following(ui, key)).toBe(true);
  const newest = [...hooks()].reverse().find((doc) => doc.kind === "tool_call")!.data.id as string;
  setTail({ live: true, turnActive: false, events: [
    { id: `tool:${newest}`, role: "tool", when: 5, text: "", tool: { id: newest, name: "Bash", status: "completed", args: "", result: "" } },
    { id: "live-reply", role: "agent", when: 6, text: "Live again" },
  ] });
  await vi.advanceTimersByTimeAsync(2_200);
  expect(following(ui, key)).toBe(false);
  const rows = ui.sessionConversationRows("triage", "Owner", authority);
  expect(rows.some((row) => row.body === "Live again")).toBe(true);
  // The history is back to saved evidence (drawn collapsed), never doubled.
  expect(rows.filter((row) => row.tool?.id === newest)).toHaveLength(1);
  release();
});

// Review of a34f3b96 (F6): the follow state belongs to one mounted lane and
// one runtime session.
it("F6A: a lane reopened after it was released gets its grace period again", async () => {
  const { ui, key, release } = await stuckLane();
  await vi.advanceTimersByTimeAsync(14_000);
  expect(following(ui, key)).toBe(true);
  release();
  await vi.advanceTimersByTimeAsync(15_000);
  const again = ui.retainSessionObserver("triage", authority.sessionId, authority);
  await ui.bootstrapSession("triage", authority.sessionId, true, authority);
  await vi.advanceTimersByTimeAsync(2_200);
  expect(following(ui, key)).toBe(false);
  again();
});

it("F6B: a session rollover does not inherit following the old session's history", async () => {
  const { ui, key, release } = await stuckLane();
  await vi.advanceTimersByTimeAsync(14_000);
  expect(following(ui, key)).toBe(true);
  ui.sessionStream.bindRuntimeSession(key, "s_rollover");
  expect(following(ui, key)).toBe(false);
  release();
});

it("a history read that fails stops following (the pill never outlives the history it shows)", async () => {
  const { ui, setTranscript, key, release } = await stuckLane();
  await vi.advanceTimersByTimeAsync(14_000);
  expect(following(ui, key)).toBe(true);
  setTranscript(new Error("Gateway saved history unavailable"));
  await vi.advanceTimersByTimeAsync(2_200);
  expect(following(ui, key)).toBe(false);
  release();
});

it("a tool call start with no input keeps an empty argument, never the text null", async () => {
  // A saved record is immutable under its identity: the page carries the
  // null input from the start (a changed record would be refused).
  vi.useFakeTimers();
  const { ui, setTranscript } = setup();
  const events = structuredClone(fixture.transcript.events);
  const start = events.find((event) => {
    const document = (event.evidence.entry.record as { payload: { event: { document: Hook } } }).payload.event.document;
    return document.kind === "tool_call" && "input" in document.data;
  })!;
  const document = (start.evidence.entry.record as { payload: { event: { document: Hook } } }).payload.event.document;
  document.data.input = null;
  setTranscript({ ...fixture.transcript, events });
  await ui.store.refresh();
  const key = ui.sessionLaneKey("triage", authority);
  const release = ui.retainSessionObserver("triage", authority.sessionId, authority);
  await ui.bootstrapSession("triage", authority.sessionId, true, authority);
  await vi.advanceTimersByTimeAsync(14_000);
  expect(following(ui, key)).toBe(true);
  const row = ui.sessionConversationRows("triage", "Owner", authority).find((item) => item.tool?.id === document.data.id);
  expect(row?.tool?.args).not.toBe("null");
  release();
});
