import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NexusUi, type NexusSessionLaneAuthority } from "./runtime";
import type { PluginContext } from "./plugin-api";
import type { NexusStreamRow } from "./sessionStreamStore";

function makeCtx(invokeImpl: (verb: string, args?: Record<string, unknown>) => unknown) {
  const invoke = vi.fn(async (verb: string, args?: Record<string, unknown>) =>
    invokeImpl(verb, args),
  );
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  const on = vi.fn((topic: string, handler: (payload: unknown) => void) => {
    let set = listeners.get(topic);
    if (!set) {
      set = new Set();
      listeners.set(topic, set);
    }
    set.add(handler);
    return () => {
      set?.delete(handler);
    };
  });
  const emit = (topic: string, payload: unknown) => {
    for (const handler of listeners.get(topic) ?? []) handler(payload);
  };
  const ctx = {
    manifest: { id: "lens.nexus", version: "0.1.0" },
    backend: { invoke },
    events: { on },
    nav: { openSurface: vi.fn() },
    fail: vi.fn(),
  } as unknown as PluginContext;
  return { ctx, invoke, emit };
}

function lane(n: number): NexusSessionLaneAuthority {
  return {
    agentId: `a_${n}`,
    sessionId: `s_${n}`,
    gatewayUrl: "http://127.0.0.1:4100",
  };
}

function savedRow(n: number, rev: number): NexusStreamRow {
  const id = `nexus-evidence:v1:lane${n}-rev${rev}`;
  const text = `Saved evidence · text · source\n{"text":"${"x".repeat(400)}-${rev}"}`;
  return {
    id,
    occurrenceId: id,
    role: "evidence",
    when: rev,
    text,
    evidence: {
      binding: {
        gateway: "http://127.0.0.1:4100",
        agentId: `a_${n}`,
        sessionId: `s_${n}`,
      },
      recordingId: "rec-1",
      nativeVersion: { fileIdentity: `file-${n}`, branchId: "main", revision: rev },
      kind: "text",
      label: "source",
      entry: {
        branch_id: "main",
        revision: rev,
        ordinal: 0,
        record: {
          record_id: `rec-${rev}`,
          schema: "nexus.recording.evidence.v1",
          kind: "nexus.recording.evidence.v1",
          payload: { text: "y".repeat(400) },
        },
      },
    } as NexusStreamRow["evidence"],
  };
}

describe("NexusUi bounded warm cache (5-chat LRU, ~100-row trim, instant switch, T-645)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("window", {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("trims a closed chat to its newest authentic Gateway page (~100 rows) and preserves opaque beforeCursor", async () => {
    const { ctx } = makeCtx((verb) => {
      if (verb === "status") {
        return {
          configured: true,
          connected: true,
          writeAuthenticated: true,
          gatewayUrl: "http://127.0.0.1:4100",
          recordingMode: "gateway",
          localOperatorName: "earl",
          localOperatorProject: "egregore",
        };
      }
      if (verb === "members") {
        return {
          members: [{ name: "bob", kind: "agent", agentId: "a_1", sessionId: "s_1", presence: "idle" }],
        };
      }
      if (verb === "threads") return { threads: [] };
      if (verb === "runtimes") return { runtimes: [] };
      if (verb === "observe_stop") return { ok: true };
      return {};
    });

    const ui = new NexusUi(ctx);
    try {
      await ui.store.refresh();
      const auth = lane(1);
      const laneKey = ui.sessionLaneKey("bob", auth);
      if (!laneKey) throw new Error("Expected the test session to be bound.");
      const release = ui.retainSessionObserver("bob", auth.sessionId, auth);

      // Load 3 contiguous Gateway pages: newest page (161..240), plus 2 older prepended pages (81..160, 1..80).
      const page3 = Array.from({ length: 80 }, (_, i) => savedRow(1, 161 + i));
      const page2 = Array.from({ length: 80 }, (_, i) => savedRow(1, 81 + i));
      const page1 = Array.from({ length: 80 }, (_, i) => savedRow(1, 1 + i));

      ui.sessionStream.seed(laneKey, page3, false, undefined, {
        pageCut: {
          firstRowId: page3[0]!.id,
          beforeCursor: { rowId: "opaque-before-161" },
          hasBefore: true,
        },
        hasBefore: true,
        beforeCursor: { rowId: "opaque-before-161" },
        afterCursor: { rowId: "opaque-after-240" },
        headRootId: "file-1",
        headRevision: 240,
      });
      ui.sessionStream.prependPage(laneKey, page2, {
        pageCut: {
          firstRowId: page2[0]!.id,
          beforeCursor: { rowId: "opaque-before-81" },
          hasBefore: true,
        },
        hasBefore: true,
        beforeCursor: { rowId: "opaque-before-81" },
        headRootId: "file-1",
        headRevision: 240,
      });
      ui.sessionStream.prependPage(laneKey, page1, {
        pageCut: null,
        hasBefore: false,
        beforeCursor: null,
        headRootId: "file-1",
        headRevision: 240,
      });
      expect(ui.sessionStream.getSnapshot(laneKey).rows.size).toBe(240);

      // Close chat: immediately trims to the newest real page (80 rows) with its authentic opaque beforeCursor.
      release();
      await Promise.resolve();

      const snap = ui.sessionStream.getSnapshot(laneKey);
      expect(snap.rows.size).toBe(80);
      expect(snap.hasBefore).toBe(true);
      expect(snap.beforeCursor).toEqual({ rowId: "opaque-before-161" });
      expect(snap.afterCursor).toEqual({ rowId: "opaque-after-240" });
      expect(snap.pactRevision).toBe(240);
      expect(snap.rows.has(page3[0]!.id)).toBe(true);
      expect(snap.rows.has(page1[0]!.id)).toBe(false);

      // Even after the 60s backend WS TTL stops observe_stop, the trimmed warm page stays instant in the 5-chat LRU.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(ui.sessionStream.getSnapshot(laneKey).rows.size).toBe(80);

      // Warm switch back reads the 80 rows synchronously in < 300ms (instant).
      const t0 = performance.now();
      const rel2 = ui.retainSessionObserver("bob", auth.sessionId, auth);
      const warmRows = ui.sessionStream.getSnapshot(laneKey).rows;
      const elapsedMs = performance.now() - t0;
      expect(warmRows.size).toBe(80);
      expect(elapsedMs).toBeLessThan(300);
      rel2();
    } finally {
      ui.dispose();
    }
  });

  it("bounds closed warm chats to N=5 LRU, evicts the 6th completely, and rehydrates cleanly on reopen", async () => {
    const members = [1, 2, 3, 4, 5, 6, 7].map((n) => ({
      name: `agent${n}`,
      kind: "agent",
      agentId: `a_${n}`,
      sessionId: `s_${n}`,
      presence: "idle",
    }));
    let cachedReadsForAgent1 = 0;
    const { ctx } = makeCtx((verb, args) => {
      if (verb === "status") {
        return {
          configured: true,
          connected: true,
          writeAuthenticated: true,
          gatewayUrl: "http://127.0.0.1:4100",
          recordingMode: "gateway",
          localOperatorName: "earl",
          localOperatorProject: "egregore",
        };
      }
      if (verb === "members") return { members };
      if (verb === "threads") return { threads: [] };
      if (verb === "runtimes") return { runtimes: [] };
      if (verb === "observe_stop") return { ok: true };
      if (verb === "session_transcript_cached") {
        if (args?.agentId === "a_1") cachedReadsForAgent1 += 1;
        return {
          events: [savedRow(1, 1)],
          has_before: false,
          has_after: false,
          cursors: { before: null, after: { row_id: "after-1" } },
          head: { root_id: "file-1", revision: 1 },
          tailRevision: "rev-1",
          viewer: {
            gatewayUrl: "http://127.0.0.1:4100",
            localOperatorName: "earl",
            localOperatorProject: "egregore",
          },
        };
      }
      return {};
    });

    const ui = new NexusUi(ctx);
    try {
      await ui.store.refresh();

      // Keep agent7 mounted the entire time.
      const auth7 = lane(7);
      const key7 = ui.sessionLaneKey("agent7", auth7);
      const release7 = ui.retainSessionObserver("agent7", auth7.sessionId, auth7);
      ui.sessionStream.seed(key7, [savedRow(7, 1)], false);

      // Open and close agents 1..6 sequentially.
      const keys: string[] = [];
      for (const n of [1, 2, 3, 4, 5, 6]) {
        const auth = lane(n);
        const key = ui.sessionLaneKey(`agent${n}`, auth);
        keys.push(key);
        const rel = ui.retainSessionObserver(`agent${n}`, auth.sessionId, auth);
        if (n === 1) {
          await ui.restoreKeptSession("agent1", auth);
        } else {
          ui.sessionStream.seed(key, [savedRow(n, 1)], false);
        }
        rel();
        await Promise.resolve();
      }

      // Agent 1 (6th oldest closed) must be completely evicted; agents 2..6 (5 most recent) stay warm; active agent 7 stays intact.
      expect(cachedReadsForAgent1).toBe(1);
      expect(ui.sessionStream.getSnapshot(keys[0]!).rows.size).toBe(0);
      for (const idx of [1, 2, 3, 4, 5]) {
        expect(ui.sessionStream.getSnapshot(keys[idx]!).rows.size).toBe(1);
      }
      expect(ui.sessionStream.getSnapshot(key7).rows.size).toBe(1);

      // Reopening evicted agent1 reloads cleanly from session_transcript_cached (keptSessionLoads was cleared).
      const rel1Again = ui.retainSessionObserver("agent1", lane(1).sessionId, lane(1));
      await ui.restoreKeptSession("agent1", lane(1));
      expect(cachedReadsForAgent1).toBe(2);
      expect(ui.sessionStream.getSnapshot(keys[0]!).rows.size).toBe(1);

      rel1Again();
      release7();
    } finally {
      ui.dispose();
    }
  });

  it("Bob P1 (append path): never records inherited viewport null edge on appended rows; skips oversized warm cache instead of hiding saved history", async () => {
    const page1 = Array.from({ length: 80 }, (_, i) => savedRow(1, 1 + i));
    const page2 = Array.from({ length: 80 }, (_, i) => savedRow(1, 81 + i));
    let syncStep = 0;

    const { ctx } = makeCtx((verb, args) => {
      if (verb === "status") {
        return {
          configured: true,
          connected: true,
          writeAuthenticated: true,
          gatewayUrl: "http://127.0.0.1:4100",
          recordingMode: "gateway",
          localOperatorName: "earl",
          localOperatorProject: "egregore",
        };
      }
      if (verb === "members") {
        return {
          members: [{ name: "bob", kind: "agent", agentId: "a_1", sessionId: "s_1", presence: "idle" }],
        };
      }
      if (verb === "threads") return { threads: [] };
      if (verb === "runtimes") return { runtimes: [] };
      if (verb === "observe_tail") return { events: [], turnActive: false, live: true };
      if (verb === "observe_stop") return { ok: true };
      if (verb === "session_transcript") {
        syncStep += 1;
        if (syncStep === 1) {
          // Initial open: revisions 1..80 (start of history, has_before=false).
          return {
            events: page1,
            has_before: false,
            has_after: false,
            cursors: { before: null, after: { row_id: "after-80" } },
            head: { root_id: "file-1", revision: 80 },
            mode: "replace",
          };
        }
        if (syncStep === 2) {
          // Normal sync appends 81..160 via mode="append" (no authentic cut at 81).
          expect(args?.direction).toBe("after");
          return {
            events: page2,
            has_before: false,
            has_after: false,
            cursors: { before: null, after: { row_id: "after-160" } },
            head: { root_id: "file-1", revision: 160 },
            mode: "append",
          };
        }
        // Reopen after eviction returns newest page with authentic before cursor.
        return {
          events: page2,
          has_before: true,
          has_after: false,
          cursors: { before: { row_id: "opaque-before-81" }, after: { row_id: "after-160" } },
          head: { root_id: "file-1", revision: 160 },
          mode: "replace",
        };
      }
      return {};
    });

    const ui = new NexusUi(ctx);
    try {
      await ui.store.refresh();
      const auth = lane(1);
      const laneKey = ui.sessionLaneKey("bob", auth);

      const rel = ui.retainSessionObserver("bob", auth.sessionId, auth);
      await ui.refreshSessionDelta("bob", auth);
      expect(ui.sessionStream.getSnapshot(laneKey).rows.size).toBe(80);

      await ui.refreshSessionDelta("bob", auth);
      expect(ui.sessionStream.getSnapshot(laneKey).rows.size).toBe(160);

      // Closing must NOT trim to 81..160 with hasBefore=false (hiding 1..80).
      // Because 160 > 100 and no authentic cut fits <= 100, it skips warming and evicts cleanly.
      rel();
      await Promise.resolve();
      expect(ui.sessionStream.getSnapshot(laneKey).rows.size).toBe(0);

      // Reopen fetches fresh newest page with authentic hasBefore=true & beforeCursor.
      const rel2 = ui.retainSessionObserver("bob", auth.sessionId, auth);
      await ui.refreshSessionDelta("bob", auth);
      const reopened = ui.sessionStream.getSnapshot(laneKey);
      expect(reopened.rows.size).toBe(80);
      expect(reopened.hasBefore).toBe(true);
      expect(reopened.beforeCursor).toEqual({ rowId: "opaque-before-81", seq: null });
      rel2();
    } finally {
      ui.dispose();
    }
  });

  it("Bob P1 (overlap path): preserves raw Gateway pageCut when viewport inherits before=null, so close -> reopen -> Load Earlier restores prefix", async () => {
    const page1 = Array.from({ length: 80 }, (_, i) => savedRow(1, 1 + i));
    const overlapPage = Array.from({ length: 80 }, (_, i) => savedRow(1, 61 + i));
    const earlierPrefix = Array.from({ length: 60 }, (_, i) => savedRow(1, 1 + i));
    let syncStep = 0;
    const loadEarlierCalls: Array<Record<string, unknown>> = [];

    const { ctx } = makeCtx((verb, args) => {
      if (verb === "status") {
        return {
          configured: true,
          connected: true,
          writeAuthenticated: true,
          gatewayUrl: "http://127.0.0.1:4100",
          recordingMode: "gateway",
          localOperatorName: "earl",
          localOperatorProject: "egregore",
        };
      }
      if (verb === "members") {
        return {
          members: [{ name: "bob", kind: "agent", agentId: "a_1", sessionId: "s_1", presence: "idle" }],
        };
      }
      if (verb === "threads") return { threads: [] };
      if (verb === "runtimes") return { runtimes: [] };
      if (verb === "observe_tail") return { events: [], turnActive: false, live: true };
      if (verb === "observe_stop") return { ok: true };
      if (verb === "session_transcript") {
        if (args?.direction === "before" && args?.anchorRowId) {
          loadEarlierCalls.push(args);
          return {
            events: earlierPrefix,
            has_before: false,
            has_after: true,
            cursors: { before: { row_id: "opaque-before-1" }, after: { row_id: "after-60" } },
            head: { root_id: "file-1", revision: 140 },
          };
        }
        syncStep += 1;
        if (syncStep === 1) {
          return {
            events: page1,
            has_before: false,
            has_after: false,
            cursors: { before: null, after: { row_id: "after-80" } },
            head: { root_id: "file-1", revision: 80 },
            mode: "replace",
          };
        }
        // Overlapping non-append newest page 61..140: viewport inherits before=null/hasBefore=false,
        // while raw Gateway cut for row 61 is opaque-before-61 / hasBefore=true.
        return {
          events: overlapPage,
          has_before: true,
          has_after: false,
          cursors: { before: { row_id: "opaque-before-61" }, after: { row_id: "after-140" } },
          head: { root_id: "file-1", revision: 140 },
          mode: "replace",
        };
      }
      return {};
    });

    const ui = new NexusUi(ctx);
    try {
      await ui.store.refresh();
      const auth = lane(1);
      const laneKey = ui.sessionLaneKey("bob", auth);
      if (!laneKey) throw new Error("Expected the test session to be bound.");

      const rel = ui.retainSessionObserver("bob", auth.sessionId, auth);
      await ui.refreshSessionDelta("bob", auth);
      await ui.refreshSessionDelta("bob", auth);
      expect(ui.sessionStream.getSnapshot(laneKey).rows.size).toBe(140);
      // While mounted, viewport edge is the whole loaded range (1..140, hasBefore=false).
      expect(ui.sessionStream.getSnapshot(laneKey).hasBefore).toBe(false);

      // On close, warm trim uses row 61's raw Gateway pageCut (NOT inherited null!).
      rel();
      await Promise.resolve();
      const trimmed = ui.sessionStream.getSnapshot(laneKey);
      expect(trimmed.rows.size).toBe(80);
      expect(trimmed.hasBefore).toBe(true);
      expect(trimmed.beforeCursor).toEqual({ rowId: "opaque-before-61", seq: null });

      // Reopen + Load Earlier actually queries Gateway at opaque-before-61 and restores 1..60.
      const rel2 = ui.retainSessionObserver("bob", auth.sessionId, auth);
      await ui.loadEarlierSessionPage("bob", auth);
      expect(loadEarlierCalls).toHaveLength(1);
      expect(loadEarlierCalls[0]?.anchorRowId).toBe("opaque-before-61");
      const restored = ui.sessionStream.getSnapshot(laneKey);
      expect(restored.rows.size).toBe(140);
      expect(restored.rows.has(page1[0]!.id)).toBe(true);
      rel2();
    } finally {
      ui.dispose();
    }
  });

  it("Bob P2: retries deferred eviction once an in-flight history read settles, and skips eviction if reopened before settlement", async () => {
    const members = [1, 2, 3, 4, 5, 6].map((n) => ({
      name: `agent${n}`,
      kind: "agent",
      agentId: `a_${n}`,
      sessionId: `s_${n}`,
      presence: "idle",
    }));
    let resolveSlowRead!: (value: unknown) => void;
    const { ctx } = makeCtx((verb, args) => {
      if (verb === "status") {
        return {
          configured: true,
          connected: true,
          writeAuthenticated: true,
          gatewayUrl: "http://127.0.0.1:4100",
          recordingMode: "gateway",
          localOperatorName: "earl",
          localOperatorProject: "egregore",
        };
      }
      if (verb === "members") return { members };
      if (verb === "threads") return { threads: [] };
      if (verb === "runtimes") return { runtimes: [] };
      if (verb === "observe_tail") return { events: [], turnActive: false, live: true };
      if (verb === "observe_stop") return { ok: true };
      if (verb === "session_transcript" && args?.agentId === "a_1") {
        return new Promise((resolve) => {
          resolveSlowRead = resolve;
        });
      }
      return {};
    });

    const ui = new NexusUi(ctx);
    try {
      await ui.store.refresh();
      const auth1 = lane(1);
      const key1 = ui.sessionLaneKey("agent1", auth1);

      // Open agent1 with a slow in-flight history read, then close it.
      const rel1 = ui.retainSessionObserver("agent1", auth1.sessionId, auth1);
      ui.sessionStream.seed(key1, [savedRow(1, 1)], false, undefined, {
        hasBefore: true,
        beforeCursor: { rowId: "b1" },
        afterCursor: { rowId: "a1" },
        headRootId: "file-1",
        headRevision: 1,
      });
      const slowRead = ui.loadEarlierSessionPage("agent1", auth1);
      rel1();
      await Promise.resolve();

      // Open and close agents 2..6 to push agent1 out of the 5-chat LRU while slowRead is still in flight.
      for (const n of [2, 3, 4, 5, 6]) {
        const auth = lane(n);
        const key = ui.sessionLaneKey(`agent${n}`, auth);
        const rel = ui.retainSessionObserver(`agent${n}`, auth.sessionId, auth);
        ui.sessionStream.seed(key, [savedRow(n, 1)], false);
        rel();
        await Promise.resolve();
      }

      // While slowRead is in flight, eviction is deferred.
      expect(ui.sessionStream.getSnapshot(key1).rows.size).toBe(1);

      // Once slowRead settles, the deferred eviction runs automatically.
      resolveSlowRead({
        events: [savedRow(1, 0)],
        has_before: false,
        has_after: true,
        cursors: { before: { row_id: "b0" }, after: { row_id: "a0" } },
        head: { root_id: "file-1", revision: 1 },
      });
      await slowRead;
      expect(ui.sessionStream.getSnapshot(key1).rows.size).toBe(0);

      // Second scenario: if reopened before an in-flight read settles, settlement must NOT evict the reopened lane.
      const rel1Reopen = ui.retainSessionObserver("agent1", auth1.sessionId, auth1);
      ui.sessionStream.seed(key1, [savedRow(1, 2)], false, undefined, {
        hasBefore: true,
        beforeCursor: { rowId: "b2" },
        afterCursor: { rowId: "a2" },
        headRootId: "file-1",
        headRevision: 2,
      });
      const slowRead2 = ui.loadEarlierSessionPage("agent1", auth1);
      rel1Reopen();
      await Promise.resolve();
      // Push agent1 out of LRU again (defers eviction), then immediately reopen agent1 BEFORE settlement.
      for (const n of [2, 3, 4, 5, 6]) {
        const auth = lane(n);
        const rel = ui.retainSessionObserver(`agent${n}`, auth.sessionId, auth);
        rel();
        await Promise.resolve();
      }
      const rel1Active = ui.retainSessionObserver("agent1", auth1.sessionId, auth1);
      resolveSlowRead({
        events: [savedRow(1, 1)],
        has_before: false,
        has_after: true,
        cursors: { before: { row_id: "b1-older" }, after: { row_id: "a1" } },
        head: { root_id: "file-1", revision: 2 },
      });
      await slowRead2;
      expect(ui.sessionStream.getSnapshot(key1).rows.size).toBe(2);
      rel1Active();
    } finally {
      ui.dispose();
    }
  });

  it("Bob Round 2 P2: parked live WS pushes enforce the 100-row cap, preserve live control ownership, and never resurrect evicted transcript rows", async () => {
    const page1 = Array.from({ length: 80 }, (_, i) => savedRow(1, 1 + i));
    const { ctx, emit } = makeCtx((verb) => {
      if (verb === "status") {
        return {
          configured: true,
          connected: true,
          writeAuthenticated: true,
          gatewayUrl: "http://127.0.0.1:4100",
          recordingMode: "gateway",
          localOperatorName: "earl",
          localOperatorProject: "egregore",
        };
      }
      if (verb === "members") {
        return {
          members: [
            { name: "agent1", kind: "agent", agentId: "a_1", sessionId: "s_1", presence: "idle" },
            { name: "agent2", kind: "agent", agentId: "a_2", sessionId: "s_2", presence: "idle" },
          ],
        };
      }
      if (verb === "threads") return { threads: [] };
      if (verb === "runtimes") return { runtimes: [] };
      if (verb === "observe_tail") return { events: [], turnActive: false, live: true };
      if (verb === "observe_stop") return { ok: true };
      if (verb === "session_transcript") {
        return {
          events: page1,
          has_before: false,
          has_after: false,
          cursors: { before: null, after: { row_id: "after-80" } },
          head: { root_id: "file-1", revision: 80 },
          mode: "replace",
        };
      }
      return {};
    });

    const ui = new NexusUi(ctx);
    try {
      await ui.store.refresh();
      const auth1 = lane(1);
      const key1 = ui.sessionLaneKey("agent1", auth1);

      // Open agent1 with 80 saved rows (<= 100, no authentic pageCut), then close into parked warm cache.
      const rel1 = ui.retainSessionObserver("agent1", auth1.sessionId, auth1);
      await ui.refreshSessionDelta("agent1", auth1);
      expect(ui.sessionStream.getSnapshot(key1).rows.size).toBe(80);
      rel1();
      await Promise.resolve();
      expect(ui.sessionStream.getSnapshot(key1).rows.size).toBe(80);

      // Parked 60s observer keeps pushing live WS messages + control events past 100 rows.
      emit("session-stream", {
        session: "agent1",
        gateway: auth1.gatewayUrl,
        agentId: auth1.agentId,
        runtimeSessionId: auth1.sessionId,
        op: "turn_active",
        turnActive: true,
      });
      emit("session-stream", {
        session: "agent1",
        gateway: auth1.gatewayUrl,
        agentId: auth1.agentId,
        runtimeSessionId: auth1.sessionId,
        op: "queue_snapshot",
        queueRevision: 1,
        queueSequence: 1,
        commands: [
          {
            commandId: "cmd-1",
            state: "queued",
            text: "follow-up",
            sequence: 1,
            revision: 1,
            clientMessageId: "c-1",
            sessionId: auth1.sessionId,
          },
        ],
      });
      for (let i = 1; i <= 30; i += 1) {
        emit("session-stream", {
          session: "agent1",
          gateway: auth1.gatewayUrl,
          agentId: auth1.agentId,
          runtimeSessionId: auth1.sessionId,
          op: "upsert",
          row: { id: `live-${i}`, occurrenceId: `live-${i}`, role: "assistant", when: 80 + i, text: `msg ${i}` },
        });
      }
      vi.advanceTimersByTime(20);

      // Oversized parked lane (110 rows, no authentic <=100 cut) evicts transcript rows
      // while preserving live control ownership (turnActive + queueCommands).
      const afterOverflow = ui.sessionStream.getSnapshot(key1);
      expect(afterOverflow.rows.size).toBe(0);
      expect(afterOverflow.turnActive).toBe(true);
      expect(afterOverflow.queueCommands.size).toBe(1);

      // Subsequent live WS pushes while still parked MUST NOT resurrect evicted transcript rows,
      // while control updates still apply cleanly.
      emit("session-stream", {
        session: "agent1",
        gateway: auth1.gatewayUrl,
        agentId: auth1.agentId,
        runtimeSessionId: auth1.sessionId,
        op: "upsert",
        row: { id: "live-late", occurrenceId: "live-late", role: "assistant", when: 200, text: "late" },
      });
      emit("session-stream", {
        session: "agent1",
        gateway: auth1.gatewayUrl,
        agentId: auth1.agentId,
        runtimeSessionId: auth1.sessionId,
        op: "turn_active",
        turnActive: false,
      });
      vi.advanceTimersByTime(20);
      const afterLate = ui.sessionStream.getSnapshot(key1);
      expect(afterLate.rows.size).toBe(0);
      expect(afterLate.turnActive).toBe(false);
      expect(afterLate.queueCommands.size).toBe(1);

      // Live-only parked lane (agent2, !hasSavedEvidence) stays strictly trimmed to <=100 across pushes and TTL expiry.
      const auth2 = lane(2);
      const key2 = ui.sessionLaneKey("agent2", auth2);
      const rel2 = ui.retainSessionObserver("agent2", auth2.sessionId, auth2);
      for (let i = 1; i <= 80; i += 1) {
        emit("session-stream", {
          session: "agent2",
          gateway: auth2.gatewayUrl,
          agentId: auth2.agentId,
          runtimeSessionId: auth2.sessionId,
          op: "upsert",
          row: { id: `a2-${i}`, occurrenceId: `a2-${i}`, role: "assistant", when: i, text: `m ${i}` },
        });
      }
      vi.advanceTimersByTime(20);
      expect(ui.sessionStream.getSnapshot(key2).rows.size).toBe(80);
      rel2();
      await Promise.resolve();

      for (let i = 81; i <= 130; i += 1) {
        emit("session-stream", {
          session: "agent2",
          gateway: auth2.gatewayUrl,
          agentId: auth2.agentId,
          runtimeSessionId: auth2.sessionId,
          op: "upsert",
          row: { id: `a2-${i}`, occurrenceId: `a2-${i}`, role: "assistant", when: i, text: `m ${i}` },
        });
      }
      vi.advanceTimersByTime(20);
      expect(ui.sessionStream.getSnapshot(key2).rows.size).toBe(100);
      expect(ui.sessionStream.getSnapshot(key2).rows.has("a2-130")).toBe(true);
      expect(ui.sessionStream.getSnapshot(key2).rows.has("a2-30")).toBe(false);

      // Advance past 60s warm observer TTL: final retention check keeps agent2 <= 100 and agent1 at 0.
      vi.advanceTimersByTime(60_000);
      expect(ui.sessionStream.getSnapshot(key2).rows.size).toBe(100);
      expect(ui.sessionStream.getSnapshot(key1).rows.size).toBe(0);

      // Reopening agent1 clears evicted guard so live rows flow again.
      const rel1Reopen = ui.retainSessionObserver("agent1", auth1.sessionId, auth1);
      emit("session-stream", {
        session: "agent1",
        gateway: auth1.gatewayUrl,
        agentId: auth1.agentId,
        runtimeSessionId: auth1.sessionId,
        op: "upsert",
        row: { id: "live-reopened", occurrenceId: "live-reopened", role: "assistant", when: 300, text: "back" },
      });
      vi.advanceTimersByTime(20);
      expect(ui.sessionStream.getSnapshot(key1).rows.has("live-reopened")).toBe(true);
      rel1Reopen();
    } finally {
      ui.dispose();
    }
  });

  it("Bob Round 2 P2: late session_transcript_cached seed enforces closed warm limit and never resurrects an evicted lane", async () => {
    const members = [1, 2, 3, 4, 5, 6, 7].map((n) => ({
      name: `agent${n}`,
      kind: "agent",
      agentId: `a_${n}`,
      sessionId: `s_${n}`,
      presence: "idle",
    }));
    const cacheResolvers = new Map<string, (value: unknown) => void>();
    const { ctx } = makeCtx((verb, args) => {
      if (verb === "status") {
        return {
          configured: true,
          connected: true,
          writeAuthenticated: true,
          gatewayUrl: "http://127.0.0.1:4100",
          recordingMode: "gateway",
          localOperatorName: "earl",
          localOperatorProject: "egregore",
        };
      }
      if (verb === "members") return { members };
      if (verb === "threads") return { threads: [] };
      if (verb === "runtimes") return { runtimes: [] };
      if (verb === "observe_tail") return { events: [], turnActive: false, live: true };
      if (verb === "observe_stop") return { ok: true };
      if (verb === "session_transcript_cached") {
        return new Promise((resolve) => {
          cacheResolvers.set(String(args?.agentId ?? ""), resolve);
        });
      }
      return {};
    });

    const ui = new NexusUi(ctx);
    try {
      await ui.store.refresh();

      // Subcase A: lane 1 closes into warmTranscriptLanes while session_transcript_cached is in flight,
      // then the late cache seed delivers 140 rows with no authentic <=100 cut -> evicted instead of kept >100.
      const auth1 = lane(1);
      const key1 = ui.sessionLaneKey("agent1", auth1);
      const rel1 = ui.retainSessionObserver("agent1", auth1.sessionId, auth1);
      const kept1 = ui.restoreKeptSession("agent1", auth1);
      rel1();
      await Promise.resolve();

      cacheResolvers.get("a_1")?.({
        events: Array.from({ length: 140 }, (_, i) => savedRow(1, 1 + i)),
        has_before: false,
        has_after: false,
        cursors: { before: null, after: { row_id: "after-140" } },
        head: { root_id: "file-1", revision: 140 },
        viewer: {
          gatewayUrl: "http://127.0.0.1:4100",
          localOperatorName: "earl",
          localOperatorProject: "egregore",
        },
      });
      await kept1;
      expect(ui.sessionStream.getSnapshot(key1).rows.size).toBe(0);

      // Subcase B: lane 2 is evicted by 5 newer closed lanes while session_transcript_cached is still in flight;
      // resolving it late MUST NOT resurrect transcript rows into the evicted lane.
      const auth2 = lane(2);
      const key2 = ui.sessionLaneKey("agent2", auth2);
      const rel2 = ui.retainSessionObserver("agent2", auth2.sessionId, auth2);
      const kept2 = ui.restoreKeptSession("agent2", auth2);
      rel2();
      await Promise.resolve();

      for (const n of [3, 4, 5, 6, 7]) {
        const a = lane(n);
        const r = ui.retainSessionObserver(`agent${n}`, a.sessionId, a);
        r();
        await Promise.resolve();
      }
      cacheResolvers.get("a_2")?.({
        events: Array.from({ length: 40 }, (_, i) => savedRow(2, 1 + i)),
        has_before: false,
        has_after: false,
        cursors: { before: null, after: { row_id: "after-40" } },
        head: { root_id: "file-2", revision: 40 },
        viewer: {
          gatewayUrl: "http://127.0.0.1:4100",
          localOperatorName: "earl",
          localOperatorProject: "egregore",
        },
      });
      await kept2;
      expect(ui.sessionStream.getSnapshot(key2).rows.size).toBe(0);
    } finally {
      ui.dispose();
    }
  });
});
