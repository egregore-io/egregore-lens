// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NexusUi } from "./runtime";
import type { PluginContext } from "./plugin-api";
import {
  flushNexusStatusCacheNow, readCachedFleetStatus, readCachedRuntimeSnapshot,
  resetNexusStatusCacheForTest, writeCachedFleetStatus, writeCachedRuntimeSnapshot,
} from "./nexusStatusCache";

const phone = vi.hoisted(() => ({
  data: new Map<string, unknown>(),
  resets: new Set<() => void>(),
  active: true,
}));
vi.mock("@/lib/phoneCache", () => ({
  phoneRead: async (key: string) => structuredClone(phone.data.get(key)),
  phoneWrite: async (key: string, value: unknown) => { phone.data.set(key, structuredClone(value)); },
  phoneCacheActive: () => phone.active,
  subscribePhoneCacheReset: (fn: () => void) => { phone.resets.add(fn); return () => phone.resets.delete(fn); },
  phoneStorage: {
    getItem: (key: string) => phone.data.get(key) ?? null,
    setItem: (key: string, value: string) => phone.data.set(key, value),
    removeItem: (key: string) => phone.data.delete(key),
  },
}));

const gateway = "https://node.test";
const lane = { agentId: "a_one", sessionId: "s_one", gatewayUrl: gateway };
const member = { ...lane, name: "one", agent: "claude", role: null, presence: "online", currentWork: null };
const viewer = { gatewayUrl: gateway, localOperatorName: "fixture", localOperatorProject: "default" };
const instances: NexusUi[] = [];
const row = (id: string) => ({ id, occurrenceId: id, role: "agent", text: id, when: 1 });
const message = (id: string, when: number) => ({ messageId: id, when, from: "one", body: id });
function setup(project = "default", threadId = "t_one") {
  const invoke = vi.fn(async (verb: string, args: Record<string, unknown> = {}) => {
    if (verb === "status") return { ...viewer, localOperatorProject: project, connected: true,
      configured: true, writeAuthenticated: true, recordingMode: "gateway" };
    if (verb === "members") return { members: [member] };
    if (verb === "threads") return { threads: [{ name: "general", threadId, members: [], lastAt: 1 }] };
    if (verb === "session_transcript_cached") return null;
    if (verb === "session_transcript") return {
      mode: args.anchorRowId ? "append" : "replace", events: [row(args.anchorRowId ? "second" : "first")],
      head: { root_id: "file", revision: args.anchorRowId ? 2 : 1 },
      cursors: { after: { row_id: args.anchorRowId ? "cursor-2" : "cursor-1" } },
    };
    if (verb === "observe_tail") return { events: [], live: true };
    if (verb === "queue_snapshot") return { sessionId: lane.sessionId, commands: [] };
    if (verb === "thread_history_cached") return { entries: [] };
    if (verb === "dm_history") return { entries: [message("direct", 1)] };
    if (verb === "thread_history") return { gatewayUrl: gateway, mode: args.anchor ? "append" : "replace",
      entries: args.anchor ? [message("next", 2)] : [message("first", 1)] };
    return {};
  });
  const events = new Map<string, (event: unknown) => void>();
  const ui = new NexusUi({
    backend: { invoke }, storage: { get: (_: string, v: unknown) => v }, fail: vi.fn(),
    events: { on(key: string, f: (event: unknown) => void) { events.set(key, f); return () => events.delete(key); } },
  } as unknown as PluginContext);
  instances.push(ui);
  return { ui, invoke, emit: (event: unknown) => events.get("session-stream")?.(event) };
}
beforeEach(() => {
  document.documentElement.dataset.lensMobile = "true";
  phone.active = true;
  phone.data.clear();
  resetNexusStatusCacheForTest();
});
afterEach(() => {
  instances.splice(0).forEach(ui => ui.dispose());
  resetNexusStatusCacheForTest();
  delete document.documentElement.dataset.lensMobile;
});

it("uses the warmed phone store only, never plaintext, and drops in-memory fleet and brief on reset", () => {
  const scope = "fixture\0default";
  writeCachedFleetStatus(gateway, { members: [member], threads: [], runtimes: [] }, scope);
  writeCachedRuntimeSnapshot(gateway, lane.agentId, lane.sessionId, { runtime: null, runtimes: [] }, scope);
  flushNexusStatusCacheNow();
  for (const key of ["lens.nexus.fleetStatusCache.v1", "lens.nexus.runtimeSnapshotCache.v1"]) {
    expect(phone.data.has(key)).toBe(true);
    expect(window.localStorage.getItem(key)).toBeNull();
  }
  resetNexusStatusCacheForTest();
  expect(readCachedFleetStatus(gateway, scope)?.members[0]?.agentId).toBe(lane.agentId);
  expect(readCachedRuntimeSnapshot(gateway, lane.agentId, lane.sessionId, scope)).not.toBeNull();
  phone.data.clear();
  for (const reset of phone.resets) reset();
  expect(readCachedFleetStatus(gateway, scope)).toBeNull();
  expect(readCachedRuntimeSnapshot(gateway, lane.agentId, lane.sessionId, scope)).toBeNull();
});

it("paints a proved phone session before wire and asks only after its retained anchor", async () => {
  const first = setup();
  await first.ui.store.refresh();
  await first.ui.bootstrapSession("one", lane.sessionId, true, lane);
  expect(first.ui.sessionConversationRows("one", "fixture", lane).map(r => r.body)).toEqual(["first"]);
  const next = setup();
  await next.ui.store.refresh();
  await next.ui.restoreKeptSession("one", lane);
  expect(next.ui.sessionConversationRows("one", "fixture", lane).map(r => r.body)).toEqual(["first"]);
  expect(next.invoke.mock.calls.some(([verb]) => verb === "session_transcript_cached")).toBe(false);
  const held = next.ui.sessionStream.getSnapshot(next.ui.sessionLaneKey("one", lane));
  expect(held.turnActive).toBe(false);
  expect(held.queueCommands.size).toBe(0);
  await next.ui.bootstrapSession("one", lane.sessionId, true, lane);
  expect(next.invoke.mock.calls.find(([verb]) => verb === "session_transcript")?.[1])
    .toMatchObject({ direction: "after", anchorRowId: "cursor-1", anchorSeq: 1 });
  expect(next.ui.sessionConversationRows("one", "fixture", lane).map(r => r.body)).toEqual(["first", "second"]);
  const other = setup("different");
  await other.ui.store.refresh();
  await other.ui.restoreKeptSession("one", lane);
  expect(other.ui.sessionConversationRows("one", "fixture", lane)).toEqual([]);
});

it("shows only the matching local operator DM before its bound refresh", async () => {
  const first = setup();
  await first.ui.store.refresh();
  await first.ui.conversationRows("dm", "one", undefined, gateway);
  const next = setup();
  await next.ui.store.refresh();
  const show = vi.fn();
  await next.ui.conversationRows("dm", "one", undefined, gateway, show);
  expect(show).toHaveBeenCalledWith([expect.objectContaining({ body: "direct" })]);
  await next.ui.conversationRows("dm", "one", "other", gateway, show);
  await next.ui.conversationRows("dm", "one", undefined, undefined, show);
  const other = setup("other");
  await other.ui.store.refresh();
  await other.ui.conversationRows("dm", "one", undefined, gateway, show);
  expect(show).toHaveBeenCalledTimes(1);
});

it("opens an exact channel at the newest phone message, persists appends, never crosses thread incarnations", async () => {
  const first = setup();
  await first.ui.store.refresh();
  await first.ui.syncChannel("general", gateway);
  const next = setup();
  await next.ui.store.refresh();
  await next.ui.syncChannel("general", gateway);
  expect(next.invoke.mock.calls.filter(([v]) => v.startsWith("thread_history")).map(([v,a]) => [v, a?.anchor]))
    .toEqual([["thread_history", { messageId: "first", when: 1 }]]);
  expect(next.ui.channelLanes.peek(gateway, "general")?.entries.map(e => e.messageId)).toEqual(["first", "next"]);
  const later = setup();
  await later.ui.store.refresh();
  await later.ui.syncChannel("general", gateway);
  expect(later.invoke.mock.calls.find(([v]) => v === "thread_history")?.[1]?.anchor).toEqual({ messageId: "next", when: 2 });
  const other = setup("default", "new-thread");
  await other.ui.store.refresh();
  await other.ui.syncChannel("general", gateway);
  expect(other.invoke.mock.calls.find(([v]) => v === "thread_history")?.[1]?.anchor).toBeUndefined();
});

it("marks pushed text on an evicted phone lane without rebuilding its transcript or asking for history", async () => {
  const { ui, invoke, emit } = setup();
  await ui.store.refresh();
  const key = ui.sessionLaneKey(member.name, lane);
  const agent = { kind: "agent", agentId: lane.agentId, sessionId: lane.sessionId } as const;
  ui["evictClosedTranscriptLane"](key);
  invoke.mockClear();
  vi.useFakeTimers();
  try {
    emit({ gateway, session: member.name, agentId: lane.agentId, runtimeSessionId: lane.sessionId,
      op: "upsert", row: row("post-eviction") });
    await vi.advanceTimersByTimeAsync(32);
    ui.unread.track(gateway, [agent]);
    expect(ui.unread.mark(gateway, agent)?.kind).toBe("dot");
    expect(ui.sessionStream.getSnapshot(key).rows.size).toBe(0);
    expect(invoke).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});
