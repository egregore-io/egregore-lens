// @vitest-environment jsdom
// Live fault (Operator's screenshot, manager's lane): rows from 13:55
// sat directly above a reply written at 18:10, with nothing between them.
// Transcript, saved Gateway history and the live ring were all in order and
// held each message once (history revisions 15014/15019/15024 and 17869).
// The lane itself held two disjoint windows of saved history: an older one
// it kept from earlier reads (a lane left and reopened, or older pages paged
// in past the row cap, which evicts the newest saved rows) and the newest
// page read by the 2 s poll. The rows were in record order, but the missing
// stretch between the two windows was drawn as if it were not there, so old
// and new rows read as one run. A real gap now carries one quiet divider; a
// page that fills it removes the divider.
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import type { PluginContext } from "./plugin-api";
import { NexusUi } from "./runtime";
import { buildNexusChatContract, type NexusConversationRow } from "./chatContract";
import { NexusSessionStreamStore, type NexusStreamRow } from "./sessionStreamStore";
import { HistoryGap, HistoryGaps, NEXUS_HISTORY_GAP_KIND } from "./recordingEvidence";

afterEach(cleanup);

const gateway = "http://127.0.0.1:4100";
const authority = { agentId: "a_coordinator", sessionId: "s_coordinator" };
const binding = { gateway, ...authority };
const FILE = "file-1";

type Doc = { kind: string; data: Record<string, unknown> };

/** One saved record exactly as the backend projects a Gateway hook record. */
function savedRow(revision: number, document: Doc, head = 1_000): NexusStreamRow {
  const id = `nexus-hook:v1:${revision}`;
  return {
    id, occurrenceId: id, messageId: null, role: "evidence", when: 0, tool: null,
    text: `Saved evidence · ${document.kind}`,
    evidence: {
      binding, recordingId: "rec", nativeVersion: { fileIdentity: FILE, branchId: "main", revision: head },
      kind: document.kind, label: "agent hook observation; Core storage and outcome not inferred",
      entry: { revision, ordinal: 0, branch_id: "main", record: {
        schema: "nexus.recording.hook.v1", kind: "nexus.recording.hook.v1", record_id: `hook_${revision}`,
        payload: { version: 1, binding, event: { document } } } },
    },
  } as NexusStreamRow;
}

/** A session whose record n is: a user input every 5th, else agent text, plus one tool call each 7th. */
function documentFor(revision: number): Doc {
  if (revision % 7 === 0) return { kind: "tool_call", data: { id: `toolu_${revision}`, tool: "Bash", status: "completed" } };
  if (revision % 5 === 0) return { kind: "user_input", data: { text: `input ${revision}` } };
  return { kind: "text", data: { text: `text ${revision}` } };
}

const rowsFor = (from: number, to: number, head = to) =>
  Array.from({ length: to - from + 1 }, (_, index) => savedRow(from + index, documentFor(from + index), head));

const meta = (rows: NexusStreamRow[], hasBefore = true) => ({
  canonicalRowIds: rows.map((row) => row.id!), canonicalContent: rows,
  hasBefore, hasAfter: false,
  beforeCursor: hasBefore ? { rowId: `cursor:${rows[0]!.evidence!.entry.revision}` } : null,
  headRootId: FILE, headRevision: rows[rows.length - 1]!.evidence!.entry.revision,
});

describe("the lane store marks a real gap between saved windows", () => {
  it("marks the newest page when it does not join the window the lane kept", () => {
    const store = new NexusSessionStreamStore();
    const older = rowsFor(1, 10);
    store.seed("lane", older, false, 0, meta(older, false));
    expect([...store.historyBreaks("lane")]).toEqual([]);
    const newest = rowsFor(51, 60);
    store.seed("lane", newest, false, store.getSnapshot("lane").revision, meta(newest));
    // Record order is kept; the first row after the missing stretch is marked.
    const order = [...store.getSnapshot("lane").rows.values()].map((row) => row.evidence!.entry.revision);
    expect(order).toEqual([...Array.from({ length: 10 }, (_, i) => i + 1), ...Array.from({ length: 10 }, (_, i) => i + 51)]);
    expect([...store.historyBreaks("lane")]).toEqual(["nexus-hook:v1:51"]);
  });

  it("an ordinary poll that overlaps the kept window marks nothing", () => {
    const store = new NexusSessionStreamStore();
    const first = rowsFor(1, 10);
    store.seed("lane", first, false, 0, meta(first, false));
    const next = rowsFor(5, 14);
    store.seed("lane", next, false, store.getSnapshot("lane").revision, meta(next, false));
    expect([...store.historyBreaks("lane")]).toEqual([]);
  });

  it("an older page that fills the gap removes the divider; one that only narrows it moves it", () => {
    const store = new NexusSessionStreamStore();
    const older = rowsFor(1, 10);
    store.seed("lane", older, false, 0, meta(older, false));
    const newest = rowsFor(41, 50);
    store.seed("lane", newest, false, store.getSnapshot("lane").revision, meta(newest));
    // A page read before the newest window joins it at its top.
    store.prependPage("lane", rowsFor(31, 40), meta(rowsFor(31, 40)));
    expect([...store.historyBreaks("lane")]).toEqual(["nexus-hook:v1:31"]);
    store.prependPage("lane", rowsFor(11, 30), meta(rowsFor(11, 30)));
    expect([...store.historyBreaks("lane")]).toEqual([]);
    const order = [...store.getSnapshot("lane").rows.values()].map((row) => row.evidence!.entry.revision);
    expect(order).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
  });
});

function laneUi(history: () => NexusStreamRow[]) {
  const invoke = vi.fn(async (verb: string, args?: Record<string, unknown>): Promise<unknown> => {
    if (verb === "status") return { configured: true, connected: true, gatewayUrl: gateway, recordingMode: "gateway" };
    if (verb === "members") return { members: [{ name: "coordinator", ...authority, agent: "claude", presence: "online" }] };
    if (verb === "threads") return { threads: [] };
    if (verb === "queue_snapshot") return { sessionId: authority.sessionId, commands: [] };
    // The live stream is down (1013 loop): the lane follows its saved history.
    if (verb === "observe_tail") return { live: false, turnActive: false, events: [] };
    if (verb === "session_transcript") {
      const all = history();
      const anchor = typeof args?.anchorRowId === "string" ? Number(args.anchorRowId.split(":")[1]) : null;
      const end = anchor === null ? all.length : anchor - 1;
      const page = all.slice(Math.max(0, end - 10), end);
      const head = all[all.length - 1]!.evidence!.entry.revision;
      return {
        events: page, has_before: page[0]!.evidence!.entry.revision > 1, has_after: anchor !== null,
        cursors: { before: { row_id: `cursor:${page[0]!.evidence!.entry.revision}` }, after: null },
        head: { root_id: FILE, revision: head }, recording_mode: "gateway",
      };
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
  const pushTranscript = async () => {
    listeners.get("session-stream")?.({
      session: "coordinator",
      gateway,
      agentId: authority.agentId,
      runtimeSessionId: authority.sessionId,
      op: "transcript_updated",
      latestSeq: ++pushSeq,
    });
    await vi.advanceTimersByTimeAsync(16);
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
  };
  return { ui, pushTranscript };
}

describe("a lane reopened after its session moved on (tail-first load)", () => {
  it("lands on the newest page only with zero gap divider and loads older pages seamlessly on scroll-up", async () => {
    vi.useFakeTimers();
    let head = 30;
    const { ui, pushTranscript } = laneUi(() => rowsFor(1, head));
    try {
      await ui.store.refresh();
      const key = ui.sessionLaneKey("coordinator", authority);
      let release = ui.retainSessionObserver("coordinator", authority.sessionId, authority);
      await ui.bootstrapSession("coordinator", authority.sessionId, true, authority);
      release();
      // While the lane is closed the session writes far more than one page.
      head = 90;
      release = ui.retainSessionObserver("coordinator", authority.sessionId, authority);
      await ui.bootstrapSession("coordinator", authority.sessionId, true, authority);
      await vi.advanceTimersByTimeAsync(14_000);
      await pushTranscript();
      expect(ui.sessionFollowingHistory(key)).toBe(true);

      const drawn = ui.sessionConversationRows("coordinator", "Principal", authority);
      const revisionOf = (row: NexusConversationRow) => Number(String(row.key).split(":").pop());
      const revisions = drawn.map(revisionOf);
      expect([...revisions].sort((a, b) => a - b)).toEqual(revisions);
      expect(new Set(drawn.map((row) => row.key)).size).toBe(drawn.length);
      // Tail-first load: only the newest contiguous page (> 80) is rendered,
      // with zero "Earlier history not loaded here" dividers.
      expect(revisions.every((rev) => rev >= 81 && rev <= 90)).toBe(true);
      expect(drawn.filter((row) => row.gapBefore)).toHaveLength(0);

      const transcript = buildNexusChatContract({ chatPlane: createChatPlaneContract(), mode: "session",
        target: "coordinator", operatorName: "Principal", inFlight: false, onSubmit: async () => {}, rows: drawn }).core.transcript.rows;
      const dividers = transcript.filter((row) => "renderKind" in row && row.renderKind === NEXUS_HISTORY_GAP_KIND);
      expect(dividers).toHaveLength(0);

      // Scrolling up loads the older page seamlessly before the newest page.
      expect(ui.sessionStream.getSnapshot(key).hasBefore).toBe(true);
      await ui.loadEarlierSessionPage("coordinator", authority);
      const afterScroll = ui.sessionConversationRows("coordinator", "Principal", authority);
      const scrollRevs = afterScroll.map(revisionOf);
      expect(scrollRevs[0]).toBeLessThanOrEqual(80);
      expect(scrollRevs[scrollRevs.length - 1]).toBe(90);
      expect(afterScroll.filter((row) => row.gapBefore)).toHaveLength(0);
      release();
    } finally {
      ui.dispose();
      vi.useRealTimers();
    }
  });
});

describe("the divider in a conversation", () => {
  const evidenceRow = (revision: number, gapBefore = false): NexusConversationRow => ({
    key: `nexus-hook:v1:${revision}`, author: "evidence", authorKind: "evidence", sessionId: "s", mine: false,
    when: 0, body: "Saved evidence", evidence: savedRow(revision, documentFor(revision)).evidence,
    ...(gapBefore ? { gapBefore: true } : {}),
  } as NexusConversationRow);
  const contract = (rows: NexusConversationRow[]) => buildNexusChatContract({ chatPlane: createChatPlaneContract(),
    mode: "session", target: "coordinator", operatorName: "Principal", inFlight: false, onSubmit: async () => {}, rows }).core.transcript;

  it("draws neither raw saved-record windows nor a separator without visible conversation rows", () => {
    const rows = [evidenceRow(1), evidenceRow(2), evidenceRow(9, true), evidenceRow(10)];
    const transcript = contract(rows);
    expect(transcript.rows).toEqual([]);
    expect(transcript.messages).toEqual([]);
  });

  it("never opens a conversation with a divider", () => {
    const transcript = contract([evidenceRow(9, true), evidenceRow(10)]);
    expect(transcript.rows.some((row) => "renderKind" in row && row.renderKind === NEXUS_HISTORY_GAP_KIND)).toBe(false);
  });

  it("reads what is missing once it is seen, part by part, and says nothing", async () => {
    let see = (_seen: boolean) => {};
    vi.stubGlobal("IntersectionObserver", class {
      constructor(told: (entries: { isIntersecting: boolean }[]) => void) { see = (seen) => told([{ isIntersecting: seen }]); }
      observe() {}
      disconnect() {}
    });
    const more = [true, false];
    const fill = vi.fn(async () => more.shift() ?? false);
    const { container } = render(<HistoryGaps.Provider value={{ fill, failed: false }}><HistoryGap role="system" content="" metadata={{ side: "below" }} /></HistoryGaps.Provider>);
    expect(fill).not.toHaveBeenCalled();
    await act(async () => see(true));
    expect(fill.mock.calls).toEqual([["below"], ["below"]]);
    expect(container.textContent).toBe("");
    vi.unstubAllGlobals();
  });

  it("is read two screens before it comes, as far as its own chat scrolls", () => {
    const asked: unknown[] = [];
    vi.stubGlobal("IntersectionObserver", class { constructor(_: unknown, options: unknown) { asked.push(options); } observe() {} disconnect() {} });
    const { container } = render(<div data-chat="" style={{ overflowY: "auto" }}><div><HistoryGaps.Provider value={{ fill: async () => false, failed: false }}><HistoryGap role="system" content="" /></HistoryGaps.Provider></div></div>);
    expect(asked).toEqual([{ root: container.querySelector("[data-chat]"), rootMargin: "200% 0px" }]);
    vi.unstubAllGlobals();
  });

  it("says so when a read failed, and reads again only when it is asked", async () => {
    const fill = vi.fn(async () => false);
    render(<HistoryGaps.Provider value={{ fill, failed: true }}><HistoryGap role="system" content="" /></HistoryGaps.Provider>);
    await act(async () => {});
    expect(fill).not.toHaveBeenCalled();
    expect(screen.getByRole("status").textContent).toBe("Some messages could not be loadedTry again");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(fill.mock.calls).toEqual([["above"]]);
  });
});
