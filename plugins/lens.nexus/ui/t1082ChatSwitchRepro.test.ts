// @vitest-environment jsdom
// T-1082 chat-switch stale-messages reproductions (Earl's trial Lens f6db13a3):
// Scenario: open A, let B receive messages while away, switch to B.
// Proves that pre-switch cached live rows (when > 0) bury newer Gateway saved
// messages (when === 0) above old messages at the bottom of the chat on switch,
// and that observe_stop omits observerEpoch fencing on rapid B -> A -> B switches.
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PluginContext } from "./plugin-api";
import { NexusUi, type NexusSessionLaneAuthority } from "./runtime";

const gateway = "http://127.0.0.1:4100";
const authA: NexusSessionLaneAuthority = {
  agentId: "a_s_alpha",
  sessionId: "s_alpha",
  gatewayUrl: gateway,
};
const authB: NexusSessionLaneAuthority = {
  agentId: "a_s_beta",
  sessionId: "s_beta",
  gatewayUrl: gateway,
};
const viewer = {
  gatewayUrl: gateway,
  localOperatorName: "Earl",
  localOperatorProject: "egregore",
};
const instances: NexusUi[] = [];

afterEach(() => {
  instances.splice(0).forEach((ui) => ui.dispose());
  vi.useRealTimers();
});

type Doc = { kind: string; data: Record<string, unknown> };

function savedHook(
  binding: { agentId: string; sessionId: string },
  revision: number,
  document: Doc,
) {
  const id = `nexus-hook:v1:${binding.sessionId}:${revision}`;
  // Production gateway_recording.py:339 stamps every saved recording row with when=0.
  return {
    id,
    occurrenceId: id,
    messageId: null,
    role: "evidence",
    when: 0,
    tool: null,
    text: `Saved evidence · ${document.kind}`,
    evidence: {
      binding: { gateway, agentId: binding.agentId, sessionId: binding.sessionId },
      recordingId: `rec-${binding.sessionId}`,
      nativeVersion: {
        fileIdentity: `file-${binding.sessionId}`,
        branchId: "main",
        revision,
      },
      kind: document.kind,
      label: "agent hook observation; Core storage and outcome not inferred",
      entry: {
        revision,
        ordinal: 0,
        branch_id: "main",
        record: {
          schema: "nexus.recording.hook.v1",
          kind: "nexus.recording.hook.v1",
          record_id: `hook_${binding.sessionId}_${revision}`,
          payload: {
            version: 1,
            binding: { gateway, agentId: binding.agentId, sessionId: binding.sessionId },
            event: { document },
          },
        },
      },
    },
  };
}

function liveText(id: string, text: string, when: number, role: "agent" | "operator" = "agent") {
  return {
    id,
    occurrenceId: id,
    messageId: null,
    role,
    when,
    text,
    tool: null,
    settled: true,
    sourceSeq: `boot1:${when}`,
  };
}

describe("T-1082: chat-switch stale messages (open A, let B receive messages, switch to B)", () => {
  it("T-1082 chat-switch (evicted >100-row lane): switching from A to B shows B's newer messages at the bottom, not stale cached live messages, and live tail resubscribes", async () => {
    vi.useFakeTimers();
    const listeners = new Map<string, Set<(event: unknown) => void>>();
    const emit = (channel: string, payload: unknown) => {
      for (const cb of listeners.get(channel) ?? []) cb(payload);
    };

    // B's pre-switch durable history: 110 saved rows (>100 warm trim budget -> evicted on close).
    const oldSavedB = Array.from({ length: 110 }, (_, idx) => {
      const rev = idx + 1;
      return savedHook(authB, rev, {
        kind: "text",
        data: { text: `B old saved message ${rev}` },
      });
    });
    // Cached live rows witnessed on B BEFORE switching to A (wall-clock when > 0).
    const oldLiveB = [
      liveText("live-old-b-1", "B old cached live message 109", 1_700_000_109_000),
      liveText("live-old-b-2", "B old cached live message 110", 1_700_000_110_000),
    ];
    // Messages received by B WHILE Earl is on chat A (committed to Gateway PACT with when=0;
    // daemon evicted mem.stream_events at turn_end so fresh observe_tail returns []).
    let bReceivedWhileAway = false;
    const newSavedWhileAwayB = [
      savedHook(authB, 111, {
        kind: "user_input",
        data: { text: "New prompt while Earl was on A", clientMessageId: "cm-new-111" },
      }),
      savedHook(authB, 112, {
        kind: "text",
        data: { text: "B brand-new reply while Earl was on A" },
      }),
      savedHook(authB, 113, { kind: "turn_end", data: {} }),
    ];

    const observeTailEpochs: Array<{ target: string; epoch: unknown }> = [];
    const invoke = vi.fn(async (verb: string, args?: Record<string, unknown>) => {
      if (verb === "status") {
        return {
          configured: true,
          connected: true,
          writeAuthenticated: true,
          gatewayUrl: gateway,
          recordingMode: "gateway",
          sourceGeneration: "gen-1",
          localOperatorName: "Earl",
          localOperatorProject: "egregore",
        };
      }
      if (verb === "members") {
        return {
          members: [
            { name: "alpha", agentId: authA.agentId, sessionId: authA.sessionId, agent: "claude", presence: "online" },
            { name: "beta", agentId: authB.agentId, sessionId: authB.sessionId, agent: "claude", presence: "online" },
          ],
        };
      }
      if (verb === "threads" || verb === "runtimes") return { threads: [], runtimes: [] };
      if (verb === "queue_snapshot") {
        return { sessionId: args?.sessionId, commands: [], sourceGeneration: "gen-1" };
      }
      if (verb === "submission_recovery") {
        return { sessionId: args?.sessionId, sourceGeneration: "gen-1", entries: [], dismissed: [] };
      }
      if (verb === "observe_stop" || verb === "observe_park") return { ok: true };
      if (verb === "observe_tail") {
        observeTailEpochs.push({ target: String(args?.name ?? ""), epoch: args?.observerEpoch });
        if (args?.sessionId === authB.sessionId) {
          // On initial open, B's live reader held oldLiveB; after observe_stop + reopen,
          // daemon evicted mem.stream_events at turn_end so fresh ObserveReader has [].
          return {
            events: bReceivedWhileAway ? [] : oldLiveB,
            live: true,
            activityLive: true,
            turnActive: false,
            tailRevision: bReceivedWhileAway ? "tail-b-fresh-empty" : "tail-b-old",
            sourceGeneration: "gen-1",
          };
        }
        return {
          events: [],
          live: true,
          activityLive: true,
          turnActive: false,
          tailRevision: "tail-a",
          sourceGeneration: "gen-1",
        };
      }
      if (verb === "session_transcript_cached") {
        if (args?.sessionId === authB.sessionId) {
          return {
            events: oldSavedB,
            liveEvents: oldLiveB,
            head: { root_id: `file-${authB.sessionId}`, revision: 110 },
            cursors: { before: null, after: { row_id: "c110" } },
            has_before: false,
            has_after: false,
            tailRevision: "tail-b-old",
            viewer,
          };
        }
        return null;
      }
      if (verb === "session_transcript") {
        if (args?.sessionId === authB.sessionId) {
          if (!bReceivedWhileAway) {
            return {
              events: oldSavedB,
              head: { root_id: `file-${authB.sessionId}`, revision: 110 },
              cursors: { before: null, after: { row_id: "c110" } },
              has_before: false,
              has_after: false,
              mode: "replace",
            };
          }
          if (args?.direction === "after" && args?.anchorRowId === "c110") {
            return {
              events: newSavedWhileAwayB,
              head: { root_id: `file-${authB.sessionId}`, revision: 113 },
              cursors: { before: null, after: { row_id: "c113" } },
              has_before: false,
              has_after: false,
              mode: "append",
            };
          }
          return {
            events: [...oldSavedB, ...newSavedWhileAwayB],
            head: { root_id: `file-${authB.sessionId}`, revision: 113 },
            cursors: { before: null, after: { row_id: "c113" } },
            has_before: false,
            has_after: false,
            mode: "replace",
          };
        }
        return {
          events: [savedHook(authA, 1, { kind: "text", data: { text: "A hello" } })],
          head: { root_id: `file-${authA.sessionId}`, revision: 1 },
          cursors: { before: null, after: { row_id: "ca1" } },
          has_before: false,
          has_after: false,
          mode: "replace",
        };
      }
      return {};
    });

    const ctx = {
      backend: { invoke },
      events: {
        on: (channel: string, cb: (event: unknown) => void) => {
          const set = listeners.get(channel) ?? new Set();
          set.add(cb);
          listeners.set(channel, set);
          return () => set.delete(cb);
        },
      },
      storage: { get: (_k: string, f: unknown) => f, set: async () => {} },
      fail: vi.fn(),
    } as unknown as PluginContext;

    const ui = new NexusUi(ctx);
    instances.push(ui);
    await ui.store.refresh();

    // 1. Open chat B first, then switch to chat A (B > 100 rows -> evicted + observe_stop'd).
    const releaseB1 = ui.retainSessionObserver("beta", authB.sessionId, authB);
    await ui.bootstrapSession("beta", authB.sessionId, true, authB);
    releaseB1();
    await Promise.resolve();

    const releaseA = ui.retainSessionObserver("alpha", authA.sessionId, authA);
    await ui.bootstrapSession("alpha", authA.sessionId, true, authA);

    // 2. While Earl is on chat A, chat B receives new messages.
    bReceivedWhileAway = true;

    // 3. Switch from chat A back to chat B.
    releaseA();
    await Promise.resolve();
    const releaseB2 = ui.retainSessionObserver("beta", authB.sessionId, authB);
    await ui.bootstrapSession("beta", authB.sessionId, true, authB);
    try {
      const renderedBodies = ui
        .sessionConversationRows("beta", "Earl", authB)
        .map((row) => row.body);

      // The bottom of chat B MUST be the newest message received while away —
      // NOT stale cached live messages from before the switch!
      expect(renderedBodies.at(-1)).toBe("B brand-new reply while Earl was on A");
      expect(renderedBodies.at(-2)).toBe("New prompt while Earl was on A");
      expect(renderedBodies).not.toContain("B old cached live message 110");

      // And the live tail resubscribed with a fresh mountEpoch and delivers new live pushes.
      const betaEpochs = observeTailEpochs.filter((e) => e.target === "beta").map((e) => e.epoch);
      expect(betaEpochs.length).toBeGreaterThanOrEqual(2);
      expect(betaEpochs.at(-1)).not.toBe(betaEpochs[0]);

      emit("session-stream", {
        session: "beta",
        gateway,
        agentId: authB.agentId,
        runtimeSessionId: authB.sessionId,
        sourceGeneration: "gen-1",
        op: "upsert",
        row: liveText("live-after-switch", "B live push after switching back", 1_700_000_200_000),
      });
      await vi.advanceTimersByTimeAsync(20);
      const afterPushBodies = ui
        .sessionConversationRows("beta", "Earl", authB)
        .map((row) => row.body);
      expect(afterPushBodies.at(-1)).toBe("B live push after switching back");
    } finally {
      releaseB2();
    }
  });

  it("T-1082 chat-switch (warm lane after 60s observe_stop TTL): switching back to B shows newer saved messages at the bottom, not pre-stop live rows", async () => {
    vi.useFakeTimers();

    const oldSavedB = [
      savedHook(authB, 1, { kind: "user_input", data: { text: "B old prompt", clientMessageId: "cm-1" } }),
      savedHook(authB, 2, { kind: "text", data: { text: "B old saved reply" } }),
      savedHook(authB, 3, { kind: "turn_end", data: {} }),
    ];
    const oldLiveB = [
      liveText("live-warm-old", "B old live reply before close", 1_700_000_002_000),
    ];
    let bReceivedWhileAway = false;
    const newSavedWhileAwayB = [
      savedHook(authB, 4, { kind: "user_input", data: { text: "B new prompt after TTL", clientMessageId: "cm-4" } }),
      savedHook(authB, 5, { kind: "text", data: { text: "B new reply after TTL" } }),
      savedHook(authB, 6, { kind: "turn_end", data: {} }),
    ];

    const invoke = vi.fn(async (verb: string, args?: Record<string, unknown>) => {
      if (verb === "status") {
        return {
          configured: true,
          connected: true,
          writeAuthenticated: true,
          gatewayUrl: gateway,
          recordingMode: "gateway",
          sourceGeneration: "gen-1",
          localOperatorName: "Earl",
          localOperatorProject: "egregore",
        };
      }
      if (verb === "members") {
        return {
          members: [
            { name: "alpha", agentId: authA.agentId, sessionId: authA.sessionId, agent: "claude", presence: "online" },
            { name: "beta", agentId: authB.agentId, sessionId: authB.sessionId, agent: "claude", presence: "online" },
          ],
        };
      }
      if (verb === "threads" || verb === "runtimes") return { threads: [], runtimes: [] };
      if (verb === "queue_snapshot") {
        return { sessionId: args?.sessionId, commands: [], sourceGeneration: "gen-1" };
      }
      if (verb === "submission_recovery") {
        return { sessionId: args?.sessionId, sourceGeneration: "gen-1", entries: [], dismissed: [] };
      }
      if (verb === "observe_stop" || verb === "observe_park") return { ok: true };
      if (verb === "session_transcript_cached") return null;
      if (verb === "observe_tail") {
        if (args?.sessionId === authB.sessionId) {
          return {
            events: bReceivedWhileAway ? [] : oldLiveB,
            live: true,
            activityLive: true,
            turnActive: false,
            tailRevision: bReceivedWhileAway ? "tail-b-after-stop" : "tail-b-before-stop",
            sourceGeneration: "gen-1",
          };
        }
        return { events: [], live: true, activityLive: true, turnActive: false, sourceGeneration: "gen-1" };
      }
      if (verb === "session_transcript") {
        if (args?.sessionId === authB.sessionId) {
          if (!bReceivedWhileAway) {
            return {
              events: oldSavedB,
              head: { root_id: `file-${authB.sessionId}`, revision: 3 },
              cursors: { before: null, after: { row_id: "c3" } },
              has_before: false,
              has_after: false,
              mode: "replace",
            };
          }
          return {
            events: newSavedWhileAwayB,
            head: { root_id: `file-${authB.sessionId}`, revision: 6 },
            cursors: { before: null, after: { row_id: "c6" } },
            has_before: false,
            has_after: false,
            mode: "append",
          };
        }
        return {
          events: [savedHook(authA, 1, { kind: "text", data: { text: "A hello" } })],
          head: { root_id: `file-${authA.sessionId}`, revision: 1 },
          cursors: { before: null, after: { row_id: "ca1" } },
          has_before: false,
          has_after: false,
          mode: "replace",
        };
      }
      return {};
    });

    const ctx = {
      backend: { invoke },
      events: { on: () => () => {} },
      storage: { get: (_k: string, f: unknown) => f, set: async () => {} },
      fail: vi.fn(),
    } as unknown as PluginContext;

    const ui = new NexusUi(ctx);
    instances.push(ui);
    await ui.store.refresh();

    // 1. Open B (<=100 rows), then switch to A. B stays in warmTranscriptLanes + warmSessionObservers.
    const releaseB1 = ui.retainSessionObserver("beta", authB.sessionId, authB);
    await ui.bootstrapSession("beta", authB.sessionId, true, authB);
    releaseB1();
    await Promise.resolve();

    const releaseA = ui.retainSessionObserver("alpha", authA.sessionId, authA);
    await ui.bootstrapSession("alpha", authA.sessionId, true, authA);

    // 2. Stay on A > 60s so B's warm observer TTL expires and calls observe_stop(beta),
    // while B's warmTranscriptLanes entry keeps old rows in memory.
    await vi.advanceTimersByTimeAsync(61_000);
    expect(invoke).toHaveBeenCalledWith(
      "observe_stop",
      expect.objectContaining({ name: "beta", sessionId: authB.sessionId }),
    );

    // 3. B receives new messages while its observer is stopped.
    bReceivedWhileAway = true;

    // 4. Switch from A back to B.
    releaseA();
    await Promise.resolve();
    const releaseB2 = ui.retainSessionObserver("beta", authB.sessionId, authB);
    await ui.bootstrapSession("beta", authB.sessionId, true, authB);
    try {
      const renderedBodies = ui
        .sessionConversationRows("beta", "Earl", authB)
        .map((row) => row.body);
      expect(renderedBodies.at(-1)).toBe("B new reply after TTL");
      expect(renderedBodies.at(-2)).toBe("B new prompt after TTL");
      expect(renderedBodies).not.toContain("B old live reply before close");
    } finally {
      releaseB2();
    }
  });

  it("T-1082 chat-switch (anchorOnly cached live restore + fresh replace): retires stale cached live rows instead of placing them below the fresh saved page", async () => {
    vi.useFakeTimers();

    const oldLiveB = [
      liveText("live-anchor-only-old", "Stale live row from anchorOnly cache", 1_700_000_050_000),
    ];
    const freshSavedB = [
      savedHook(authB, 201, { kind: "user_input", data: { text: "Fresh saved prompt 201", clientMessageId: "cm-201" } }),
      savedHook(authB, 202, { kind: "text", data: { text: "Fresh saved reply 202" } }),
      savedHook(authB, 203, { kind: "turn_end", data: {} }),
    ];

    const invoke = vi.fn(async (verb: string, args?: Record<string, unknown>) => {
      if (verb === "status") {
        return {
          configured: true,
          connected: true,
          writeAuthenticated: true,
          gatewayUrl: gateway,
          recordingMode: "gateway",
          sourceGeneration: "gen-1",
          localOperatorName: "Earl",
          localOperatorProject: "egregore",
        };
      }
      if (verb === "members") {
        return {
          members: [
            { name: "beta", agentId: authB.agentId, sessionId: authB.sessionId, agent: "claude", presence: "online" },
          ],
        };
      }
      if (verb === "threads" || verb === "runtimes") return { threads: [], runtimes: [] };
      if (verb === "queue_snapshot") {
        return { sessionId: args?.sessionId, commands: [], sourceGeneration: "gen-1" };
      }
      if (verb === "submission_recovery") {
        return { sessionId: args?.sessionId, sourceGeneration: "gen-1", entries: [], dismissed: [] };
      }
      if (verb === "observe_stop" || verb === "observe_park") return { ok: true };
      if (verb === "observe_tail") {
        return { events: [], live: true, activityLive: true, turnActive: false, sourceGeneration: "gen-1" };
      }
      if (verb === "session_transcript_cached") {
        // anchorOnly in SQLite: saved events=[], head=null, but liveEvents still cached!
        return {
          events: [],
          liveEvents: oldLiveB,
          head: null,
          cursors: { before: null, after: null },
          has_before: false,
          has_after: false,
          tailRevision: "tail-anchor-only",
          viewer,
        };
      }
      if (verb === "session_transcript") {
        return {
          events: freshSavedB,
          head: { root_id: `file-${authB.sessionId}`, revision: 203 },
          cursors: { before: { row_id: "cb201" }, after: { row_id: "ca203" } },
          has_before: true,
          has_after: false,
          mode: "replace",
        };
      }
      return {};
    });

    const ctx = {
      backend: { invoke },
      events: { on: () => () => {} },
      storage: { get: (_k: string, f: unknown) => f, set: async () => {} },
      fail: vi.fn(),
    } as unknown as PluginContext;

    const ui = new NexusUi(ctx);
    instances.push(ui);
    await ui.store.refresh();

    const releaseB = ui.retainSessionObserver("beta", authB.sessionId, authB);
    await ui.bootstrapSession("beta", authB.sessionId, true, authB);
    try {
      const renderedBodies = ui
        .sessionConversationRows("beta", "Earl", authB)
        .map((row) => row.body);
      expect(renderedBodies.at(-1)).toBe("Fresh saved reply 202");
      expect(renderedBodies).not.toContain("Stale live row from anchorOnly cache");
    } finally {
      releaseB();
    }
  });

  it("T-1082 chat-switch: observe_stop carries observerEpoch so a delayed stop from closing B cannot kill a reopened B observer", async () => {
    vi.useFakeTimers();

    const stopCalls: Array<Record<string, unknown>> = [];
    const invoke = vi.fn(async (verb: string, args?: Record<string, unknown>) => {
      if (verb === "status") {
        return {
          configured: true,
          connected: true,
          writeAuthenticated: true,
          gatewayUrl: gateway,
          recordingMode: "gateway",
          sourceGeneration: "gen-1",
          localOperatorName: "Earl",
          localOperatorProject: "egregore",
        };
      }
      if (verb === "members") {
        return {
          members: [
            { name: "beta", agentId: authB.agentId, sessionId: authB.sessionId, agent: "claude", presence: "online" },
          ],
        };
      }
      if (verb === "threads" || verb === "runtimes") return { threads: [], runtimes: [] };
      if (verb === "observe_stop") {
        stopCalls.push(args ?? {});
        return { ok: true };
      }
      if (verb === "observe_park") return { ok: true };
      return {};
    });

    const ctx = {
      backend: { invoke },
      events: { on: () => () => {} },
      storage: { get: (_k: string, f: unknown) => f, set: async () => {} },
      fail: vi.fn(),
    } as unknown as PluginContext;

    const ui = new NexusUi(ctx);
    instances.push(ui);
    await ui.store.refresh();

    const laneKey = ui.sessionLaneKey("beta", authB);
    const release = ui.retainSessionObserver("beta", authB.sessionId, authB);
    // Seed >100 rows with no cut so closing immediately invokes observe_stop.
    const bigPage = Array.from({ length: 110 }, (_, idx) =>
      savedHook(authB, idx + 1, { kind: "text", data: { text: `row ${idx + 1}` } }),
    );
    ui.sessionStream.seed(laneKey, bigPage, false);
    release();
    await Promise.resolve();

    expect(stopCalls).toHaveLength(1);
    expect(typeof stopCalls[0]!.observerEpoch).toBe("number");
    expect(stopCalls[0]!.observerEpoch).toBeGreaterThan(0);
  });

  it("T-1082 chat-switch negative control: preserves uncommitted cached live row when saved history did NOT advance, and preserves live WS pushes on parked warm lanes", async () => {
    vi.useFakeTimers();
    const listeners = new Map<string, Set<(event: unknown) => void>>();
    const emit = (channel: string, payload: unknown) => {
      for (const cb of listeners.get(channel) ?? []) cb(payload);
    };

    const savedB = [
      savedHook(authB, 1, { kind: "user_input", data: { text: "B prompt 1", clientMessageId: "cm-1" } }),
    ];
    const cachedUncommittedLive = [
      liveText("live-uncommitted-1", "Uncommitted reply still waiting on PACT", 1_700_000_001_000),
    ];

    const invoke = vi.fn(async (verb: string, args?: Record<string, unknown>) => {
      if (verb === "status") {
        return {
          configured: true,
          connected: true,
          writeAuthenticated: true,
          gatewayUrl: gateway,
          recordingMode: "gateway",
          sourceGeneration: "gen-1",
          localOperatorName: "Earl",
          localOperatorProject: "egregore",
        };
      }
      if (verb === "members") {
        return {
          members: [
            { name: "alpha", agentId: authA.agentId, sessionId: authA.sessionId, agent: "claude", presence: "online" },
            { name: "beta", agentId: authB.agentId, sessionId: authB.sessionId, agent: "claude", presence: "online" },
          ],
        };
      }
      if (verb === "threads" || verb === "runtimes") return { threads: [], runtimes: [] };
      if (verb === "queue_snapshot") {
        return { sessionId: args?.sessionId, commands: [], sourceGeneration: "gen-1" };
      }
      if (verb === "submission_recovery") {
        return { sessionId: args?.sessionId, sourceGeneration: "gen-1", entries: [], dismissed: [] };
      }
      if (verb === "observe_stop" || verb === "observe_park") return { ok: true };
      if (verb === "observe_tail") {
        return { events: [], live: true, activityLive: true, turnActive: false, sourceGeneration: "gen-1" };
      }
      if (verb === "session_transcript_cached") {
        if (args?.sessionId === authB.sessionId) {
          return {
            events: savedB,
            liveEvents: cachedUncommittedLive,
            head: { root_id: `file-${authB.sessionId}`, revision: 1 },
            cursors: { before: null, after: { row_id: "c1" } },
            has_before: false,
            has_after: false,
            tailRevision: "tail-uncommitted",
            viewer,
          };
        }
        return null;
      }
      if (verb === "session_transcript") {
        if (args?.sessionId === authB.sessionId) {
          // No new saved rows committed yet (still at revision 1).
          return {
            events: [],
            head: { root_id: `file-${authB.sessionId}`, revision: 1 },
            cursors: { before: null, after: { row_id: "c1" } },
            has_before: false,
            has_after: false,
            mode: "append",
          };
        }
        return {
          events: [],
          head: { root_id: `file-${authA.sessionId}`, revision: 0 },
          cursors: { before: null, after: null },
          has_before: false,
          has_after: false,
          mode: "replace",
        };
      }
      return {};
    });

    const ctx = {
      backend: { invoke },
      events: {
        on: (channel: string, cb: (event: unknown) => void) => {
          const set = listeners.get(channel) ?? new Set();
          set.add(cb);
          listeners.set(channel, set);
          return () => set.delete(cb);
        },
      },
      storage: { get: (_k: string, f: unknown) => f, set: async () => {} },
      fail: vi.fn(),
    } as unknown as PluginContext;

    const ui = new NexusUi(ctx);
    instances.push(ui);
    await ui.store.refresh();

    // Cold open B: saved history did NOT advance past rev 1, so uncommitted cached live row stays visible.
    const releaseB1 = ui.retainSessionObserver("beta", authB.sessionId, authB);
    await ui.bootstrapSession("beta", authB.sessionId, true, authB);
    expect(ui.sessionConversationRows("beta", "Earl", authB).map((r) => r.body)).toContain(
      "Uncommitted reply still waiting on PACT",
    );

    // Switch to A (< 60s -> B parked warm), B receives a live WS push while parked, switch back to B.
    releaseB1();
    await Promise.resolve();
    const releaseA = ui.retainSessionObserver("alpha", authA.sessionId, authA);
    await ui.bootstrapSession("alpha", authA.sessionId, true, authA);

    emit("session-stream", {
      session: "beta",
      gateway,
      agentId: authB.agentId,
      runtimeSessionId: authB.sessionId,
      sourceGeneration: "gen-1",
      op: "upsert",
      row: liveText("live-while-parked", "Live WS push while B was parked", 1_700_000_009_000),
    });
    await vi.advanceTimersByTimeAsync(20);

    releaseA();
    await Promise.resolve();
    const releaseB2 = ui.retainSessionObserver("beta", authB.sessionId, authB);
    await ui.bootstrapSession("beta", authB.sessionId, true, authB);
    try {
      const bodies = ui.sessionConversationRows("beta", "Earl", authB).map((r) => r.body);
      expect(bodies.at(-1)).toBe("Live WS push while B was parked");
    } finally {
      releaseB2();
    }
  });
});
