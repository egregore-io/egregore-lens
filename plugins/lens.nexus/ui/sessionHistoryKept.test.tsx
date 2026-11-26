// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { makeConversation } from "./components/Conversation";
import type { PluginContext } from "./plugin-api";
import { NexusUi } from "./runtime";
import fixture from "../tests/fixtures/stuck-lane.json";

vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({ listProviders: async () => ({ groups: [] }) }),
}));

const gateway = fixture.binding.gateway;
const authority = { agentId: fixture.binding.agentId, sessionId: fixture.binding.sessionId, gatewayUrl: gateway };
const target = "trisha";
const params = { ...authority, target, mode: "session" };
const status = { connected: true, configured: true, gatewayUrl: gateway, recordingMode: "gateway" };
const instances: NexusUi[] = [];
beforeEach(() => vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} }));
afterEach(() => { cleanup(); instances.splice(0).forEach(ui => ui.dispose()); vi.unstubAllGlobals(); });

function deferred<T>() {
  let resolve!: (result: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function setup(answer: (verb: string, args: Record<string, unknown>) => unknown) {
  const invoke = vi.fn(async (verb: string, args: Record<string, unknown> = {}) => {
    const value = answer(verb, args);
    if (value !== undefined) return value;
    if (verb === "status") return status;
    if (verb === "members") return { members: [{ ...authority, name: target, agent: "claude", presence: "online" }] };
    if (verb === "threads") return { threads: [] };
    if (verb === "observe_tail") return { events: [], live: true, turnActive: false };
    if (verb === "queue_snapshot") return { sessionId: authority.sessionId, commands: [] };
    if (verb === "submission_recovery") return { sessionId: authority.sessionId, sourceGeneration: "g", entries: [], dismissed: [] };
    return {};
  });
  const ui = new NexusUi({
    backend: { invoke }, events: { on: () => () => {} }, storage: { get: (_: string, v: unknown) => v },
    fail: vi.fn(), chatPlane: createChatPlaneContract(),
  } as unknown as PluginContext);
  instances.push(ui);
  return { invoke, ui };
}

function live(id: string, text: string) {
  return { id, occurrenceId: id, role: "agent", when: 1, text };
}

it("paints the exact kept lane with status, roster, queue, observer and Gateway history delayed", async () => {
  const remote = deferred<typeof status>();
  const older = live("opened-yesterday", "The visible reply from the previous Lens process");
  const { ui, invoke } = setup(verb => {
    if (verb === "status") return remote.promise;
    if (verb === "session_transcript_cached") return { events: [], liveEvents: [older], tailRevision: "view-1" };
  });
  const Conversation = makeConversation(ui);
  render(<Conversation params={params} active updateParams={() => {}} />);
  expect(await screen.findByText(older.text)).toBeTruthy();
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(invoke.mock.calls.find(([verb]) => verb === "session_transcript_cached")?.[1]).toMatchObject({
    expectedGatewayUrl: gateway, agentId: authority.agentId, sessionId: authority.sessionId,
  });
  expect(invoke.mock.calls.some(([verb]) => ["session_transcript", "observe_tail", "queue_snapshot"].includes(verb))).toBe(false);
  // A later mismatched Gateway immediately hides the old lane.
  await act(async () => remote.resolve({ ...status, gatewayUrl: "http://other" }));
  await waitFor(() => expect(screen.queryByText(older.text)).toBeNull());
});

it("opens from the saved head and reconciles only the new occurrence once", async () => {
  const older = live("before", "Previous Lens session");
  const newer = live("after", "One new turn");
  const held = { events: [older], head: { root_id: "file", revision: 6 },
    cursors: { before: { row_id: "oldest" }, after: { row_id: "cursor-6" } }, has_before: true };
  let updates = 0;
  const { ui, invoke } = setup(verb => {
    if (verb === "session_transcript_cached") return { ...held, tailRevision: "t6" };
    if (verb === "session_transcript") return { mode: "append", events: updates++ ? [] : [newer],
      head: { root_id: "file", revision: 7 }, cursors: { after: { row_id: "cursor-7" } } };
    if (verb === "observe_tail") return { live: true, events: [newer], tailRevision: "t7" };
  });
  await ui.store.refresh();
  await ui.bootstrapSession(target, authority.sessionId, true, authority);
  await ui.refreshSessionDelta(target, authority);
  const reads = invoke.mock.calls.filter(([verb]) => verb === "session_transcript").map(([, args]) => args);
  expect(reads).toMatchObject([
    { direction: "after", anchorRowId: "cursor-6", anchorSeq: 6, syncLatest: true },
    { direction: "after", anchorRowId: "cursor-7", anchorSeq: 7, syncLatest: true },
  ]);
  expect(invoke.mock.calls.filter(([verb]) => verb === "observe_tail").at(-1)?.[1]).toMatchObject({ ifTailUnchanged: "t7" });
  expect(ui.sessionConversationRows(target, "me", authority).map(row => row.body)).toEqual([older.text, newer.text]);
  expect(ui.sessionStream.getSnapshot(ui.sessionLaneKey(target, authority)).beforeCursor?.rowId).toBe("oldest");
});

it("on a first visit draws readable recorded hook text and keeps an unresolved record inspectable", async () => {
  const text = fixture.transcript.events.find(event => event.evidence.kind === "text")!;
  const unknown = structuredClone(fixture.transcript.events[0]!);
  unknown.evidence.entry.record.schema = "nexus.recording.evidence.v1";
  const { ui } = setup(verb => {
    if (verb === "session_transcript_cached") return null;
    if (verb === "session_transcript") return { ...fixture.transcript, events: [unknown, text] };
    if (verb === "observe_tail") return { events: [live("new-answer", "After the restart")], live: true };
  });
  await ui.store.refresh();
  await ui.bootstrapSession(target, authority.sessionId, true, authority);
  const rows = ui.sessionConversationRows(target, "me", authority);
  expect(rows[0]?.evidence?.entry.record).toEqual(unknown.evidence.entry.record);
  expect(rows[1]?.body).toBe(text.evidence.entry.record.payload.event.document.data.text);
  expect(rows[2]).toMatchObject({ key: "new-answer", gapBefore: true });
});

it("joins native and live rows at a shared tool, keeps uncertain overlap inspectable, and shows newer saved turns across a gap", async () => {
  const history = fixture.transcript.events;
  const [uncertain, anchor, afterAnchor] = history;
  const latest = history[27]!;
  const id = anchor!.evidence.entry.record.payload.event.document.data.id!;
  const heldLive = [
    live("before-observed-tool", "Earlier live observation"),
    { ...live("observed-tool", ""), role: "tool", tool: { id, name: "tool", status: "completed", args: "", result: "" } },
  ];
  const { ui } = setup(verb => {
    if (verb === "session_transcript_cached") return { ...fixture.transcript,
      events: [uncertain, anchor, afterAnchor], liveEvents: heldLive, tailRevision: "old-tail" };
    if (verb === "session_transcript") return { ...fixture.transcript, mode: "replace", events: [latest] };
    if (verb === "observe_tail") return { events: [], tailUnchanged: true, tailRevision: "old-tail", live: true };
  });
  await ui.store.refresh();
  await ui.bootstrapSession(target, authority.sessionId, true, authority);
  const rows = ui.sessionConversationRows(target, "me", authority);
  expect(rows.map(row => row.key)).toEqual([uncertain!.id, "before-observed-tool", "observed-tool", afterAnchor!.id, latest.id]);
  expect(rows[0]?.evidence?.entry.record).toEqual(uncertain!.evidence.entry.record);
  expect(rows[3]?.body).toBe(afterAnchor!.evidence.entry.record.payload.event.document.data.text);
  expect(rows[4]).toMatchObject({ body: latest.evidence.entry.record.payload.event.document.data.text, gapBefore: true });
  expect(rows.filter(row => row.tool?.id === id)).toHaveLength(1);
});

it("drops an in-flight cache read even after the original Gateway becomes current again", async () => {
  const kept = deferred<unknown>();
  let source = status;
  const { ui } = setup(verb => {
    if (verb === "status") return source;
    if (verb === "session_transcript_cached") return kept.promise;
  });
  await ui.store.refresh();
  const restoring = ui.restoreKeptSession(target, authority);
  source = { ...status, gatewayUrl: "http://other" };
  await ui.store.refresh();
  source = status;
  await ui.store.refresh();
  kept.resolve({ events: [], liveEvents: [live("previous-source", "Private old row")] });
  await restoring;
  expect(ui.sessionConversationRows(target, "me", authority)).toEqual([]);
});

it("uses the current reader to prove catch-up when old cached tool and agent rows are still visible", async () => {
  vi.useFakeTimers();
  try {
    const anchor = fixture.transcript.events[0]!;
    const toolId = anchor.evidence.entry.record.payload.event.document.data.id!;
    const held = { ...fixture.transcript, events: [anchor], tailRevision: "previous-reader",
      liveEvents: [live("previous-agent", "Previous agent turn"),
        { ...live("previous-tool", ""), role: "tool", tool: { id: toolId, name: "tool", status: "completed", args: "", result: "" } }] };
    let caughtUp = false;
    const { ui, invoke } = setup((verb, args) => {
      if (verb === "session_transcript_cached") return held;
      if (verb === "session_transcript") return { ...fixture.transcript, mode: "append", events: [] };
      if (verb === "observe_tail") return { events: [], live: true, tailRevision: "reader-now", tailDelta: true,
        probedToolId: args.probeToolId, tailHasProbedTool: caughtUp, tailAgentSeen: caughtUp };
    });
    await ui.store.refresh();
    const key = ui.sessionLaneKey(target, authority);
    const release = ui.retainSessionObserver(target, authority.sessionId, authority);
    await ui.bootstrapSession(target, authority.sessionId, true, authority);
    await vi.advanceTimersByTimeAsync(14_000);
    expect(ui.sessionFollowingHistory(key)).toBe(true);
    expect(invoke.mock.calls.filter(([verb]) => verb === "observe_tail").at(-1)?.[1]).toMatchObject({ probeToolId: toolId });
    caughtUp = true;
    await vi.advanceTimersByTimeAsync(2_200);
    expect(ui.sessionFollowingHistory(key)).toBe(false);
    release();
  } finally {
    vi.useRealTimers();
  }
});

it("retires the former viewer as soon as a new viewer is announced on the same Gateway, while its roster is still pending", async () => {
  const nextRoster = deferred<{ members: [] }>();
  let viewer = "former";
  const { ui, invoke } = setup(verb => {
    if (verb === "status") return { ...status, localOperatorName: viewer, localOperatorProject: "default", writeAuthenticated: true };
    if (verb === "members" && viewer === "next") return nextRoster.promise;
    if (verb === "session_transcript_cached") return { events: [], liveEvents: [live("former-viewer", "Former viewer's cached row")] };
  });
  await ui.store.refresh();
  await ui.restoreKeptSession(target, authority);
  expect(ui.sessionConversationRows(target, "me", authority)).toHaveLength(1);
  viewer = "next";
  const refresh = ui.store.refresh();
  await waitFor(() => expect(ui.store.replacingPublishedAuthority).toBe(true));
  expect(ui.store.getSnapshot().status?.localOperatorName).toBe("former");
  expect(ui.sessionConversationRows(target, "me", authority)).toHaveLength(0);
  await ui.restoreKeptSession(target, authority);
  expect(invoke.mock.calls.filter(([verb]) => verb === "session_transcript_cached")).toHaveLength(1);
  nextRoster.resolve({ members: [] });
  await refresh;
  expect(ui.store.getSnapshot().status?.localOperatorName).toBe("next");
});

it("drops a resolved name's kept rows and cursors when that name binds another runtime session", async () => {
  let sessionId = "s_previous";
  const { ui, invoke } = setup((verb, args) => {
    if (verb === "members") return { members: [{ ...authority, sessionId, name: target, agent: "claude", presence: "online" }] };
    if (verb === "queue_snapshot") return { sessionId, commands: [] };
    if (verb === "submission_recovery") return { sessionId, sourceGeneration: "g", entries: [], dismissed: [] };
    if (verb === "session_transcript_cached") return { events: [], liveEvents: [live(sessionId, sessionId)] };
    if (verb === "session_transcript") return { events: [], head: { root_id: args.sessionId, revision: 1 },
      cursors: { after: { row_id: args.sessionId } } };
  });
  await ui.store.refresh();
  await ui.bootstrapSession(target);
  expect(ui.sessionConversationRows(target).map(row => row.body)).toEqual(["s_previous"]);
  sessionId = "s_current";
  await ui.store.refresh();
  await ui.bootstrapSession(target);
  expect(ui.sessionConversationRows(target).map(row => row.body)).toEqual(["s_current"]);
  const last = invoke.mock.calls.filter(([verb]) => verb === "session_transcript").at(-1)?.[1];
  expect(last).toMatchObject({ direction: "before", sessionId: "s_current" });
  expect(last).not.toHaveProperty("anchorRowId");
});
