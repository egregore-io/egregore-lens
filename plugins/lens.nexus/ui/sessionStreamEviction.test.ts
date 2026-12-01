import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NexusUi, type NexusSessionLaneAuthority } from "./runtime";
import type { PluginContext } from "./plugin-api";
import type { NexusStreamRow } from "./sessionStreamStore";

function makeCtx(invokeImpl: (verb: string, args?: Record<string, unknown>) => unknown) {
  const invoke = vi.fn(async (verb: string, args?: Record<string, unknown>) =>
    invokeImpl(verb, args),
  );
  const ctx = {
    manifest: { id: "lens.nexus", version: "0.1.0" },
    backend: { invoke },
    events: { on: vi.fn(() => () => undefined) },
    nav: { openSurface: vi.fn() },
    fail: vi.fn(),
  } as unknown as PluginContext;
  return { ctx, invoke };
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
  });

  afterEach(() => {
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
      const release = ui.retainSessionObserver("bob", auth.sessionId, auth);

      // Load 3 contiguous Gateway pages: newest page (161..240), plus 2 older prepended pages (81..160, 1..80).
      const page3 = Array.from({ length: 80 }, (_, i) => savedRow(1, 161 + i));
      const page2 = Array.from({ length: 80 }, (_, i) => savedRow(1, 81 + i));
      const page1 = Array.from({ length: 80 }, (_, i) => savedRow(1, 1 + i));

      ui.sessionStream.seed(laneKey, page3, false, undefined, {
        hasBefore: true,
        beforeCursor: { rowId: "opaque-before-161" },
        afterCursor: { rowId: "opaque-after-240" },
        headRootId: "file-1",
        headRevision: 240,
      });
      ui.sessionStream.prependPage(laneKey, page2, {
        hasBefore: true,
        beforeCursor: { rowId: "opaque-before-81" },
        headRootId: "file-1",
        headRevision: 240,
      });
      ui.sessionStream.prependPage(laneKey, page1, {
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
});
