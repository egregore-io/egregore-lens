import { describe, expect, it } from "vitest";
import { NexusSessionStreamStore, type NexusDeliveryStatusEvent } from "./sessionStreamStore";
import { SessionOrderAuditor } from "./deliveryOrder";
import {
  clearDeliveryCache,
  deliveryCacheSize,
  inboxItemsFromRows,
  sessionDelivery,
} from "./laneInbox";
import { NexusUi, type NexusSessionLaneAuthority } from "./runtime";
import type { NexusConversationRow } from "./chatContract";
import type { PluginContext } from "./plugin-api";

const GATEWAY = "http://127.0.0.1:4100";

function makeRow(key: string, sessionId: string, body: string, when: number): NexusConversationRow {
  return {
    key,
    author: "Principal One",
    authorKind: "human",
    sessionId,
    mine: true,
    when,
    body,
  };
}

function makeFakeUi(): NexusUi {
  const ctx = {
    backend: {
      invoke: async () => ({}),
      subscribe: () => () => {},
    },
    events: {
      on: () => () => {},
      emit: () => {},
    },
    fail: () => {},
  } as unknown as PluginContext;
  return new NexusUi(ctx);
}

describe("Bounded LRU caches, lane eviction, and safe rotating dedupe", () => {
  it("SessionOrderAuditor rotates sessions LRU up to cap and clears on lane close", () => {
    const auditor = new SessionOrderAuditor();
    const rowFor = (sid: string): NexusConversationRow[] => [
      makeRow(`${sid}:r1`, sid, "hello", 1_000),
      makeRow(`${sid}:r2`, sid, "world", 2_000),
    ];

    // Observe 16 sessions (s_0..s_15)
    for (let i = 0; i < 16; i += 1) {
      auditor.observe(rowFor(`s_${i}`), { session: `s_${i}`, viewerId: "main" });
    }
    expect(auditor.trackedSessionCount()).toBe(16);

    // Touch s_0 so it becomes MRU, then add s_16..s_19 -> s_1..s_4 rotate out, s_0 stays
    auditor.observe(rowFor("s_0"), { session: "s_0", viewerId: "main" });
    for (let i = 16; i < 20; i += 1) {
      auditor.observe(rowFor(`s_${i}`), { session: `s_${i}`, viewerId: "main" });
    }
    expect(auditor.trackedSessionCount()).toBe(16);

    // Clear s_0 on close
    auditor.clear("s_0");
    expect(auditor.trackedSessionCount()).toBe(15);

    // Clear specific viewer only
    auditor.observe(rowFor("s_19"), { session: "s_19", viewerId: "side" });
    expect(auditor.trackedSessionCount()).toBe(16);
    auditor.clear("s_19", "side");
    expect(auditor.trackedSessionCount()).toBe(15);
  });

  it("sessionStreamStore rotates deliveryEvents & seenSourceEvents LRU and prevents late duplicates/downgrades past cap", () => {
    const store = new NexusSessionStreamStore();
    const lane = "lane:s_dedupe";

    // 1. Mark cmsg_0 in_context, then rotate 200 other deliveries past the 128-entry deliveryEvents cap.
    const inContext0: NexusDeliveryStatusEvent = {
      kind: "pact_recorded",
      stage: "in_context",
      tier: "pact",
      state: "in_context",
      sessionId: "s_dedupe",
      clientMessageId: "cmsg_0",
      ts: 1_000,
    };
    store.apply({ session: lane, runtimeSessionId: "s_dedupe", op: "delivery_status", delivery: inContext0 });
    for (let i = 1; i <= 200; i += 1) {
      store.apply({
        session: lane,
        runtimeSessionId: "s_dedupe",
        op: "delivery_status",
        delivery: {
          kind: "input_seen",
          stage: "accepted",
          tier: "proxy",
          state: "sent",
          sessionId: "s_dedupe",
          clientMessageId: `cmsg_${i}`,
          ts: 1_000 + i,
        },
      });
    }
    expect(store.getSnapshot(lane).deliveryEvents.size).toBe(128);
    expect(store.getSnapshot(lane).deliveryEvents.has("cmsg_0")).toBe(false);

    // Late duplicate proxy_error for cmsg_0 MUST be ignored (backed by rotating seenInContextClientIds)
    store.apply({
      session: lane,
      runtimeSessionId: "s_dedupe",
      op: "delivery_status",
      delivery: {
        kind: "proxy_error",
        stage: "failed",
        tier: "proxy",
        state: "failed",
        sessionId: "s_dedupe",
        clientMessageId: "cmsg_0",
        reason: "late error",
        ts: 9_999,
      },
    });
    expect(store.getSnapshot(lane).deliveryEvents.has("cmsg_0")).toBe(false);

    // 2. Rotate past the 2048-entry seenSourceEvents cap: recent source events (e.g. #2040..#2047)
    // must NOT be wiped by a full clear, so a late duplicate of #2045 still renders once.
    for (let i = 0; i < 2060; i += 1) {
      store.apply({
        session: lane,
        runtimeSessionId: "s_dedupe",
        op: "upsert",
        sourceEventId: `src_${i}`,
        row: {
          id: `row_${i}`,
          occurrenceId: `row_${i}`,
          role: "agent",
          text: `msg ${i}`,
          when: 2_000 + i,
          settled: true,
          sourceSeq: `s:${i}`,
        },
      });
    }
    const snapBefore = store.getSnapshot(lane);
    expect(snapBefore.seenSourceEvents.size).toBe(2048);
    expect([...snapBefore.seenSourceEvents].some((k) => k.includes("src_2045"))).toBe(true);
    expect([...snapBefore.seenSourceEvents].some((k) => k.includes("src_0"))).toBe(false);

    // Replaying src_2045 for row_2045 after rotating past 2048 must be deduplicated cleanly
    // (old hard-clear at 2048 would have wiped src_2045 and re-applied the duplicate).
    const revBefore = snapBefore.revision;
    store.apply({
      session: lane,
      runtimeSessionId: "s_dedupe",
      op: "upsert",
      sourceEventId: "src_2045",
      row: {
        id: "row_2045",
        occurrenceId: "row_2045",
        role: "agent",
        text: "LATE_DUPLICATE_SHOULD_BE_IGNORED",
        when: 4_045,
        settled: true,
        sourceSeq: "s:2045",
      },
    });
    const snapAfter = store.getSnapshot(lane);
    expect(snapAfter.revision).toBe(revBefore);
    expect(snapAfter.rows.get("row_2045")?.text).toBe("msg 2045");

    store.dispose();
  });

  it("sessionConversationRowsCache caps at 4 LRU and evictClosedTranscriptLane clears rows cache, orderAuditor, and DELIVERY_CACHE", () => {
    clearDeliveryCache();
    const ui = makeFakeUi();
    try {
      const makeAuthority = (i: number): NexusSessionLaneAuthority => ({
        gatewayUrl: GATEWAY,
        agentId: `a_${i}`,
        sessionId: `s_${i}`,
        node: "local",
      });

      const laneKeys: string[] = [];
      for (let i = 0; i < 6; i += 1) {
        const auth = makeAuthority(i);
        const laneKey = ui.sessionLaneKey(`agent_${i}`, auth);
        laneKeys.push(laneKey);
        ui.sessionStream.apply({
          session: laneKey,
          runtimeSessionId: auth.sessionId,
          op: "upsert",
          row: {
            id: `r_${i}`,
            occurrenceId: `r_${i}`,
            role: "operator",
            text: `<nexus-batch total="1"><nexus from="inspector" kind="agent" scope="dm" id="m_lane_${i}">hi ${i}</nexus></nexus-batch>`,
            when: 10_000 + i,
            settled: true,
          },
        });
        const rows = ui.sessionConversationRows(`agent_${i}`, "Principal One", auth);
        expect(rows.length).toBeGreaterThan(0);
        // Also populate DELIVERY_CACHE and SessionOrderAuditor for this lane
        sessionDelivery(
          makeRow(`d_${i}`, auth.sessionId, `<nexus-batch total="1"><nexus from="inspector" kind="agent" scope="dm" id="m_lane_${i}">hi ${i}</nexus></nexus-batch>`, 10_000 + i),
          "session",
          laneKey,
        );
        ui.orderAuditor.observe(
          [makeRow(`d_${i}`, auth.sessionId, "hi", 10_000 + i)],
          { session: auth.sessionId, viewerId: "main" },
        );
        // Touch lane 0 right after lane 3 so lane 0 stays hot (MRU) while lanes 1..2 rotate out
        if (i === 3) {
          const auth0 = makeAuthority(0);
          ui.sessionConversationRows("agent_0", "Principal One", auth0);
        }
      }

      // Access internal cache map to verify exact cap of 4 and LRU retention of hot lane 0
      const rowsCache = (ui as unknown as { sessionConversationRowsCache: Map<string, unknown> })
        .sessionConversationRowsCache;
      expect(rowsCache.size).toBe(4);
      expect(rowsCache.has(laneKeys[0]!)).toBe(true);
      expect(rowsCache.has(laneKeys[1]!)).toBe(false);
      expect(rowsCache.has(laneKeys[2]!)).toBe(false);
      expect(rowsCache.has(laneKeys[5]!)).toBe(true);

      // Lane 1 was rotated out of the 4-entry rows cache (still in stream): reopening
      // transparently recomputes its rows without losing anything.
      const recomputedLane1 = ui.sessionConversationRows("agent_1", "Principal One", makeAuthority(1));
      expect(recomputedLane1.length).toBeGreaterThan(0);
      expect(rowsCache.has(laneKeys[1]!)).toBe(true);
      expect(rowsCache.size).toBe(4);

      // Evict lane 5 -> must clear sessionConversationRowsCache, SessionOrderAuditor, and DELIVERY_CACHE for lane 5
      expect(deliveryCacheSize()).toBe(6);
      expect(ui.orderAuditor.trackedSessionCount()).toBe(6);
      (ui as unknown as { evictClosedTranscriptLane: (key: string) => void }).evictClosedTranscriptLane(
        laneKeys[5]!,
      );
      expect(rowsCache.has(laneKeys[5]!)).toBe(false);
      expect(rowsCache.size).toBe(3);
      expect(deliveryCacheSize()).toBe(5);
      expect(ui.orderAuditor.trackedSessionCount()).toBe(5);

      // Re-hydrating evicted lane 5 transparently re-populates rows cache cleanly
      const auth5 = makeAuthority(5);
      ui.sessionStream.apply({
        session: laneKeys[5]!,
        runtimeSessionId: auth5.sessionId,
        op: "upsert",
        row: {
          id: "r_5_rehydrated",
          occurrenceId: "r_5_rehydrated",
          role: "operator",
          text: `<nexus-batch total="1"><nexus from="inspector" kind="agent" scope="dm" id="m_lane_5">hi 5</nexus></nexus-batch>`,
          when: 20_005,
          settled: true,
        },
      });
      const reopened = ui.sessionConversationRows("agent_5", "Principal One", auth5);
      expect(reopened.length).toBeGreaterThan(0);
      expect(rowsCache.has(laneKeys[5]!)).toBe(true);
      expect(rowsCache.size).toBe(4);

      // Sanity check inboxItemsFromRows still produces 1 item per bus delivery
      const items = inboxItemsFromRows([
        makeRow("k1", "s_5", `<nexus-batch total="1"><nexus from="inspector" kind="agent" scope="dm" id="m_dup">hi</nexus></nexus-batch>`, 1),
        makeRow("k2", "s_5", `<nexus-batch total="1"><nexus from="inspector" kind="agent" scope="dm" id="m_dup">hi</nexus></nexus-batch>`, 2),
      ], "session", laneKeys[5]);
      expect(items).toHaveLength(1);
    } finally {
      ui.dispose();
    }
  });
});
