import { describe, expect, it } from "vitest";
import { NexusSessionStreamStore, type NexusDeliveryStatusEvent } from "./sessionStreamStore";
import {
  SessionOrderAuditor,
} from "./conversationOrder";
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
      invoke: async (verb: string) =>
        verb === "status"
          ? {
              configured: true,
              connected: true,
              writeAuthenticated: true,
              gatewayUrl: GATEWAY,
              localOperatorName: "Principal One",
              localOperatorProject: "egregore",
            }
          : verb === "members"
            ? { members: [] }
            : verb === "threads"
              ? { threads: [] }
              : verb === "runtimes"
                ? { runtimes: [] }
                : {},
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

  it("activeLaneRowsMemo retains only observed lanes (zero closed-chat rows cached) and evictClosedTranscriptLane clears memo, orderAuditor, and DELIVERY_CACHE", async () => {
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
      const releases: Array<() => void> = [];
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
        // Unobserved (closed) lane reads must compute cleanly without retaining cached rows.
        const closedRows = ui.sessionConversationRows(`agent_${i}`, "Principal One", auth);
        expect(closedRows.length).toBeGreaterThan(0);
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
      }

      const rowsMemo = (ui as unknown as { activeLaneRowsMemo: Map<string, unknown> })
        .activeLaneRowsMemo;
      // Zero closed chats may retain derived rows in memory.
      expect(rowsMemo.size).toBe(0);

      // An actively observed lane shares its memoized array across reads and drops it on release.
      await ui.store.refresh();
      const auth0 = makeAuthority(0);
      releases.push(ui.retainSessionObserver("agent_0", auth0.sessionId, auth0));
      const first0 = ui.sessionConversationRows("agent_0", "Principal One", auth0);
      const second0 = ui.sessionConversationRows("agent_0", "Principal One", auth0);
      expect(second0).toBe(first0);
      expect(rowsMemo.size).toBe(1);
      expect(rowsMemo.has(laneKeys[0]!)).toBe(true);
      releases.pop()!();
      expect(rowsMemo.size).toBe(0);

      // Evict lane 5 -> must clear activeLaneRowsMemo, SessionOrderAuditor, and DELIVERY_CACHE for lane 5
      expect(deliveryCacheSize()).toBe(6);
      expect(ui.orderAuditor.trackedSessionCount()).toBe(6);
      (ui as unknown as { evictClosedTranscriptLane: (key: string) => void }).evictClosedTranscriptLane(
        laneKeys[5]!,
      );
      expect(rowsMemo.has(laneKeys[5]!)).toBe(false);
      expect(deliveryCacheSize()).toBe(5);
      expect(ui.orderAuditor.trackedSessionCount()).toBe(5);

      // Re-hydrating evicted lane 5 transparently re-computes rows cleanly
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
      expect(rowsMemo.has(laneKeys[5]!)).toBe(false);
      expect(rowsMemo.size).toBe(0);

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

  it("clears activeLaneRowsMemo on retireUnretainedSession and separates mountedTab from background observers", async () => {
    const ui = makeFakeUi();
    try {
      await ui.store.refresh();
      const auth: NexusSessionLaneAuthority = {
        gatewayUrl: GATEWAY,
        agentId: "a_retire",
        sessionId: "s_retire",
        node: "local",
      };
      const laneKey = ui.sessionLaneKey("agent_retire", auth);
      ui.sessionStream.apply({
        session: laneKey,
        runtimeSessionId: auth.sessionId,
        op: "upsert",
        row: {
          id: "r_retire",
          occurrenceId: "r_retire",
          role: "operator",
          text: "hello retire",
          when: 10_000,
          settled: true,
        },
      });
      const release = ui.retainSessionObserver("agent_retire", auth.sessionId, auth);
      ui.sessionConversationRows("agent_retire", "Principal One", auth);
      const rowsMemo = (ui as unknown as { activeLaneRowsMemo: Map<string, unknown> })
        .activeLaneRowsMemo;
      expect(rowsMemo.size).toBe(1);

      // Background observer alone must NOT count as mountedTab.
      expect(
        (ui as unknown as { isConversationTabMounted: (key: string) => boolean })
          .isConversationTabMounted(laneKey),
      ).toBe(false);
      const releaseTab = ui.retainMountedConversationTab(laneKey);
      expect(
        (ui as unknown as { isConversationTabMounted: (key: string) => boolean })
          .isConversationTabMounted(laneKey),
      ).toBe(true);
      releaseTab();
      expect(
        (ui as unknown as { isConversationTabMounted: (key: string) => boolean })
          .isConversationTabMounted(laneKey),
      ).toBe(false);

      // Retire while ref is still held, then release -> activeLaneRowsMemo must be empty.
      (ui as unknown as { retireUnretainedSession: (target: string, identity: { gateway: string; agentId: string; sessionId: string; node?: string }) => void })
        .retireUnretainedSession("agent_retire", {
          gateway: GATEWAY,
          agentId: auth.agentId,
          sessionId: auth.sessionId,
          node: "local",
        });
      release();
      expect(rowsMemo.size).toBe(0);
    } finally {
      ui.dispose();
    }
  });

  it("keeps rows and memo intact when the same chat is open twice and one copy closes", async () => {
    const ui = makeFakeUi();
    try {
      await ui.store.refresh();
      const auth: NexusSessionLaneAuthority = {
        gatewayUrl: GATEWAY,
        agentId: "a_dup",
        sessionId: "s_dup",
        node: "local",
      };
      const laneKey = ui.sessionLaneKey("agent_dup", auth);
      ui.sessionStream.apply({
        session: laneKey,
        runtimeSessionId: auth.sessionId,
        op: "upsert",
        row: {
          id: "r_dup",
          occurrenceId: "r_dup",
          role: "operator",
          text: "shared chat row",
          when: 10_000,
          settled: true,
        },
      });
      const relObs1 = ui.retainSessionObserver("agent_dup", auth.sessionId, auth);
      const relTab1 = ui.retainMountedConversationTab(laneKey);
      const relObs2 = ui.retainSessionObserver("agent_dup", auth.sessionId, auth);
      const relTab2 = ui.retainMountedConversationTab(laneKey);

      const first = ui.sessionConversationRows("agent_dup", "Principal One", auth);
      expect(first.length).toBeGreaterThan(0);

      // Close copy 1 -> copy 2 MUST keep rows, memo, and mountedTab status intact.
      relTab1();
      relObs1();
      await Promise.resolve();
      expect(ui.sessionStream.getSnapshot(laneKey).rows.size).toBe(1);
      expect(ui.sessionConversationRows("agent_dup", "Principal One", auth)).toBe(first);
      expect(
        (ui as unknown as { isConversationTabMounted: (key: string) => boolean })
          .isConversationTabMounted(laneKey),
      ).toBe(true);

      // Close copy 2 -> memo clears cleanly.
      relTab2();
      relObs2();
      await Promise.resolve();
      const rowsMemo = (ui as unknown as { activeLaneRowsMemo: Map<string, unknown> })
        .activeLaneRowsMemo;
      expect(rowsMemo.size).toBe(0);
    } finally {
      ui.dispose();
    }
  });
});
