// @vitest-environment jsdom
import { act, fireEvent, cleanup, render, screen, waitFor } from "@testing-library/react";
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
const target = "planner";
const params = { ...authority, target, mode: "session" };
const verifiedViewer = { gatewayUrl: gateway, localOperatorName: "former", localOperatorProject: "default" };
const status = { ...verifiedViewer, connected: true, configured: true, writeAuthenticated: true, recordingMode: "gateway" };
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
  const listeners = new Map<string, (payload: unknown) => void>();
  const ui = new NexusUi({
    backend: { invoke },
    events: {
      on: (stream: string, listener: (payload: unknown) => void) => {
        listeners.set(stream, listener);
        return () => { listeners.delete(stream); };
      },
    },
    storage: { get: (_: string, v: unknown) => v },
    fail: vi.fn(), chatPlane: createChatPlaneContract(),
  } as unknown as PluginContext);
  instances.push(ui);
  return { invoke, ui, emit: (stream: string, payload: unknown) => listeners.get(stream)?.(payload) };
}

function live(id: string, text: string) {
  return { id, occurrenceId: id, role: "agent", when: 1, text };
}

it("paints the exact kept lane via explicit restoreKeptSession while status is delayed and hides it on Gateway mismatch", async () => {
  const remote = deferred<typeof status>();
  const older = live("opened-yesterday", "The visible reply from the previous Lens process");
  const { ui, invoke } = setup(verb => {
    if (verb === "status") return remote.promise;
    if (verb === "session_transcript_cached") return { viewer: verifiedViewer, events: [], liveEvents: [older], tailRevision: "view-1" };
  });
  const Conversation = makeConversation(ui);
  render(<Conversation params={params} active updateParams={() => {}} />);
  // desktop Conversation mount does NOT proactively call SQLite session_transcript_cached.
  expect(invoke.mock.calls.some(([verb]) => verb === "session_transcript_cached")).toBe(false);
  // Explicit non-authoritative restoreKeptSession still enforces exact viewer/Gateway fencing.
  await act(async () => { await ui.restoreKeptSession(target, authority); });
  expect(await screen.findByText(older.text)).toBeTruthy();
  // One can write already. What is sent is held here, and nothing goes out before the source is known.
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "held here" } });
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  expect(await screen.findByText("held here")).toBeTruthy();
  expect(invoke.mock.calls.find(([verb]) => verb === "session_transcript_cached")?.[1]).toMatchObject({
    expectedGatewayUrl: gateway, agentId: authority.agentId, sessionId: authority.sessionId,
  });
  expect(invoke.mock.calls.some(([verb]) => ["session_transcript", "observe_tail", "queue_snapshot"].includes(verb))).toBe(false);
  // A later mismatched Gateway immediately hides the old lane.
  await act(async () => remote.resolve({ ...status, gatewayUrl: "http://other" }));
  await waitFor(() => expect(screen.queryByText(older.text)).toBeNull());
  expect(invoke.mock.calls.some(([verb]) => verb === "prompt")).toBe(false);
});

it("desktop opens directly from PACT (skipping SQLite cache) and then reconciles incremental deltas with anchorRootId", async () => {
  const older = live("before", "Previous Lens session");
  const newer = live("after", "One new turn");
  const initialPage = { mode: "replace", events: [older], head: { root_id: "file", revision: 6 },
    cursors: { before: { row_id: "oldest" }, after: { row_id: "cursor-6" } }, has_before: true };
  let calls = 0;
  let observeCalls = 0;
  const { ui, invoke } = setup(verb => {
    if (verb === "session_transcript_cached") return { viewer: verifiedViewer, events: [live("stale-sql", "Stale SQLite")], head: { root_id: "file", revision: 1 }, cursors: { after: { row_id: "stale" } } };
    if (verb === "session_transcript") {
      calls += 1;
      if (calls === 1) return initialPage;
      return { mode: "append", events: calls === 2 ? [newer] : [],
        head: { root_id: "file", revision: 7 }, cursors: { after: { row_id: "cursor-7" } } };
    }
    if (verb === "observe_tail") {
      observeCalls += 1;
      return { live: true, events: observeCalls >= 2 ? [newer] : [], tailRevision: observeCalls >= 2 ? "t7" : "t6" };
    }
  });
  await ui.store.refresh();
  await ui.bootstrapSession(target, authority.sessionId, true, authority);
  await ui.refreshSessionDelta(target, authority);
  await ui.refreshSessionDelta(target, authority);
  expect(invoke.mock.calls.some(([verb]) => verb === "session_transcript_cached")).toBe(false);
  const reads = invoke.mock.calls.filter(([verb]) => verb === "session_transcript").map(([, args]) => args);
  expect(reads).toMatchObject([
    { direction: "before", syncLatest: true },
    { direction: "after", anchorRowId: "cursor-6", anchorSeq: 6, anchorRootId: "file", syncLatest: true },
    { direction: "after", anchorRowId: "cursor-7", anchorSeq: 7, anchorRootId: "file", syncLatest: true },
  ]);
  expect(invoke.mock.calls.filter(([verb]) => verb === "observe_tail").at(-1)?.[1]).toMatchObject({ ifTailUnchanged: "t7" });
  expect(ui.sessionConversationRows(target, "me", authority).map(row => row.body)).toEqual([older.text, newer.text]);
  expect(ui.sessionStream.getSnapshot(ui.sessionLaneKey(target, authority)).beforeCursor?.rowId).toBe("oldest");
});

it("on a first visit draws readable recorded hook text and keeps an unresolved record inspectable without a gap divider above live tail", async () => {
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
  expect(rows[2]).toMatchObject({ key: "new-answer" });
  expect(rows[2]?.gapBefore).toBeFalsy();
});

it("joins native and live rows at a shared tool and goes on to a disjoint newest tail, with only a row above it that nobody knows to be saved", async () => {
  const history = fixture.transcript.events;
  const [uncertain, anchor, afterAnchor] = history;
  const latest = history[27]!;
  const id = anchor!.evidence.entry.record.payload.event.document.data.id!;
  const heldLive = [
    live("before-observed-tool", "Earlier live observation"),
    { ...live("observed-tool", ""), role: "tool", tool: { id, name: "tool", status: "completed", args: "", result: "" } },
  ];
  let mode: "overlap" | "disjoint" = "overlap";
  const { ui } = setup(verb => {
    if (verb === "session_transcript") {
      return mode === "overlap"
        ? { ...fixture.transcript, mode: "replace", events: [uncertain, anchor, afterAnchor] }
        : {
            ...fixture.transcript,
            mode: "replace",
            events: [latest],
            has_before: true,
            cursors: { before: { row_id: "before-latest" }, after: { row_id: "after-latest" } },
          };
    }
    if (verb === "observe_tail") {
      return mode === "overlap"
        ? { events: heldLive, tailRevision: "old-tail", live: true }
        : { events: [], tailUnchanged: true, tailRevision: "old-tail", live: true };
    }
  });
  await ui.store.refresh();
  await ui.bootstrapSession(target, authority.sessionId, true, authority);
  const overlapRows = ui.sessionConversationRows(target, "me", authority);
  expect(overlapRows.map(row => row.key)).toEqual([uncertain!.id, "before-observed-tool", "observed-tool", afterAnchor!.id]);
  expect(overlapRows[0]?.tool?.id).toBe(uncertain!.evidence.entry.record.payload.event.document.data.id);
  expect(overlapRows[3]?.body).toBe(afterAnchor!.evidence.entry.record.payload.event.document.data.text);
  expect(overlapRows.filter(row => row.tool?.id === id)).toHaveLength(1);

  // When a disjoint newest page arrives, tail-first reset replaces the stale
  // older window and its live copies with the newest page and a valid
  // beforeCursor. The live row without a saved copy stays, above the divider.
  mode = "disjoint";
  await ui.refreshSessionDelta(target, authority);
  const tailRows = ui.sessionConversationRows(target, "me", authority);
  expect(tailRows.map(row => row.key)).toEqual(["before-observed-tool", latest.id]);
  expect(tailRows[1]?.body).toBe(latest.evidence.entry.record.payload.event.document.data.text);
  expect(tailRows.map(row => Boolean(row.gapBefore))).toEqual([false, true]);
  expect(ui.sessionStream.getSnapshot(ui.sessionLaneKey(target, authority)).beforeCursor?.rowId).toBe("before-latest");
  expect(ui.sessionStream.getSnapshot(ui.sessionLaneKey(target, authority)).hasBefore).toBe(true);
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
  kept.resolve({ viewer: verifiedViewer, events: [], liveEvents: [live("previous-source", "Private old row")] });
  await restoring;
  expect(ui.sessionConversationRows(target, "me", authority)).toEqual([]);
});

it("uses the current reader to prove catch-up when old cached tool and agent rows are still visible", async () => {
  vi.useFakeTimers();
  try {
    const anchor = fixture.transcript.events[0]!;
    const toolId = anchor.evidence.entry.record.payload.event.document.data.id!;
    let caughtUp = false;
    let transcriptCalls = 0;
    const { ui, invoke, emit } = setup((verb, args) => {
      if (verb === "session_transcript") {
        transcriptCalls += 1;
        return transcriptCalls === 1
          ? { ...fixture.transcript, mode: "replace", events: [anchor] }
          : { ...fixture.transcript, mode: "append", events: [] };
      }
      if (verb === "observe_tail") {
        return { events: [], live: true, tailRevision: "reader-now", tailDelta: true,
          probedToolId: args.probeToolId, tailHasProbedTool: caughtUp, tailAgentSeen: caughtUp };
      }
    });
    await ui.store.refresh();
    const key = ui.sessionLaneKey(target, authority);
    const release = ui.retainSessionObserver(target, authority.sessionId, authority);
    await ui.bootstrapSession(target, authority.sessionId, true, authority);
    await vi.advanceTimersByTimeAsync(14_000);
    emit("session-stream", { session: target, gateway, agentId: authority.agentId, runtimeSessionId: authority.sessionId, op: "transcript_updated", latestSeq: 1 });
    await vi.advanceTimersByTimeAsync(16);
    expect(ui.sessionFollowingHistory(key)).toBe(true);
    expect(invoke.mock.calls.filter(([verb]) => verb === "observe_tail").at(-1)?.[1]).toMatchObject({ probeToolId: toolId });
    caughtUp = true;
    emit("session-stream", { session: target, gateway, agentId: authority.agentId, runtimeSessionId: authority.sessionId, op: "transcript_updated", latestSeq: 2 });
    await vi.advanceTimersByTimeAsync(16);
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
    if (verb === "session_transcript_cached") return { viewer: verifiedViewer, events: [], liveEvents: [live("former-viewer", "Former viewer's cached row")] };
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
    if (verb === "session_transcript") return { events: [live(String(args.sessionId), String(args.sessionId))], head: { root_id: args.sessionId, revision: 1 },
      cursors: { after: { row_id: args.sessionId } }, mode: "replace" };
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

it("revokes a cold former-viewer preview at the very first status announcement, while the next same-Gateway viewer's roster is delayed", async () => {
  const initial = deferred<typeof status & { localOperatorName: string; localOperatorProject: string; writeAuthenticated: boolean }>();
  const roster = deferred<{ members: [] }>();
  const former = { gatewayUrl: gateway, localOperatorName: "old", localOperatorProject: "default" };
  const sensitive = live("private", "former operator's private row");
  const { ui } = setup(verb => {
    if (verb === "status") return initial.promise;
    if (verb === "members") return roster.promise;
    if (verb === "session_transcript_cached") return { viewer: former, events: [], liveEvents: [sensitive] };
  });
  const Conversation = makeConversation(ui);
  render(<Conversation params={params} active updateParams={() => {}} />);
  await act(async () => { await ui.restoreKeptSession(target, authority); });
  expect(await screen.findByText(sensitive.text)).toBeTruthy();
  await act(async () => initial.resolve({ ...status, localOperatorName: "new", localOperatorProject: "default", writeAuthenticated: true }));
  const visibleWhileNewRosterPending = Boolean(screen.queryByText(sensitive.text));
  await act(async () => roster.resolve({ members: [] }));
  await waitFor(() => expect(ui.store.getSnapshot().status?.localOperatorName).toBe("new"));
  const visibleAfterNewStatusPublished = ui.sessionConversationRows(target, "new", authority).some(row => row.body === sensitive.text);
  expect({ visibleWhileNewRosterPending, visibleAfterNewStatusPublished }).toEqual({
    visibleWhileNewRosterPending: false, visibleAfterNewStatusPublished: false,
  });
});

it.each([
  { name: "same viewer", answer: status, allowed: true },
  { name: "same name on a different project", answer: { ...status, localOperatorProject: "private" }, allowed: false },
  { name: "signed out", answer: { ...status, writeAuthenticated: false }, allowed: false },
])("checks a late cache reply against the first announced $name while the roster is pending", async ({ answer, allowed }) => {
  const kept = deferred<unknown>();
  const roster = deferred<{ members: [] }>();
  const { ui, invoke } = setup(verb => {
    if (verb === "status") return answer;
    if (verb === "members") return roster.promise;
    if (verb === "session_transcript_cached") return kept.promise;
  });
  const restoring = ui.restoreKeptSession(target, authority);
  const refresh = ui.store.refresh();
  await waitFor(() => expect(invoke.mock.calls.some(([verb]) => verb === "members")).toBe(true));
  expect(ui.store.getSnapshot().status).toBeNull();
  kept.resolve({ viewer: verifiedViewer, events: [], liveEvents: [live("held", "past turn")] });
  await restoring;
  expect(ui.sessionConversationRows(target, "supervisor", authority).map(row => row.body)).toEqual(allowed ? ["past turn"] : []);
  roster.resolve({ members: [] });
  await refresh;
  expect(ui.sessionConversationRows(target, "supervisor", authority).map(row => row.body)).toEqual(allowed ? ["past turn"] : []);
});

it("keeps a cold cached response without a verified viewer out of the lane", async () => {
  const { ui } = setup(verb => verb === "session_transcript_cached" ? { events: [], liveEvents: [live("private", "private row")] } : undefined);
  await ui.restoreKeptSession(target, authority);
  expect(ui.sessionConversationRows(target, "me", authority)).toEqual([]);
});

it("places sparse replayed observations around the cached occurrence anchors and restores that order", async () => {
  const earlier = { ...live("earlier-input", "earlier-input"), role: "operator" };
  const followup = live("follow-up", "follow-up");
  const answer = live("answer", "answer");
  const reply = live("new-reply", "new-reply");
  const replay = [earlier, followup, answer, reply];
  const { ui } = setup(verb => {
    if (verb === "session_transcript_cached") return {
      viewer: verifiedViewer, events: [], liveEvents: [followup, answer], tailRevision: "before",
    };
    if (verb === "session_transcript") return { events: [], cursors: {} };
    if (verb === "observe_tail") return {
      live: true, tailDelta: true, tailRevision: "after", events: [earlier, reply],
      tailOrder: ["earlier-input", "follow-up", "new-reply"],
    };
  });
  await ui.store.refresh();
  await ui.restoreKeptSession(target, authority);
  await ui.bootstrapSession(target, authority.sessionId, true, authority);
  expect(ui.sessionConversationRows(target, "me", authority).map(row => row.body)).toEqual(replay.map(row => row.text));

  const { ui: restarted } = setup(verb => verb === "session_transcript_cached" ? {
    viewer: verifiedViewer, events: [], liveEvents: replay, tailRevision: "after",
  } : undefined);
  await restarted.store.refresh();
  await restarted.restoreKeptSession(target, authority);
  expect(restarted.sessionConversationRows(target, "me", authority).map(row => row.body)).toEqual(replay.map(row => row.text));
});

const cachedBy = (name: string, id = name) => ({
  viewer: { ...verifiedViewer, localOperatorName: name }, events: [], liveEvents: [live(id, id + " preview")],
});

it("replaces every former viewer's cold pane before a later cache proof paints a different viewer", async () => {
  const remote = deferred<typeof status>();
  const { ui } = setup((verb, args) => {
    if (verb === "status") return remote.promise;
    if (verb === "session_transcript_cached") return cachedBy(args.sessionId === authority.sessionId ? "first" : "next");
  });
  const Conversation = makeConversation(ui);
  render(<Conversation params={params} active updateParams={() => {}} />);
  await act(async () => { await ui.restoreKeptSession(target, authority); });
  expect(await screen.findByText("first preview")).toBeTruthy();
  const secondAuth = { ...authority, agentId: "a_2", sessionId: "s_2" };
  render(<Conversation params={{ ...params, target: "second", agentId: "a_2", sessionId: "s_2" }} active updateParams={() => {}} />);
  await act(async () => { await ui.restoreKeptSession("second", secondAuth); });
  expect(await screen.findByText("next preview")).toBeTruthy();
  expect(screen.queryByText("first preview")).toBeNull();
});

it("clears the prior viewer's mounted pane when the newly verified viewer has an empty lane", async () => {
  const remote = deferred<typeof status>();
  const { ui } = setup((verb, args) => {
    if (verb === "status") return remote.promise;
    if (verb === "session_transcript_cached") return args.sessionId === authority.sessionId
      ? cachedBy("first") : { viewer: cachedBy("next").viewer, events: [] };
  });
  const Conversation = makeConversation(ui);
  render(<Conversation params={params} active updateParams={() => {}} />);
  await act(async () => { await ui.restoreKeptSession(target, authority); });
  expect(await screen.findByText("first preview")).toBeTruthy();
  const secondAuth = { ...authority, agentId: "a_2", sessionId: "s_2" };
  render(<Conversation params={{ ...params, target: "second", agentId: "a_2", sessionId: "s_2" }} active updateParams={() => {}} />);
  await act(async () => { await ui.restoreKeptSession("second", secondAuth); });
  await waitFor(() => expect(screen.queryByText("first preview")).toBeNull());
});

it("restores the confirmed viewer's local copy while first-status history and the old cold read are delayed", async () => {
  const initial = deferred<typeof status>();
  const old = deferred<unknown>();
  const remote = deferred<unknown>();
  let reads = 0;
  const { ui } = setup(verb => {
    if (verb === "status") return initial.promise;
    if (verb === "session_transcript_cached") return ++reads === 1 ? old.promise : cachedBy("next");
    if (verb === "session_transcript" || verb === "observe_tail") return remote.promise;
  });
  const Conversation = makeConversation(ui);
  render(<Conversation params={params} active updateParams={() => {}} />);
  const restoring = ui.restoreKeptSession(target, authority);
  await waitFor(() => expect(reads).toBe(1));
  await act(async () => initial.resolve({ ...status, localOperatorName: "next" }));
  await waitFor(() => expect(ui.store.getSnapshot().status?.localOperatorName).toBe("next"));
  await act(async () => { old.resolve(cachedBy("former")); await restoring; });
  expect(await screen.findByText("next preview")).toBeTruthy();
  expect(screen.queryByText("former preview")).toBeNull();
  expect(reads).toBe(2);
});

it("an older delayed read and a later reply for that retired viewer cannot replace a newer cold pane", async () => {
  const former = deferred<unknown>();
  const next = { ...authority, sessionId: "s_next" };
  const later = { ...authority, sessionId: "s_later" };
  const { ui } = setup((verb, args) => {
    if (verb === "session_transcript_cached") {
      if (args.sessionId === authority.sessionId) return former.promise;
      if (args.sessionId === next.sessionId) return cachedBy("next");
      return cachedBy("former");
    }
  });
  const older = ui.restoreKeptSession(target, authority);
  await ui.restoreKeptSession(target, next);
  former.resolve(cachedBy("former"));
  await older;
  await ui.restoreKeptSession(target, later);
  expect(ui.sessionConversationRows(target, "", authority)).toEqual([]);
  expect(ui.sessionConversationRows(target, "", later)).toEqual([]);
  expect(ui.sessionConversationRows(target, "", next).map(row => row.body)).toEqual(["next preview"]);
  // A fresh status can authorize this viewer again.
  await ui.store.refresh();
  await ui.restoreKeptSession(target, authority);
  expect(ui.sessionConversationRows(target, "", authority).map(row => row.body)).toEqual(["former preview"]);
  expect(ui.sessionConversationRows(target, "", next)).toEqual([]);
});

it("retries a mismatched pre-status response just once under the confirmed viewer", async () => {
  const former = deferred<unknown>();
  let reads = 0;
  const { ui } = setup(verb => {
    if (verb === "status") return { ...status, localOperatorName: "next" };
    if (verb === "session_transcript_cached") return ++reads === 1 ? former.promise : cachedBy("former");
  });
  const old = ui.restoreKeptSession(target, authority);
  await ui.store.refresh();
  former.resolve(cachedBy("former"));
  await old;
  await Promise.all([ui.restoreKeptSession(target, authority), ui.restoreKeptSession(target, authority)]);
  expect(reads).toBe(2);
  expect(ui.sessionConversationRows(target, "", authority)).toEqual([]);
});

it("fast-path bootstrap commits saved + live rows atomically without blocking on store.refresh or queue_snapshot", async () => {
  const queueGate = deferred<unknown>();
  const historyGate = deferred<unknown>();
  const { ui, invoke } = setup(verb => {
    if (verb === "session_transcript_cached") return null;
    if (verb === "queue_snapshot") return queueGate.promise;
    if (verb === "session_transcript") return historyGate.promise;
    if (verb === "observe_tail") return { live: true, events: [live("live-fast", "Instant latest reply")] };
  });
  await ui.store.refresh();
  invoke.mockClear();

  const laneKey = ui.sessionLaneKey(target, authority);
  const booting = ui.bootstrapSession(target, authority.sessionId, true, authority);
  await vi.waitFor(() => {
    expect(invoke.mock.calls.some(([verb]) => verb === "session_transcript")).toBe(true);
    expect(invoke.mock.calls.some(([verb]) => verb === "observe_tail")).toBe(true);
  });
  // While session_transcript is still pending, observe_tail does NOT partial-paint
  // an incomplete live subset (the UI shows the skeleton until both settle).
  expect(ui.hasSessionHydrated(laneKey)).toBe(false);
  expect(ui.sessionConversationRows(target, "me", authority)).toEqual([]);
  expect(invoke.mock.calls.some(([verb]) => verb === "status")).toBe(false);

  // Once session_transcript resolves, saved + live rows commit atomically WITHOUT
  // waiting on queue_snapshot.
  const text = fixture.transcript.events.find(event => event.evidence.kind === "text")!;
  historyGate.resolve({ ...fixture.transcript, events: [text] });
  await vi.waitFor(() => {
    expect(ui.hasSessionHydrated(laneKey)).toBe(true);
    expect(ui.sessionConversationRows(target, "me", authority).map(r => r.body)).toContain("Instant latest reply");
  });
  queueGate.resolve({ sessionId: authority.sessionId, commands: [] });
  await booting;
  const rows = ui.sessionConversationRows(target, "me", authority);
  expect(rows.some(r => r.body === "Instant latest reply")).toBe(true);
  expect(rows.every(r => !r.gapBefore)).toBe(true);
});

it("warm model catalog cache reuses ACP catalogs (where catalog is null and acpCatalog is populated)", async () => {
  let calls = 0;
  const { ui } = setup(verb => {
    if (verb === "models") {
      calls += 1;
      return {
        version: 1,
        binding: { agentId: authority.agentId, sessionId: authority.sessionId, runtimeId: "rt-1" },
        revision: 1,
        backend: "acp",
        availability: "available",
        reason: null,
        reportedActive: null,
        configOptions: [],
        selectors: [],
        configured: [],
        methods: [],
      };
    }
  });
  await ui.store.refresh();

  const first = await ui.refreshSessionModelCatalog(target, authority, { reuseWarm: true });
  expect(first.catalog).toBeNull();
  expect(first.acpCatalog?.runtimeId).toBe("rt-1");
  expect(calls).toBe(1);

  const second = await ui.refreshSessionModelCatalog(target, authority, { reuseWarm: true });
  expect(second.acpCatalog?.runtimeId).toBe("rt-1");
  expect(calls).toBe(1);
});

it("keeps recently opened exact session observers warm (LRU bounded, flushed on TTL or gateway switch)", async () => {
  vi.useFakeTimers();
  let currentGateway = gateway;
  const members = Array.from({ length: 8 }, (_, i) => ({
    name: `agent-${i}`,
    agentId: `a_${i}`,
    sessionId: `s_${i}`,
    presence: "online",
  }));
  const { ui, invoke } = setup(verb => {
    if (verb === "status") return { ...status, gatewayUrl: currentGateway };
    if (verb === "members") return { members };
    if (verb === "observe_stop") return { ok: true };
  });
  try {
    await ui.store.refresh();
    invoke.mockClear();

    // Release 5 empty/recorded observers -> all stop immediately on desktop (0 observe_park).
    for (let i = 0; i < 5; i += 1) {
      const rel = ui.retainSessionObserver(`agent-${i}`, `s_${i}`, {
        agentId: `a_${i}`,
        sessionId: `s_${i}`,
        gatewayUrl: gateway,
      });
      rel();
      await Promise.resolve();
    }
    expect(invoke.mock.calls.filter(([verb]) => verb === "observe_park")).toHaveLength(0);
    expect(invoke.mock.calls.filter(([verb]) => verb === "observe_stop")).toHaveLength(5);
    invoke.mockClear();

    // Release 5 observers WITH unrecorded live state -> all stay parked (0 observe_stop calls).
    for (let i = 0; i < 5; i += 1) {
      const auth = { agentId: `a_${i}`, sessionId: `s_${i}`, gatewayUrl: gateway };
      const rel = ui.retainSessionObserver(`agent-${i}`, `s_${i}`, auth);
      ui.sessionStream.apply({
        session: ui.sessionLaneKey(`agent-${i}`, auth),
        runtimeSessionId: `s_${i}`,
        op: "turn_active",
        turnActive: true,
      });
      rel();
      await Promise.resolve();
    }
    expect(invoke.mock.calls.filter(([verb]) => verb === "observe_stop")).toHaveLength(0);

    // Reopening agent-0 cancels its warm timer and keeps it live.
    const hold0 = ui.retainSessionObserver("agent-0", "s_0", {
      agentId: "a_0",
      sessionId: "s_0",
      gatewayUrl: gateway,
    });
    // Opening & releasing agent-5 + agent-6 with unrecorded live state exceeds cap (5) -> evicts oldest warm (agent-1).
    for (const i of [5, 6]) {
      const auth = { agentId: `a_${i}`, sessionId: `s_${i}`, gatewayUrl: gateway };
      const rel = ui.retainSessionObserver(`agent-${i}`, `s_${i}`, auth);
      ui.sessionStream.apply({
        session: ui.sessionLaneKey(`agent-${i}`, auth),
        runtimeSessionId: `s_${i}`,
        op: "turn_active",
        turnActive: true,
      });
      rel();
      await Promise.resolve();
    }
    expect(invoke.mock.calls.filter(([verb]) => verb === "observe_stop")).toContainEqual([
      "observe_stop",
      expect.objectContaining({ name: "agent-1", agentId: "a_1", sessionId: "s_1" }),
      { cleanup: expect.any(String) },
    ]);

    // Switching Gateway flushes all remaining warm observers immediately.
    invoke.mockClear();
    currentGateway = "http://other-gw";
    await ui.store.refresh();
    const stopped = invoke.mock.calls
      .filter(([verb]) => verb === "observe_stop")
      .map(([, args]) => (args as { name?: string }).name);
    expect(stopped).toHaveLength(5);
    hold0();
    await Promise.resolve();
  } finally {
    ui.dispose();
    vi.useRealTimers();
  }
});

it("stops recorded/empty lanes on last release and parks only lanes with unrecorded live state", async () => {
  vi.useFakeTimers();
  const { ui, invoke } = setup(() => undefined);
  try {
    await ui.store.refresh();
    // 1. Empty / fully recorded lane stops immediately on last release (zero observe_park).
    const leaveFirst = ui.retainSessionObserver(target, authority.sessionId, authority);
    const leaveLast = ui.retainSessionObserver(target, authority.sessionId, authority);
    invoke.mockClear();

    leaveFirst();
    await Promise.resolve();
    expect(invoke.mock.calls.filter(([verb]) => verb === "observe_stop")).toHaveLength(0);
    expect(invoke.mock.calls.filter(([verb]) => verb === "observe_park")).toHaveLength(0);

    leaveLast();
    await Promise.resolve();
    expect(invoke.mock.calls.filter(([verb]) => verb === "observe_park")).toHaveLength(0);
    expect(invoke.mock.calls).toContainEqual([
      "observe_stop",
      expect.objectContaining({ name: target, agentId: authority.agentId, sessionId: authority.sessionId }),
      { cleanup: expect.any(String) },
    ]);

    // 2. Lane with an unrecorded live reply stays parked until recorded,
    // even when 6 other active lanes close past the LRU cap.
    invoke.mockClear();
    const laneKey = ui.sessionLaneKey(target, authority);
    const leaveUnrecorded = ui.retainSessionObserver(target, authority.sessionId, authority);
    ui.sessionStream.apply({
      session: laneKey,
      runtimeSessionId: authority.sessionId,
      op: "upsert",
      row: {
        id: "live-unrecorded-1",
        occurrenceId: "live-unrecorded-1",
        role: "agent",
        text: "still waiting for PACT recording",
        when: Date.now(),
        settled: true,
      },
    });
    leaveUnrecorded();
    await Promise.resolve();
    expect(invoke.mock.calls.filter(([verb]) => verb === "observe_stop")).toHaveLength(0);
    expect(invoke.mock.calls).toContainEqual([
      "observe_park",
      expect.objectContaining({ name: target, agentId: authority.agentId, sessionId: authority.sessionId }),
      { cleanup: expect.any(String) },
    ]);

    for (let i = 1; i <= 6; i += 1) {
      const otherAuth = {
        agentId: `a_lru_${i}`,
        sessionId: `s_lru_${i}`,
        gatewayUrl: gateway,
      };
      const otherKey = ui.sessionLaneKey(`other-${i}`, otherAuth);
      const leaveOther = ui.retainSessionObserver(`other-${i}`, otherAuth.sessionId, otherAuth);
      ui.sessionStream.apply({
        session: otherKey,
        runtimeSessionId: otherAuth.sessionId,
        op: "turn_active",
        turnActive: true,
      });
      leaveOther();
      await Promise.resolve();
    }
    expect(ui.sessionStream.getSnapshot(laneKey).rows.has("live-unrecorded-1")).toBe(true);

    // Once PACT records the row (evidence arrives) and the turn ends, release immediately.
    invoke.mockClear();
    ui.sessionStream.apply({
      session: laneKey,
      runtimeSessionId: authority.sessionId,
      op: "upsert",
      row: {
        id: "live-unrecorded-1",
        occurrenceId: "live-unrecorded-1",
        role: "evidence",
        text: "recorded",
        when: Date.now(),
        settled: true,
        evidence: {
          binding: { gateway, agentId: authority.agentId, sessionId: authority.sessionId },
          recordingId: "rec-1",
          nativeVersion: { fileIdentity: "f1", branchId: "main", revision: 1 },
          kind: "text",
          label: "saved",
          entry: { revision: 1, ordinal: 0, branch_id: "main", record: {} },
        },
      } as never,
    });
    expect(ui.sessionStream.getSnapshot(laneKey).rows.size).toBe(0);
    expect(invoke.mock.calls.filter(([verb]) => verb === "observe_stop").length).toBeGreaterThanOrEqual(1);
  } finally {
    ui.dispose();
    vi.useRealTimers();
  }
});

it("releases rebuildable saved rows on mixed closed lanes while keeping sole live-only replies across 61s TTL", async () => {
  vi.useFakeTimers();
  const { ui } = setup(() => undefined);
  try {
    await ui.store.refresh();
    const laneKeys: string[] = [];
    for (let i = 0; i < 6; i += 1) {
      const auth = {
        agentId: `a_mix_${i}`,
        sessionId: `s_mix_${i}`,
        gatewayUrl: gateway,
      };
      const laneKey = ui.sessionLaneKey(`mix-${i}`, auth);
      laneKeys.push(laneKey);
      const release = ui.retainSessionObserver(`mix-${i}`, auth.sessionId, auth);
      const savedRows = Array.from({ length: 160 }, (_, idx) => ({
        id: `saved-${i}-${idx + 1}`,
        occurrenceId: `saved-${i}-${idx + 1}`,
        role: "evidence" as const,
        text: `saved ${idx + 1}`,
        when: 1000 + idx,
        settled: true,
        evidence: {
          binding: { gateway, agentId: auth.agentId, sessionId: auth.sessionId },
          recordingId: `rec-${i}`,
          nativeVersion: { fileIdentity: `f-${i}`, branchId: "main", revision: idx + 1 },
          kind: "text",
          label: "saved",
          entry: { revision: idx + 1, ordinal: 0, branch_id: "main", record: {} },
        },
      }));
      ui.sessionStream.seed(laneKey, savedRows as never, false);
      ui.sessionStream.apply({
        session: laneKey,
        runtimeSessionId: auth.sessionId,
        op: "upsert",
        row: {
          id: `live-only-${i}`,
          occurrenceId: `live-only-${i}`,
          role: "assistant",
          text: `sole live reply ${i}`,
          when: 2000 + i,
          settled: true,
        },
      });
      expect(ui.sessionStream.getSnapshot(laneKey).rows.size).toBe(161);
      release();
      await Promise.resolve();
    }

    await vi.advanceTimersByTimeAsync(61_000);
    for (let i = 0; i < 6; i += 1) {
      const snap = ui.sessionStream.getSnapshot(laneKeys[i]!);
      expect(snap.rows.size).toBe(1);
      expect(snap.rows.has(`live-only-${i}`)).toBe(true);
    }
  } finally {
    ui.dispose();
    vi.useRealTimers();
  }
});

it("preserves deferred cut-tail live replies and open fragments across close, 10ms reopen, 61s TTL, and direct cache eviction", async () => {
  vi.useFakeTimers();
  const makeSavedRows = (i: number) =>
    Array.from({ length: 160 }, (_, idx) => ({
      id: `saved-${i}-${idx + 1}`,
      occurrenceId: `saved-${i}-${idx + 1}`,
      role: "evidence" as const,
      text: `saved ${idx + 1}`,
      when: 1000 + idx,
      settled: true,
      evidence: {
        binding: { gateway, agentId: `a_ct_${i}`, sessionId: `s_ct_${i}` },
        recordingId: `rec-ct-${i}`,
        nativeVersion: { fileIdentity: `f-ct-${i}`, branchId: "main", revision: idx + 1 },
        kind: "text",
        label: "saved",
        entry: { revision: idx + 1, ordinal: 0, branch_id: "main", record: {} },
      },
    }));

  const agents = Array.from({ length: 6 }, (_, i) => ({
    agentId: `a_ct_${i}`,
    sessionId: `s_ct_${i}`,
    gatewayUrl: gateway,
    target: `ct-${i}`,
  }));
  const { ui } = setup((verb, args) => {
    if (verb === "members") {
      return {
        members: agents.map((a) => ({
          agentId: a.agentId,
          sessionId: a.sessionId,
          gatewayUrl: gateway,
          name: a.target,
          agent: "claude",
          presence: "online",
        })),
      };
    }
    if (verb === "observe_tail") {
      return { events: [], live: true, turnActive: false, activityLive: true };
    }
    if (verb === "session_transcript") {
      const sid = (args as { sessionId?: string } | undefined)?.sessionId ?? "s_ct_0";
      const idx = Math.max(0, Number(sid.split("_").at(-1)));
      return {
        mode: "replace",
        events: makeSavedRows(idx),
        head: { root_id: `f-ct-${idx}`, revision: 160 },
        cursors: { before: null, after: { row_id: `saved-${idx}-160` } },
      };
    }
  });
  try {
    await ui.store.refresh();

    // Single-lane close + 10ms reopen with fresh saved history and empty observe_tail.
    const auth0 = {
      agentId: agents[0]!.agentId,
      sessionId: agents[0]!.sessionId,
      gatewayUrl: gateway,
    };
    const key0 = ui.sessionLaneKey(agents[0]!.target, auth0);
    const release0 = ui.retainSessionObserver(agents[0]!.target, auth0.sessionId, auth0);
    ui.sessionStream.seed(key0, makeSavedRows(0) as never, false);
    ui.sessionStream.holdForReader(key0);
    ui.sessionStream.apply({
      session: key0,
      runtimeSessionId: auth0.sessionId,
      op: "upsert",
      row: {
        id: "deferred-reply-0",
        occurrenceId: "deferred-reply-0",
        role: "assistant",
        text: "deferred assistant reply 0",
        when: 2000,
        settled: true,
      },
    });
    expect(ui.sessionStream.getSnapshot(key0).waitingMessages).toBe(1);
    release0();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(10);
    expect(ui.sessionStream.getSnapshot(key0).rows.has("deferred-reply-0")).toBe(true);
    ui.sessionStream.seed(
      key0,
      makeSavedRows(0) as never,
      false,
      0,
      {
        headRootId: "f-ct-0",
        headRevision: 160,
        hasBefore: false,
        hasAfter: false,
        beforeCursor: null,
        afterCursor: { rowId: "saved-0-160", seq: 160 },
      },
    );
    const reopened0 = ui.sessionStream.getSnapshot(key0);
    expect(reopened0.rows.size).toBe(161);
    expect(reopened0.rows.get("deferred-reply-0")?.text).toBe("deferred assistant reply 0");

    // Open fragment behind holdForReader survives strip, close, 61s TTL, and replay.
    const authOpen = {
      agentId: agents[1]!.agentId,
      sessionId: agents[1]!.sessionId,
      gatewayUrl: gateway,
    };
    const keyOpen = ui.sessionLaneKey(agents[1]!.target, authOpen);
    const releaseOpen = ui.retainSessionObserver(agents[1]!.target, authOpen.sessionId, authOpen);
    ui.sessionStream.seed(keyOpen, makeSavedRows(1) as never, false);
    ui.sessionStream.holdForReader(keyOpen);
    ui.sessionStream.apply({
      session: keyOpen,
      runtimeSessionId: authOpen.sessionId,
      op: "append_text",
      rowId: "open-frag-1",
      delta: "partial streaming chunk",
      sourceSeq: 5,
    });
    releaseOpen();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(61_000);
    const afterOpenTtl = ui.sessionStream.getSnapshot(keyOpen);
    expect(afterOpenTtl.rows.size).toBe(1);
    expect(afterOpenTtl.rows.get("open-frag-1")?.text).toBe("partial streaming chunk");
    expect(afterOpenTtl.openRowIds.has("open-frag-1")).toBe(true);

    // Six lanes with deferred cut-tail replies survive 61s TTL and reopen with 161 rows.
    const keys: string[] = [];
    for (let i = 0; i < 6; i += 1) {
      const a = agents[i]!;
      const auth = { agentId: a.agentId, sessionId: a.sessionId, gatewayUrl: gateway };
      const laneKey = ui.sessionLaneKey(a.target, auth);
      keys.push(laneKey);
      const release = ui.retainSessionObserver(a.target, auth.sessionId, auth);
      ui.sessionStream.seed(laneKey, makeSavedRows(i) as never, false);
      ui.sessionStream.holdForReader(laneKey);
      ui.sessionStream.apply({
        session: laneKey,
        runtimeSessionId: a.sessionId,
        op: "upsert",
        row: {
          id: `six-deferred-${i}`,
          occurrenceId: `six-deferred-${i}`,
          role: "assistant",
          text: `six deferred reply ${i}`,
          when: 3000 + i,
          settled: true,
        },
      });
      release();
      await Promise.resolve();
    }
    await vi.advanceTimersByTimeAsync(61_000);
    for (let i = 0; i < 6; i += 1) {
      const snap = ui.sessionStream.getSnapshot(keys[i]!);
      expect(snap.rows.has(`six-deferred-${i}`)).toBe(true);
    }

    // Direct evictTranscriptCache on a cut-tail lane preserves deferred unrecorded rows.
    const directKey = "direct-cut-tail-lane";
    ui.sessionStream.seed(directKey, makeSavedRows(0) as never, false);
    ui.sessionStream.holdForReader(directKey);
    ui.sessionStream.apply({
      session: directKey,
      op: "upsert",
      row: {
        id: "direct-deferred",
        occurrenceId: "direct-deferred",
        role: "assistant",
        text: "kept across direct evict",
        when: 4000,
        settled: true,
      },
    });
    ui.sessionStream.evictTranscriptCache(directKey);
    expect(ui.sessionStream.hasUnrecordedLiveRow(directKey)).toBe(true);
    ui.sessionStream.seed(
      directKey,
      makeSavedRows(0) as never,
      false,
      0,
      {
        headRootId: "f-ct-0",
        headRevision: 160,
        hasBefore: false,
        hasAfter: false,
        beforeCursor: null,
        afterCursor: { rowId: "saved-0-160", seq: 160 },
      },
    );
    expect(ui.sessionStream.getSnapshot(directKey).rows.get("direct-deferred")?.text).toBe(
      "kept across direct evict",
    );
  } finally {
    ui.dispose();
    vi.useRealTimers();
  }
});

it("stops automatic model reads for an unreachable peer but lets a user retry", async () => {
  let calls = 0;
  const { ui } = setup(verb => {
    if (verb === "models") {
      calls++;
      throw new Error("503 peer_unreachable");
    }
  });
  await ui.store.refresh();
  const automatic = () => ui.refreshSessionModelCatalog(target, authority, { reuseWarm: true });
  await expect(automatic()).rejects.toThrow("peer_unreachable");
  await automatic().catch(() => {});
  expect(calls).toBe(1);
  await expect(ui.refreshSessionModelCatalog(target, authority)).rejects.toThrow("peer_unreachable");
  expect(calls).toBe(2);
  vi.useFakeTimers();
  try {
    // No timed retry: the next automatic read waits for an event (session.model, a roster change) or the picker.
    vi.advanceTimersByTime(5 * 60_000);
    await automatic().catch(() => {});
    expect(calls).toBe(2);
  } finally {
    vi.useRealTimers();
  }
});

it("deduplicates eager warm /models calls while keeping explicit refreshes fresh", async () => {
  let calls = 0;
  const { ui } = setup(verb => {
    if (verb === "models") {
      calls += 1;
      return {
        agentId: authority.agentId,
        sessionId: authority.sessionId,
        runtimeId: authority.sessionId,
        adapterGeneration: "gen-1",
        catalogRevision: `rev-${calls}`,
        availability: "selectable",
        models: [{ id: "model-1", displayName: "Model 1" }],
      };
    }
  });
  await ui.store.refresh();
  const [a, b] = await Promise.all([
    ui.refreshSessionModelCatalog(target, authority, { reuseWarm: true }),
    ui.refreshSessionModelCatalog(target, authority, { reuseWarm: true }),
  ]);
  const c = await ui.refreshSessionModelCatalog(target, authority, { reuseWarm: true });
  expect(calls).toBe(1);
  expect(a.catalog?.catalogRevision).toBe("rev-1");
  expect(b.catalog?.catalogRevision).toBe("rev-1");
  expect(c.catalog?.catalogRevision).toBe("rev-1");

  // Explicit refresh (without reuseWarm) still fetches fresh.
  const fresh = await ui.refreshSessionModelCatalog(target, authority);
  expect(calls).toBe(2);
  expect(fresh.catalog?.catalogRevision).toBe("rev-2");
});

it("desktop surfaces PACT failure without showing stale SQLite cache rows and recovers cleanly once PACT answers", async () => {
  let pactDown = true;
  const cachedRow = live("stale-sql-1", "Stale SQLite fallback row");
  const pactRow = live("pact-1", "Authoritative PACT row");
  const { ui, invoke } = setup(verb => {
    if (verb === "session_transcript_cached") {
      return {
        viewer: verifiedViewer,
        events: [cachedRow],
        liveEvents: [],
        head: { root_id: "file", revision: 1 },
        cursors: { before: null, after: { row_id: "stale-cursor-1" } },
      };
    }
    if (verb === "session_transcript") {
      if (pactDown) throw new Error("recording service unavailable");
      return {
        mode: "replace",
        events: [pactRow],
        head: { root_id: "file", revision: 10 },
        cursors: { before: null, after: { row_id: "pact-cursor-10" } },
      };
    }
  });
  await ui.store.refresh();

  // While PACT fails on desktop, never paint stale SQLite cached rows; surface the error clearly.
  await expect(ui.bootstrapSession(target, authority.sessionId, true, authority)).rejects.toThrow("recording service unavailable");
  expect(invoke.mock.calls.some(([verb]) => verb === "session_transcript_cached")).toBe(false);
  expect(ui.sessionConversationRows(target, "me", authority)).toEqual([]);

  // Once PACT recovers, desktop forces a fresh direction="before" direct PACT
  // replace and shows the authoritative PACT row.
  pactDown = false;
  await ui.refreshSessionDelta(target, authority);
  const lastPactArgs = invoke.mock.calls.filter(([verb]) => verb === "session_transcript").at(-1)?.[1];
  expect(lastPactArgs).toMatchObject({ direction: "before", syncLatest: true });
  expect(lastPactArgs).not.toHaveProperty("anchorRowId");
  expect(ui.sessionConversationRows(target, "me", authority).map(r => r.body)).toEqual([pactRow.text]);

  // After PACT is authoritative, a late/explicit restoreKeptSession never overwrites PACT.
  await ui.restoreKeptSession(target, authority);
  expect(invoke.mock.calls.some(([verb]) => verb === "session_transcript_cached")).toBe(false);
  expect(ui.sessionConversationRows(target, "me", authority).map(r => r.body)).toEqual([pactRow.text]);
});

it("once PACT answers authoritatively (even with 0 rows), SQLite cache can never overwrite the lane", async () => {
  const { ui, invoke } = setup(verb => {
    if (verb === "session_transcript_cached") {
      return { viewer: verifiedViewer, events: [], liveEvents: [live("stale", "Stale cache row")] };
    }
    if (verb === "session_transcript") {
      return { mode: "replace", events: [], head: null, cursors: { before: null, after: null } };
    }
  });
  await ui.store.refresh();
  await ui.bootstrapSession(target, authority.sessionId, true, authority);
  expect(invoke.mock.calls.some(([verb]) => verb === "session_transcript_cached")).toBe(false);
  expect(ui.sessionConversationRows(target, "me", authority)).toEqual([]);

  await ui.restoreKeptSession(target, authority);
  expect(invoke.mock.calls.some(([verb]) => verb === "session_transcript_cached")).toBe(false);
  expect(ui.sessionConversationRows(target, "me", authority)).toEqual([]);
});
