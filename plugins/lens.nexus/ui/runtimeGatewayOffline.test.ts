// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { NexusUi } from "./runtime";
import type { PluginContext } from "./plugin-api";
import type { NexusStatus } from "./model";

const gateway = "http://127.0.0.1:4100";
const lane = { agentId: "a_one", sessionId: "s_one", gatewayUrl: gateway };
const member = { ...lane, name: "one", agent: "claude", presence: "online" };
const viewer: NexusStatus = { configured: true, connected: true, gatewayUrl: gateway, recordingMode: "gateway",
  localOperatorName: "supervisor", localOperatorProject: "default", writeAuthenticated: true };
const outage = new Error(`Error invoking remote method 'lens:invoke': Error: nexus.queue_snapshot: nexus gateway unreachable at ${gateway}: timed out`);
const row = (id: string) => ({ id, occurrenceId: id, role: "agent", text: id, when: 1 });
const instances: NexusUi[] = [];
afterEach(() => { instances.splice(0).forEach(ui => ui.dispose()); vi.useRealTimers(); });

function setup() {
  let status: NexusStatus = viewer;
  let queueError: Error | null = null;
  let historyError: Error | null = null;
  let members: Promise<unknown> | null = null;
  let stalledRead: { verb: string; reply: Promise<unknown> } | undefined;
  let changed = false;
  const invoke = vi.fn(async (verb: string, args: Record<string, unknown> = {}) => {
    if (verb === stalledRead?.verb) return stalledRead.reply;
    if (verb === "status") return status;
    if (verb === "members") return members ?? { members: [member] };
    if (verb === "threads") return { threads: [{ name: "general" }] };
    if (verb === "queue_snapshot") {
      if (queueError) throw queueError;
      return { sessionId: lane.sessionId, commands: [] };
    }
    if (verb === "observe_tail") return { live: true, events: [] };
    if (verb === "submission_recovery") return { sessionId: lane.sessionId, sourceGeneration: "gen", entries: [], dismissed: [] };
    if (verb === "session_transcript_cached" || verb === "thread_history_cached") return null;
    if (verb === "thread_history") return { entries: [changed ? { messageId: "new", body: "later" } : { messageId: "old", body: "earlier" }],
      gatewayUrl: gateway, mode: args.anchor ? "append" : "replace" };
    if (verb === "session_transcript" && historyError) throw historyError;
    if (verb === "session_transcript") return { events: args.anchorRowId ? changed ? [row("new")] : [] : [row("old")],
      mode: args.anchorRowId ? "append" : "replace", head: { root_id: "file", revision: changed ? 2 : 1 },
      cursors: { after: { row_id: changed ? "cursor-2" : "cursor-1" } } };
    return {};
  });
  const listeners = new Map<string, (payload: unknown) => void>();
  const ui = new NexusUi({
    backend: { invoke },
    storage: { get: (_key: string, fallback: unknown) => fallback },
    events: {
      on: (stream: string, listener: (payload: unknown) => void) => {
        listeners.set(stream, listener);
        return () => { listeners.delete(stream); };
      },
    },
    fail: vi.fn(),
  } as unknown as PluginContext);
  instances.push(ui);
  let pushSeq = 0;
  const pushTranscript = async () => {
    listeners.get("session-stream")?.({
      session: "one",
      gateway,
      agentId: lane.agentId,
      runtimeSessionId: lane.sessionId,
      op: "transcript_updated",
      latestSeq: ++pushSeq,
    });
    await vi.advanceTimersByTimeAsync(16);
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
  };
  return { ui, invoke, pushTranscript, status: (value: NexusStatus) => { status = value; }, queue: (value: Error | null) => { queueError = value; },
    history: (value: Error | null) => { historyError = value; },
    stall: (verb: string, reply: Promise<unknown>) => { stalledRead = { verb, reply }; },
    roster: (value: Promise<unknown>) => { members = value; }, advance: () => { changed = true; } };
}

it("retains the proved lane, channel and roster on queue failure, probes in the background and resumes both held cursors once", async () => {
  vi.useFakeTimers();
  const h = setup();
  await h.ui.store.refresh();
  await h.ui.bootstrapSession("one", lane.sessionId, true, lane);
  await h.ui.syncChannel("general", gateway);
  const held = h.ui.channelLanes.peek(gateway, "general")?.entries;
  h.queue(outage);
  await expect(h.ui.refreshQueueProjection("one", lane)).rejects.toThrow(/unreachable/);
  expect(h.ui.store.getSnapshot()).toMatchObject({ gatewayOffline: true, status: { connected: false, writeAuthenticated: false },
    members: [member], threads: [{ name: "general" }] });
  expect(h.ui.sessionConversationRows("one", "supervisor", lane).map(r => r.body)).toEqual(["old"]);
  expect(h.ui.channelLanes.peek(gateway, "general")?.entries).toBe(held);
  await expect(h.ui.send("session", "one", "no", { sessionAuthority: lane })).rejects.toThrow(/read-only/);
  await expect(h.ui.send("thread", "general", "no")).rejects.toThrow(/read-only/);
  await expect(h.ui.send("dm", "one", "no")).rejects.toThrow(/read-only/);
  expect(h.invoke.mock.calls.some(([verb]) => ["prompt", "post", "dm"].includes(verb))).toBe(false);
  // Healthy status/roster alone cannot clear a continuing queue outage.
  await vi.advanceTimersByTimeAsync(2_000);
  expect(h.ui.store.getSnapshot().gatewayOffline).toBe(true);
  h.queue(null);
  h.advance();
  await vi.advanceTimersByTimeAsync(4_000);
  expect(h.ui.store.getSnapshot().gatewayOffline).toBe(false);
  await h.ui.refreshSessionDelta("one", lane);
  await h.ui.syncChannel("general", gateway);
  expect(h.invoke.mock.calls.filter(([verb]) => verb === "session_transcript").at(-1)?.[1]).toMatchObject({ anchorRowId: "cursor-1" });
  expect(h.ui.sessionConversationRows("one", "supervisor", lane).map(r => r.body)).toEqual(["old", "new"]);
  expect(h.ui.channelLanes.peek(gateway, "general")?.entries.map(e => e.messageId)).toEqual(["old", "new"]);
});

it("a Gateway health outage can retain a proved view, then revokes it before a new viewer's slow roster returns", async () => {
  const h = setup();
  await h.ui.store.refresh();
  await h.ui.bootstrapSession("one", lane.sessionId, true, lane);
  await h.ui.syncChannel("general", gateway);
  h.status({ configured: false, connected: false, offlineGatewayUrl: gateway, error: "no healthy nexus gateway" });
  await h.ui.store.refresh();
  expect(h.ui.store.getSnapshot().gatewayOffline).toBe(true);
  h.status({ ...viewer, localOperatorName: "other" });
  let finish!: (value: unknown) => void;
  h.roster(new Promise(resolve => { finish = resolve; }));
  const pending = h.ui.store.refresh();
  await vi.waitFor(() => expect(h.ui.store.getSnapshot().gatewayOffline).toBe(false));
  expect(h.ui.store.getSnapshot().members).toEqual([]);
  expect(h.ui.sessionConversationRows("one", "supervisor", lane)).toEqual([]);
  expect(h.ui.channelLanes.peek(gateway, "general")).toBeNull();
  finish({ members: [] });
  await pending;
  expect(h.ui.store.getSnapshot().status?.localOperatorName).toBe("other");
});

it("never opens the offline view for cold startup, an ambiguous resolver failure, a foreign URL or an authorization refusal", async () => {
  const h = setup();
  h.status({ configured: false, connected: false, offlineGatewayUrl: gateway });
  await h.ui.store.refresh();
  expect(h.ui.store.getSnapshot().gatewayOffline).toBeFalsy();
  h.status(viewer);
  await h.ui.store.refresh();
  for (const error of [new Error("nexus gateway 403 on /api/v1/queues: not allowed"),
    new Error("nexus gateway unreachable at http://other: timed out")]) {
    h.queue(error);
    await expect(h.ui.refreshQueueProjection("one", lane)).rejects.toThrow();
    expect(h.ui.store.getSnapshot().gatewayOffline).toBeFalsy();
  }
  h.status({ configured: false, connected: false, error: "no healthy nexus gateway — candidates tried: several" });
  await h.ui.store.refresh();
  expect(h.ui.store.getSnapshot().gatewayOffline).toBeFalsy();
});

it("an explicit credential or Gateway change cancels the old view and ignores its in-flight recovery", async () => {
  const h = setup();
  await h.ui.store.refresh();
  h.queue(outage);
  await expect(h.ui.refreshQueueProjection("one", lane)).rejects.toThrow();
  h.queue(null);
  let finish!: (value: unknown) => void;
  h.roster(new Promise(resolve => { finish = resolve; }));
  const pending = h.ui.store.refresh();
  await vi.waitFor(() => expect(h.invoke.mock.calls.filter(([verb]) => verb === "members")).toHaveLength(2));
  h.ui.store.noteAuthorityChange();
  finish({ members: [member] });
  await pending;
  expect(h.ui.store.getSnapshot()).toMatchObject({ gatewayOffline: false, members: [], threads: [], status: { connected: false } });
});

it("confirms a resolver failure from the status endpoint's scoped outage result", async () => {
  const h = setup();
  await h.ui.store.refresh();
  h.queue(new Error("Error invoking remote method 'lens:invoke': Error: nexus.queue_snapshot: no healthy nexus gateway — candidates tried: gateway health failed"));
  h.status({ configured: false, connected: false, offlineGatewayUrl: gateway });
  await expect(h.ui.refreshQueueProjection("one", lane)).rejects.toThrow(/no healthy/);
  await vi.waitFor(() => expect(h.ui.store.getSnapshot().gatewayOffline).toBe(true));
  expect(h.invoke.mock.calls.filter(([verb]) => verb === "status")).toHaveLength(2);
});

it.each(["same", "other"])("preserves the original queue check only for the confirmed recovery viewer (%s)", async identity => {
  const h = setup();
  await h.ui.store.refresh();
  await h.ui.bootstrapSession("one", lane.sessionId, true, lane);
  h.queue(new Error("no healthy nexus gateway — candidates tried: health failed"));
  h.status({ configured: false, connected: false, offlineGatewayUrl: gateway });
  await expect(h.ui.refreshQueueProjection("one", lane)).rejects.toThrow(/no healthy/);
  await vi.waitFor(() => expect(h.ui.store.getSnapshot().gatewayOffline).toBe(true));
  h.queue(outage);
  h.status(identity === "same" ? viewer : { ...viewer, localOperatorName: "other" });
  const reads = () => h.invoke.mock.calls.filter(([verb]) => verb === "queue_snapshot").length;
  const before = reads();
  await h.ui.store.refresh();
  if (identity === "other") {
    expect(reads()).toBe(before);
    expect(h.ui.store.getSnapshot().status?.localOperatorName).toBe("other");
    return;
  }
  expect(reads()).toBeGreaterThan(before);
  await expect(h.ui.send("thread", "general", "unsent")).rejects.toThrow(/read-only/);
  expect(h.invoke.mock.calls.some(([verb]) => verb === "post")).toBe(false);
  h.queue(null);
  await h.ui.store.refresh();
  expect(h.ui.store.getSnapshot().gatewayOffline).toBe(false);
});

it("a mounted lane's first saved-history SDK transport failure confirms the outage and resumes from the held cursor", async () => {
  vi.useFakeTimers();
  const h = setup();
  await h.ui.store.refresh();
  const release = h.ui.retainSessionObserver("one", lane.sessionId, lane);
  await h.ui.bootstrapSession("one", lane.sessionId, true, lane);
  await vi.advanceTimersByTimeAsync(0);
  const statusReads = h.invoke.mock.calls.filter(([verb]) => verb === "status").length;
  h.history(new Error("Error invoking remote method 'lens:invoke': Error: nexus.session_transcript: Gateway saved history unavailable: TransportError"));
  h.status({ configured: false, connected: false, offlineGatewayUrl: gateway });
  await h.pushTranscript();
  expect(h.ui.store.getSnapshot().gatewayOffline).toBe(true);
  expect(h.invoke.mock.calls.filter(([verb]) => verb === "status")).toHaveLength(statusReads + 1);
  expect(h.ui.sessionConversationRows("one", "supervisor", lane).map(r => r.body)).toEqual(["old"]);
  h.history(null);
  h.status(viewer);
  h.advance();
  await vi.advanceTimersByTimeAsync(4_000);
  expect(h.ui.store.getSnapshot().gatewayOffline).toBe(false);
  expect(h.ui.sessionConversationRows("one", "supervisor", lane).map(r => r.body)).toEqual(["old", "new"]);
  expect(h.invoke.mock.calls.filter(([verb]) => verb === "session_transcript").at(-1)?.[1]).toMatchObject({ anchorRowId: "cursor-1" });
  release();
});

it.each(["thread_history", "session_transcript"])("keeps writes blocked while a failed %s is still recovering", async verb => {
  const h = setup();
  await h.ui.store.refresh();
  const read = () => verb === "thread_history" ? h.ui.syncChannel("general", gateway) : h.ui.refreshSessionDelta("one", lane);
  await read();
  const failed = Promise.reject(outage);
  void failed.catch(() => {});
  h.stall(verb, failed);
  await read().catch(() => {});
  expect(h.ui.store.getSnapshot().gatewayOffline).toBe(true);
  let release!: (value: unknown) => void;
  h.stall(verb, new Promise(done => { release = done; }));
  const retry = h.ui.store.refresh();
  await vi.waitFor(() => expect(h.invoke.mock.calls.filter(([name]) => name === "members")).toHaveLength(2));
  expect(h.ui.store.getSnapshot().gatewayOffline).toBe(true);
  await expect(h.ui.send("thread", "general", "unsent")).rejects.toThrow(/read-only/);
  expect(h.invoke.mock.calls.some(([name]) => name === "post")).toBe(false);
  expect(h.invoke.mock.calls.filter(([name]) => name === "members").at(-1)?.[1]).toMatchObject({
    expectedViewer: { localOperatorName: "supervisor", localOperatorProject: "default" },
  });
  release(verb === "thread_history" ? { gatewayUrl: gateway, entries: [] } : { events: [] });
  await retry;
  expect(h.ui.store.getSnapshot().gatewayOffline).toBe(false);
});

it("rechecks the viewer after slow history recovery before republishing the earlier roster", async () => {
  const h = setup();
  await h.ui.store.refresh();
  await h.ui.syncChannel("general", gateway);
  const failed = Promise.reject(outage);
  void failed.catch(() => {});
  h.stall("thread_history", failed);
  await h.ui.syncChannel("general", gateway).catch(() => {});
  let release!: (value: unknown) => void;
  h.stall("thread_history", new Promise(done => { release = done; }));
  const retry = h.ui.store.refresh();
  await vi.waitFor(() => expect(h.invoke.mock.calls.filter(([name]) => name === "thread_history").length).toBeGreaterThan(2));
  h.status({ ...viewer, localOperatorName: "new-operator" });
  h.roster(Promise.resolve({ members: [] }));
  release({ entries: [], gatewayUrl: gateway });
  await retry;
  expect(h.ui.store.getSnapshot().status?.localOperatorName).toBe("new-operator");
  expect(h.ui.store.getSnapshot().members).toEqual([]);
  expect(h.ui.channelLanes.peek(gateway, "general")).toBeNull();
});

it.each(["while offline", "during final status"])("gates a concurrent history failure %s", async timing => {
  const h = setup();
  await h.ui.store.refresh();
  await h.ui.bootstrapSession("one", lane.sessionId, true, lane);
  let reject!: (error: Error) => void;
  h.stall("session_transcript", new Promise((_, fail) => { reject = fail; }));
  const count = (verb: string) => h.invoke.mock.calls.filter(([name]) => name === verb).length;
  const historyReads = count("session_transcript");
  const pending = h.ui.refreshSessionDelta("one", lane).catch(() => {});
  await vi.waitFor(() => expect(count("session_transcript")).toBeGreaterThan(historyReads));
  h.queue(outage);
  await expect(h.ui.refreshQueueProjection("one", lane)).rejects.toThrow();
  h.queue(null);
  const fault = new Error("Gateway saved history unavailable: TransportError");
  if (timing === "during final status") {
    const statusReads = count("status");
    let finish!: (value: unknown) => void;
    const refresh = h.ui.store.refresh();
    h.stall("status", new Promise(done => { finish = done; }));
    await vi.waitFor(() => expect(count("status")).toBe(statusReads + 2));
    reject(outage);
    await pending;
    finish(viewer);
    await refresh;
  } else {
    reject(fault);
    await pending;
    await h.ui.store.refresh();
  }
  expect(h.ui.store.getSnapshot().gatewayOffline).toBe(true);
  await expect(h.ui.send("thread", "general", "unsent")).rejects.toThrow(/read-only/);
  expect(count("post")).toBe(0);
  h.stall("session_transcript", Promise.resolve({ events: [] }));
  const before = count("session_transcript");
  await h.ui.store.refresh();
  expect(count("session_transcript")).toBeGreaterThan(before);
  expect(h.ui.store.getSnapshot().gatewayOffline).toBe(false);
});

it("caps local loopback offline retry delay at 2s and refreshes immediately on gateway_connection connected or adopted daemon recovery", async () => {
  vi.useFakeTimers();
  const h = setup();
  const supervisorListeners: Array<(status: Record<string, unknown>) => void> = [];
  const stopWatch = h.ui.store.watchDesktopStartup({
    onNexusStatus(fn: (status: Record<string, unknown>) => void) {
      supervisorListeners.push(fn);
      return () => {
        const idx = supervisorListeners.indexOf(fn);
        if (idx >= 0) supervisorListeners.splice(idx, 1);
      };
    },
    getNexusStatus: async () => ({ ownership: "adopted", state: "healthy", daemonBootId: "boot-1" }),
  } as never);
  await h.ui.store.refresh();
  await vi.advanceTimersByTimeAsync(0);

  // Enter offline outage on local loopback Gateway.
  h.status({ configured: false, connected: false, offlineGatewayUrl: gateway, error: "no healthy nexus gateway" });
  await h.ui.store.refresh();
  expect(h.ui.store.getSnapshot().gatewayOffline).toBe(true);

  // Stay offline for 20 seconds (10x 2s cycles): local loopback retry delay must remain <= 2s (never 16s/30s).
  const readsBefore = h.invoke.mock.calls.filter(([verb]) => verb === "status").length;
  await vi.advanceTimersByTimeAsync(20_000);
  const readsAfter = h.invoke.mock.calls.filter(([verb]) => verb === "status").length;
  expect(readsAfter - readsBefore).toBeGreaterThanOrEqual(8);

  // 1. gateway_connection: connected recovers immediately without waiting for the next 2s timer tick.
  h.status({ ...viewer, sourceGeneration: "gen-2" });
  h.ui.store.applyBusEvent({ kind: "gateway_connection", gatewayUrl: gateway, state: "connected" });
  await vi.waitFor(() => expect(h.ui.store.getSnapshot().gatewayOffline).toBe(false));

  // 2. Adopted supervisor healthy push with new daemonBootId recovers immediately without waiting for retry timer.
  h.status({ configured: false, connected: false, offlineGatewayUrl: gateway, error: "no healthy nexus gateway" });
  await h.ui.store.refresh();
  expect(h.ui.store.getSnapshot().gatewayOffline).toBe(true);
  h.status({ ...viewer, sourceGeneration: "gen-3" });
  for (const fn of [...supervisorListeners]) {
    fn({ ownership: "adopted", state: "healthy", daemonBootId: "boot-2" });
  }
  await vi.waitFor(() => expect(h.ui.store.getSnapshot().gatewayOffline).toBe(false));

  stopWatch();
});
