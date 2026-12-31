// @vitest-environment jsdom
// Live fault manager's lane showed none of her replies. Her live
// observe stream loops on 1013 backpressure closes (the Gateway replays
// only her session's user inputs and closes before any agent output), while
// the Gateway REST history holds her text and tool calls. Stopgap: when the
// live stream is stuck behind the history, the lane draws the history's
// records itself (text, tool calls, user inputs, in order), says it is
// following saved history, and returns to live once the stream passes the
// history's position. Fixture: a real capture (redacted) of her history page
// and of the lane reader's stuck tail (tests/support/stuck_lane_fixture.py).
import { afterEach, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import type { PluginContext } from "./plugin-api";
import { buildNexusChatContract } from "./chatContract";
import { NexusUi } from "./runtime";
import fixture from "../tests/fixtures/stuck-lane.json";

type Hook = { kind: string; data: Record<string, unknown> };
const authority = { agentId: fixture.binding.agentId, sessionId: fixture.binding.sessionId };
const gateway = "http://127.0.0.1:4100";
const instances: NexusUi[] = [];
const pushByUi = new WeakMap<NexusUi, () => Promise<void>>();
afterEach(() => { instances.splice(0).forEach((ui) => ui.dispose()); vi.useRealTimers(); });

async function flushTranscriptPush(): Promise<void> {
  await vi.advanceTimersByTimeAsync(16);
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  // `hydrateLatestSessionPage` yields via MessageChannel for >= 40-row pages
  // (long-task slicing). Drain macrotask turns so the async hydrate settles
  // under fake timers without bypassing the real MessageChannel yield.
  if (typeof MessageChannel === "function") {
    for (let turn = 0; turn < 2; turn += 1) {
      await new Promise<void>((resolve) => {
        const ch = new MessageChannel();
        ch.port1.onmessage = () => resolve();
        ch.port2.postMessage(undefined);
      });
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
    }
  }
}

async function pushTranscript(ui: NexusUi): Promise<void> {
  const push = pushByUi.get(ui);
  if (!push) throw new Error("missing pushTranscript for ui");
  await push();
}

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
    if (verb === "members") return { members: [{ name: "planner", ...authority, agent: "claude", presence: "online" }] };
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
  let pushSeq = 0;
  pushByUi.set(ui, async () => {
    listeners.get("session-stream")?.({
      session: "planner",
      gateway,
      agentId: authority.agentId,
      runtimeSessionId: authority.sessionId,
      op: "transcript_updated",
      latestSeq: ++pushSeq,
    });
    await flushTranscriptPush();
  });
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
  const key = ui.sessionLaneKey("planner", authority);
  const release = ui.retainSessionObserver("planner", authority.sessionId, authority);
  await ui.bootstrapSession("planner", authority.sessionId, true, authority);
  return { ui, setTail, setTranscript, key, release };
}

it("does not claim the lane is behind before the stream has had its chance", async () => {
  const { ui, key, release } = await stuckLane();
  await vi.advanceTimersByTimeAsync(4_000);
  await pushTranscript(ui);
  expect(following(ui, key)).toBe(false);
  release();
});

it("reads real saved context for an unopened exact lane without starting an observer", async () => {
  const { ui } = setup();
  await ui.store.refresh();
  const invoke = vi.mocked(ui.ctx.backend.invoke);
  const context = await ui.waitingRequestContext("planner", { ...authority, gatewayUrl: gateway }, Date.now());
  const latestText = hooks().filter((row) => row.kind === "text").at(-1);
  expect(latestText).toBeDefined();
  expect(context.lastMessage).toBe(String(latestText!.data.text).trim().slice(0, 1200));
  expect(context.steps).toHaveLength(4);
  expect(context.steps).toContainEqual({ kind: "tool", text: expect.any(String) });
  expect(context.contextTiming).toBe("recent");
  expect(invoke).toHaveBeenCalledWith("session_transcript", {
    name: "planner",
    ...authority,
    gateway,
    expectedGatewayUrl: gateway,
    limit: 32,
  }, { read: true });
  expect(invoke).not.toHaveBeenCalledWith("observe_tail", expect.anything(), { read: true });
});

it("omits saved steps known to follow the offer", async () => {
  const { ui, setTranscript } = setup();
  await ui.store.refresh();
  const textRows = fixture.transcript.events.filter((row) => row.evidence.kind === "text");
  expect(textRows.length).toBeGreaterThan(1);
  setTranscript({ ...fixture.transcript, events: textRows.map((row, i) => ({ ...row, when: 100 + i })) });
  const context = await ui.waitingRequestContext("planner", { ...authority, gatewayUrl: gateway }, 100);
  expect(context.steps).toHaveLength(1);
  expect(context.contextTiming).toBeUndefined();
});

it("draws the history's text, tool calls and user inputs in order once the live stream is stuck", async () => {
  const { ui, key, release } = await stuckLane();
  await vi.advanceTimersByTimeAsync(14_000);
  await pushTranscript(ui);
  expect(following(ui, key)).toBe(true);
  const rows = ui.sessionConversationRows("planner", "Supervisor", authority);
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
  await pushTranscript(ui);
  expect(following(ui, key)).toBe(true);
  const newest = [...hooks()].reverse().find((doc) => doc.kind === "tool_call")!.data.id as string;
  setTail({ live: true, turnActive: false, events: [
    { id: `tool:${newest}`, role: "tool", when: 5, text: "", tool: { id: newest, name: "Bash", status: "completed", args: "", result: "" } },
    { id: "live-reply", role: "agent", when: 6, text: "Live again" },
  ] });
  await pushTranscript(ui);
  expect(following(ui, key)).toBe(false);
  const rows = ui.sessionConversationRows("planner", "Supervisor", authority);
  expect(rows.some((row) => row.body === "Live again")).toBe(true);
  // The history is back to saved evidence (drawn collapsed), never doubled.
  expect(rows.filter((row) => row.tool?.id === newest)).toHaveLength(1);
  release();
});

// Review of a34f3b96 (F6): the follow state belongs to one mounted lane and
// one runtime session.
it("F6A: a lane reopened after it was released gets its greeter period again", async () => {
  const { ui, key, release } = await stuckLane();
  await vi.advanceTimersByTimeAsync(14_000);
  await pushTranscript(ui);
  expect(following(ui, key)).toBe(true);
  release();
  await vi.advanceTimersByTimeAsync(15_000);
  const again = ui.retainSessionObserver("planner", authority.sessionId, authority);
  await ui.bootstrapSession("planner", authority.sessionId, true, authority);
  await vi.advanceTimersByTimeAsync(2_200);
  await pushTranscript(ui);
  expect(following(ui, key)).toBe(false);
  again();
});

it("F6B: a session rollover does not inherit following the old session's history", async () => {
  const { ui, key, release } = await stuckLane();
  await vi.advanceTimersByTimeAsync(14_000);
  await pushTranscript(ui);
  expect(following(ui, key)).toBe(true);
  ui.sessionStream.bindRuntimeSession(key, "s_rollover");
  expect(following(ui, key)).toBe(false);
  release();
});

it("a history read that fails stops following (the pill never outlives the history it shows)", async () => {
  const { ui, setTranscript, key, release } = await stuckLane();
  await vi.advanceTimersByTimeAsync(14_000);
  await pushTranscript(ui);
  expect(following(ui, key)).toBe(true);
  setTranscript(new Error("Gateway saved history unavailable"));
  await pushTranscript(ui);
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
  const key = ui.sessionLaneKey("planner", authority);
  const release = ui.retainSessionObserver("planner", authority.sessionId, authority);
  await ui.bootstrapSession("planner", authority.sessionId, true, authority);
  await vi.advanceTimersByTimeAsync(14_000);
  await pushTranscript(ui);
  expect(following(ui, key)).toBe(true);
  const row = ui.sessionConversationRows("planner", "Supervisor", authority).find((item) => item.tool?.id === document.data.id);
  expect(row?.tool?.args).not.toBe("null");
  release();
});

type SavedDoc = { kind: string; data: Record<string, unknown> };

function savedHookEvent(revision: number, document: SavedDoc, when = 0) {
  const id = `nexus-hook:v1:${revision}`;
  return {
    id,
    occurrenceId: id,
    messageId: null,
    role: "evidence",
    when,
    text: `Saved evidence · ${document.kind}`,
    tool: null,
    evidence: {
      binding: { gateway, ...authority },
      recordingId: "rec-codex",
      nativeVersion: { fileIdentity: "file-codex", branchId: "main", revision: 1000 },
      kind: document.kind,
      label: "agent hook observation; Core storage and outcome not inferred",
      entry: {
        revision,
        ordinal: 0,
        branch_id: "main",
        record: {
          schema: "nexus.recording.hook.v1",
          kind: "nexus.recording.hook.v1",
          record_id: `hook_${revision}`,
          payload: { version: 1, binding: { gateway, ...authority }, event: { document } },
        },
      },
    },
  };
}

function setupCustom(options?: {
  memberAgent?: string;
  initialTail?: unknown;
  initialTranscript?: unknown;
}) {
  let tail: unknown = options?.initialTail ?? fixture.stuckTail;
  let transcript: unknown = options?.initialTranscript ?? {
    ...fixture.transcript,
    events: [],
    has_before: false,
    has_after: false,
  };
  const invoke = vi.fn(async (verb: string): Promise<unknown> => {
    if (verb === "status") return { configured: true, connected: true, gatewayUrl: gateway, recordingMode: "gateway" };
    if (verb === "members") return { members: [{ name: "planner", ...authority, agent: options?.memberAgent ?? "codex", presence: "online" }] };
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
  let pushSeq = 0;
  pushByUi.set(ui, async () => {
    listeners.get("session-stream")?.({
      session: "planner",
      gateway,
      agentId: authority.agentId,
      runtimeSessionId: authority.sessionId,
      op: "transcript_updated",
      latestSeq: ++pushSeq,
    });
    await flushTranscriptPush();
  });
  instances.push(ui);
  return {
    ui,
    setTail: (value: unknown) => { tail = value; },
    setTranscript: (value: unknown) => { transcript = value; },
  };
}

it("coalesces Codex split itemId text chunks (including whitespace and tool_call-interleaved chunks) into one row", async () => {
  vi.useFakeTimers();
  const chunks = [
    "[",
    "blocked] ",
    "Handoff](",
    "/home/super",
    "visor/Downloads/temp/task-audit",
    "/checker-wind",
    "-down-202",
    "61130.md",
    ") sent to Planner",
    "",
    " ",
    "\n",
    ". No locks held…",
  ];
  const itemId = "msg_codex_handoff_1";
  const savedEvents = [
    savedHookEvent(1, { kind: "user_input", data: { text: "Check Checker" } }, 10),
    ...chunks.slice(0, 8).map((text, idx) =>
      savedHookEvent(2 + idx, { kind: "text", data: { itemId, text } }, idx === 0 ? 20 : 0),
    ),
    savedHookEvent(10, { kind: "tool_call", data: { id: "exec-1", tool: "shell", status: "completed", input: { command: "ls" } } }, 30),
    ...chunks.slice(8).map((text, idx) =>
      savedHookEvent(11 + idx, { kind: "text", data: { itemId, text } }, 40 + idx),
    ),
    savedHookEvent(20, { kind: "turn_end", data: { reason: "completed" } }, 50),
  ];
  const { ui } = setupCustom({
    memberAgent: "codex",
    initialTail: { live: false, turnActive: false, events: [] },
    initialTranscript: {
      events: savedEvents,
      head: { root_id: "file-codex", revision: 20 },
      cursors: { before: null, after: null },
      has_before: false,
      has_after: false,
    },
  });
  await ui.store.refresh();
  const key = ui.sessionLaneKey("planner", authority);
  const release = ui.retainSessionObserver("planner", authority.sessionId, authority);
  await ui.bootstrapSession("planner", authority.sessionId, true, authority);
  await vi.advanceTimersByTimeAsync(14_000);
  await pushTranscript(ui);
  expect(following(ui, key)).toBe(true);

  const rows = ui.sessionConversationRows("planner", "Supervisor", authority);
  const agentTexts = rows.filter((row) => !row.mine && !row.tool && !row.channel);
  expect(agentTexts).toHaveLength(1);
  expect(agentTexts[0]?.body).toBe(chunks.join(""));
  expect(agentTexts[0]?.when).toBe(20);
  expect(agentTexts[0]?.messageId).toBeNull();
  expect(rows.filter((row) => row.tool).map((row) => row.tool!.id)).toEqual(["exec-1"]);
  release();
});

it("mixed saved/live tool anchor keeps the full coalesced split item without dropping chunks", async () => {
  const tool = { id: "shared-tool", name: "read", status: "success", args: "", result: "" };
  const saved = [
    savedHookEvent(1, { kind: "text", data: { itemId: "reply", text: "First chunk." } }, 10),
    savedHookEvent(2, { kind: "tool_call", data: tool }, 11),
    savedHookEvent(3, { kind: "text", data: { itemId: "reply", text: "Last " } }, 12),
    savedHookEvent(4, { kind: "text", data: { itemId: "reply", text: "chunk." } }, 13),
  ];
  const { ui } = setupCustom({
    memberAgent: "codex",
    initialTail: {
      live: true,
      turnActive: false,
      events: [
        { id: "observed-other", messageId: "other-reply", role: "agent", when: 9, text: "Observed overlap" },
        { id: "observed-tool", role: "tool", when: 11, text: "", tool },
      ],
    },
    initialTranscript: {
      events: saved,
      head: { root_id: "file-codex", revision: 4 },
      cursors: { before: null, after: null },
      has_before: false,
      has_after: false,
    },
  });
  await ui.store.refresh();
  const key = ui.sessionLaneKey("planner", authority);
  const release = ui.retainSessionObserver("planner", authority.sessionId, authority);
  try {
    await ui.bootstrapSession("planner", authority.sessionId, true, authority);
    expect(following(ui, key)).toBe(false);
    const rows = ui.sessionConversationRows("planner", "Supervisor", authority);
    expect(rows.some((row) => row.tool?.id === tool.id)).toBe(true);
    const projected = rows.filter((row) => !row.evidence && !row.tool && row.body !== "Observed overlap");
    expect(projected.map((row) => row.body)).toEqual(["First chunk.Last chunk."]);
  } finally {
    release();
  }
});

it("mixed saved/live tool anchors coalesce distinct itemIds per interval cleanly", async () => {
  const tool1 = { id: "shared-tool-1", name: "read", status: "success", args: "", result: "" };
  const tool2 = { id: "shared-tool-2", name: "bash", status: "success", args: "", result: "" };
  const saved = [
    savedHookEvent(1, { kind: "text", data: { itemId: "reply-prefix", text: "Prefix " } }, 10),
    savedHookEvent(2, { kind: "text", data: { itemId: "reply-prefix", text: "part." } }, 11),
    savedHookEvent(3, { kind: "tool_call", data: tool1 }, 12),
    savedHookEvent(4, { kind: "text", data: { itemId: "reply-mid", text: "Middle" } }, 13),
    savedHookEvent(5, { kind: "tool_call", data: tool2 }, 14),
    savedHookEvent(6, { kind: "text", data: { itemId: "reply-suffix", text: "Trailing " } }, 15),
    savedHookEvent(7, { kind: "text", data: { itemId: "reply-suffix", text: "suffix." } }, 16),
  ];
  const { ui } = setupCustom({
    memberAgent: "codex",
    initialTail: {
      live: true,
      turnActive: false,
      events: [
        { id: "observed-tool-1", role: "tool", when: 12, text: "", tool: tool1 },
        { id: "observed-mid", messageId: "reply-mid", role: "agent", when: 13, text: "Middle (observed live)" },
        { id: "observed-tool-2", role: "tool", when: 14, text: "", tool: tool2 },
      ],
    },
    initialTranscript: {
      events: saved,
      head: { root_id: "file-codex", revision: 7 },
      cursors: { before: null, after: null },
      has_before: false,
      has_after: false,
    },
  });
  await ui.store.refresh();
  const key = ui.sessionLaneKey("planner", authority);
  const release = ui.retainSessionObserver("planner", authority.sessionId, authority);
  try {
    await ui.bootstrapSession("planner", authority.sessionId, true, authority);
    expect(following(ui, key)).toBe(false);
    const rows = ui.sessionConversationRows("planner", "Supervisor", authority);
    const visibleTexts = rows.filter((row) => !row.evidence && !row.tool).map((row) => row.body);
    expect(visibleTexts).toEqual(["Prefix part.", "Middle (observed live)", "Trailing suffix."]);
  } finally {
    release();
  }
});

it("still coalesces split itemId chunks across a shared tool anchor when neither side overlaps live rows", async () => {
  const tool = { id: "shared-tool-clean", name: "read", status: "success", args: "", result: "" };
  const saved = [
    savedHookEvent(1, { kind: "text", data: { itemId: "reply", text: "First " } }, 10),
    savedHookEvent(2, { kind: "tool_call", data: tool }, 11),
    savedHookEvent(3, { kind: "text", data: { itemId: "reply", text: "second." } }, 12),
  ];
  const { ui } = setupCustom({
    memberAgent: "codex",
    initialTail: {
      live: true,
      turnActive: false,
      events: [{ id: "observed-tool", role: "tool", when: 11, text: "", tool }],
    },
    initialTranscript: {
      events: saved,
      head: { root_id: "file-codex", revision: 3 },
      cursors: { before: null, after: null },
      has_before: false,
      has_after: false,
    },
  });
  await ui.store.refresh();
  const release = ui.retainSessionObserver("planner", authority.sessionId, authority);
  try {
    await ui.bootstrapSession("planner", authority.sessionId, true, authority);
    const rows = ui.sessionConversationRows("planner", "Supervisor", authority);
    const visibleTexts = rows.filter((row) => !row.evidence && !row.tool).map((row) => row.body);
    expect(visibleTexts).toEqual(["First second."]);
  } finally {
    release();
  }
});

it("coalesces OpenCode split itemId text chunks both when followingHistory is true and false", async () => {
  vi.useFakeTimers();
  const itemId = "prt_opencode_1";
  const savedEvents = [
    savedHookEvent(1, { kind: "text", data: { itemId, text: "First " } }, 10),
    savedHookEvent(2, { kind: "text", data: { itemId, text: "OpenCode " } }, 11),
    savedHookEvent(3, { kind: "text", data: { itemId, text: "reply." } }, 12),
  ];
  const { ui, setTail } = setupCustom({
    memberAgent: "opencode",
    initialTail: { live: true, turnActive: false, events: [{ id: "live-later", role: "agent", when: 20, text: "Live tail" }] },
    initialTranscript: {
      events: savedEvents,
      head: { root_id: "file-codex", revision: 3 },
      cursors: { before: null, after: null },
      has_before: false,
      has_after: false,
    },
  });
  await ui.store.refresh();
  const key = ui.sessionLaneKey("planner", authority);
  const release = ui.retainSessionObserver("planner", authority.sessionId, authority);
  await ui.bootstrapSession("planner", authority.sessionId, true, authority);

  // followingHistory === false (e.g. reload/restart non-overlapping saved slice + live tail)
  expect(following(ui, key)).toBe(false);
  let rows = ui.sessionConversationRows("planner", "Supervisor", authority);
  expect(rows.filter((row) => !row.evidence && row.body !== "Live tail").map((row) => row.body)).toEqual([
    "First OpenCode reply.",
  ]);
  expect(rows.map((row) => row.body)).toEqual(["First OpenCode reply.", "Live tail"]);

  // followingHistory === true (live stream goes down)
  await vi.advanceTimersByTimeAsync(0);
  setTail({ live: false, turnActive: false, events: [] });
  await pushTranscript(ui);
  await vi.advanceTimersByTimeAsync(14_000);
  await pushTranscript(ui);
  expect(following(ui, key)).toBe(true);
  rows = ui.sessionConversationRows("planner", "Supervisor", authority);
  expect(rows.map((row) => row.body)).toEqual(["First OpenCode reply."]);
  release();
});

it("does not coalesce same-itemId chunks across an unread breaks gap or user_input boundary", async () => {
  const { ui } = setupCustom({ memberAgent: "codex" });
  await ui.store.refresh();
  const key = ui.sessionLaneKey("planner", authority);
  const firstWindow = [
    savedHookEvent(1, { kind: "text", data: { itemId: "msg_shared", text: "Before gap." } }, 10),
  ];
  ui.sessionStream.seed(key, firstWindow as never, false, 0, {
    canonicalRowIds: firstWindow.map((e) => e.id),
    canonicalContent: firstWindow as never,
    hasBefore: true,
    hasAfter: false,
    beforeCursor: { rowId: "c1" },
    headRootId: "file-codex",
    headRevision: 1,
  });
  const secondWindow = [
    savedHookEvent(10, { kind: "text", data: { itemId: "msg_shared", text: "After gap." } }, 20),
    savedHookEvent(11, { kind: "user_input", data: { text: "Prompt in between" } }, 30),
    savedHookEvent(12, { kind: "text", data: { itemId: "msg_shared", text: "After prompt." } }, 40),
  ];
  ui.sessionStream.seed(key, secondWindow as never, false, ui.sessionStream.getSnapshot(key).revision, {
    canonicalRowIds: secondWindow.map((e) => e.id),
    canonicalContent: secondWindow as never,
    hasBefore: true,
    hasAfter: false,
    beforeCursor: { rowId: "c10" },
    headRootId: "file-codex",
    headRevision: 12,
  });
  ui.sessionStream.setFollowingHistory(key, true);

  const rows = ui.sessionConversationRows("planner", "Supervisor", authority);
  expect(rows.map((row) => ({ body: row.body, mine: row.mine, gapBefore: Boolean(row.gapBefore) }))).toEqual([
    { body: "Before gap.", mine: false, gapBefore: false },
    { body: "After gap.", mine: false, gapBefore: true },
    { body: "Prompt in between", mine: true, gapBefore: false },
    { body: "After prompt.", mine: false, gapBefore: false },
  ]);
});

it("a raw mixed interval resets unkeyed compaction across an unread gap without duplicating the divider", async () => {
  const { ui } = setupCustom();
  await ui.store.refresh();
  const key = ui.sessionLaneKey("planner", authority);
  const tool = (id: string) => ({ id, name: "read", args: "", result: "" });
  const compact = (phase: string) => ({
    kind: "thinking",
    data: { phase, status: "compaction", source: "legacy", trigger: "auto", text: "" },
  });
  const first = [
    savedHookEvent(1, compact("pre"), 10),
    savedHookEvent(2, { kind: "tool_call", data: tool("anchor-a") }, 20),
  ];
  const second = [
    savedHookEvent(20, { kind: "text", data: { text: "Raw gap boundary" } }, 30),
    savedHookEvent(21, { kind: "tool_call", data: tool("anchor-b") }, 40),
    savedHookEvent(22, compact("post"), 50),
    savedHookEvent(23, { kind: "text", data: { itemId: "after-gap", text: "Projected after anchor." } }, 60),
  ];
  ui.sessionStream.seed(key, first as never, false, 0, {
    canonicalRowIds: first.map((e) => e.id),
    canonicalContent: first as never,
    hasBefore: true,
    beforeCursor: { rowId: "first" },
    headRootId: "file-codex",
    headRevision: 2,
  });
  const live = [
    { id: "tool-a", role: "agent", when: 20, text: "", tool: tool("anchor-a") },
    { id: "live-overlap", role: "agent", when: 31, text: "Live overlap" },
    { id: "tool-b", role: "agent", when: 40, text: "", tool: tool("anchor-b") },
  ];
  ui.sessionStream.seed(key, [...second, ...live] as never, false, ui.sessionStream.getSnapshot(key).revision, {
    canonicalRowIds: second.map((e) => e.id),
    canonicalContent: second as never,
    liveRowIds: ["tool:anchor-a", "live-overlap", "tool:anchor-b"],
    hasBefore: true,
    beforeCursor: { rowId: "second" },
    headRootId: "file-codex",
    headRevision: 23,
  });
  const rows = ui.sessionConversationRows("planner", "Supervisor", authority);
  expect(rows.filter((r) => r.gapBefore)).toHaveLength(1);
  expect(rows.find((r) => r.body === "Raw gap boundary" && r.gapBefore)).toBeDefined();
  expect(rows.filter((r) => r.channel === "compaction").map((r) => r.compaction?.phase)).toEqual(["started"]);
  const projected = rows.find((r) => r.body === "Projected after anchor.");
  expect(projected).toBeDefined();
  expect(Boolean(projected?.gapBefore)).toBe(false);
});

it("coalesces thinking chunks by itemId separately from text chunks sharing the same itemId", async () => {
  const { ui } = setupCustom({ memberAgent: "opencode" });
  await ui.store.refresh();
  const key = ui.sessionLaneKey("planner", authority);
  const sharedId = "item_shared_42";
  const events = [
    savedHookEvent(1, { kind: "thinking", data: { itemId: sharedId, text: "Think" } }, 10),
    savedHookEvent(2, { kind: "thinking", data: { itemId: sharedId, text: " " } }, 11),
    savedHookEvent(3, { kind: "thinking", data: { itemId: sharedId, text: "harder." } }, 12),
    savedHookEvent(4, { kind: "text", data: { itemId: sharedId, text: "Final " } }, 13),
    savedHookEvent(5, { kind: "text", data: { itemId: sharedId, text: "answer." } }, 14),
  ];
  ui.sessionStream.seed(key, events as never, false);
  // Both followingHistory === false and followingHistory === true project non-empty thinking (reasoning) and text.
  for (const following of [false, true]) {
    ui.sessionStream.setFollowingHistory(key, following);
    const rows = ui.sessionConversationRows("planner", "Supervisor", authority);
    expect(rows.map((row) => ({ channel: row.channel ?? null, body: row.body }))).toEqual([
      { channel: "reasoning", body: "Think harder." },
      { channel: null, body: "Final answer." },
    ]);
  }
});

it("waitingRequestContext returns the full coalesced reply instead of only the final fragment", async () => {
  const itemId = "msg_codex_ctx";
  const savedEvents = [
    savedHookEvent(1, { kind: "user_input", data: { text: "Summarize status" } }, 10),
    savedHookEvent(2, { kind: "text", data: { itemId, text: "All checks " } }, 20),
    savedHookEvent(3, { kind: "text", data: { itemId, text: "passed cleanly." } }, 21),
  ];
  const { ui } = setupCustom({
    memberAgent: "codex",
    initialTranscript: {
      events: savedEvents,
      head: { root_id: "file-codex", revision: 3 },
      cursors: { before: null, after: null },
      has_before: false,
      has_after: false,
    },
  });
  await ui.store.refresh();

  const context = await ui.waitingRequestContext("planner", { ...authority, gatewayUrl: gateway }, Date.now());
  expect(context.lastMessage).toBe("All checks passed cleanly.");
  expect(context.steps).toEqual([
    { kind: "user", text: "Summarize status" },
    { kind: "agent", text: "All checks passed cleanly." },
  ]);
});

it("keeps a compacting Claude session live when observe_tail returns channel=compaction rows", async () => {
  vi.useFakeTimers();
  const savedEvents = [
    savedHookEvent(1, { kind: "tool_call", data: { id: "tool-pre", tool: "Bash", status: "completed" } }, 10),
  ];
  const { ui } = setupCustom({
    memberAgent: "claude",
    initialTail: {
      live: true,
      turnActive: true,
      events: [
        {
          id: "tool:tool-pre",
          role: "tool",
          when: 10,
          text: "",
          tool: { id: "tool-pre", name: "Bash", status: "done", args: "{}", result: "ok" },
        },
        {
          id: "compaction:claude-hook:cmp-live-1",
          occurrenceId: "compaction:claude-hook:cmp-live-1",
          messageId: null,
          role: "system",
          channel: "compaction",
          from: null,
          when: 20,
          text: "",
          compaction: {
            operationId: "cmp-live-1",
            phase: "started",
            source: "claude-hook",
            trigger: "auto",
            startedAt: 20,
          },
        },
      ],
    },
    initialTranscript: {
      events: savedEvents,
      head: { root_id: "file-claude", revision: 1 },
      cursors: { before: null, after: null },
      has_before: false,
      has_after: false,
    },
  });
  await ui.store.refresh();
  const key = ui.sessionLaneKey("planner", authority);
  const release = ui.retainSessionObserver("planner", authority.sessionId, authority);
  await ui.bootstrapSession("planner", authority.sessionId, true, authority);
  await vi.advanceTimersByTimeAsync(14_000);

  expect(following(ui, key)).toBe(false);
  const rows = ui.sessionConversationRows("planner", "Supervisor", authority);
  const compactionRow = rows.find((row) => row.channel === "compaction");
  expect(compactionRow).toMatchObject({
    channel: "compaction",
    compaction: {
      operationId: "cmp-live-1",
      phase: "started",
      source: "claude-hook",
      trigger: "auto",
      startedAt: 20,
    },
  });
  release();
});

it("unanchored live[0]/live[last] reasoning rows never drop saved history prefix or newer saved replies in chatContract", async () => {
  const anchorTool = { id: "tool-anchor", name: "Bash", status: "completed", args: "{}", result: "ok" };
  const savedEvents = [
    savedHookEvent(1, { kind: "user_input", data: { clientMessageId: "u-old", text: "Earlier prompt" } }, 10),
    savedHookEvent(2, { kind: "text", data: { itemId: "old-reply", text: "Earlier saved reply that must stay visible" } }, 11),
    savedHookEvent(3, { kind: "turn_end", data: {} }, 12),
    savedHookEvent(4, { kind: "tool_call", data: anchorTool }, 20),
    savedHookEvent(5, { kind: "text", data: { itemId: "new-reply", text: "Newest saved reply after reasoning" } }, 22),
  ];
  const { ui } = setupCustom({
    memberAgent: "codex",
    initialTail: {
      live: true,
      turnActive: false,
      events: [
        { id: "live-reason-0", role: "agent", channel: "reasoning", when: 19, text: "Thinking before tool" },
        { id: "tool:tool-anchor", role: "tool", when: 20, text: "", tool: anchorTool },
        { id: "live-reason-last", role: "agent", channel: "reasoning", when: 21, text: "Thinking after tool" },
      ],
    },
    initialTranscript: {
      events: savedEvents,
      head: { root_id: "file-keeper", revision: 5 },
      cursors: { before: null, after: null },
      has_before: false,
      has_after: false,
    },
  });
  await ui.store.refresh();
  const key = ui.sessionLaneKey("planner", authority);
  const release = ui.retainSessionObserver("planner", authority.sessionId, authority);
  try {
    await ui.bootstrapSession("planner", authority.sessionId, true, authority);
    expect(following(ui, key)).toBe(false);
    const rows = ui.sessionConversationRows("planner", "Supervisor", authority);
    const contract = buildNexusChatContract({
      chatPlane: createChatPlaneContract(),
      mode: "session",
      target: "planner",
      operatorName: "Supervisor",
      inFlight: false,
      onSubmit: async () => undefined,
      rows,
    });
    const visibleTexts = contract.core.transcript.rows.flatMap((row) =>
      row.kind === "message" && "content" in row && row.renderKind !== "provider_reasoning"
        ? [row.content]
        : [],
    );
    expect(visibleTexts).toEqual([
      "Earlier prompt",
      "Earlier saved reply that must stay visible",
      "Newest saved reply after reasoning",
    ]);
  } finally {
    release();
  }
});

it("multi-turn prefix and suffix keep earlier and newer saved turns visible around visible live rows", async () => {
  const anchorTool = { id: "tool-mid", name: "Read", status: "completed", args: "{}", result: "ok" };
  const savedEvents = [
    savedHookEvent(1, { kind: "user_input", data: { clientMessageId: "u-1", text: "Turn 1 prompt" } }, 10),
    savedHookEvent(2, { kind: "text", data: { itemId: "r-1", text: "Turn 1 reply" } }, 11),
    savedHookEvent(3, { kind: "turn_end", data: {} }, 12),
    savedHookEvent(4, { kind: "text", data: { itemId: "r-pre", text: "Immediate pre-anchor saved" } }, 19),
    savedHookEvent(5, { kind: "tool_call", data: anchorTool }, 20),
    savedHookEvent(6, { kind: "text", data: { itemId: "r-post", text: "Immediate post-anchor saved" } }, 21),
    savedHookEvent(7, { kind: "turn_end", data: {} }, 22),
    savedHookEvent(8, { kind: "user_input", data: { clientMessageId: "u-2", text: "Turn 3 prompt" } }, 30),
    savedHookEvent(9, { kind: "text", data: { itemId: "r-3", text: "Turn 3 saved reply" } }, 31),
  ];
  const { ui } = setupCustom({
    memberAgent: "codex",
    initialTail: {
      live: true,
      turnActive: false,
      events: [
        { id: "live-pre", messageId: "r-pre", role: "agent", when: 19, text: "Immediate pre-anchor saved (longer live)" },
        { id: "tool:tool-mid", role: "tool", when: 20, text: "", tool: anchorTool },
        { id: "live-post", messageId: "r-post", role: "agent", when: 21, text: "Immediate post-anchor saved (longer live)" },
      ],
    },
    initialTranscript: {
      events: savedEvents,
      head: { root_id: "file-keeper", revision: 9 },
      cursors: { before: null, after: null },
      has_before: false,
      has_after: false,
    },
  });
  await ui.store.refresh();
  const release = ui.retainSessionObserver("planner", authority.sessionId, authority);
  try {
    await ui.bootstrapSession("planner", authority.sessionId, true, authority);
    const rows = ui.sessionConversationRows("planner", "Supervisor", authority);
    const contract = buildNexusChatContract({
      chatPlane: createChatPlaneContract(),
      mode: "session",
      target: "planner",
      operatorName: "Supervisor",
      inFlight: false,
      onSubmit: async () => undefined,
      rows,
    });
    const visibleTexts = contract.core.transcript.rows.flatMap((row) =>
      row.kind === "message" && "content" in row && row.renderKind !== "provider_reasoning"
        ? [row.content]
        : [],
    );
    expect(visibleTexts).toEqual([
      "Turn 1 prompt",
      "Turn 1 reply",
      "Immediate pre-anchor saved (longer live)",
      "Immediate post-anchor saved (longer live)",
      "Turn 3 prompt",
      "Turn 3 saved reply",
    ]);
  } finally {
    release();
  }
});

it("followSavedHistory activates when live=true and liveAgent=true but saved has a newer tool call", async () => {
  vi.useFakeTimers();
  const oldTool = { id: "tool-1", name: "Read", status: "completed", args: "{}", result: "ok" };
  const newTool = { id: "tool-2", name: "Bash", status: "completed", args: "{}", result: "done" };
  const savedEvents = [
    savedHookEvent(1, { kind: "tool_call", data: oldTool }, 10),
    savedHookEvent(2, { kind: "tool_call", data: newTool }, 20),
    savedHookEvent(3, { kind: "text", data: { itemId: "r-new", text: "Saved reply ahead of live" } }, 21),
  ];
  const { ui, setTail } = setupCustom({
    memberAgent: "codex",
    initialTail: {
      live: true,
      turnActive: false,
      tailAgentSeen: true,
      probedToolId: "tool-2",
      tailHasProbedTool: false,
      events: [
        { id: "tool:tool-1", role: "tool", when: 10, text: "", tool: oldTool },
        { id: "live-old-msg", role: "agent", when: 11, text: "Earlier live message" },
      ],
    },
    initialTranscript: {
      events: savedEvents,
      head: { root_id: "file-keeper", revision: 3 },
      cursors: { before: null, after: null },
      has_before: false,
      has_after: false,
    },
  });
  await ui.store.refresh();
  const key = ui.sessionLaneKey("planner", authority);
  const release = ui.retainSessionObserver("planner", authority.sessionId, authority);
  try {
    await ui.bootstrapSession("planner", authority.sessionId, true, authority);
    await vi.advanceTimersByTimeAsync(4_000);
    await pushTranscript(ui);
    expect(following(ui, key)).toBe(false);

    await vi.advanceTimersByTimeAsync(10_000);
    await pushTranscript(ui);
    expect(following(ui, key)).toBe(true);
    const rows = ui.sessionConversationRows("planner", "Supervisor", authority);
    expect(rows.some((row) => row.body === "Saved reply ahead of live")).toBe(true);

    // Once the connected live stream catches up to tool-2, it returns to live.
    setTail({
      live: true,
      turnActive: false,
      tailAgentSeen: true,
      probedToolId: "tool-2",
      tailHasProbedTool: true,
      events: [{ id: "tool:tool-2", role: "tool", when: 20, text: "", tool: newTool }],
    });
    await pushTranscript(ui);
    expect(following(ui, key)).toBe(false);
  } finally {
    release();
  }
});

it("followSavedHistory stays live when live already passed the newest saved tool via a later user input", async () => {
  vi.useFakeTimers();
  const oldTool = { id: "tool-old", name: "Read", status: "completed", args: "{}", result: "ok" };
  const savedEvents = [
    savedHookEvent(1, { kind: "tool_call", data: oldTool }, 10),
    savedHookEvent(2, { kind: "user_input", data: { clientMessageId: "u-later", text: "Later prompt" } }, 20),
    savedHookEvent(3, { kind: "text", data: { itemId: "r-later", text: "Later reply" } }, 21),
  ];
  const { ui } = setupCustom({
    memberAgent: "codex",
    initialTail: {
      live: true,
      turnActive: false,
      tailRevision: "rev-later",
      tailAgentSeen: true,
      probedToolId: "tool-old",
      tailHasProbedTool: false,
      events: [
        { id: "op-later", messageId: "u-later", role: "operator", when: 20, text: "Later prompt" },
        { id: "ag-later", role: "agent", when: 21, text: "Later reply" },
      ],
    },
    initialTranscript: {
      events: savedEvents,
      head: { root_id: "file-keeper", revision: 3 },
      cursors: { before: null, after: null },
      has_before: false,
      has_after: false,
    },
  });
  await ui.store.refresh();
  const key = ui.sessionLaneKey("planner", authority);
  const release = ui.retainSessionObserver("planner", authority.sessionId, authority);
  try {
    await ui.bootstrapSession("planner", authority.sessionId, true, authority);
    await vi.advanceTimersByTimeAsync(14_000);
    expect(following(ui, key)).toBe(false);
  } finally {
    release();
  }
});

it("healthy connected stream keeps fresh unrecorded live prompt/reply when old saved tool fell off replay", async () => {
  vi.useFakeTimers();
  const oldTool = { id: "tool-old-1", name: "Read", status: "completed", args: "{}", result: "ok" };
  const savedEvents = [
    savedHookEvent(1, { kind: "tool_call", data: oldTool }, 10),
    savedHookEvent(2, { kind: "text", data: { itemId: "old-r", text: "Old saved answer" } }, 11),
    savedHookEvent(3, { kind: "turn_end", data: {} }, 12),
  ];
  const { ui } = setupCustom({
    memberAgent: "codex",
    initialTail: {
      live: true,
      turnActive: false,
      tailRevision: "rev-fresh",
      tailAgentSeen: true,
      probedToolId: "tool-old-1",
      tailHasProbedTool: false,
      events: [
        { id: "live-prompt-fresh", messageId: "u-fresh-unrecorded", role: "operator", when: 500, text: "Fresh live prompt" },
        { id: "live-reply-fresh", role: "agent", when: 501, text: "Fresh live reply", settled: true },
      ],
    },
    initialTranscript: {
      events: savedEvents,
      head: { root_id: "file-keeper", revision: 3 },
      cursors: { before: null, after: null },
      has_before: false,
      has_after: false,
    },
  });
  await ui.store.refresh();
  const key = ui.sessionLaneKey("planner", authority);
  const release = ui.retainSessionObserver("planner", authority.sessionId, authority);
  try {
    await ui.bootstrapSession("planner", authority.sessionId, true, authority);
    await vi.advanceTimersByTimeAsync(14_000);
    expect(following(ui, key)).toBe(false);
    const rows = ui.sessionConversationRows("planner", "Supervisor", authority);
    const contract = buildNexusChatContract({
      chatPlane: createChatPlaneContract(),
      mode: "session",
      target: "planner",
      operatorName: "Supervisor",
      inFlight: false,
      onSubmit: async () => undefined,
      rows,
    });
    const visibleTexts = contract.core.transcript.rows.flatMap((row) =>
      row.kind === "message" && "content" in row && row.renderKind !== "provider_reasoning"
        ? [row.content]
        : [],
    );
    expect(visibleTexts).toEqual(["Old saved answer", "Fresh live prompt", "Fresh live reply"]);
  } finally {
    release();
  }
});

it("preserves separate saved-only turns inside a bounded interior overlap between shared prompts", async () => {
  const savedEvents = [
    savedHookEvent(1, { kind: "user_input", data: { clientMessageId: "u-a", text: "Prompt A" } }, 10),
    savedHookEvent(2, { kind: "text", data: { itemId: "r-a", text: "Reply A" } }, 11),
    savedHookEvent(3, { kind: "turn_end", data: {} }, 12),
    savedHookEvent(4, { kind: "user_input", data: { clientMessageId: "u-b", text: "Prompt B" } }, 20),
    savedHookEvent(5, { kind: "text", data: { itemId: "r-b", text: "Reply B" } }, 21),
    savedHookEvent(6, { kind: "turn_end", data: {} }, 22),
    savedHookEvent(7, { kind: "user_input", data: { clientMessageId: "u-c", text: "Prompt C" } }, 30),
  ];
  const { ui } = setupCustom({
    memberAgent: "codex",
    initialTail: {
      live: true,
      turnActive: false,
      events: [
        { id: "live-a", messageId: "u-a", role: "operator", when: 10, text: "Prompt A" },
        { id: "live-ra", messageId: "r-a", role: "agent", when: 11, text: "Reply A" },
        { id: "live-c", messageId: "u-c", role: "operator", when: 30, text: "Prompt C" },
      ],
    },
    initialTranscript: {
      events: savedEvents,
      head: { root_id: "file-keeper", revision: 7 },
      cursors: { before: null, after: null },
      has_before: false,
      has_after: false,
    },
  });
  await ui.store.refresh();
  const release = ui.retainSessionObserver("planner", authority.sessionId, authority);
  try {
    await ui.bootstrapSession("planner", authority.sessionId, true, authority);
    const rows = ui.sessionConversationRows("planner", "Supervisor", authority);
    const contract = buildNexusChatContract({
      chatPlane: createChatPlaneContract(),
      mode: "session",
      target: "planner",
      operatorName: "Supervisor",
      inFlight: false,
      onSubmit: async () => undefined,
      rows,
    });
    const visibleTexts = contract.core.transcript.rows.flatMap((row) =>
      row.kind === "message" && "content" in row && row.renderKind !== "provider_reasoning"
        ? [row.content]
        : [],
    );
    expect(visibleTexts).toEqual(["Prompt A", "Reply A", "Prompt B", "Reply B", "Prompt C"]);
  } finally {
    release();
  }
});

it("completed tool-free saved turn repairs a partial live reply without duplicating or hiding the final answer", async () => {
  vi.useFakeTimers();
  const savedEvents = [
    savedHookEvent(1, { kind: "user_input", data: { clientMessageId: "u-final", text: "Explain fix" } }, 10),
    savedHookEvent(2, { kind: "text", data: { itemId: "r-final", text: "Complete final saved answer." } }, 11),
    savedHookEvent(3, { kind: "turn_end", data: {} }, 12),
  ];
  const variants: Array<{ turnActive: boolean; settled?: boolean }> = [
    { turnActive: false, settled: false },
    { turnActive: true },
    { turnActive: false },
  ];
  for (const variant of variants) {
    const { ui } = setupCustom({
      memberAgent: "codex",
      initialTail: {
        live: true,
        turnActive: variant.turnActive,
        events: [
          { id: "live-u", messageId: "u-final", role: "operator", when: 10, text: "Explain fix" },
          {
            id: "live-partial",
            messageId: "r-final",
            role: "agent",
            when: 11,
            text: "Complete final",
            ...(variant.settled !== undefined ? { settled: variant.settled } : {}),
          },
        ],
      },
      initialTranscript: {
        events: savedEvents,
        head: { root_id: "file-keeper", revision: 3 },
        cursors: { before: null, after: null },
        has_before: false,
        has_after: false,
      },
    });
    await ui.store.refresh();
    const release = ui.retainSessionObserver("planner", authority.sessionId, authority);
    try {
      await ui.bootstrapSession("planner", authority.sessionId, true, authority);
      for (const advanceMs of [0, 14_000]) {
        if (advanceMs > 0) {
          await vi.advanceTimersByTimeAsync(advanceMs);
          await pushTranscript(ui);
        }
        const rows = ui.sessionConversationRows("planner", "Supervisor", authority);
        const contract = buildNexusChatContract({
          chatPlane: createChatPlaneContract(),
          mode: "session",
          target: "planner",
          operatorName: "Supervisor",
          inFlight: false,
          onSubmit: async () => undefined,
          rows,
        });
        const visibleTexts = contract.core.transcript.rows.flatMap((row) =>
          row.kind === "message" && "content" in row && row.renderKind !== "provider_reasoning"
            ? [row.content]
            : [],
        );
        expect(visibleTexts).toEqual(["Explain fix", "Complete final saved answer."]);
      }
    } finally {
      release();
    }
  }
});

it("shared tool completion never splits the suffix or duplicates the final reply", async () => {
  const toolStart = { id: "tool-x", name: "Bash", status: "running", args: "ls", result: "" };
  const toolDone = { id: "tool-x", name: "Bash", status: "completed", args: "ls", result: "ok" };
  for (const withTurnEnd of [true, false]) {
    const savedEvents = [
      savedHookEvent(1, { kind: "tool_call", data: toolStart }, 10),
      savedHookEvent(2, { kind: "tool_call", data: toolDone }, 11),
      savedHookEvent(3, { kind: "text", data: { itemId: "r-x", text: "Final reply once." } }, 12),
      ...(withTurnEnd ? [savedHookEvent(4, { kind: "turn_end", data: {} }, 13)] : []),
    ];
    const { ui } = setupCustom({
      memberAgent: "codex",
      initialTail: {
        live: true,
        turnActive: false,
        events: [
          { id: "live-tool-x", role: "tool", when: 11, text: "", tool: toolDone },
          { id: "live-reply-x", messageId: "r-x", role: "agent", when: 12, text: "Final reply once.", settled: true },
        ],
      },
      initialTranscript: {
        events: savedEvents,
        head: { root_id: "file-keeper", revision: savedEvents.length },
        cursors: { before: null, after: null },
        has_before: false,
        has_after: false,
      },
    });
    await ui.store.refresh();
    const release = ui.retainSessionObserver("planner", authority.sessionId, authority);
    try {
      await ui.bootstrapSession("planner", authority.sessionId, true, authority);
      const rows = ui.sessionConversationRows("planner", "Supervisor", authority);
      const contract = buildNexusChatContract({
        chatPlane: createChatPlaneContract(),
        mode: "session",
        target: "planner",
        operatorName: "Supervisor",
        inFlight: false,
        onSubmit: async () => undefined,
        rows,
      });
      const visibleTexts = contract.core.transcript.rows.flatMap((row) =>
        row.kind === "message" && "content" in row && row.renderKind !== "provider_reasoning"
          ? [row.content]
          : [],
      );
      expect(visibleTexts).toEqual(["Final reply once."]);
      expect(rows.filter((r) => r.tool?.id === "tool-x")).toHaveLength(1);
    } finally {
      release();
    }
  }
});

it("exits saved-history fallback as soon as a connected live tail delivers fresh unrecorded prompt/reply without the old saved tool", async () => {
  vi.useFakeTimers();
  const oldTool = { id: "tool-old-fallback", name: "Read", status: "completed", args: "{}", result: "ok" };
  const savedEvents = [
    savedHookEvent(1, { kind: "tool_call", data: oldTool }, 10),
    savedHookEvent(2, { kind: "text", data: { itemId: "old-r", text: "Old saved answer" } }, 11),
    savedHookEvent(3, { kind: "turn_end", data: {} }, 12),
  ];
  const { ui, setTail } = setupCustom({
    memberAgent: "codex",
    initialTail: {
      live: false,
      turnActive: false,
      tailAgentSeen: false,
      events: [],
    },
    initialTranscript: {
      events: savedEvents,
      head: { root_id: "file-keeper", revision: 3 },
      cursors: { before: null, after: null },
      has_before: false,
      has_after: false,
    },
  });
  await ui.store.refresh();
  const key = ui.sessionLaneKey("planner", authority);
  const release = ui.retainSessionObserver("planner", authority.sessionId, authority);
  try {
    await ui.bootstrapSession("planner", authority.sessionId, true, authority);
    await vi.advanceTimersByTimeAsync(14_000);
    await pushTranscript(ui);
    expect(following(ui, key)).toBe(true);

    // Live stream recovers with a fresh unrecorded prompt & reply (old tool fell off bounded replay).
    setTail({
      live: true,
      turnActive: false,
      tailRevision: "rev-resumed-fresh",
      tailAgentSeen: true,
      probedToolId: oldTool.id,
      tailHasProbedTool: false,
      events: [
        { id: "live-u-resumed", messageId: "u-resumed-fresh", role: "operator", when: 500, text: "Fresh resumed prompt" },
        { id: "live-a-resumed", role: "agent", when: 501, text: "Fresh resumed reply", settled: true },
      ],
    });
    await pushTranscript(ui);
    expect(following(ui, key)).toBe(false);

    const rows = ui.sessionConversationRows("planner", "Supervisor", authority);
    const contract = buildNexusChatContract({
      chatPlane: createChatPlaneContract(),
      mode: "session",
      target: "planner",
      operatorName: "Supervisor",
      inFlight: false,
      onSubmit: async () => undefined,
      rows,
    });
    const visibleTexts = contract.core.transcript.rows.flatMap((row) =>
      row.kind === "message" && "content" in row && row.renderKind !== "provider_reasoning"
        ? [row.content]
        : [],
    );
    expect(visibleTexts).toEqual(["Old saved answer", "Fresh resumed prompt", "Fresh resumed reply"]);
  } finally {
    release();
  }
});

it("a settled live message bracket never hides a second saved response before turn_end", async () => {
  vi.useFakeTimers();
  const savedAfterPrompt = [
    savedHookEvent(1, { kind: "user_input", data: { clientMessageId: "u-two", text: "Do both parts" } }, 10),
    savedHookEvent(2, { kind: "text", data: { itemId: "m-1", text: "First response" } }, 11),
    savedHookEvent(3, { kind: "text", data: { itemId: "m-2", text: "Second response" } }, 12),
    savedHookEvent(4, { kind: "turn_end", data: {} }, 13),
  ];
  const { ui } = setupCustom({
    memberAgent: "codex",
    initialTail: {
      live: true,
      turnActive: false,
      events: [
        { id: "live-u-two", messageId: "u-two", role: "operator", when: 10, text: "Do both parts" },
        { id: "live-m-1", messageId: "m-1", role: "agent", when: 11, text: "First response", settled: true },
      ],
    },
    initialTranscript: {
      events: savedAfterPrompt,
      head: { root_id: "file-keeper", revision: 4 },
      cursors: { before: null, after: null },
      has_before: false,
      has_after: false,
    },
  });
  await ui.store.refresh();
  const release = ui.retainSessionObserver("planner", authority.sessionId, authority);
  try {
    await ui.bootstrapSession("planner", authority.sessionId, true, authority);
    for (const advanceMs of [0, 14_000]) {
      if (advanceMs > 0) {
        await vi.advanceTimersByTimeAsync(advanceMs);
        await pushTranscript(ui);
      }
      const rows = ui.sessionConversationRows("planner", "Supervisor", authority);
      const contract = buildNexusChatContract({
        chatPlane: createChatPlaneContract(),
        mode: "session",
        target: "planner",
        operatorName: "Supervisor",
        inFlight: false,
        onSubmit: async () => undefined,
        rows,
      });
      const visibleTexts = contract.core.transcript.rows.flatMap((row) =>
        row.kind === "message" && "content" in row && row.renderKind !== "provider_reasoning"
          ? [row.content]
          : [],
      );
      expect(visibleTexts).toEqual(["Do both parts", "First response", "Second response"]);
    }
  } finally {
    release();
  }

  // Also verify multi-message turn completion after a shared tool_call anchor.
  const tool = { id: "tool-two", name: "Bash", status: "completed", args: "ls", result: "ok" };
  const savedAfterTool = [
    savedHookEvent(1, { kind: "tool_call", data: tool }, 10),
    savedHookEvent(2, { kind: "text", data: { itemId: "t-1", text: "First after tool" } }, 11),
    savedHookEvent(3, { kind: "text", data: { itemId: "t-2", text: "Second after tool" } }, 12),
    savedHookEvent(4, { kind: "turn_end", data: {} }, 13),
  ];
  const { ui: ui2 } = setupCustom({
    memberAgent: "codex",
    initialTail: {
      live: true,
      turnActive: false,
      events: [
        { id: "live-tool-two", role: "tool", when: 10, text: "", tool },
        { id: "live-t-1", messageId: "t-1", role: "agent", when: 11, text: "First after tool", settled: true },
      ],
    },
    initialTranscript: {
      events: savedAfterTool,
      head: { root_id: "file-keeper", revision: 4 },
      cursors: { before: null, after: null },
      has_before: false,
      has_after: false,
    },
  });
  await ui2.store.refresh();
  const release2 = ui2.retainSessionObserver("planner", authority.sessionId, authority);
  try {
    await ui2.bootstrapSession("planner", authority.sessionId, true, authority);
    const rows = ui2.sessionConversationRows("planner", "Supervisor", authority);
    const contract = buildNexusChatContract({
      chatPlane: createChatPlaneContract(),
      mode: "session",
      target: "planner",
      operatorName: "Supervisor",
      inFlight: false,
      onSubmit: async () => undefined,
      rows,
    });
    const visibleTexts = contract.core.transcript.rows.flatMap((row) =>
      row.kind === "message" && "content" in row && row.renderKind !== "provider_reasoning"
        ? [row.content]
        : [],
    );
    expect(visibleTexts).toEqual(["First after tool", "Second after tool"]);
  } finally {
    release2();
  }
});

it("a saved turn_end across an unread gap never erases a witnessed settled live response", async () => {
  const { ui } = setupCustom({ memberAgent: "codex" });
  await ui.store.refresh();
  const key = ui.sessionLaneKey("planner", authority);
  const window1 = [
    savedHookEvent(1, { kind: "user_input", data: { clientMessageId: "u-gap", text: "Shared question" } }, 10),
    savedHookEvent(2, { kind: "text", data: { itemId: "r-1", text: "First response" } }, 11),
  ];
  ui.sessionStream.seed(key, window1 as never, false, 0, {
    canonicalRowIds: window1.map((e) => e.id),
    canonicalContent: window1 as never,
    hasBefore: false,
    hasAfter: false,
    beforeCursor: null,
    headRootId: "file-gap",
    headRevision: 2,
  });
  const window2 = [
    savedHookEvent(20, { kind: "turn_end", data: {} }, 20),
  ];
  const live = [
    { id: "u-gap", messageId: "u-gap", role: "operator", when: 10, text: "Shared question", settled: true },
    { id: "live-r-1", messageId: "r-1", role: "agent", when: 11, text: "First response", settled: true },
    { id: "live-r-2", messageId: "r-2", role: "agent", when: 12, text: "Complete live response", settled: true },
  ];
  ui.sessionStream.seed(
    key,
    [...window2, ...live] as never,
    false,
    ui.sessionStream.getSnapshot(key).revision,
    {
      canonicalRowIds: window2.map((e) => e.id),
      canonicalContent: window2 as never,
      liveRowIds: live.map((e) => e.id),
      hasBefore: true,
      hasAfter: false,
      beforeCursor: { rowId: "20:20" },
      headRootId: "file-gap",
      headRevision: 20,
    },
  );
  // Confirm the store recorded the unread gap on the saved turn_end itself.
  expect(ui.sessionStream.historyBreaks(key).has(window2[0]!.id)).toBe(true);

  const rows = ui.sessionConversationRows("planner", "Supervisor", authority);
  const contract = buildNexusChatContract({
    chatPlane: createChatPlaneContract(),
    mode: "session",
    target: "planner",
    operatorName: "Supervisor",
    inFlight: false,
    onSubmit: async () => undefined,
    rows,
  });
  const visibleTexts = contract.core.transcript.rows.flatMap((row) =>
    row.kind === "message" && "content" in row && row.renderKind !== "provider_reasoning"
      ? [row.content]
      : [],
  );
  expect(visibleTexts).toEqual(["Shared question", "First response", "Complete live response"]);
});

it("keeps a saved reply at the start of an unread gap after live responses and preserves divider placement", async () => {
  const { ui } = setupCustom({ memberAgent: "codex" });
  await ui.store.refresh();
  const key = ui.sessionLaneKey("planner", authority);
  const window1 = [
    savedHookEvent(1, { kind: "user_input", data: { clientMessageId: "u-gap", text: "Shared question" } }, 10),
    savedHookEvent(2, { kind: "text", data: { itemId: "r-1", text: "First response" } }, 11),
  ];
  ui.sessionStream.seed(key, window1 as never, false, 0, {
    canonicalRowIds: window1.map((e) => e.id),
    canonicalContent: window1 as never,
    hasBefore: false,
    hasAfter: false,
    beforeCursor: null,
    headRootId: "file-gap",
    headRevision: 2,
  });
  const window2 = [
    savedHookEvent(19, { kind: "text", data: { itemId: "new-saved", text: "Saved-only after gap" } }, 19),
    savedHookEvent(20, { kind: "turn_end", data: {} }, 20),
  ];
  const live = [
    { id: "u-gap", messageId: "u-gap", role: "operator", when: 10, text: "Shared question", settled: true },
    { id: "live-r-1", messageId: "r-1", role: "agent", when: 11, text: "First response", settled: true },
    { id: "live-r-2", messageId: "r-2", role: "agent", when: 12, text: "Complete live response", settled: true },
  ];
  ui.sessionStream.seed(
    key,
    [...window2, ...live] as never,
    false,
    ui.sessionStream.getSnapshot(key).revision,
    {
      canonicalRowIds: window2.map((e) => e.id),
      canonicalContent: window2 as never,
      liveRowIds: live.map((e) => e.id),
      hasBefore: true,
      hasAfter: false,
      beforeCursor: { rowId: "20:20" },
      headRootId: "file-gap",
      headRevision: 20,
    },
  );
  expect(ui.sessionStream.historyBreaks(key).has(window2[0]!.id)).toBe(true);

  const rows = ui.sessionConversationRows("planner", "Supervisor", authority);
  const contract = buildNexusChatContract({
    chatPlane: createChatPlaneContract(),
    mode: "session",
    target: "planner",
    operatorName: "Supervisor",
    inFlight: false,
    onSubmit: async () => undefined,
    rows,
  });
  const transcriptRows = contract.core.transcript.rows.flatMap((row) =>
    row.kind === "message" && "content" in row && row.renderKind !== "provider_reasoning"
      ? [{ renderKind: row.renderKind ?? null, content: row.content }]
      : [],
  );
  expect(transcriptRows).toEqual([
    { renderKind: null, content: "Shared question" },
    { renderKind: null, content: "First response" },
    { renderKind: null, content: "Complete live response" },
    { renderKind: "nexus_history_gap", content: "" },
    { renderKind: null, content: "Saved-only after gap" },
  ]);
  // Divider must attach to the post-gap saved reply (after the live responses), not before them.
  const gapRows = rows.filter((row) => row.gapBefore);
  expect(gapRows).toHaveLength(1);
  expect(gapRows[0]!.body).toBe("Saved-only after gap");
  const liveIdx = rows.findIndex((row) => row.body === "Complete live response");
  const postGapIdx = rows.findIndex((row) => row.body === "Saved-only after gap");
  expect(liveIdx).toBeGreaterThanOrEqual(0);
  expect(postGapIdx).toBeGreaterThan(liveIdx);
});

it("a tool-only saved turn never erases witnessed settled live replies and still projects the saved tool", async () => {
  const { ui } = setupCustom({ memberAgent: "codex" });
  await ui.store.refresh();
  const key = ui.sessionLaneKey("planner", authority);
  const saved = [
    savedHookEvent(1, { kind: "user_input", data: { clientMessageId: "u-gap", text: "Shared question" } }, 10),
    savedHookEvent(2, { kind: "tool_call", data: { id: "exec-only", tool: "shell", status: "completed" } }, 11),
    savedHookEvent(3, { kind: "turn_end", data: {} }, 12),
  ];
  const live = [
    { id: "u-gap", messageId: "u-gap", role: "operator", when: 10, text: "Shared question", settled: true },
    { id: "live-r-1", messageId: "r-1", role: "agent", when: 11, text: "First response", settled: true },
    { id: "live-r-2", messageId: "r-2", role: "agent", when: 12, text: "Complete live response", settled: true },
  ];
  ui.sessionStream.seed(key, [...saved, ...live] as never, false, 0, {
    canonicalRowIds: saved.map((e) => e.id),
    canonicalContent: saved as never,
    liveRowIds: live.map((e) => e.id),
    hasBefore: false,
    hasAfter: false,
    beforeCursor: null,
    headRootId: "file-gap",
    headRevision: 3,
  });

  const rows = ui.sessionConversationRows("planner", "Supervisor", authority);
  const contract = buildNexusChatContract({
    chatPlane: createChatPlaneContract(),
    mode: "session",
    target: "planner",
    operatorName: "Supervisor",
    inFlight: false,
    onSubmit: async () => undefined,
    rows,
  });
  const visibleTexts = contract.core.transcript.rows.flatMap((row) =>
    row.kind === "message" && "content" in row && row.renderKind !== "provider_reasoning"
      ? [row.content]
      : [],
  );
  expect(visibleTexts).toEqual(["Shared question", "First response", "Complete live response"]);
  expect(rows.some((row) => row.tool?.id === "exec-only")).toBe(true);
});

it("partial repair requires positive same-item ID correlation and never substitutes or duplicates a settled first reply for an open second reply", async () => {
  const projectVisible = async (saved: unknown[], live: unknown[]) => {
    const { ui } = setupCustom({ memberAgent: "codex" });
    await ui.store.refresh();
    const key = ui.sessionLaneKey("planner", authority);
    ui.sessionStream.seed(key, [...saved, ...live] as never, false, 0, {
      canonicalRowIds: (saved as Array<{ id: string }>).map((e) => e.id),
      canonicalContent: saved as never,
      liveRowIds: (live as Array<{ id: string }>).map((e) => e.id),
      hasBefore: false,
      hasAfter: false,
      beforeCursor: null,
      headRootId: "file-gap",
      headRevision: 3,
    });
    const rows = ui.sessionConversationRows("planner", "Supervisor", authority);
    const contract = buildNexusChatContract({
      chatPlane: createChatPlaneContract(),
      mode: "session",
      target: "planner",
      operatorName: "Supervisor",
      inFlight: false,
      onSubmit: async () => undefined,
      rows,
    });
    return contract.core.transcript.rows.flatMap((row) =>
      row.kind === "message" && "content" in row && row.renderKind !== "provider_reasoning"
        ? [row.content]
        : [],
    );
  };

  // 1) Saved only has native-first (same item as settled first reply); open second reply (native-second)
  // must stay preserved without duplicating First response.
  const mismatchTexts = await projectVisible(
    [
      savedHookEvent(1, { kind: "user_input", data: { clientMessageId: "u-gap", text: "Shared question" } }, 10),
      savedHookEvent(2, { kind: "text", data: { itemId: "native-first", text: "First response" } }, 12),
      savedHookEvent(3, { kind: "turn_end", data: {} }, 12),
    ],
    [
      { id: "u-gap", messageId: "u-gap", role: "operator", when: 10, text: "Shared question", settled: true },
      { id: "live-r-1", messageId: "native-first", role: "agent", when: 11, text: "First response", settled: true },
      { id: "live-r-2", messageId: "native-second", role: "agent", when: 12, text: "Partial live response", settled: false },
    ],
  );
  expect(mismatchTexts).toEqual(["Shared question", "First response", "Partial live response"]);

  // 2) Distinct/unmatched IDs are never silently suppressed or collapsed by text.
  const unprovedTexts = await projectVisible(
    [
      savedHookEvent(1, { kind: "user_input", data: { clientMessageId: "u-gap", text: "Shared question" } }, 10),
      savedHookEvent(2, { kind: "text", data: { itemId: "saved-final", text: "Completed from recorder" } }, 12),
      savedHookEvent(3, { kind: "turn_end", data: {} }, 12),
    ],
    [
      { id: "u-gap", messageId: "u-gap", role: "operator", when: 10, text: "Shared question", settled: true },
      { id: "live-r-1", messageId: "live-only-1", role: "agent", when: 11, text: "First response", settled: true },
      { id: "live-r-2", messageId: "live-only-2", role: "agent", when: 12, text: "Partial live response", settled: false },
    ],
  );
  expect(unprovedTexts).toEqual([
    "Shared question",
    "First response",
    "Completed from recorder",
    "Partial live response",
  ]);

  // 3) Positive same-item correlation (saved itemId === open live row's messageId) repairs ONLY the open row.
  const provedTexts = await projectVisible(
    [
      savedHookEvent(1, { kind: "user_input", data: { clientMessageId: "u-gap", text: "Shared question" } }, 10),
      savedHookEvent(2, { kind: "text", data: { itemId: "native-second", text: "Completed second response" } }, 12),
      savedHookEvent(3, { kind: "turn_end", data: {} }, 12),
    ],
    [
      { id: "u-gap", messageId: "u-gap", role: "operator", when: 10, text: "Shared question", settled: true },
      { id: "live-r-1", messageId: "native-first", role: "agent", when: 11, text: "First response", settled: true },
      { id: "live-r-2", messageId: "native-second", role: "agent", when: 12, text: "Completed second", settled: false },
    ],
  );
  expect(provedTexts).toEqual(["Shared question", "First response", "Completed second response"]);

  // 4) Reviewer R7 counterexample: equal counts (2 == 2) with overlapping/disjoint native IDs
  // (live has A/B settled, saved has B/C + turn_end) must preserve A, deduplicate B, and show C.
  const subsetOverlapTexts = await projectVisible(
    [
      savedHookEvent(1, { kind: "user_input", data: { clientMessageId: "u-gap", text: "Shared question" } }, 10),
      savedHookEvent(2, { kind: "text", data: { itemId: "native-second", text: "Second response" } }, 12),
      savedHookEvent(3, { kind: "text", data: { itemId: "native-third", text: "Third response" } }, 13),
      savedHookEvent(4, { kind: "turn_end", data: {} }, 14),
    ],
    [
      { id: "u-gap", messageId: "u-gap", role: "operator", when: 10, text: "Shared question", settled: true },
      { id: "live-r-1", messageId: "native-first", role: "agent", when: 11, text: "First response", settled: true },
      { id: "live-r-2", messageId: "native-second", role: "agent", when: 12, text: "Second response", settled: true },
    ],
  );
  expect(subsetOverlapTexts).toEqual([
    "Shared question",
    "First response",
    "Second response",
    "Third response",
  ]);

  // 5) Completely disjoint keyed IDs (live has A/B, saved has C/D) preserve both without collapsing.
  const disjointTexts = await projectVisible(
    [
      savedHookEvent(1, { kind: "user_input", data: { clientMessageId: "u-gap", text: "Shared question" } }, 10),
      savedHookEvent(2, { kind: "text", data: { itemId: "native-third", text: "Third response" } }, 13),
      savedHookEvent(3, { kind: "text", data: { itemId: "native-fourth", text: "Fourth response" } }, 14),
      savedHookEvent(4, { kind: "turn_end", data: {} }, 15),
    ],
    [
      { id: "u-gap", messageId: "u-gap", role: "operator", when: 10, text: "Shared question", settled: true },
      { id: "live-r-1", messageId: "native-first", role: "agent", when: 11, text: "First response", settled: true },
      { id: "live-r-2", messageId: "native-second", role: "agent", when: 12, text: "Second response", settled: true },
    ],
  );
  expect(disjointTexts).toEqual([
    "Shared question",
    "First response",
    "Second response",
    "Third response",
    "Fourth response",
  ]);

  // 6) Reviewer R8 counterexample: confirmed native IDs act as monotone anchors so an
  // intermediate live-only reply B between matched A and C is never moved past C.
  const monotoneAnchorTexts = await projectVisible(
    [
      savedHookEvent(1, { kind: "user_input", data: { clientMessageId: "u-gap", text: "Shared question" } }, 10),
      savedHookEvent(2, { kind: "text", data: { itemId: "native-a", text: "First reply" } }, 11),
      savedHookEvent(3, { kind: "text", data: { itemId: "native-c", text: "Final reply" } }, 13),
      savedHookEvent(4, { kind: "text", data: { itemId: "native-d", text: "Saved-only after final reply" } }, 14),
      savedHookEvent(5, { kind: "turn_end", data: {} }, 15),
    ],
    [
      { id: "u-gap", messageId: "u-gap", role: "operator", when: 10, text: "Shared question", settled: true },
      { id: "live-a", messageId: "native-a", role: "agent", when: 11, text: "First reply", settled: true },
      { id: "live-b", messageId: "native-b", role: "agent", when: 12, text: "Middle live-only reply", settled: true },
      { id: "live-c", messageId: "native-c", role: "agent", when: 13, text: "Final reply", settled: true },
    ],
  );
  expect(monotoneAnchorTexts).toEqual([
    "Shared question",
    "First reply",
    "Middle live-only reply",
    "Final reply",
    "Saved-only after final reply",
  ]);

  // 7) Multi-chunk saved text (including an empty leading chunk) still anchors on the
  // canonical first saved event for each itemId while repairing an open later live reply.
  const multiChunkTexts = await projectVisible(
    [
      savedHookEvent(1, { kind: "user_input", data: { clientMessageId: "u-gap", text: "Shared question" } }, 10),
      savedHookEvent(2, { kind: "text", data: { itemId: "native-a", text: "" } }, 11),
      savedHookEvent(3, { kind: "text", data: { itemId: "native-a", text: "First " } }, 11),
      savedHookEvent(4, { kind: "text", data: { itemId: "native-a", text: "reply" } }, 11),
      savedHookEvent(5, { kind: "text", data: { itemId: "native-c", text: "Completed final reply" } }, 13),
      savedHookEvent(6, { kind: "turn_end", data: {} }, 14),
    ],
    [
      { id: "u-gap", messageId: "u-gap", role: "operator", when: 10, text: "Shared question", settled: true },
      { id: "live-a", messageId: "native-a", role: "agent", when: 11, text: "First reply", settled: true },
      { id: "live-b", messageId: "native-b", role: "agent", when: 12, text: "Middle live-only reply", settled: true },
      { id: "live-c", messageId: "native-c", role: "agent", when: 13, text: "Completed final", settled: false },
    ],
  );
  expect(multiChunkTexts).toEqual([
    "Shared question",
    "First reply",
    "Middle live-only reply",
    "Completed final reply",
  ]);

  // 8) Non-monotone live arrival order reconciles to PACT order so live === reload
  // and each ID still renders once without duplicate saved copies.
  const outOfOrderTexts = await projectVisible(
    [
      savedHookEvent(1, { kind: "user_input", data: { clientMessageId: "u-gap", text: "Shared question" } }, 10),
      savedHookEvent(2, { kind: "text", data: { itemId: "native-a", text: "Reply A" } }, 11),
      savedHookEvent(3, { kind: "text", data: { itemId: "native-c", text: "Reply C" } }, 12),
      savedHookEvent(4, { kind: "text", data: { itemId: "native-d", text: "Reply D" } }, 13),
      savedHookEvent(5, { kind: "turn_end", data: {} }, 14),
    ],
    [
      { id: "u-gap", messageId: "u-gap", role: "operator", when: 10, text: "Shared question", settled: true },
      { id: "live-c", messageId: "native-c", role: "agent", when: 12, text: "Reply C", settled: true },
      { id: "live-a", messageId: "native-a", role: "agent", when: 11, text: "Reply A", settled: true },
    ],
  );
  expect(outOfOrderTexts).toEqual(["Shared question", "Reply A", "Reply C", "Reply D"]);
});

it("coalesces unkeyed Claude MessageDisplay table chunks across followingHistory, saved-only history, and completed saved turns", async () => {
  vi.useFakeTimers();
  const chunks = [
    "Here's who's on what right now:\n\n| Agent | Working on |\n",
    "|---|---|\n",
    "\n",
    "| **@prober** | T-659 unkeyed text coalesce |\n",
    "| **@mentor** | Review gate |\n",
  ];
  const savedEvents = [
    savedHookEvent(1, { kind: "user_input", data: { clientMessageId: "u-table", text: "Who is on what?" } }, 10),
    ...chunks.map((text, idx) =>
      savedHookEvent(2 + idx, { kind: "text", data: { text } }, idx === 0 ? 0 : 20 + idx),
    ),
    savedHookEvent(2 + chunks.length, { kind: "turn_end", data: { reason: "completed" } }, 30),
  ];

  // 1) followingHistory === true (stuck live stream)
  {
    const { ui } = setupCustom({
      memberAgent: "claude",
      initialTail: { live: false, turnActive: false, events: [] },
      initialTranscript: {
        events: savedEvents,
        head: { root_id: "file-claude", revision: savedEvents.length },
        cursors: { before: null, after: null },
        has_before: false,
        has_after: false,
      },
    });
    await ui.store.refresh();
    const key = ui.sessionLaneKey("planner", authority);
    const release = ui.retainSessionObserver("planner", authority.sessionId, authority);
    try {
      await ui.bootstrapSession("planner", authority.sessionId, true, authority);
      await vi.advanceTimersByTimeAsync(14_000);
      await pushTranscript(ui);
      expect(following(ui, key)).toBe(true);
      const rows = ui.sessionConversationRows("planner", "Supervisor", authority);
      const agentTexts = rows.filter((row) => !row.mine && !row.tool && !row.channel);
      expect(agentTexts).toHaveLength(1);
      expect(agentTexts[0]?.body).toBe(chunks.join(""));
      expect(agentTexts[0]?.when).toBe(21);
    } finally {
      release();
    }
  }

  // 2) saved-only history with followingHistory === false (no live anchor)
  {
    const { ui } = setupCustom({ memberAgent: "claude" });
    await ui.store.refresh();
    const key = ui.sessionLaneKey("planner", authority);
    ui.sessionStream.seed(key, savedEvents as never, false, 0, {
      canonicalRowIds: savedEvents.map((e) => e.id),
      canonicalContent: savedEvents as never,
      hasBefore: false,
      hasAfter: false,
      beforeCursor: null,
      headRootId: "file-claude",
      headRevision: savedEvents.length,
    });
    expect(following(ui, key)).toBe(false);
    const rows = ui.sessionConversationRows("planner", "Supervisor", authority);
    const agentTexts = rows.filter((row) => !row.mine && !row.tool && !row.channel && !row.evidence);
    expect(agentTexts).toHaveLength(1);
    expect(agentTexts[0]?.body).toBe(chunks.join(""));
  }

  // 3) completed saved turn repairs a partial live reply when both share the producer itemId
  {
    const keyedSavedEvents = [
      savedHookEvent(1, { kind: "user_input", data: { clientMessageId: "u-table", text: "Who is on what?" } }, 10),
      ...chunks.map((text, idx) =>
        savedHookEvent(2 + idx, { kind: "text", data: { itemId: "claude-table-1", text } }, idx === 0 ? 0 : 20 + idx),
      ),
      savedHookEvent(2 + chunks.length, { kind: "turn_end", data: { reason: "completed" } }, 30),
    ];
    const { ui } = setupCustom({
      memberAgent: "claude",
      initialTail: {
        live: true,
        turnActive: false,
        events: [
          { id: "live-u-table", messageId: "u-table", role: "operator", when: 10, text: "Who is on what?" },
          { id: "live-partial-table", messageId: "claude-table-1", role: "agent", when: 21, text: "Here's who's on what right now:", settled: false },
        ],
      },
      initialTranscript: {
        events: keyedSavedEvents,
        head: { root_id: "file-claude", revision: keyedSavedEvents.length },
        cursors: { before: null, after: null },
        has_before: false,
        has_after: false,
      },
    });
    await ui.store.refresh();
    const release = ui.retainSessionObserver("planner", authority.sessionId, authority);
    try {
      await ui.bootstrapSession("planner", authority.sessionId, true, authority);
      const rows = ui.sessionConversationRows("planner", "Supervisor", authority);
      const contract = buildNexusChatContract({
        chatPlane: createChatPlaneContract(),
        mode: "session",
        target: "planner",
        operatorName: "Supervisor",
        inFlight: false,
        onSubmit: async () => undefined,
        rows,
      });
      const visibleTexts = contract.core.transcript.rows.flatMap((row) =>
        row.kind === "message" && "content" in row && row.renderKind !== "provider_reasoning"
          ? [row.content]
          : [],
      );
      expect(visibleTexts).toEqual(["Who is on what?", chunks.join("")]);
    } finally {
      release();
    }
  }
});

it("respects boundaries for unkeyed text coalescing and keeps transparent updates + existing tool updates non-splitting", async () => {
  const { ui } = setupCustom({ memberAgent: "claude" });
  await ui.store.refresh();
  const key = ui.sessionLaneKey("planner", authority);

  // Transparent records (compaction, legacy thinking/compaction, commands, plan) and
  // an update to an already-started tool_call must NOT split an open unkeyed text block.
  // Boundaries (thinking, brand-new tool_call, keyed itemId, user_input, turn_end, error) MUST split it.
  const firstWindow = [
    savedHookEvent(1, { kind: "tool_call", data: { id: "t-existing", tool: "Read", status: "in_progress" } }, 10),
    savedHookEvent(2, { kind: "text", data: { text: "Part A " } }, 11),
    savedHookEvent(3, { kind: "commands", data: { commands: [] } }, 12),
    savedHookEvent(4, { kind: "plan", data: { entries: [] } }, 13),
    savedHookEvent(5, { kind: "compaction", data: { operationId: "cmp-1", phase: "started", trigger: "auto" } }, 14),
    savedHookEvent(6, { kind: "thinking", data: { status: "compaction", phase: "pre", trigger: "auto", text: "" } }, 15),
    savedHookEvent(7, { kind: "tool_call", data: { id: "t-existing", tool: "Read", status: "completed", content: "ok" } }, 16),
    savedHookEvent(8, { kind: "text", data: { text: "Part B" } }, 17),
    // Non-empty thinking block splits unkeyed text and projects as channel="reasoning"
    // in both followingHistory modes; whitespace-only thinking stays hidden while still splitting.
    savedHookEvent(9, { kind: "thinking", data: { text: "Internal step" } }, 18),
    savedHookEvent(10, { kind: "text", data: { text: "After thinking" } }, 19),
    savedHookEvent(11, { kind: "thinking", data: { text: "   " } }, 20),
    savedHookEvent(12, { kind: "text", data: { text: "After empty thinking" } }, 21),
    // Keyed item closes unkeyed block and later unkeyed text starts a fresh block.
    savedHookEvent(13, { kind: "text", data: { itemId: "keyed-1", text: "Keyed msg" } }, 22),
    savedHookEvent(14, { kind: "text", data: { text: "After keyed" } }, 23),
    // Brand-new tool_call splits unkeyed text.
    savedHookEvent(15, { kind: "tool_call", data: { id: "t-new", tool: "Bash", status: "completed" } }, 24),
    savedHookEvent(16, { kind: "text", data: { text: "After new tool" } }, 25),
    // turn_end splits unkeyed text.
    savedHookEvent(17, { kind: "turn_end", data: {} }, 26),
    savedHookEvent(18, { kind: "text", data: { text: "After turn_end" } }, 27),
    // error splits unkeyed text.
    savedHookEvent(19, { kind: "error", data: { message: "boom" } }, 28),
    savedHookEvent(20, { kind: "text", data: { text: "After error" } }, 29),
    // user_input splits unkeyed text.
    savedHookEvent(21, { kind: "user_input", data: { text: "Next prompt" } }, 30),
    savedHookEvent(22, { kind: "text", data: { text: "Before gap" } }, 31),
  ];
  ui.sessionStream.seed(key, firstWindow as never, false, 0, {
    canonicalRowIds: firstWindow.map((e) => e.id),
    canonicalContent: firstWindow as never,
    hasBefore: false,
    hasAfter: false,
    beforeCursor: null,
    headRootId: "file-claude",
    headRevision: 22,
  });
  const secondWindow = [
    savedHookEvent(30, { kind: "text", data: { text: "After gap" } }, 40),
  ];
  ui.sessionStream.seed(key, secondWindow as never, false, ui.sessionStream.getSnapshot(key).revision, {
    canonicalRowIds: secondWindow.map((e) => e.id),
    canonicalContent: secondWindow as never,
    hasBefore: true,
    hasAfter: false,
    beforeCursor: { rowId: "c30" },
    headRootId: "file-claude",
    headRevision: 30,
  });

  // Check both followingHistory === true and followingHistory === false
  ui.sessionStream.setFollowingHistory(key, true);
  let rows = ui.sessionConversationRows("planner", "Supervisor", authority);
  expect(
    rows
      .filter((r) => !r.tool && !r.channel && !r.evidence)
      .map((r) => ({ body: r.body, mine: r.mine, gapBefore: Boolean(r.gapBefore) })),
  ).toEqual([
    { body: "Part A Part B", mine: false, gapBefore: false },
    { body: "After thinking", mine: false, gapBefore: false },
    { body: "After empty thinking", mine: false, gapBefore: false },
    { body: "Keyed msg", mine: false, gapBefore: false },
    { body: "After keyed", mine: false, gapBefore: false },
    { body: "After new tool", mine: false, gapBefore: false },
    { body: "After turn_end", mine: false, gapBefore: false },
    { body: "After error", mine: false, gapBefore: false },
    { body: "Next prompt", mine: true, gapBefore: false },
    { body: "Before gap", mine: false, gapBefore: false },
    { body: "After gap", mine: false, gapBefore: true },
  ]);
  expect(rows.filter((r) => r.channel === "reasoning").map((r) => r.body)).toEqual([
    "Internal step",
  ]);

  ui.sessionStream.setFollowingHistory(key, false);
  rows = ui.sessionConversationRows("planner", "Supervisor", authority);
  expect(
    rows
      .filter((r) => !r.tool && !r.channel && !r.evidence)
      .map((r) => ({ body: r.body, mine: r.mine, gapBefore: Boolean(r.gapBefore) })),
  ).toEqual([
    { body: "Part A Part B", mine: false, gapBefore: false },
    { body: "After thinking", mine: false, gapBefore: false },
    { body: "After empty thinking", mine: false, gapBefore: false },
    { body: "Keyed msg", mine: false, gapBefore: false },
    { body: "After keyed", mine: false, gapBefore: false },
    { body: "After new tool", mine: false, gapBefore: false },
    { body: "After turn_end", mine: false, gapBefore: false },
    { body: "After error", mine: false, gapBefore: false },
    { body: "Next prompt", mine: true, gapBefore: false },
    { body: "Before gap", mine: false, gapBefore: false },
    { body: "After gap", mine: false, gapBefore: true },
  ]);
  expect(rows.filter((r) => r.channel === "reasoning").map((r) => r.body)).toEqual([
    "Internal step",
  ]);
});

it("unified message identity: anchors headless ACP multi-chunk replies by itemId alone without doubling (Hewey repro)", async () => {
  const savedEvents = [
    savedHookEvent(1, { kind: "text", data: { itemId: "acp_msg_hewey_1", text: "Fixed in " } }, 10),
    savedHookEvent(2, { kind: "text", data: { itemId: "acp_msg_hewey_1", text: "commit abc123." } }, 11),
    savedHookEvent(3, { kind: "turn_end", data: { reason: "completed" } }, 12),
  ];
  const { ui } = setupCustom({
    memberAgent: "codex",
    initialTail: {
      live: true,
      turnActive: false,
      events: [
        {
          id: "nexus-occurrence:v1:live-hewey-1",
          occurrenceId: "nexus-occurrence:v1:live-hewey-1",
          messageId: "acp_msg_hewey_1",
          role: "agent",
          when: 10,
          text: "Fixed in commit abc123.",
          settled: true,
        },
      ],
    },
    initialTranscript: {
      events: savedEvents,
      head: { root_id: "file-hewey", revision: 3 },
      cursors: { before: null, after: null },
      has_before: false,
      has_after: false,
    },
  });
  await ui.store.refresh();
  const release = ui.retainSessionObserver("planner", authority.sessionId, authority);
  try {
    await ui.bootstrapSession("planner", authority.sessionId, true, authority);
    const rows = ui.sessionConversationRows("planner", "Supervisor", authority);
    expect(rows.filter((r) => !r.evidence && !r.tool && !r.channel).map((r) => r.body)).toEqual([
      "Fixed in commit abc123.",
    ]);
  } finally {
    release();
  }
});

it.each(["split", "other-id", "changed", "explicit", "no-end"] as const)(
  "Claude late MessageDisplay after turn_end: %s", async variant => {
    const { ui } = setupCustom({ memberAgent: "claude" });
    await ui.store.refresh();
    const key = ui.sessionLaneKey("planner", authority);
    const itemId = "display-uuid";
    const first = "a".repeat(205) + "\n\n";
    const last = "b".repeat(745);
    const data = variant === "explicit" ? { itemId, occurrenceId: "separate" } : { itemId };
    const saved = [
      savedHookEvent(1, { kind: "text", data: { ...data, text: first } }, 32),
      ...(variant === "no-end" ? [] : [savedHookEvent(2, { kind: "turn_end", data: {} }, 38)]),
      savedHookEvent(3, { kind: "text", data: { ...data, text: last } }, 48),
    ];
    const live = [first, variant === "changed" ? "different" : last].map((text, i) => ({
      id: "live-" + i, occurrenceId: "live-" + i, role: "agent", when: i ? 48 : 32,
      messageId: i && variant === "other-id" ? "other" : itemId, text, settled: i === 0,
    }));
    ui.sessionStream.seed(key, [...saved, ...live] as never, true, 0, {
      canonicalRowIds: saved.map(row => row.id), canonicalContent: saved as never,
      liveRowIds: live.map(row => row.id), hasBefore: false, hasAfter: false,
      beforeCursor: null, headRootId: "file-claude", headRevision: 3,
    });
    const replies = ui.sessionConversationRows("planner", "Supervisor", authority).filter(r => !r.evidence);
    if (variant === "split") {
      expect(replies.map(r => r.body.length)).toEqual([952]);
      expect(replies[0]).toMatchObject({ body: first + last, messageId: itemId, recordedTurnEnded: true });
      expect(replies[0]?.markdownSettled).not.toBe(true);
    } else {
      expect(replies.map(r => r.body)).toContain(live[1]!.text);
      expect(replies.length).toBeGreaterThan(1);
    }
  },
);

it.each(["clientMessageId", "messageId"])("one operator bubble during compaction and after transcript reload (%s)", async field => {
  const { ui } = setupCustom({ memberAgent: "claude" });
  await ui.store.refresh();
  const key = ui.sessionLaneKey("planner", authority);
  const text = "Please check permissions";
  const id = "cm_prompt_1";
  const marker = (n: number, phase: string) => savedHookEvent(n,
    { kind: "compaction", data: { operationId: "cmp-1", phase, trigger: "auto" } }, n);
  const prompt = (n: number, nonce: string) => savedHookEvent(n,
    { kind: "user_input", data: { [field]: nonce, text } }, n);
  const seed = (saved: ReturnType<typeof savedHookEvent>[]) => {
    ui.sessionStream.seed(key, saved as never, false, ui.sessionStream.getSnapshot(key).revision, {
      canonicalRowIds: saved.map(row => row.id), canonicalContent: saved as never,
      hasBefore: false, hasAfter: false, beforeCursor: null, headRootId: "file-claude", headRevision: saved.length,
    });
  };
  const canonical = () => ui.sessionConversationRows("planner", "Supervisor", authority);
  const shown = () => ui.sessionOutgoing.project(key, canonical(), "Supervisor").filter(row => row.mine);
  seed([marker(1, "started")]);
  ui.sessionOutgoing.begin(key, { ...authority, gateway, clientMessageId: id, text, canonical: canonical(), isCurrent: () => true });
  // stays in composer aux bar while "sending", moves into transcript once confirmed "sent".
  expect(shown()).toHaveLength(0);
  expect(ui.sessionOutgoing.pendingAuxMessages(key).map(row => row.clientMessageId)).toEqual([id]);
  ui.sessionOutgoing.confirmTier(key, id, "hook");
  expect(shown()).toHaveLength(1);
  const optimisticKey = shown()[0]!.key;
  seed([marker(1, "started"), marker(2, "ended"), prompt(3, id)]);
  expect(shown().map(row => row.key)).toEqual([optimisticKey]);
  // A replay at a fresh recording revision is not a second send. A new
  // nonce with exactly the same words, on the other hand, must survive.
  seed([marker(1, "started"), marker(2, "ended"), prompt(3, id), prompt(4, id), prompt(5, "cm_prompt_2")]);
  ui.sessionOutgoing.clear();
  for (const follow of [false, true]) {
    ui.sessionStream.setFollowingHistory(key, follow);
    expect(shown().map(row => row.body)).toEqual([text, text]);
  }
});

it("never collapses identical unkeyed, synthetic or independently submitted prompts", async () => {
  const { ui } = setupCustom({ memberAgent: "claude" });
  await ui.store.refresh();
  const key = ui.sessionLaneKey("planner", authority);
  const saved = [
    {}, {}, { messageId: "legacy:1" }, { messageId: "legacy:1" },
    { messageId: "reused", clientMessageId: "a" }, { messageId: "reused", clientMessageId: "b" },
  ].map((identity, i) => savedHookEvent(i + 1, { kind: "user_input", data: { text: "yes", ...identity } }, 10));
  ui.sessionStream.seed(key, saved as never, false, 0, {
    canonicalRowIds: saved.map(row => row.id), canonicalContent: saved as never,
    hasBefore: false, hasAfter: false, beforeCursor: null, headRootId: "file-claude", headRevision: saved.length,
  });
  expect(ui.sessionConversationRows("planner", "Supervisor", authority).filter(row => row.mine)).toHaveLength(saved.length);
});

it("unified message identity: anchors all four kinds (user_input, thinking, tool_call, text) by stable ID without duplicates", async () => {
  const tool = { id: "call_acp_1", name: "Bash", status: "completed", args: "ls", result: "ok" };
  const savedEvents = [
    savedHookEvent(1, { kind: "user_input", data: { clientMessageId: "acp_prompt_1", text: "Check status" } }, 10),
    savedHookEvent(2, { kind: "thinking", data: { itemId: "acp_thought_1", text: "Inspecting " } }, 11),
    savedHookEvent(3, { kind: "thinking", data: { itemId: "acp_thought_1", text: "files..." } }, 12),
    savedHookEvent(4, { kind: "tool_call", data: tool }, 13),
    savedHookEvent(5, { kind: "text", data: { itemId: "acp_msg_1", text: "All " } }, 14),
    savedHookEvent(6, { kind: "text", data: { itemId: "acp_msg_1", text: "green." } }, 15),
    savedHookEvent(7, { kind: "turn_end", data: {} }, 16),
  ];
  const { ui } = setupCustom({
    memberAgent: "codex",
    initialTail: {
      live: true,
      turnActive: false,
      events: [
        { id: "occ-u", messageId: "acp_prompt_1", role: "operator", when: 10, text: "Check status", settled: true },
        { id: "occ-th", messageId: "acp_thought_1", role: "agent", channel: "reasoning", when: 11, text: "Inspecting files...", settled: true },
        { id: "occ-tool", role: "tool", when: 13, text: "", tool },
        { id: "occ-txt", messageId: "acp_msg_1", role: "agent", when: 14, text: "All green.", settled: true },
      ],
    },
    initialTranscript: {
      events: savedEvents,
      head: { root_id: "file-acp", revision: 7 },
      cursors: { before: null, after: null },
      has_before: false,
      has_after: false,
    },
  });
  await ui.store.refresh();
  const release = ui.retainSessionObserver("planner", authority.sessionId, authority);
  try {
    await ui.bootstrapSession("planner", authority.sessionId, true, authority);
    const rows = ui.sessionConversationRows("planner", "Supervisor", authority);
    expect(rows.map((r) => ({ mine: r.mine, channel: r.channel ?? null, tool: r.tool?.id ?? null, body: r.body }))).toEqual([
      { mine: true, channel: null, tool: null, body: "Check status" },
      { mine: false, channel: "reasoning", tool: null, body: "Inspecting files..." },
      { mine: false, channel: null, tool: "call_acp_1", body: "" },
      { mine: false, channel: null, tool: null, body: "All green." },
    ]);
  } finally {
    release();
  }
});

it("unified message identity: keeps live ahead while streaming, preserves distinct IDs with equal text, and rejects synthetic prefixes", async () => {
  const { ui } = setupCustom({ memberAgent: "codex" });
  await ui.store.refresh();
  const key = ui.sessionLaneKey("planner", authority);
  const saved = [
    savedHookEvent(1, { kind: "text", data: { itemId: "acp_msg_same_1", text: "OK" } }, 10),
    savedHookEvent(2, { kind: "text", data: { itemId: "acp_msg_streaming", text: "Half" } }, 11),
    savedHookEvent(3, { kind: "text", data: { itemId: "legacy:synthesized", text: "Saved legacy" } }, 12),
  ];
  const live = [
    { id: "live-same-2", messageId: "acp_msg_same_2", role: "agent", when: 10, text: "OK", settled: true },
    { id: "live-streaming", messageId: "acp_msg_streaming", role: "agent", when: 11, text: "Halfway streamed live...", settled: false },
    { id: "live-legacy", messageId: "legacy:synthesized", role: "agent", when: 12, text: "Live legacy", settled: true },
  ];
  ui.sessionStream.seed(key, [...saved, ...live] as never, false, 0, {
    canonicalRowIds: saved.map((e) => e.id),
    canonicalContent: saved as never,
    liveRowIds: live.map((e) => e.id),
    hasBefore: false,
    hasAfter: false,
    beforeCursor: null,
    headRootId: "file-acp",
    headRevision: 3,
  });
  const rows = ui.sessionConversationRows("planner", "Supervisor", authority);
  // Distinct IDs with identical text ("OK") both stay visible; streaming live stays ahead of shorter saved;
  // synthetic "legacy:" prefix is never accepted as an anchor key.
  expect(rows.map((r) => r.body)).toEqual([
    "OK",
    "OK",
    "Halfway streamed live...",
    "Saved legacy",
    "Live legacy",
  ]);
});

it("identity review: a matched saved copy keeps the live reply's stable identity while repairing content", async () => {
  const { ui } = setupCustom({ memberAgent: "codex" });
  await ui.store.refresh();
  const key = ui.sessionLaneKey("planner", authority);
  const live = [{ id: "live-1", messageId: "producer-1", role: "agent", when: 10, text: "1. First option.", settled: true, sourceSeq: 10 }];
  ui.sessionStream.seed(key, live as never, false, 0, {
    liveRowIds: ["live-1"],
    hasBefore: false,
    beforeCursor: null,
  });
  ui.sessionStream.apply({ session: "planner", laneKey: key, op: "settle", rowId: "live-1", sourceSeq: 10 });
  const original = ui.sessionConversationRows("planner", "Supervisor", authority)[0]!;
  expect(original.messageId).toBe("producer-1");
  expect(original.markdownSettled).toBe(true);
  const body = "1. First option.\n2. Second option.";
  const saved = [savedHookEvent(1, { kind: "text", data: { itemId: "producer-1", text: body } }, 10)];
  ui.sessionStream.seed(key, [...saved, ...live] as never, false, ui.sessionStream.getSnapshot(key).revision, {
    canonicalRowIds: saved.map(row => row.id),
    canonicalContent: saved as never,
    liveRowIds: ["live-1"],
    hasBefore: false,
    hasAfter: false,
    beforeCursor: null,
    headRootId: "file-reply",
    headRevision: 1,
  });
  const rows = ui.sessionConversationRows("planner", "Supervisor", authority);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    body, key: original.key, messageId: original.messageId, projection: original.projection,
  });
  // The saved fragment has this item's ID, not a terminal proof for its changed bytes.
  expect(rows[0]?.markdownSettled).not.toBe(true);
});

it("identity review: a same-length saved copy keeps the live reply's key, messageId, and settlement", async () => {
  const { ui } = setupCustom({ memberAgent: "codex" });
  await ui.store.refresh();
  const key = ui.sessionLaneKey("planner", authority);
  const text = "Exact same settled reply.";
  const live = [{ id: "live-eq", messageId: "producer-eq", role: "agent", when: 10, text, settled: true, sourceSeq: 10 }];
  ui.sessionStream.seed(key, live as never, false, 0, {
    liveRowIds: ["live-eq"],
    hasBefore: false,
    beforeCursor: null,
  });
  ui.sessionStream.apply({ session: "planner", laneKey: key, op: "settle", rowId: "live-eq", sourceSeq: 10 });
  const original = ui.sessionConversationRows("planner", "Supervisor", authority)[0]!;
  expect(original.markdownSettled).toBe(true);
  const saved = [savedHookEvent(1, { kind: "text", data: { itemId: "producer-eq", text } }, 10)];
  ui.sessionStream.seed(key, [...saved, ...live] as never, false, ui.sessionStream.getSnapshot(key).revision, {
    canonicalRowIds: saved.map(row => row.id),
    canonicalContent: saved as never,
    liveRowIds: ["live-eq"],
    hasBefore: false,
    hasAfter: false,
    beforeCursor: null,
    headRootId: "file-reply-eq",
    headRevision: 1,
  });
  const rows = ui.sessionConversationRows("planner", "Supervisor", authority);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    body: text,
    markdownSettled: true,
    key: original.key,
    messageId: original.messageId,
    projection: original.projection,
  });
});

it.each(["turn_end", "commands"])("identity review: shared tool preserves the unread gap carried past invisible %s", async (kind) => {
  const { ui } = setupCustom({ memberAgent: "codex" });
  await ui.store.refresh();
  const key = ui.sessionLaneKey("planner", authority);
  const window1 = [savedHookEvent(1, { kind: "user_input", data: { clientMessageId: "prompt", text: "Please check." } }, 10)];
  ui.sessionStream.seed(key, window1 as never, false, 0, {
    canonicalRowIds: window1.map(row => row.id), canonicalContent: window1 as never,
    hasBefore: false, hasAfter: false, beforeCursor: null, headRootId: "file-gap", headRevision: 1,
  });
  const tool = { id: "tool-gap", name: "Read", status: "completed", args: "{}", result: "ok" };
  const window2 = [
    savedHookEvent(20, { kind, data: {} }, 20),
    savedHookEvent(21, { kind: "tool_call", data: tool }, 21),
  ];
  const live = [
    { id: "live-prompt", messageId: "prompt", role: "operator", when: 10, text: "Please check.", settled: true },
    { id: "live-between", messageId: "live-only", role: "agent", when: 20.5, text: "Interleaved reply.", settled: true },
    { id: "live-tool", role: "tool", when: 21, text: "", tool },
  ];
  ui.sessionStream.seed(key, [...window2, ...live] as never, false, ui.sessionStream.getSnapshot(key).revision, {
    canonicalRowIds: window2.map(row => row.id), canonicalContent: window2 as never, liveRowIds: live.map(row => row.id),
    hasBefore: true, hasAfter: false, beforeCursor: { rowId: "20:20" }, headRootId: "file-gap", headRevision: 21,
  });
  expect(ui.sessionStream.historyBreaks(key).has(window2[0]!.id)).toBe(true);
  const rows = ui.sessionConversationRows("planner", "Supervisor", authority);
  expect(rows.filter(row => row.tool?.id === "tool-gap")).toEqual([expect.objectContaining({ gapBefore: true })]);
  expect(rows.filter(row => row.messageId === "live-only")).toEqual([expect.not.objectContaining({ gapBefore: true })]);
  expect(rows.filter(row => Boolean(row.evidence) && row.gapBefore === true)).toEqual([]);
});

it.each(["turn_end", "commands"])("identity review: invisible %s right-window tail carries the unread gap onto a drawn live continuation", async (kind) => {
  const { ui } = setupCustom({ memberAgent: "codex" });
  await ui.store.refresh();
  const key = ui.sessionLaneKey("planner", authority);
  const window1 = [savedHookEvent(1, { kind: "user_input", data: { clientMessageId: "prompt-tail", text: "Start." } }, 10)];
  ui.sessionStream.seed(key, window1 as never, false, 0, {
    canonicalRowIds: window1.map(row => row.id), canonicalContent: window1 as never,
    hasBefore: false, hasAfter: false, beforeCursor: null, headRootId: "file-tail", headRevision: 1,
  });
  const window2 = [savedHookEvent(20, { kind, data: {} }, 20)];
  const live = [
    { id: "live-prompt-tail", messageId: "prompt-tail", role: "operator", when: 10, text: "Start.", settled: true },
    { id: "live-tail", messageId: "live-tail-reply", role: "agent", when: 25, text: "Live tail continuation.", settled: true },
  ];
  ui.sessionStream.seed(key, [...window2, ...live] as never, false, ui.sessionStream.getSnapshot(key).revision, {
    canonicalRowIds: window2.map(row => row.id), canonicalContent: window2 as never, liveRowIds: live.map(row => row.id),
    hasBefore: true, hasAfter: false, beforeCursor: { rowId: "20:20" }, headRootId: "file-tail", headRevision: 20,
  });
  expect(ui.sessionStream.historyBreaks(key).has(window2[0]!.id)).toBe(true);
  const rows = ui.sessionConversationRows("planner", "Supervisor", authority);
  expect(rows.filter(row => row.messageId === "live-tail-reply")).toEqual([expect.objectContaining({ gapBefore: true })]);
  expect(rows.filter(row => Boolean(row.evidence) && row.gapBefore === true)).toEqual([]);
});

it("waitingRequestContext returns the full coalesced unkeyed reply", async () => {
  const savedEvents = [
    savedHookEvent(1, { kind: "user_input", data: { text: "Who is on what?" } }, 10),
    savedHookEvent(2, { kind: "text", data: { text: "| Agent | Task |\n" } }, 20),
    savedHookEvent(3, { kind: "text", data: { text: "|---|---|\n" } }, 21),
    savedHookEvent(4, { kind: "text", data: { text: "| @prober | T-659 |" } }, 22),
  ];
  const { ui } = setupCustom({
    memberAgent: "claude",
    initialTranscript: {
      events: savedEvents,
      head: { root_id: "file-claude", revision: savedEvents.length },
      cursors: { before: null, after: null },
      has_before: false,
      has_after: false,
    },
  });
  await ui.store.refresh();

  const context = await ui.waitingRequestContext("planner", { ...authority, gatewayUrl: gateway }, Date.now());
  const fullReply = "| Agent | Task |\n|---|---|\n| @prober | T-659 |";
  expect(context.lastMessage).toBe(fullReply);
  expect(context.steps).toEqual([
    { kind: "user", text: "Who is on what?" },
    { kind: "agent", text: fullReply },
  ]);
});

it.each([false, true])("saved Claude text needs its recorded turn end (present: %s)", async (ended) => {
  const text = "No response requested.";
  const events = [
    savedHookEvent(1, { kind: "user_input", data: { text: "Check the file" } }, 10),
    savedHookEvent(2, { kind: "text", data: { text: "No response" } }, 11),
    savedHookEvent(3, { kind: "tool_call", data: { id: "read-1", tool: "Read", status: "completed", content: "file output" } }, 12),
    savedHookEvent(4, { kind: "text", data: { text: " requested." } }, 13),
    ...(ended ? [savedHookEvent(5, { kind: "turn_end", data: {} }, 14)] : []),
  ];
  const { ui } = setupCustom({
    memberAgent: "claude",
    initialTail: { live: false, turnActive: false, events: [] },
    initialTranscript: {
      events,
      head: { root_id: "file-claude", revision: events.length },
      cursors: { before: null, after: null },
      has_before: false,
      has_after: false,
    },
  });
  await ui.store.refresh();
  await ui.bootstrapSession("planner", authority.sessionId, true, authority);
  const rows = ui.sessionConversationRows("planner", "Supervisor", authority);
  const { messages, rows: visible } = buildNexusChatContract({
    chatPlane: createChatPlaneContract(), mode: "session", target: "planner", operatorName: "Supervisor",
    inFlight: false, claudeSession: true, onSubmit: async () => undefined, rows,
  }).core.transcript;
  expect(messages.slice(1).map((message) => message.content).join("")).toBe(text);
  expect(visible.filter((row) => row.kind === "message").map((row) => row.content).join(""))
    .toBe(ended ? "Check the file" : "Check the file" + text);
  expect(visible.find((row) => row.kind === "tool_call_group")?.calls).toMatchObject([
    { toolCallId: "read-1", result: "file output" },
  ]);
});

it("a mid-turn live gap is filled from saved history once live has moved on to the next turn", async () => {
  vi.useFakeTimers();
  const tool = (id: string, name = "Bash") => ({ id, name, status: "completed", args: "{}", result: `${id} ok` });
  const savedEvents = [
    savedHookEvent(1, { kind: "user_input", data: { clientMessageId: "u-x", text: "yeah in lens I mean" } }, 10),
    savedHookEvent(2, { kind: "tool_call", data: tool("tool-a") }, 11),
    savedHookEvent(3, { kind: "tool_call", data: tool("tool-b") }, 12),
    savedHookEvent(4, { kind: "tool_call", data: tool("tool-c") }, 13),
    savedHookEvent(5, { kind: "text", data: { text: "Lens already has the start of this" } }, 14),
    savedHookEvent(6, { kind: "turn_end", data: {} }, 15),
    savedHookEvent(7, { kind: "user_input", data: { clientMessageId: "u-y", text: "in our build sometimes the chat doesnt update" } }, 20),
    savedHookEvent(8, { kind: "tool_call", data: tool("tool-d") }, 21),
  ];
  // The connected live stream lost tool-c and the reply, then carried on with the next turn.
  const { ui } = setupCustom({
    memberAgent: "claude",
    initialTail: {
      live: true,
      turnActive: true,
      tailAgentSeen: true,
      probedToolId: "tool-d",
      tailHasProbedTool: true,
      events: [
        { id: "live-u-x", messageId: "u-x", role: "operator", when: 10, text: "yeah in lens I mean" },
        { id: "tool:tool-a", role: "tool", when: 11, text: "", tool: tool("tool-a") },
        { id: "tool:tool-b", role: "tool", when: 12, text: "", tool: tool("tool-b") },
        { id: "live-u-y", messageId: "u-y", role: "operator", when: 20, text: "in our build sometimes the chat doesnt update" },
        { id: "tool:tool-d", role: "tool", when: 21, text: "", tool: tool("tool-d") },
      ],
    },
    initialTranscript: {
      events: savedEvents,
      head: { root_id: "file-planner", revision: 8 },
      cursors: { before: null, after: null },
      has_before: false,
      has_after: false,
    },
  });
  await ui.store.refresh();
  const release = ui.retainSessionObserver("planner", authority.sessionId, authority);
  try {
    await ui.bootstrapSession("planner", authority.sessionId, true, authority);
    await vi.advanceTimersByTimeAsync(14_000);
    await pushTranscript(ui);
    const rows = ui.sessionConversationRows("planner", "Supervisor", authority);
    const order = rows.map((row) => row.tool ? `tool:${row.tool.id}` : row.body);
    expect(order).toContain("tool:tool-c");
    expect(order).toContain("Lens already has the start of this");
    const at = (value: string) => order.indexOf(value);
    expect(at("tool:tool-b")).toBeLessThan(at("tool:tool-c"));
    expect(at("tool:tool-c")).toBeLessThan(at("Lens already has the start of this"));
    expect(at("Lens already has the start of this")).toBeLessThan(at("in our build sometimes the chat doesnt update"));
    expect(order.filter((value) => value === "tool:tool-c")).toHaveLength(1);
    const contract = buildNexusChatContract({
      chatPlane: createChatPlaneContract(), mode: "session", target: "planner", operatorName: "Supervisor",
      inFlight: false, onSubmit: async () => undefined, rows,
    });
    const rendered = JSON.stringify(contract.core.transcript.rows);
    expect(rendered).toContain("Lens already has the start of this");
    expect(rendered).toContain("tool-c");
  } finally {
    release();
  }
});

it("anchored preferSavedBody preserves markdownSettled and messageId on trailing newline / turn_end without settling streaming rows", async () => {
  const { ui } = setupCustom({ memberAgent: "codex" });
  await ui.store.refresh();
  const key = ui.sessionLaneKey("planner", authority);
  const liveSettled = {
    id: "live-ws-nl",
    occurrenceId: "occ-ws-nl",
    messageId: "m_settled_nl",
    role: "agent",
    when: 10,
    text: "1. First\n2. Second",
    settled: true,
    sourceSeq: 10,
  };
  const liveStreaming = {
    id: "live-streaming-row",
    occurrenceId: "occ-streaming-row",
    messageId: "m_streaming_row",
    role: "agent",
    when: 20,
    text: "Working",
    settled: false,
    sourceSeq: 11,
  };
  const saved = [
    savedHookEvent(1, { kind: "text", data: { itemId: "m_settled_nl", text: "1. First\r\n2. Second\n" } }, 10),
    savedHookEvent(2, { kind: "turn_end", data: { reason: "completed" } }, 11),
    savedHookEvent(3, { kind: "text", data: { itemId: "m_streaming_row", text: "Working on more" } }, 20),
  ];
  ui.sessionStream.seed(key, [...saved, liveSettled, liveStreaming] as never, true, 0, {
    canonicalRowIds: saved.map((row) => row.id),
    canonicalContent: saved as never,
    liveRowIds: [liveSettled.id, liveStreaming.id],
    hasBefore: false,
    hasAfter: false,
    beforeCursor: null,
    headRootId: "file-nl",
    headRevision: 3,
  });

  const rows = ui.sessionConversationRows("planner", "Supervisor", authority);
  const settledMerged = rows.find((row) => row.messageId === "m_settled_nl");
  const streamingMerged = rows.find((row) => row.messageId === "m_streaming_row");
  expect(settledMerged).toMatchObject({
    body: "1. First\r\n2. Second\n",
    messageId: "m_settled_nl",
    projection: "live-aggregate",
    markdownSettled: true,
    recordedTurnEnded: true,
  });
  expect(streamingMerged?.markdownSettled).not.toBe(true);
});

it("historyFollowRows preserves verified messageId, projection, and markdownSettled for anchored settled rows without fabricating IDs for unanchored saved rows", async () => {
  vi.useFakeTimers();
  const earlierTool = { id: "tool-earlier", tool: "Bash", status: "completed", args: "{}", result: "ok" };
  const savedEvents = [
    savedHookEvent(1, { kind: "tool_call", data: earlierTool }, 4),
    savedHookEvent(2, { kind: "text", data: { itemId: "m_unanchored_saved", text: "Unanchored saved message" } }, 5),
    savedHookEvent(3, { kind: "turn_end", data: { reason: "completed" } }, 6),
    savedHookEvent(4, { kind: "text", data: { itemId: "m_anchored_follow", text: "1. Check A\n2. Check B" } }, 10),
    savedHookEvent(5, { kind: "turn_end", data: { reason: "completed" } }, 11),
    savedHookEvent(6, { kind: "tool_call", data: { id: "tool-newer", tool: "Bash", status: "completed" } }, 12),
  ];
  const { ui } = setupCustom({
    memberAgent: "codex",
    initialTail: {
      live: true,
      turnActive: false,
      events: [
        {
          id: "tool:tool-earlier",
          role: "tool",
          when: 4,
          text: "",
          tool: { id: "tool-earlier", name: "Bash", status: "done", args: "{}", result: "ok" },
        },
        {
          id: "occ-anchored-follow",
          occurrenceId: "occ-anchored-follow",
          messageId: "m_anchored_follow",
          role: "agent",
          when: 10,
          text: "1. Check A\n2. Check B",
          settled: true,
          sourceSeq: 5,
        },
      ],
    },
    initialTranscript: {
      events: savedEvents,
      head: { root_id: "file-follow", revision: 6 },
      cursors: { before: null, after: null },
      has_before: false,
      has_after: false,
    },
  });
  await ui.store.refresh();
  const key = ui.sessionLaneKey("planner", authority);
  const release = ui.retainSessionObserver("planner", authority.sessionId, authority);
  try {
    await ui.bootstrapSession("planner", authority.sessionId, true, authority);
    await vi.advanceTimersByTimeAsync(14_000);
    await pushTranscript(ui);
    expect(following(ui, key)).toBe(true);

    const rows = ui.sessionConversationRows("planner", "Supervisor", authority);
    const anchored = rows.find((row) => row.body === "1. Check A\n2. Check B");
    const unanchored = rows.find((row) => row.body === "Unanchored saved message");
    expect(anchored).toMatchObject({
      messageId: "m_anchored_follow",
      projection: "live-aggregate",
      markdownSettled: true,
    });
    expect(unanchored?.messageId).toBeNull();
    expect(unanchored?.projection).toBeUndefined();
    expect(unanchored?.markdownSettled).toBeUndefined();
  } finally {
    release();
  }
});

it("historyFollowRows refuses live reply proof when a reused producer ID belongs to a different occurrence", async () => {
  vi.useFakeTimers();
  const earlierTool = { id: "tool-follow-earlier", tool: "Bash", status: "completed", args: "{}", result: "ok" };
  const savedEvents = [
    savedHookEvent(1, { kind: "tool_call", data: earlierTool }, 1),
    savedHookEvent(2, { kind: "user_input", data: { text: "First prompt" } }, 2),
    savedHookEvent(3, { kind: "text", data: { itemId: "prod-reused-follow", text: "Old saved reply\n- item 1" } }, 3),
    savedHookEvent(4, { kind: "turn_end", data: { reason: "completed" } }, 4),
    savedHookEvent(5, { kind: "user_input", data: { text: "Second prompt" } }, 5),
    savedHookEvent(
      6,
      { kind: "text", data: { itemId: "prod-occ-mismatch", occurrenceId: "occ-saved-1", text: "1. Shared text\n2. Second" } },
      6,
    ),
    savedHookEvent(7, { kind: "turn_end", data: { reason: "completed" } }, 7),
    savedHookEvent(8, { kind: "tool_call", data: { id: "tool-follow-tail", tool: "Bash", status: "completed" } }, 8),
    savedHookEvent(9, { kind: "user_input", data: { text: "Third prompt" } }, 9),
    savedHookEvent(10, { kind: "text", data: { itemId: "prod-multi-follow", text: "Repeated reply" } }, 10),
    savedHookEvent(11, { kind: "turn_end", data: { reason: "completed" } }, 11),
    savedHookEvent(12, { kind: "user_input", data: { text: "Fourth prompt" } }, 12),
    savedHookEvent(13, { kind: "text", data: { itemId: "prod-multi-follow", text: "Repeated reply" } }, 13),
    savedHookEvent(14, { kind: "turn_end", data: { reason: "completed" } }, 14),
  ];
  const { ui } = setupCustom({
    memberAgent: "codex",
    initialTail: {
      live: true,
      turnActive: false,
      events: [
        {
          id: "tool:tool-follow-earlier",
          role: "tool",
          when: 1,
          text: "",
          tool: { id: "tool-follow-earlier", name: "Bash", status: "done", args: "{}", result: "ok" },
        },
        {
          id: "occ-live-new",
          occurrenceId: "occ-live-new",
          messageId: "prod-reused-follow",
          role: "agent",
          when: 20,
          text: "New live reply\n- item 2",
          settled: true,
          sourceSeq: 5,
        },
        {
          id: "occ-live-2",
          occurrenceId: "occ-live-2",
          messageId: "prod-occ-mismatch",
          role: "agent",
          when: 21,
          text: "1. Shared text\n2. Second",
          settled: true,
          sourceSeq: 6,
        },
        {
          id: "occ-live-3",
          occurrenceId: "occ-live-3",
          messageId: "prod-multi-follow",
          role: "agent",
          when: 22,
          text: "Repeated reply",
          settled: true,
          sourceSeq: 7,
        },
      ],
    },
    initialTranscript: {
      events: savedEvents,
      head: { root_id: "file-follow-reused", revision: 14 },
      cursors: { before: null, after: null },
      has_before: false,
      has_after: false,
    },
  });
  await ui.store.refresh();
  const key = ui.sessionLaneKey("planner", authority);
  const release = ui.retainSessionObserver("planner", authority.sessionId, authority);
  try {
    await ui.bootstrapSession("planner", authority.sessionId, true, authority);
    await vi.advanceTimersByTimeAsync(14_000);
    await pushTranscript(ui);
    expect(following(ui, key)).toBe(true);

    const rows = ui.sessionConversationRows("planner", "Supervisor", authority);
    const oldSaved = rows.find((row) => row.body === "Old saved reply\n- item 1");
    const occMismatch = rows.find((row) => row.body === "1. Shared text\n2. Second");
    expect(oldSaved).toBeDefined();
    expect(oldSaved?.recordedTurnEnded).toBe(true);
    expect(oldSaved?.messageId).toBeNull();
    expect(oldSaved?.projection).toBeUndefined();
    expect(oldSaved?.markdownSettled).toBeUndefined();

    expect(occMismatch).toBeDefined();
    expect(occMismatch?.recordedTurnEnded).toBe(true);
    expect(occMismatch?.messageId).toBeNull();
    expect(occMismatch?.projection).toBeUndefined();
    expect(occMismatch?.markdownSettled).toBeUndefined();

    const repeatedRows = rows.filter((row) => row.body === "Repeated reply");
    expect(repeatedRows).toHaveLength(2);
    for (const repeated of repeatedRows) {
      expect(repeated.messageId).toBeNull();
      expect(repeated.projection).toBeUndefined();
      expect(repeated.markdownSettled).toBeUndefined();
    }
  } finally {
    release();
  }
});

it("mixed history preferSavedBody refuses reply proof when a reused producer ID belongs to a different occurrence", async () => {
  const { ui } = setupCustom({ memberAgent: "codex" });
  await ui.store.refresh();
  const key = ui.sessionLaneKey("planner", authority);
  const liveDiffBody = {
    id: "occ-mixed-live-1",
    occurrenceId: "occ-mixed-live-1",
    messageId: "prod-mixed-diff",
    role: "agent",
    when: 20,
    text: "New live reply",
    settled: true,
    sourceSeq: 20,
  };
  const liveDiffOccSameBody = {
    // An occurrence can change across reconnects. Distinct turns prove reuse.
    turnId: "new-turn",
    id: "occ-mixed-live-2",
    occurrenceId: "occ-mixed-live-2",
    messageId: "prod-mixed-occ",
    role: "agent",
    when: 30,
    text: "1. Shared\n2. List",
    settled: true,
    sourceSeq: 21,
  };
  const saved = [
    savedHookEvent(1, { kind: "text", data: { itemId: "prod-mixed-diff", text: "Old saved reply that is longer than live\n- item 1" } }, 10),
    savedHookEvent(2, { kind: "turn_end", data: { reason: "completed" } }, 11),
    savedHookEvent(
      3,
      { kind: "text", data: { itemId: "prod-mixed-occ", turnId: "old-turn", occurrenceId: "occ-mixed-saved-old", text: "1. Shared\n2. List" } },
      12,
    ),
    savedHookEvent(4, { kind: "turn_end", data: { reason: "completed" } }, 13),
  ];
  ui.sessionStream.seed(key, [...saved, liveDiffBody, liveDiffOccSameBody] as never, false, 0, {
    canonicalRowIds: saved.map((row) => row.id),
    canonicalContent: saved as never,
    liveRowIds: [liveDiffBody.id, liveDiffOccSameBody.id],
    hasBefore: false,
    hasAfter: false,
    beforeCursor: null,
    headRootId: "file-mixed-reused",
    headRevision: 4,
  });

  const rows = ui.sessionConversationRows("planner", "Supervisor", authority);
  const oldSavedDiffBody = rows.find((row) => row.body === "Old saved reply that is longer than live\n- item 1");
  const liveNewDiffBody = rows.find((row) => row.body === "New live reply");
  const oldSavedDiffOcc = rows.find((row) => row.body === "1. Shared\n2. List" && row.messageId === null);
  const liveNewDiffOcc = rows.find((row) => row.body === "1. Shared\n2. List" && row.messageId === "prod-mixed-occ");

  expect(oldSavedDiffBody).toBeDefined();
  expect(oldSavedDiffBody?.recordedTurnEnded).toBe(true);
  expect(oldSavedDiffBody?.messageId).toBeNull();
  expect(oldSavedDiffBody?.projection).toBeUndefined();
  expect(oldSavedDiffBody?.markdownSettled).toBeUndefined();

  expect(liveNewDiffBody).toMatchObject({
    messageId: "prod-mixed-diff",
    projection: "live-aggregate",
    markdownSettled: true,
  });

  expect(oldSavedDiffOcc).toBeDefined();
  expect(oldSavedDiffOcc?.recordedTurnEnded).toBe(true);
  expect(oldSavedDiffOcc?.messageId).toBeNull();
  expect(oldSavedDiffOcc?.projection).toBeUndefined();
  expect(oldSavedDiffOcc?.markdownSettled).toBeUndefined();

  expect(liveNewDiffOcc).toMatchObject({
    messageId: "prod-mixed-occ",
    projection: "live-aggregate",
    markdownSettled: true,
  });
});

it("mixed merge accumulates occurrenceId across all saved chunks and rejects mismatched or conflicting stamps", async () => {
  const { ui } = setupCustom({ memberAgent: "codex" });
  await ui.store.refresh();
  const key = ui.sessionLaneKey("planner", authority);
  const liveReusedOcc = {
    id: "occ-live-b",
    occurrenceId: "occ-live-b",
    messageId: "prod-chunk-occ",
    role: "agent",
    when: 20,
    text: "Saved A part 1",
    settled: false,
    sourceSeq: 20,
  };
  const liveConflictingSaved = {
    id: "occ-conflict-1",
    occurrenceId: "occ-conflict-1",
    messageId: "prod-chunk-conflict",
    role: "agent",
    when: 30,
    text: "Conflict part 1 and part 2",
    settled: true,
    sourceSeq: 21,
  };
  const saved = [
    savedHookEvent(1, { kind: "text", data: { itemId: "prod-chunk-occ", text: "Saved A part 1\n" } }, 10),
    savedHookEvent(2, { kind: "text", data: { itemId: "prod-chunk-occ", occurrenceId: "occ-saved-a", text: "- alpha\n- beta" } }, 11),
    savedHookEvent(3, { kind: "turn_end", data: { reason: "completed" } }, 12),
    savedHookEvent(4, { kind: "text", data: { itemId: "prod-chunk-conflict", occurrenceId: "occ-conflict-1", text: "Conflict part 1 " } }, 13),
    savedHookEvent(5, { kind: "text", data: { itemId: "prod-chunk-conflict", occurrenceId: "occ-conflict-2", text: "and part 2" } }, 14),
    savedHookEvent(6, { kind: "turn_end", data: { reason: "completed" } }, 15),
  ];
  ui.sessionStream.seed(key, [...saved, liveReusedOcc, liveConflictingSaved] as never, false, 0, {
    canonicalRowIds: saved.map((row) => row.id),
    canonicalContent: saved as never,
    liveRowIds: [liveReusedOcc.id, liveConflictingSaved.id],
    hasBefore: false,
    hasAfter: false,
    beforeCursor: null,
    headRootId: "file-mixed-chunk-occ",
    headRevision: 6,
  });

  const rows = ui.sessionConversationRows("planner", "Supervisor", authority);
  const savedA = rows.find((row) => row.body === "Saved A part 1\n- alpha\n- beta");
  const liveB = rows.find((row) => row.body === "Saved A part 1");
  expect(savedA).toBeDefined();
  expect(savedA?.recordedTurnEnded).toBe(true);
  expect(savedA?.messageId).toBeNull();
  expect(savedA?.projection).toBeUndefined();
  expect(savedA?.markdownSettled).toBeUndefined();

  expect(liveB).toBeDefined();
  expect(liveB?.body).toBe("Saved A part 1");
  expect(liveB?.messageId).toBe("prod-chunk-occ");
  expect(liveB?.projection).toBe("live-aggregate");
  expect(liveB?.recordedTurnEnded).toBeUndefined();
  expect(liveB?.markdownSettled).toBeUndefined();

  const savedConflict = rows.find((row) => row.body === "Conflict part 1 and part 2" && row.messageId === null);
  const liveConflict = rows.find((row) => row.body === "Conflict part 1 and part 2" && row.messageId === "prod-chunk-conflict");
  expect(savedConflict).toBeDefined();
  expect(savedConflict?.recordedTurnEnded).toBe(true);
  expect(liveConflict).toBeDefined();

  const contract = buildNexusChatContract({
    chatPlane: createChatPlaneContract(),
    mode: "session",
    target: "planner",
    operatorName: "Supervisor",
    inFlight: false,
    onSubmit: async () => undefined,
    rows,
  });
  const liveContractMsg = contract.core.transcript.messages.find((msg) => msg.id === liveB!.key);
  expect(liveContractMsg?.content).toBe("Saved A part 1");
  expect(liveContractMsg?.metadata?.markdownSettled).toBeUndefined();
  expect(liveContractMsg?.metadata?.nexusSession).toBeUndefined();
});

it("mixed merge retains both rows when an open live row reuses a saved producer ID with incompatible text", async () => {
  const { ui } = setupCustom({ memberAgent: "codex" });
  await ui.store.refresh();
  const key = ui.sessionLaneKey("planner", authority);
  const openLiveB = {
    id: "live-open-reused",
    messageId: "prod-open-reused",
    role: "agent",
    when: 20,
    text: "Brand new streaming answer B",
    settled: false,
    sourceSeq: 20,
  };
  const saved = [
    savedHookEvent(1, { kind: "text", data: { itemId: "prod-open-reused", text: "Completed answer A\n- alpha" } }, 10),
    savedHookEvent(2, { kind: "turn_end", data: { reason: "completed" } }, 11),
  ];
  ui.sessionStream.seed(key, [...saved, openLiveB] as never, false, 0, {
    canonicalRowIds: saved.map((row) => row.id),
    canonicalContent: saved as never,
    liveRowIds: [openLiveB.id],
    hasBefore: false,
    hasAfter: false,
    beforeCursor: null,
    headRootId: "file-mixed-open-reused",
    headRevision: 2,
  });

  const rows = ui.sessionConversationRows("planner", "Supervisor", authority);
  const savedA = rows.find((row) => row.body === "Completed answer A\n- alpha");
  const liveB = rows.find((row) => row.body === "Brand new streaming answer B");

  expect(savedA).toBeDefined();
  expect(savedA?.recordedTurnEnded).toBe(true);
  expect(savedA?.messageId).toBeNull();
  expect(savedA?.projection).toBeUndefined();
  expect(savedA?.markdownSettled).toBeUndefined();

  expect(liveB).toBeDefined();
  expect(liveB?.body).toBe("Brand new streaming answer B");
  expect(liveB?.messageId).toBe("prod-open-reused");
  expect(liveB?.projection).toBe("live-aggregate");
  expect(liveB?.recordedTurnEnded).toBeUndefined();
  expect(liveB?.markdownSettled).toBeUndefined();

  const contract = buildNexusChatContract({
    chatPlane: createChatPlaneContract(),
    mode: "session",
    target: "planner",
    operatorName: "Supervisor",
    inFlight: false,
    onSubmit: async () => undefined,
    rows,
  });
  const liveContractMsg = contract.core.transcript.messages.find((msg) => msg.id === liveB!.key);
  expect(liveContractMsg?.content).toBe("Brand new streaming answer B");
  expect(liveContractMsg?.metadata?.markdownSettled).toBeUndefined();
  expect(liveContractMsg?.metadata?.nexusSession).toBeUndefined();
  expect(contract.core.transcript.messages.map((msg) => msg.content)).toEqual([
    "Completed answer A\n- alpha",
    "Brand new streaming answer B",
  ]);
});

it("mixed merge preserves distinct rows for legacy saved A and empty/whitespace open B with recycled producer ID until B receives its own bytes", async () => {
  const cases = [
    { name: "unstamped empty", liveText: "", liveOcc: undefined as string | undefined },
    { name: "fresh-occurrence empty", liveText: "", liveOcc: "occ-fresh-empty-b" },
    { name: "unstamped whitespace", liveText: "   \n", liveOcc: undefined as string | undefined },
    { name: "fresh-occurrence whitespace", liveText: "   \n", liveOcc: "occ-fresh-ws-b" },
  ];

  for (const [idx, variant] of cases.entries()) {
    const { ui } = setupCustom({ memberAgent: "codex" });
    await ui.store.refresh();
    const key = ui.sessionLaneKey("planner", authority);
    const producerId = `prod-legacy-recycled-${idx}`;
    const savedBodyA = `Legacy saved reply A (${variant.name})\n- bullet 1`;
    const saved = [
      savedHookEvent(1, { kind: "text", data: { itemId: producerId, text: savedBodyA } }, 10),
      savedHookEvent(2, { kind: "turn_end", data: { reason: "completed" } }, 11),
    ];
    const openLiveB = {
      id: `live-open-b-${idx}`,
      ...(variant.liveOcc ? { occurrenceId: variant.liveOcc } : {}),
      messageId: producerId,
      role: "agent",
      when: 20,
      text: variant.liveText,
      settled: false,
      sourceSeq: 20,
    };
    ui.sessionStream.seed(key, [...saved, openLiveB] as never, false, 0, {
      canonicalRowIds: saved.map((row) => row.id),
      canonicalContent: saved as never,
      liveRowIds: [openLiveB.id],
      hasBefore: false,
      hasAfter: false,
      beforeCursor: null,
      headRootId: `file-empty-open-${idx}`,
      headRevision: 2,
    });

    const rowsOpen = ui.sessionConversationRows("planner", "Supervisor", authority);
    const savedAOpen = rowsOpen.find((row) => row.body === savedBodyA);
    const liveBOpen = rowsOpen.find((row) => row.messageId === producerId);

    expect(savedAOpen).toBeDefined();
    expect(savedAOpen?.recordedTurnEnded).toBe(true);
    expect(savedAOpen?.messageId).toBeNull();
    expect(savedAOpen?.projection).toBeUndefined();
    expect(savedAOpen?.markdownSettled).toBeUndefined();

    expect(liveBOpen).toBeDefined();
    expect(liveBOpen?.key).not.toBe(savedAOpen?.key);
    expect(liveBOpen?.body).toBe(variant.liveText);
    expect(liveBOpen?.projection).toBe("live-aggregate");
    expect(liveBOpen?.recordedTurnEnded).toBeUndefined();
    expect(liveBOpen?.markdownSettled).toBeUndefined();

    const openContract = buildNexusChatContract({
      chatPlane: createChatPlaneContract(),
      mode: "session",
      target: "planner",
      operatorName: "Supervisor",
      inFlight: false,
      onSubmit: async () => undefined,
      rows: rowsOpen,
    });
    const openLiveMsg = openContract.core.transcript.messages.find((msg) => msg.id === liveBOpen!.key);
    expect(openLiveMsg?.content).toBe(variant.liveText);
    expect(openLiveMsg?.metadata?.markdownSettled).toBeUndefined();
    expect(openLiveMsg?.metadata?.nexusSession).toBeUndefined();
    expect(openContract.core.transcript.messages.map((msg) => msg.content)).toEqual([
      savedBodyA,
      variant.liveText,
    ]);

    const liveRowKey = variant.liveOcc ?? producerId;
    const deltaB = "B's first different streaming bytes";
    ui.sessionStream.apply({
      session: "planner",
      laneKey: key,
      op: "append_text",
      rowId: liveRowKey,
      delta: deltaB,
      sourceSeq: 21,
    });

    const rowsAfterDelta = ui.sessionConversationRows("planner", "Supervisor", authority);
    const savedAAfter = rowsAfterDelta.find((row) => row.body === savedBodyA);
    const expectedBodyB = `${variant.liveText}${deltaB}`;
    const liveBAfter = rowsAfterDelta.find((row) => row.messageId === producerId);

    expect(savedAAfter).toBeDefined();
    expect(savedAAfter?.recordedTurnEnded).toBe(true);
    expect(savedAAfter?.messageId).toBeNull();

    expect(liveBAfter).toBeDefined();
    expect(liveBAfter?.body).toBe(expectedBodyB);
    expect(liveBAfter?.recordedTurnEnded).toBeUndefined();
    expect(liveBAfter?.markdownSettled).toBeUndefined();
    expect(rowsAfterDelta.map((row) => row.body)).toEqual([savedBodyA, expectedBodyB]);
  }
});

it("positive establishment proof anchors shared-occurrence empty open row and legacy compatible prefix, and blocks empty saved body false match", async () => {
  const { ui } = setupCustom({ memberAgent: "codex" });
  await ui.store.refresh();
  const key = ui.sessionLaneKey("planner", authority);

  const sharedOccEmptyOpen = {
    id: "occ-shared-empty",
    occurrenceId: "occ-shared-empty",
    messageId: "prod-shared-empty",
    role: "agent",
    when: 10,
    text: "",
    settled: false,
    sourceSeq: 10,
  };
  const legacyPrefixOpen = {
    id: "live-legacy-prefix",
    messageId: "prod-legacy-prefix",
    role: "agent",
    when: 20,
    text: "Legacy prefix",
    settled: false,
    sourceSeq: 11,
  };
  const liveUnrelatedAfterEmptySaved = {
    id: "live-nonempty-unrelated",
    messageId: "prod-empty-saved",
    role: "agent",
    when: 30,
    text: "Distinct live reply",
    settled: false,
    sourceSeq: 12,
  };

  const saved = [
    savedHookEvent(
      1,
      { kind: "text", data: { itemId: "prod-shared-empty", occurrenceId: "occ-shared-empty", text: "Shared occurrence full body" } },
      10,
    ),
    savedHookEvent(2, { kind: "turn_end", data: { reason: "completed" } }, 11),
    savedHookEvent(
      3,
      { kind: "text", data: { itemId: "prod-legacy-prefix", text: "Legacy prefix and full continuation" } },
      20,
    ),
    savedHookEvent(4, { kind: "turn_end", data: { reason: "completed" } }, 21),
    savedHookEvent(
      5,
      { kind: "text", data: { itemId: "prod-empty-saved", text: "" } },
      25,
    ),
    savedHookEvent(6, { kind: "turn_end", data: { reason: "completed" } }, 26),
  ];

  ui.sessionStream.seed(
    key,
    [...saved, sharedOccEmptyOpen, legacyPrefixOpen, liveUnrelatedAfterEmptySaved] as never,
    false,
    0,
    {
      canonicalRowIds: saved.map((row) => row.id),
      canonicalContent: saved as never,
      liveRowIds: [sharedOccEmptyOpen.id, legacyPrefixOpen.id, liveUnrelatedAfterEmptySaved.id],
      hasBefore: false,
      hasAfter: false,
      beforeCursor: null,
      headRootId: "file-positive-proof",
      headRevision: 6,
    },
  );

  const rows = ui.sessionConversationRows("planner", "Supervisor", authority);

  // 1) Shared occurrenceId empty open row anchors cleanly into one row.
  const sharedMatches = rows.filter((row) => row.messageId === "prod-shared-empty");
  expect(sharedMatches).toHaveLength(1);
  expect(sharedMatches[0]).toMatchObject({
    body: "Shared occurrence full body",
    messageId: "prod-shared-empty",
    projection: "live-aggregate",
    recordedTurnEnded: true,
  });

  // 2) Legacy unstamped live row anchors once compatible non-empty prefix is established.
  const legacyMatches = rows.filter((row) => row.messageId === "prod-legacy-prefix");
  expect(legacyMatches).toHaveLength(1);
  expect(legacyMatches[0]).toMatchObject({
    body: "Legacy prefix and full continuation",
    messageId: "prod-legacy-prefix",
    projection: "live-aggregate",
    recordedTurnEnded: true,
  });

  // 3) Empty saved body + non-empty live row without shared occurrenceId stays distinct (no normLive.startsWith("") merge).
  const emptySavedRow = rows.find((row) => row.body === "" && row.messageId === null);
  const distinctLiveRow = rows.find((row) => row.body === "Distinct live reply");
  expect(emptySavedRow).toBeDefined();
  expect(emptySavedRow?.recordedTurnEnded).toBe(true);
  expect(distinctLiveRow).toBeDefined();
  expect(distinctLiveRow?.messageId).toBe("prod-empty-saved");
  expect(distinctLiveRow?.projection).toBe("live-aggregate");
  expect(distinctLiveRow?.recordedTurnEnded).toBeUndefined();
});

it("propagates liveTurnEnded and preserves recordedTurnEnded across saved+live merges and tool-only turns", async () => {
  const { ui } = setupCustom({ memberAgent: "claude" });
  await ui.store.refresh();
  const key = ui.sessionLaneKey("planner", authority);

  const saved = [
    savedHookEvent(
      1,
      {
        kind: "tool_call",
        data: { id: "tool-only-1", tool: "Bash", status: "done", input: "true", content: "" },
      },
      10,
    ),
    savedHookEvent(2, { kind: "turn_end", data: { reason: "completed" } }, 11),
    savedHookEvent(
      3,
      {
        kind: "text",
        data: { itemId: "item-ws", occurrenceId: "occ-ws", text: "No response requested." },
      },
      20,
    ),
    savedHookEvent(4, { kind: "turn_end", data: { reason: "completed" } }, 21),
    savedHookEvent(
      5,
      {
        kind: "text",
        data: { itemId: "item-short", occurrenceId: "occ-short", text: "Short" },
      },
      30,
    ),
    savedHookEvent(6, { kind: "turn_end", data: { reason: "completed" } }, 31),
  ];

  // Live rows:
  // 1) Matching tool row (preferSavedBody is false for tools) -> preserves recordedTurnEnded.
  // 2) Live row with trailing newline (preferSavedBody is false, normalized matches saved) -> preserves recordedTurnEnded + liveTurnEnded.
  // 3) Live row with extra real words beyond saved body -> does NOT inherit saved recordedTurnEnded.
  // 4) Pure live row with turnEnded=true -> projects liveTurnEnded=true.
  const liveTool = {
    id: "live-tool-only-1",
    occurrenceId: "occ-tool-only-1",
    role: "tool",
    when: 10,
    text: "",
    tool: { id: "tool-only-1", name: "Bash", status: "done", args: "true", result: "" },
    sourceSeq: 10,
  };
  const liveWs = {
    id: "live-ws",
    occurrenceId: "occ-ws",
    messageId: "item-ws",
    role: "agent",
    when: 20,
    text: "No response requested.\n",
    settled: true,
    turnEnded: true,
    sourceSeq: 20,
  };
  const liveLonger = {
    id: "live-short",
    occurrenceId: "occ-short",
    messageId: "item-short",
    role: "agent",
    when: 30,
    text: "Short plus extra live continuation",
    settled: true,
    sourceSeq: 30,
  };
  const liveOnly = {
    id: "live-only-noop",
    occurrenceId: "occ-live-only-noop",
    messageId: "item-live-only",
    role: "agent",
    when: 40,
    text: "No response requested.",
    settled: true,
    turnEnded: true,
    sourceSeq: 40,
  };

  ui.sessionStream.seed(
    key,
    [...saved, liveTool, liveWs, liveLonger, liveOnly] as never,
    false,
    0,
    {
      canonicalRowIds: saved.map((row) => row.id),
      canonicalContent: saved as never,
      liveRowIds: [liveTool.id, liveWs.id, liveLonger.id, liveOnly.id],
      hasBefore: false,
      hasAfter: false,
      beforeCursor: null,
      headRootId: "file-turn-ended",
      headRevision: 6,
    },
  );

  const rows = ui.sessionConversationRows("planner", "Supervisor", authority);
  const toolRow = rows.find((row) => row.tool?.id === "tool-only-1");
  expect(toolRow?.recordedTurnEnded).toBe(true);

  const wsRow = rows.find((row) => row.messageId === "item-ws");
  expect(wsRow).toMatchObject({
    body: "No response requested.\n",
    recordedTurnEnded: true,
    liveTurnEnded: true,
    markdownSettled: true,
  });

  const longerRow = rows.find((row) => row.messageId === "item-short");
  expect(longerRow?.body).toBe("Short plus extra live continuation");
  expect(longerRow?.recordedTurnEnded).toBeUndefined();

  const liveOnlyRow = rows.find((row) => row.messageId === "item-live-only");
  expect(liveOnlyRow).toMatchObject({
    body: "No response requested.",
    liveTurnEnded: true,
    markdownSettled: true,
  });
});

it.each([
  [null, 1],
  ["nexus-occurrence:v1:different", 2],
] as const)("reconnect reconciles mid-seed replies with explicit occurrence %s", async (explicit, count) => {
  const { ui } = setupCustom();
  await ui.store.refresh();
  const key = ui.sessionLaneKey("planner", authority);
  const occurrenceId = "nexus-occurrence:v1:reconnect-1";
  const text = "Reconnect reply";
  const saved = savedHookEvent(1, { kind: "text", data: { itemId: "producer-1", occurrenceId, text } }, 10);
  const start = ui.sessionStream.getSnapshot(key).revision;
  ui.sessionStream.apply({
    session: "planner", laneKey: key, op: "upsert",
    row: { id: "live-1", occurrenceId: explicit, messageId: occurrenceId, role: "agent", when: 10, text, settled: true },
  });
  const replies = () => ui.sessionConversationRows("planner", "Supervisor", authority).filter(row => row.body === text);
  expect(replies()).toHaveLength(1);
  ui.sessionStream.seed(key, [saved] as never, false, start, {
    canonicalRowIds: [saved.id], canonicalContent: [saved] as never, liveRowIds: [],
    hasBefore: false, beforeCursor: null, headRootId: "file-codex", headRevision: 1,
  });
  expect(ui.sessionStream.getSnapshot(key).rows.size).toBe(2);
  expect(replies()).toHaveLength(count);
});

it.each([
  ["same settled reply", {}, 1],
  ["different time", { when: 11 }, 2],
  ["ambiguous live producer", {}, 3],
  ["missing time", { when: 0 }, 2],
  ["whitespace body", { text: " " }, 2],
  ["same unique reply after occurrence rotation", { occurrenceId: "other" }, 1],
  ["conflicting occurrence and turn", { occurrenceId: "other", turnId: "other-turn" }, 2],
  ["different body", { text: "Reconnect reply " }, 2],
  ["still streaming", { settled: false }, 2],
  ["different producer", { messageId: "other" }, 2],
  ["conflicting turn", { turnId: "other-turn" }, 2],
] as const)("reconnect producer-only live anchor: %s", async (scenario, change, count) => {
  const { ui } = setupCustom();
  await ui.store.refresh();
  const key = ui.sessionLaneKey("planner", authority);
  const data = { itemId: "producer-1", occurrenceId: "occ-1", turnId: "turn-1", text: "Reconnect reply" };
  if (scenario === "whitespace body") data.text = " ";
  const saved = savedHookEvent(1, { kind: "text", data }, scenario === "missing time" ? 0 : 10);
  const start = ui.sessionStream.getSnapshot(key).revision;
  ui.sessionStream.apply({
    session: "planner", laneKey: key, op: "upsert",
    row: {
      id: "live-1", occurrenceId: null, messageId: data.itemId, role: "agent",
      when: 10, text: data.text, settled: true, ...change,
    },
  });
  if (scenario === "ambiguous live producer") {
    ui.sessionStream.apply({
      session: "planner", laneKey: key, op: "upsert",
      row: {
        id: "live-2", occurrenceId: "occ-2", messageId: data.itemId, role: "agent",
        when: 10, text: data.text, settled: true,
      },
    });
  }
  ui.sessionStream.seed(key, [saved] as never, false, start, {
    canonicalRowIds: [saved.id], canonicalContent: [saved] as never, liveRowIds: [],
    hasBefore: false, beforeCursor: null, headRootId: "file-codex", headRevision: 1,
  });
  expect(ui.sessionStream.getSnapshot(key).rows.size).toBe(scenario === "ambiguous live producer" ? 3 : 2);
  expect(ui.sessionConversationRows("planner", "Supervisor", authority)).toHaveLength(count);
});

it.each([false, true])("keeps the confirmed follow mode (%s) across repeated slow live reads", async (saved) => {
  const { ui, setTail, key, release } = await stuckLane();
  await vi.advanceTimersByTimeAsync(14_000);
  if (saved) await pushTranscript(ui);
  expect(following(ui, key)).toBe(saved);
  for (let i = 0; i < 4; i++) {
    setTail(new Promise(resolve => setTimeout(() => resolve({ live: true, events: [] }), 3500)));
    await pushTranscript(ui);
    await vi.advanceTimersByTimeAsync(1800);
    await flushTranscriptPush();
    expect(following(ui, key)).toBe(saved);
    await vi.advanceTimersByTimeAsync(1800);
  }
  release();
});
