// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushChatStreamLogsNow } from "./chatStreamLog";
import type { PluginContext } from "./plugin-api";
import { NexusUi } from "./runtime";
import {
  NexusSessionStreamStore,
  SESSION_STREAM_ROW_LIMIT,
  type NexusStreamRow,
} from "./sessionStreamStore";

const phone = vi.hoisted(() => ({
  data: new Map<string, unknown>(),
  resets: new Set<() => void>(),
  active: true,
}));

vi.mock("@/lib/phoneCache", () => ({
  phoneRead: async (key: string) => structuredClone(phone.data.get(key)),
  phoneWrite: async (key: string, value: unknown) => {
    phone.data.set(key, structuredClone(value));
  },
  phoneCacheActive: () => phone.active,
  subscribePhoneCacheReset: (fn: () => void) => {
    phone.resets.add(fn);
    return () => phone.resets.delete(fn);
  },
  phoneStorage: {
    getItem: (key: string) => (phone.data.get(key) as string | undefined) ?? null,
    setItem: (key: string, value: string) => {
      phone.data.set(key, value);
    },
    removeItem: (key: string) => {
      phone.data.delete(key);
    },
  },
}));

const GATEWAY = "https://node.test";
const LANE = { agentId: "a_planner", sessionId: "s_planner", gatewayUrl: GATEWAY };
const VIEWER = {
  gatewayUrl: GATEWAY,
  localOperatorName: "supervisor",
  localOperatorProject: "egregore",
};

function savedHookRow(
  revision: number,
  itemId: string,
  text: string,
  ordinal = 0,
): NexusStreamRow & { id: string } {
  const id = `nexus-hook:v1:rev-${revision}-ord-${ordinal}`;
  return {
    id,
    occurrenceId: id,
    role: "evidence",
    messageId: null,
    tool: null,
    text,
    when: 1000 + revision * 10,
    evidence: {
      binding: { gateway: GATEWAY, agentId: LANE.agentId, sessionId: LANE.sessionId },
      recordingId: "rec-1",
      nativeVersion: { fileIdentity: "file-planner", branchId: "main", revision },
      kind: "text",
      label: "agent hook observation",
      entry: {
        branch_id: "main",
        revision,
        ordinal,
        record: {
          schema: "nexus.recording.hook.v1",
          kind: "nexus.recording.hook.v1",
          record_id: `hook_${revision}_${ordinal}`,
          content_refs: [],
          external_refs: [],
          index_keys: [],
          payload: {
            version: 1,
            binding: { gateway: GATEWAY, agentId: LANE.agentId, sessionId: LANE.sessionId },
            generation: "gen-1",
            event: {
              protocol: "nexus.agent-hook/v1",
              invocationId: `inv_${revision}_${ordinal}`,
              binding: {
                agentId: LANE.agentId,
                runtimeId: LANE.sessionId,
                sessionId: LANE.sessionId,
              },
              document: {
                kind: "text",
                data: { itemId, text },
              },
            },
          },
        },
      },
    } as NexusStreamRow["evidence"],
  };
}

describe("scroll-back cursor consistency, detached live eviction, phone cache, and cold generation admission", () => {
  const uis: NexusUi[] = [];

  beforeEach(() => {
    document.documentElement.dataset.lensMobile = "true";
    phone.active = true;
    phone.data.clear();
  });

  afterEach(() => {
    for (const ui of uis.splice(0)) ui.dispose();
    delete document.documentElement.dataset.lensMobile;
  });

  it("1. apply() front trim moves beforeCursor to oldest kept row (eliminates the 80 saved + live scroll-back hole)", () => {
    const store = new NexusSessionStreamStore();
    const saved = Array.from({ length: 80 }, (_, i) => ({
      id: `r-${i}`,
      occurrenceId: `r-${i}`,
      role: "agent" as const,
      text: `saved-${i}`,
      when: 1000 + i,
    }));
    store.seed("lane", saved, false, 0, {
      canonicalRowIds: saved.map((r) => r.id),
      canonicalContent: saved,
      hasBefore: true,
      hasAfter: false,
      beforeCursor: { rowId: "r-0", seq: 0 },
      afterCursor: { rowId: "r-79", seq: 79 },
      headRootId: "file-1",
      headRevision: 79,
    });

    // Push enough live rows to evict exactly 40 saved rows (r-0..r-39).
    const liveCount = SESSION_STREAM_ROW_LIMIT - 80 + 40;
    for (let i = 0; i < liveCount; i += 1) {
      store.apply({
        session: "lane",
        op: "upsert",
        row: {
          id: `live-${i}`,
          occurrenceId: `live-${i}`,
          role: "agent",
          text: `live-${i}`,
          when: 2000 + i,
        },
      });
    }

    const snap = store.getSnapshot("lane");
    expect(snap.rows.size).toBe(SESSION_STREAM_ROW_LIMIT);
    const firstKey = [...snap.rows.keys()][0];
    expect(firstKey).toBe("r-40");
    expect(snap.hasBefore).toBe(true);
    expect(snap.beforeCursor?.rowId).toBe("r-40");
  });

  it("2. apply() front trim flips hasBefore=true when a full-from-start chat exceeds SESSION_STREAM_ROW_LIMIT", () => {
    const store = new NexusSessionStreamStore();
    const saved = Array.from({ length: 80 }, (_, i) => ({
      id: `r-${i}`,
      occurrenceId: `r-${i}`,
      role: "agent" as const,
      text: `saved-${i}`,
      when: 1000 + i,
    }));
    store.seed("lane", saved, false, 0, {
      canonicalRowIds: saved.map((r) => r.id),
      canonicalContent: saved,
      hasBefore: false,
      hasAfter: false,
      beforeCursor: null,
      afterCursor: { rowId: "r-79", seq: 79 },
      headRootId: "file-1",
      headRevision: 79,
    });

    const liveCount = SESSION_STREAM_ROW_LIMIT - 80 + 25;
    for (let i = 0; i < liveCount; i += 1) {
      store.apply({
        session: "lane",
        op: "upsert",
        row: {
          id: `live-${i}`,
          occurrenceId: `live-${i}`,
          role: "agent",
          text: `live-${i}`,
          when: 2000 + i,
        },
      });
    }

    const snap = store.getSnapshot("lane");
    expect(snap.rows.size).toBe(SESSION_STREAM_ROW_LIMIT);
    expect([...snap.rows.keys()][0]).toBe("r-25");
    expect(snap.hasBefore).toBe(true);
    expect(snap.beforeCursor?.rowId).toBe("r-25");
  });

  it("3. apply() front trim prefers an authentic Gateway pageBoundaries cut over a synthetic cursor", () => {
    const store = new NexusSessionStreamStore();
    const page2 = Array.from({ length: 80 }, (_, i) => savedHookRow(81 + i, `item-${81 + i}`, `p2-${i}`));
    const page1 = Array.from({ length: 80 }, (_, i) => savedHookRow(1 + i, `item-${1 + i}`, `p1-${i}`));

    store.seed("lane", page2, false, 0, {
      pageCut: {
        firstRowId: page2[0]!.id,
        beforeCursor: { rowId: "opaque-before-81", seq: 81 },
        hasBefore: true,
      },
      hasBefore: true,
      hasAfter: false,
      beforeCursor: { rowId: "opaque-before-81", seq: 81 },
      afterCursor: { rowId: "opaque-after-160", seq: 160 },
      headRootId: "file-planner",
      headRevision: 160,
    });
    store.prependPage("lane", page1, {
      pageCut: null,
      hasBefore: false,
      hasAfter: false,
      beforeCursor: null,
      headRootId: "file-planner",
      headRevision: 160,
    });

    // Push live rows to evict 40 rows from page1 off the front.
    const liveCount = SESSION_STREAM_ROW_LIMIT - 160 + 40;
    for (let i = 0; i < liveCount; i += 1) {
      store.apply({
        session: "lane",
        op: "upsert",
        row: {
          id: `live-${i}`,
          occurrenceId: `live-${i}`,
          role: "agent",
          text: `live-${i}`,
          when: 9000 + i,
        },
      });
    }

    const snap = store.getSnapshot("lane");
    expect(snap.rows.size).toBe(SESSION_STREAM_ROW_LIMIT);
    expect(snap.hasBefore).toBe(true);
    expect(snap.beforeCursor).toEqual({ rowId: "opaque-before-81", seq: 81 });
    expect(snap.beforeCursorSynthetic).toBe(false);
  });

  it("4. appendPage() front trim advances beforeCursor when oldest saved rows are evicted", () => {
    const store = new NexusSessionStreamStore();
    const initial = Array.from({ length: SESSION_STREAM_ROW_LIMIT }, (_, i) => ({
      id: `r-${i}`,
      occurrenceId: `r-${i}`,
      role: "agent" as const,
      text: `row-${i}`,
      when: 1000 + i,
    }));
    store.seed("lane", initial, false, 0, {
      canonicalRowIds: initial.map((r) => r.id),
      canonicalContent: initial,
      hasBefore: true,
      hasAfter: false,
      beforeCursor: { rowId: "r-0", seq: 0 },
      afterCursor: { rowId: `r-${SESSION_STREAM_ROW_LIMIT - 1}`, seq: SESSION_STREAM_ROW_LIMIT - 1 },
      headRootId: "file-1",
      headRevision: SESSION_STREAM_ROW_LIMIT - 1,
    });

    const extra = Array.from({ length: 20 }, (_, i) => ({
      id: `r-${SESSION_STREAM_ROW_LIMIT + i}`,
      occurrenceId: `r-${SESSION_STREAM_ROW_LIMIT + i}`,
      role: "agent" as const,
      text: `row-${SESSION_STREAM_ROW_LIMIT + i}`,
      when: 5000 + i,
    }));
    store.appendPage("lane", extra, {
      hasBefore: true,
      hasAfter: false,
      beforeCursor: { rowId: `r-${SESSION_STREAM_ROW_LIMIT}`, seq: SESSION_STREAM_ROW_LIMIT },
      afterCursor: { rowId: `r-${SESSION_STREAM_ROW_LIMIT + 19}`, seq: SESSION_STREAM_ROW_LIMIT + 19 },
      headRootId: "file-1",
      headRevision: SESSION_STREAM_ROW_LIMIT + 19,
    });

    const snap = store.getSnapshot("lane");
    expect(snap.rows.size).toBe(SESSION_STREAM_ROW_LIMIT);
    expect([...snap.rows.keys()][0]).toBe("r-20");
    expect(snap.hasBefore).toBe(true);
    expect(snap.beforeCursor?.rowId).toBe("r-20");
  });

  it("5. front eviction of saved PACT evidence retires matching settled live rows so they cannot detach and jump to index 0", () => {
    const store = new NexusSessionStreamStore();
    // Saved rows: rev 10 & 11 share itemId "c9269444", followed by enough newer saved rows to fill the cap.
    const saved: Array<NexusStreamRow & { id: string }> = [
      savedHookRow(10, "c9269444", "chunk 1", 0),
      savedHookRow(11, "c9269444", "chunk 2", 0),
      ...Array.from({ length: SESSION_STREAM_ROW_LIMIT - 4 }, (_, i) =>
        savedHookRow(12 + i, `item-${12 + i}`, `reply-${12 + i}`),
      ),
    ];
    // Matching live copy of c9269444 sits at the back of rows, plus one unrecorded new live reply.
    const matchingLive: NexusStreamRow & { id: string } = {
      id: "nexus-occurrence:v1:live-c9269444",
      occurrenceId: "nexus-occurrence:v1:live-c9269444",
      messageId: "c9269444",
      role: "agent",
      text: "chunk 1 chunk 2",
      when: 1100,
      settled: true,
    };
    const unrecordedLive: NexusStreamRow & { id: string } = {
      id: "nexus-occurrence:v1:live-brand-new",
      occurrenceId: "nexus-occurrence:v1:live-brand-new",
      messageId: "brand-new-reply",
      role: "agent",
      text: "fresh unrecorded reply",
      when: 99999,
      settled: false,
    };

    store.seed("lane", [...saved, matchingLive, unrecordedLive], false, 0, {
      canonicalRowIds: saved.map((r) => r.id),
      canonicalContent: saved,
      hasBefore: true,
      hasAfter: false,
      beforeCursor: { rowId: "opaque-b10", seq: 10 },
      afterCursor: { rowId: "opaque-a-end", seq: 1000 },
      headRootId: "file-planner",
      headRevision: 1000,
    });
    expect(store.getSnapshot("lane").rows.has(matchingLive.id)).toBe(true);

    // Push 3 new live rows so rev 10 & 11 (both chunks of c9269444) are evicted from the front.
    for (let i = 0; i < 3; i += 1) {
      store.apply({
        session: "lane",
        op: "upsert",
        row: {
          id: `live-tail-${i}`,
          occurrenceId: `live-tail-${i}`,
          role: "agent",
          text: `tail-${i}`,
          when: 100000 + i,
        },
      });
    }

    const snap = store.getSnapshot("lane");
    expect(snap.rows.has(saved[0]!.id)).toBe(false);
    expect(snap.rows.has(saved[1]!.id)).toBe(false);
    // Detached live copy of c9269444 MUST be retired alongside its evicted PACT chunks.
    expect(snap.rows.has(matchingLive.id)).toBe(false);
    // Unrecorded fresh live reply MUST remain intact.
    expect(snap.rows.has(unrecordedLive.id)).toBe(true);
  });

  const makeUi = (transcriptHandler: (args: Record<string, unknown>) => unknown) => {
    const invoke = vi.fn(async (verb: string, args: Record<string, unknown> = {}) => {
      if (verb === "status") {
        return {
          ...VIEWER,
          connected: true,
          configured: true,
          writeAuthenticated: true,
          recordingMode: "gateway",
          sourceGeneration: "gen-phone-1",
        };
      }
      if (verb === "members") {
        return {
          members: [
            { ...LANE, name: "planner", agent: "claude", role: null, presence: "online", currentWork: null },
          ],
        };
      }
      if (verb === "threads") return { threads: [] };
      if (verb === "runtimes") return { runtimes: [] };
      if (verb === "observe_tail") return { events: [], live: true, sourceGeneration: "gen-phone-1" };
      if (verb === "queue_snapshot") return { sessionId: LANE.sessionId, commands: [], sourceGeneration: "gen-phone-1" };
      if (verb === "session_transcript") return transcriptHandler(args);
      return {};
    });
    const events = new Map<string, (event: unknown) => void>();
    const ui = new NexusUi({
      backend: { invoke },
      storage: { get: (_: string, v: unknown) => v },
      fail: vi.fn(),
      events: {
        on(key: string, f: (event: unknown) => void) {
          events.set(key, f);
          return () => events.delete(key);
        },
      },
    } as unknown as PluginContext);
    uis.push(ui);
    return { ui, invoke, emit: (ev: unknown) => events.get("session-stream")?.(ev) };
  };

  it("6. phone cache persists pageBoundaries across reopen, forces clean PACT replace on synthetic cursor, and rebases Load Earlier cleanly", async () => {
    const page2 = Array.from({ length: 40 }, (_, i) => savedHookRow(41 + i, `item-${41 + i}`, `p2-${i}`));
    const page1 = Array.from({ length: 40 }, (_, i) => savedHookRow(1 + i, `item-${1 + i}`, `p1-${i}`));

    // Part A: Cold-boot status admits sourceGeneration immediately so queue_snapshot & cursor_reset are NOT fenced.
    let transcriptCalls = 0;
    const cold = makeUi(() => {
      transcriptCalls += 1;
      return {
        mode: "replace",
        events: page2,
        has_before: true,
        has_after: false,
        head: { root_id: "file-planner", revision: 80 },
        cursors: {
          before: { row_id: "opaque-b41", seq: 41 },
          after: { row_id: "opaque-a80", seq: 80 },
        },
      };
    });
    await cold.ui.store.refresh();
    const key = cold.ui.sessionLaneKey("planner", LANE);
    const release = cold.ui.retainSessionObserver("planner", LANE.sessionId, LANE);
    // Emit queue_snapshot + cursor_reset BEFORE observe_tail ever runs!
    cold.emit({
      gateway: GATEWAY,
      session: "planner",
      agentId: LANE.agentId,
      runtimeSessionId: LANE.sessionId,
      sourceGeneration: "gen-phone-1",
      op: "queue_snapshot",
      seq: 1,
      revision: 1,
      turnActive: false,
      commands: [],
    });
    cold.emit({
      gateway: GATEWAY,
      session: "planner",
      agentId: LANE.agentId,
      runtimeSessionId: LANE.sessionId,
      sourceGeneration: "gen-phone-1",
      op: "cursor_reset",
    });
    await vi.waitFor(() => expect(transcriptCalls).toBeGreaterThanOrEqual(1));
    expect(cold.ui.sessionStream.getPageBoundaries(key)).toEqual([
      {
        firstRowId: page2[0]!.id,
        beforeCursor: { rowId: "opaque-b41", seq: 41 },
        hasBefore: true,
      },
    ]);

    // Prepend page1 and save phone cache; verify page_cuts survive restoreKeptSession in a new NexusUi.
    cold.ui.sessionStream.prependPage(key, page1, {
      pageCut: null,
      hasBefore: false,
      hasAfter: false,
      beforeCursor: null,
      headRootId: "file-planner",
      headRevision: 80,
    });
    (cold.ui as unknown as { savePhoneSession(k: string, s: unknown): void }).savePhoneSession(
      key,
      (cold.ui as unknown as { phoneSessionScope(a: Record<string, unknown>): unknown }).phoneSessionScope({
        expectedGatewayUrl: GATEWAY,
        agentId: LANE.agentId,
        sessionId: LANE.sessionId,
      }),
    );

    const reopened = makeUi(() => ({
      mode: "replace",
      events: page2,
      has_before: true,
      has_after: false,
      head: { root_id: "file-planner", revision: 80 },
      cursors: {
        before: { row_id: "opaque-b41", seq: 41 },
        after: { row_id: "opaque-a80", seq: 80 },
      },
    }));
    await reopened.ui.store.refresh();
    await reopened.ui.restoreKeptSession("planner", LANE);
    expect(reopened.ui.sessionStream.getPageBoundaries(key)).toEqual([
      {
        firstRowId: page2[0]!.id,
        beforeCursor: { rowId: "opaque-b41", seq: 41 },
        hasBefore: true,
      },
    ]);

    // Part B: Simulate synthetic beforeCursor after front-trimming single-page Gateway evidence
    // (fresh NexusUi with zero intermediate pageBoundaries); verify:
    // 1. beforeCursor moves to oldest kept row with beforeCursorSynthetic=true
    // 2. savePhoneSession persists before_synthetic=true (never a fake opaque cursor) and
    //    reopening from that phone cache forces clean direction="before" PACT replace
    // 3. loadEarlierSessionPage rebases cleanly without sending a synthetic cursor to Gateway
    const singlePage = Array.from({ length: 80 }, (_, i) => savedHookRow(1 + i, `item-${1 + i}`, `m-${i}`));
    const singlePageTail = singlePage.slice(40);
    const singleUi = makeUi(() => ({
      mode: "replace",
      events: singlePageTail,
      has_before: true,
      has_after: false,
      head: { root_id: "file-planner", revision: 80 },
      cursors: {
        before: { row_id: "opaque-b41", seq: 41 },
        after: { row_id: "opaque-a80", seq: 80 },
      },
    }));
    await singleUi.ui.store.refresh();
    singleUi.ui.sessionStream.bindRuntimeSession(key, LANE.sessionId);
    singleUi.ui.sessionStream.seed(key, singlePage, false, 0, {
      canonicalRowIds: singlePage.map((r) => r.id),
      canonicalContent: singlePage,
      hasBefore: true,
      hasAfter: false,
      beforeCursor: { rowId: "opaque-b1", seq: 1 },
      afterCursor: { rowId: "opaque-a80", seq: 80 },
      headRootId: "file-planner",
      headRevision: 80,
    });
    const liveOverflow = SESSION_STREAM_ROW_LIMIT - 80 + 20;
    for (let i = 0; i < liveOverflow; i += 1) {
      singleUi.ui.sessionStream.apply({
        session: key,
        op: "upsert",
        row: { id: `ov-${i}`, occurrenceId: `ov-${i}`, role: "agent", text: `ov-${i}`, when: 9000 + i },
      });
    }
    const trimmed = singleUi.ui.sessionStream.getSnapshot(key);
    expect(trimmed.hasBefore).toBe(true);
    expect(trimmed.beforeCursorSynthetic).toBe(true);
    expect(trimmed.beforeCursor?.rowId).toBe(singlePage[20]!.id);

    // Save synthetic state to phone cache -> reopened phone must force clean direction="before" replace.
    (singleUi.ui as unknown as { savePhoneSession(k: string, s: unknown): void }).savePhoneSession(
      key,
      (singleUi.ui as unknown as { phoneSessionScope(a: Record<string, unknown>): unknown }).phoneSessionScope({
        expectedGatewayUrl: GATEWAY,
        agentId: LANE.agentId,
        sessionId: LANE.sessionId,
      }),
    );
    const afterSyntheticReopen = makeUi(() => ({
      mode: "replace",
      events: singlePageTail,
      has_before: true,
      has_after: false,
      head: { root_id: "file-planner", revision: 80 },
      cursors: {
        before: { row_id: "opaque-b41", seq: 41 },
        after: { row_id: "opaque-a80", seq: 80 },
      },
    }));
    await afterSyntheticReopen.ui.store.refresh();
    await afterSyntheticReopen.ui.restoreKeptSession("planner", LANE);
    expect(afterSyntheticReopen.ui.sessionStream.getSnapshot(key).beforeCursorSynthetic).toBe(true);
    await afterSyntheticReopen.ui.bootstrapSession("planner", LANE.sessionId, true, LANE);
    const reopenTranscriptCall = afterSyntheticReopen.invoke.mock.calls.find(
      ([verb]) => verb === "session_transcript",
    );
    expect(reopenTranscriptCall?.[1]).toMatchObject({ direction: "before", syncLatest: true });
    expect((reopenTranscriptCall?.[1] as Record<string, unknown>)?.anchorRowId).toBeUndefined();

    // Load Earlier on synthetic state must rebase via syncLatest (direction="before", no fake anchorRowId),
    // preserve the Gateway's fresh hasBefore=true + opaque-b41 cursor (never overwrite with invalidated null/false),
    // and let a subsequent Load Earlier walk cleanly into older history.
    const singlePageEarlier = singlePage.slice(0, 40);
    const singleUiRebase = makeUi((args) => {
      if (args.anchorRowId === "opaque-b41") {
        return {
          mode: "replace",
          events: singlePageEarlier,
          has_before: false,
          has_after: true,
          head: { root_id: "file-planner", revision: 80 },
          cursors: {
            before: { row_id: "opaque-b1", seq: 1 },
            after: { row_id: "opaque-a40", seq: 40 },
          },
        };
      }
      return {
        mode: "replace",
        events: singlePageTail,
        has_before: true,
        has_after: false,
        head: { root_id: "file-planner", revision: 80 },
        cursors: {
          before: { row_id: "opaque-b41", seq: 41 },
          after: { row_id: "opaque-a80", seq: 80 },
        },
      };
    });
    await singleUiRebase.ui.store.refresh();
    singleUiRebase.ui.sessionStream.bindRuntimeSession(key, LANE.sessionId);
    singleUiRebase.ui.sessionStream.seed(key, singlePage, false, 0, {
      canonicalRowIds: singlePage.map((r) => r.id),
      canonicalContent: singlePage,
      hasBefore: true,
      hasAfter: false,
      beforeCursor: { rowId: "opaque-b1", seq: 1 },
      afterCursor: { rowId: "opaque-a80", seq: 80 },
      headRootId: "file-planner",
      headRevision: 80,
    });
    for (let i = 0; i < liveOverflow; i += 1) {
      singleUiRebase.ui.sessionStream.apply({
        session: key,
        op: "upsert",
        row: { id: `ov-${i}`, occurrenceId: `ov-${i}`, role: "agent", text: `ov-${i}`, when: 9000 + i },
      });
    }
    singleUiRebase.invoke.mockClear();
    await singleUiRebase.ui.loadEarlierSessionPage("planner", LANE);
    const rebaseCall = singleUiRebase.invoke.mock.calls.find(([verb]) => verb === "session_transcript");
    expect(rebaseCall?.[1]).toMatchObject({ direction: "before", syncLatest: true });
    expect((rebaseCall?.[1] as Record<string, unknown>)?.anchorRowId).toBeUndefined();
    const afterRebase = singleUiRebase.ui.sessionStream.getSnapshot(key);
    expect(afterRebase.beforeCursorSynthetic).toBe(false);
    expect(afterRebase.hasBefore).toBe(true);
    expect(afterRebase.beforeCursor).toEqual({ rowId: "opaque-b41", seq: 41 });

    // Subsequent Load Earlier uses the authentic rebased cursor and restores singlePage[0..19].
    singleUiRebase.invoke.mockClear();
    await singleUiRebase.ui.loadEarlierSessionPage("planner", LANE);
    const loadBeforeCall = singleUiRebase.invoke.mock.calls.find(([verb]) => verb === "session_transcript");
    expect(loadBeforeCall?.[1]).toMatchObject({
      direction: "before",
      anchorRowId: "opaque-b41",
      anchorSeq: 41,
    });
    const afterLoadEarlier = singleUiRebase.ui.sessionStream.getSnapshot(key);
    expect(afterLoadEarlier.rows.has(singlePage[0]!.id)).toBe(true);
    expect(afterLoadEarlier.hasBefore).toBe(false);

    release();
  });

  it("reanchors legacy phone caches (no page_cuts) once, then uses warm incremental sync", async () => {
    const page1 = Array.from({ length: 40 }, (_, i) => savedHookRow(1 + i, `item-${1 + i}`, `old-${i}`));
    const page2 = Array.from({ length: 40 }, (_, i) => savedHookRow(41 + i, `item-${41 + i}`, `new-${i}`));

    // Seed phone IndexedDB with a legacy pre-record: has_before=true with stale
    // beforeCursor pointing before evicted rows, and NO page_cuts / before_synthetic fields.
    const legacyKey = JSON.stringify([
      "session-v1",
      window.location.origin,
      VIEWER,
      LANE.agentId,
      LANE.sessionId,
    ]);
    phone.data.set(legacyKey, {
      viewer: VIEWER,
      events: page2,
      liveEvents: [],
      has_before: true,
      head: { root_id: "file-planner", revision: 80 },
      cursors: {
        before: { row_id: "stale-r0", seq: 1 },
        after: { row_id: "opaque-a80", seq: 80 },
      },
    });

    const firstOpen = makeUi((args) => {
      if (args.direction === "after") {
        return {
          mode: "append",
          events: [],
          has_before: true,
          has_after: false,
          head: { root_id: "file-planner", revision: 80 },
          cursors: { after: { row_id: "opaque-a80", seq: 80 } },
        };
      }
      return {
        mode: "replace",
        events: page2,
        has_before: true,
        has_after: false,
        head: { root_id: "file-planner", revision: 80 },
        cursors: {
          before: { row_id: "opaque-b41", seq: 41 },
          after: { row_id: "opaque-a80", seq: 80 },
        },
      };
    });
    await firstOpen.ui.store.refresh();
    const laneKey = firstOpen.ui.sessionLaneKey("planner", LANE);
    await firstOpen.ui.restoreKeptSession("planner", LANE);
    expect(firstOpen.ui.sessionStream.getSnapshot(laneKey).beforeCursorSynthetic).toBe(true);

    // Bootstrap forces a clean direction="before" replace and heals beforeCursor + phone cache.
    await firstOpen.ui.bootstrapSession("planner", LANE.sessionId, true, LANE);
    const firstCall = firstOpen.invoke.mock.calls.find(([verb]) => verb === "session_transcript");
    expect(firstCall?.[1]).toMatchObject({ direction: "before", syncLatest: true });
    expect((firstCall?.[1] as Record<string, unknown>)?.anchorRowId).toBeUndefined();
    const healed = firstOpen.ui.sessionStream.getSnapshot(laneKey);
    expect(healed.beforeCursorSynthetic).toBe(false);
    expect(healed.hasBefore).toBe(true);
    expect(healed.beforeCursor).toEqual({ rowId: "opaque-b41", seq: 41 });

    // Reopen from the healed phone cache (now containing page_cuts): must NOT reanchor again.
    const secondOpen = makeUi((args) => {
      if (args.direction === "after") {
        return {
          mode: "append",
          events: [savedHookRow(81, "item-81", "delta-81")],
          has_before: true,
          has_after: false,
          head: { root_id: "file-planner", revision: 81 },
          cursors: { after: { row_id: "opaque-a81", seq: 81 } },
        };
      }
      return {
        mode: "replace",
        events: [...page1, ...page2],
        has_before: false,
        has_after: false,
        head: { root_id: "file-planner", revision: 80 },
        cursors: { before: null, after: { row_id: "opaque-a80", seq: 80 } },
      };
    });
    await secondOpen.ui.store.refresh();
    await secondOpen.ui.restoreKeptSession("planner", LANE);
    expect(secondOpen.ui.sessionStream.getSnapshot(laneKey).beforeCursorSynthetic).toBe(false);
    await secondOpen.ui.bootstrapSession("planner", LANE.sessionId, true, LANE);
    const secondCall = secondOpen.invoke.mock.calls.find(([verb]) => verb === "session_transcript");
    expect(secondCall?.[1]).toMatchObject({
      direction: "after",
      anchorRowId: "opaque-a80",
      anchorSeq: 80,
    });
  });

  it("emits structured chat-stream logs for generation admission, detached live retirement, synthetic cursor minting, clean reanchor, and rebase", async () => {
    const logged: Array<Record<string, unknown>> = [];
    const prevBridge = (globalThis as Record<string, unknown>).lensElectron;
    // Drain any logs queued by earlier tests before installing our spy.
    (globalThis as Record<string, unknown>).lensElectron = {
      invoke: vi.fn(async () => ({ appended: 0 })),
    };
    for (let i = 0; i < 6; i += 1) flushChatStreamLogsNow();
    (globalThis as Record<string, unknown>).lensElectron = {
      invoke: vi.fn(async (cmd: string, args: { entries?: Array<Record<string, unknown>> }) => {
        if (cmd === "logs.append_nexus_events" && Array.isArray(args?.entries)) {
          logged.push(...args.entries);
        }
        return { appended: args?.entries?.length ?? 0 };
      }),
    };
    try {
      // 1. Store-level detached live retirement + synthetic cursor minting.
      const store = new NexusSessionStreamStore();
      const saved = Array.from({ length: 80 }, (_, i) =>
        savedHookRow(1 + i, `item-${1 + i}`, `saved-${i}`, 1000 + i),
      );
      store.seed("planner", saved, false, 0, {
        canonicalRowIds: saved.map((r) => r.id),
        canonicalContent: saved,
        hasBefore: true,
        hasAfter: false,
        beforeCursor: { rowId: "opaque-b1", seq: 1 },
        afterCursor: { rowId: "opaque-a80", seq: 80 },
        headRootId: "file-planner",
        headRevision: 80,
      });
      store.apply({
        session: "planner",
        op: "upsert",
        row: {
          id: "live-detached-1",
          occurrenceId: "live-detached-1",
          messageId: "item-1",
          role: "agent",
          text: "detached-1",
          when: 1001,
          settled: true,
        },
      });
      for (let i = 0; i < SESSION_STREAM_ROW_LIMIT - 80 + 10; i += 1) {
        store.apply({
          session: "planner",
          op: "upsert",
          row: { id: `fill-${i}`, occurrenceId: `fill-${i}`, role: "agent", text: `f-${i}`, when: 5000 + i },
        });
      }

      // 2. Runtime-level generation admission, legacy phone cache reanchor, and rebase.
      const legacyKey = JSON.stringify([
        "session-v1",
        window.location.origin,
        VIEWER,
        LANE.agentId,
        LANE.sessionId,
      ]);
      phone.data.set(legacyKey, {
        viewer: VIEWER,
        events: saved.slice(40),
        liveEvents: [],
        has_before: true,
        head: { root_id: "file-planner", revision: 80 },
        cursors: {
          before: { row_id: "stale-r0", seq: 1 },
          after: { row_id: "opaque-a80", seq: 80 },
        },
      });
      const { ui } = makeUi(() => ({
        mode: "replace",
        events: saved.slice(40),
        has_before: true,
        has_after: false,
        head: { root_id: "file-planner", revision: 80 },
        cursors: {
          before: { row_id: "opaque-b41", seq: 41 },
          after: { row_id: "opaque-a80", seq: 80 },
        },
      }));
      await ui.store.refresh();
      const key = ui.sessionLaneKey("planner", LANE);
      await ui.restoreKeptSession("planner", LANE);
      await ui.bootstrapSession("planner", LANE.sessionId, true, LANE);

      // Force synthetic state on the mounted lane and trigger Load Earlier -> rebase.
      for (let i = 0; i < SESSION_STREAM_ROW_LIMIT - 40 + 10; i += 1) {
        ui.sessionStream.apply({
          session: key,
          op: "upsert",
          row: { id: `rb-${i}`, occurrenceId: `rb-${i}`, role: "agent", text: `rb-${i}`, when: 9000 + i },
        });
      }
      await ui.loadEarlierSessionPage("planner", LANE);

      for (let i = 0; i < 6; i += 1) flushChatStreamLogsNow();
      const events = new Set(logged.map((entry) => entry.event));
      expect(events.has("chat.source_generation.admitted")).toBe(true);
      expect(events.has("chat.stream.detached_live_retired")).toBe(true);
      expect(events.has("chat.cursor.synthetic_minted")).toBe(true);
      expect(events.has("chat.phone_cache.legacy_reanchor_marked")).toBe(true);
      expect(events.has("chat.history.clean_reanchor_forced")).toBe(true);
      expect(events.has("chat.cursor.rebase")).toBe(true);
    } finally {
      if (prevBridge === undefined) {
        delete (globalThis as Record<string, unknown>).lensElectron;
      } else {
        (globalThis as Record<string, unknown>).lensElectron = prevBridge;
      }
    }
  });
});
