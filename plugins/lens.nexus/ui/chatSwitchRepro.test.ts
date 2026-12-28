// @vitest-environment jsdom
// chat-switch recovery and unrecorded-reply preservation controls:
// - Evicted >100-row lane and warm post-60s-TTL lane switches with exact saved
//   coverage render newer saved messages at the bottom and resubscribe live tail.
// - Park a saved head + unrecorded live reply; reopen with an unrelated PACT
//   append and held, failed, or unchanged observe -> preserve the unrecorded
// reply until exact coverage proves retirement (Reviewer's hold control).
// - observe_stop carries observerEpoch so delayed stops cannot kill reopened lanes.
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
  localOperatorName: "Supervisor",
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
  // Production gateway_recording.py stamps saved recording rows with when=0.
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

function liveText(
  id: string,
  text: string,
  when: number,
  role: "agent" | "operator" = "agent",
  occurrenceId: string = id,
) {
  return {
    id,
    occurrenceId,
    messageId: id,
    role,
    when,
    text,
    tool: null,
    settled: true,
    sourceSeq: `boot1:${when}`,
  };
}

describe("chat-switch recovery, observe_stop epoch fence, and unrecorded-reply preservation", () => {
  it("chat-switch (evicted >100-row lane): covered prior reply anchors at its saved slot so newer messages render at the bottom and live tail resubscribes", async () => {
    vi.useFakeTimers();
    const listeners = new Map<string, Set<(event: unknown) => void>>();
    const emit = (channel: string, payload: unknown) => {
      for (const cb of listeners.get(channel) ?? []) cb(payload);
    };

    const oldSavedB = Array.from({ length: 110 }, (_, idx) => {
      const rev = idx + 1;
      return savedHook(authB, rev, {
        kind: "text",
        data: {
          text: `B old saved message ${rev}`,
          ...(rev === 109 ? { itemId: "msg-b-109", occurrenceId: "occ-b-109" } : {}),
          ...(rev === 110 ? { itemId: "msg-b-110", occurrenceId: "occ-b-110" } : {}),
        },
      });
    });
    const oldLiveB = [
      liveText("msg-b-109", "B old saved message 109", 1_700_000_109_000, "agent", "occ-b-109"),
      liveText("msg-b-110", "B old saved message 110", 1_700_000_110_000, "agent", "occ-b-110"),
    ];
    let bReceivedWhileAway = false;
    const newSavedWhileAwayB = [
      savedHook(authB, 111, {
        kind: "user_input",
        data: { text: "New prompt while Supervisor was on A", clientMessageId: "cm-new-111" },
      }),
      savedHook(authB, 112, {
        kind: "text",
        data: { text: "B brand-new reply while Supervisor was on A", itemId: "msg-b-112" },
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
          localOperatorName: "Supervisor",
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

    const releaseB1 = ui.retainSessionObserver("beta", authB.sessionId, authB);
    await ui.bootstrapSession("beta", authB.sessionId, true, authB);
    releaseB1();
    await Promise.resolve();

    const releaseA = ui.retainSessionObserver("alpha", authA.sessionId, authA);
    await ui.bootstrapSession("alpha", authA.sessionId, true, authA);

    bReceivedWhileAway = true;

    releaseA();
    await Promise.resolve();
    const releaseB2 = ui.retainSessionObserver("beta", authB.sessionId, authB);
    await ui.bootstrapSession("beta", authB.sessionId, true, authB);
    try {
      const renderedBodies = ui
        .sessionConversationRows("beta", "Supervisor", authB)
        .map((row) => row.body);

      expect(renderedBodies.at(-1)).toBe("B brand-new reply while Supervisor was on A");
      expect(renderedBodies.at(-2)).toBe("New prompt while Supervisor was on A");
      expect(renderedBodies.filter((body) => body === "B old saved message 110")).toHaveLength(1);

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
        .sessionConversationRows("beta", "Supervisor", authB)
        .map((row) => row.body);
      expect(afterPushBodies.at(-1)).toBe("B live push after switching back");
    } finally {
      releaseB2();
    }
  });

  it("chat-switch (warm lane after 60s observe_stop TTL): covered prior reply anchors cleanly so newer messages render at the bottom", async () => {
    vi.useFakeTimers();

    const oldSavedB = [
      savedHook(authB, 1, { kind: "user_input", data: { text: "B old prompt", clientMessageId: "cm-1" } }),
      savedHook(authB, 2, {
        kind: "text",
        data: { text: "B old saved reply", itemId: "msg-warm-old", occurrenceId: "occ-warm-old" },
      }),
      savedHook(authB, 3, { kind: "turn_end", data: {} }),
    ];
    const oldLiveB = [
      liveText("msg-warm-old", "B old saved reply", 1_700_000_002_000, "agent", "occ-warm-old"),
    ];
    let bReceivedWhileAway = false;
    const newSavedWhileAwayB = [
      savedHook(authB, 4, { kind: "user_input", data: { text: "B new prompt after TTL", clientMessageId: "cm-4" } }),
      savedHook(authB, 5, { kind: "text", data: { text: "B new reply after TTL", itemId: "msg-warm-new" } }),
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
          localOperatorName: "Supervisor",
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
          if (args?.direction === "after") {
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
            events: [...oldSavedB, ...newSavedWhileAwayB],
            head: { root_id: `file-${authB.sessionId}`, revision: 6 },
            cursors: { before: null, after: { row_id: "c6" } },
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
      events: { on: () => () => {} },
      storage: { get: (_k: string, f: unknown) => f, set: async () => {} },
      fail: vi.fn(),
    } as unknown as PluginContext;

    const ui = new NexusUi(ctx);
    instances.push(ui);
    await ui.store.refresh();

    const releaseB1 = ui.retainSessionObserver("beta", authB.sessionId, authB);
    await ui.bootstrapSession("beta", authB.sessionId, true, authB);
    releaseB1();
    await Promise.resolve();

    const releaseA = ui.retainSessionObserver("alpha", authA.sessionId, authA);
    await ui.bootstrapSession("alpha", authA.sessionId, true, authA);

    await vi.advanceTimersByTimeAsync(61_000);
    expect(invoke).toHaveBeenCalledWith(
      "observe_stop",
      expect.objectContaining({ name: "beta", sessionId: authB.sessionId }), { cleanup: expect.anything() },
    );

    bReceivedWhileAway = true;

    releaseA();
    await Promise.resolve();
    const releaseB2 = ui.retainSessionObserver("beta", authB.sessionId, authB);
    await ui.bootstrapSession("beta", authB.sessionId, true, authB);
    try {
      const renderedBodies = ui
        .sessionConversationRows("beta", "Supervisor", authB)
        .map((row) => row.body);
      expect(renderedBodies.at(-1)).toBe("B new reply after TTL");
      expect(renderedBodies.at(-2)).toBe("B new prompt after TTL");
      expect(renderedBodies.filter((body) => body === "B old saved reply")).toHaveLength(1);
    } finally {
      releaseB2();
    }
  });

  for (const observeMode of ["held", "failed", "unchanged"] as const) {
    it(`chat-switch recovery control (${observeMode} observe): preserves parked unrecorded live reply across an unrelated PACT append until exact coverage arrives`, async () => {
      vi.useFakeTimers();

      const savedHead = [
        savedHook(authB, 1, { kind: "user_input", data: { text: "Prompt 1", clientMessageId: "cm-1" } }),
        savedHook(authB, 2, {
          kind: "text",
          data: { text: "Recorded reply 1", itemId: "msg-recorded-1", occurrenceId: "occ-recorded-1" },
        }),
        savedHook(authB, 3, { kind: "turn_end", data: {} }),
      ];
      // Unrecorded reply waiting on lagging Gateway PACT commit.
      const unrecordedReply = liveText(
        "msg-unrecorded-r",
        "Unrecorded live reply still lagging PACT",
        1_700_000_010_000,
        "agent",
        "occ-unrecorded-r",
      );
      // Unrelated PACT append arriving on reopen — does NOT cover unrecordedReply.
      const unrelatedAppend = [
        savedHook(authB, 4, {
          kind: "text",
          data: { text: "Unrelated PACT append", itemId: "msg-unrelated-4", occurrenceId: "occ-unrelated-4" },
        }),
      ];
      // Later exact coverage for unrecordedReply + a subsequent newer reply.
      const exactCoverageAppend = [
        savedHook(authB, 5, {
          kind: "text",
          data: {
            text: "Unrecorded live reply still lagging PACT",
            itemId: "msg-unrecorded-r",
            occurrenceId: "occ-unrecorded-r",
          },
        }),
        savedHook(authB, 6, { kind: "turn_end", data: {} }),
        savedHook(authB, 7, {
          kind: "text",
          data: { text: "Newer reply after exact coverage", itemId: "msg-after-7", occurrenceId: "occ-after-7" },
        }),
      ];

      let phase: "initial" | "reopen_unrelated" | "exact_coverage" = "initial";
      const heldObserve: { resolve: ((value: unknown) => void) | null } = {
        resolve: null,
      };

      const invoke = vi.fn(async (verb: string, args?: Record<string, unknown>) => {
        if (verb === "status") {
          return {
            configured: true,
            connected: true,
            writeAuthenticated: true,
            gatewayUrl: gateway,
            recordingMode: "gateway",
            sourceGeneration: "gen-1",
            localOperatorName: "Supervisor",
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
        if (verb === "session_transcript_cached") {
          if (args?.sessionId === authB.sessionId && phase !== "initial") {
            return {
              events: savedHead,
              liveEvents: [unrecordedReply],
              head: { root_id: `file-${authB.sessionId}`, revision: 3 },
              cursors: { before: null, after: { row_id: "c3" } },
              has_before: false,
              has_after: false,
              tailRevision: "tail-rev-1",
              viewer,
            };
          }
          return null;
        }
        if (verb === "observe_tail") {
          if (args?.sessionId !== authB.sessionId) {
            return { events: [], live: true, activityLive: true, turnActive: false, sourceGeneration: "gen-1" };
          }
          if (phase === "initial") {
            return {
              events: [unrecordedReply],
              live: true,
              activityLive: true,
              turnActive: false,
              tailRevision: "tail-rev-1",
              sourceGeneration: "gen-1",
            };
          }
          if (phase === "reopen_unrelated") {
            if (observeMode === "held") {
              return await new Promise((resolve) => {
                heldObserve.resolve = resolve;
              });
            }
            if (observeMode === "failed") {
              throw new Error("observe_tail unavailable during reopen");
            }
            return {
              events: [],
              live: true,
              activityLive: true,
              turnActive: false,
              tailRevision: "tail-rev-1",
              tailUnchanged: true,
              sourceGeneration: "gen-1",
            };
          }
          return {
            events: [],
            live: true,
            activityLive: true,
            turnActive: false,
            tailRevision: "tail-rev-2",
            sourceGeneration: "gen-1",
          };
        }
        if (verb === "session_transcript") {
          if (args?.sessionId !== authB.sessionId) {
            return {
              events: [savedHook(authA, 1, { kind: "text", data: { text: "A hello" } })],
              head: { root_id: `file-${authA.sessionId}`, revision: 1 },
              cursors: { before: null, after: { row_id: "ca1" } },
              has_before: false,
              has_after: false,
              mode: "replace",
            };
          }
          if (phase === "initial") {
            return {
              events: savedHead,
              head: { root_id: `file-${authB.sessionId}`, revision: 3 },
              cursors: { before: null, after: { row_id: "c3" } },
              has_before: false,
              has_after: false,
              mode: "replace",
            };
          }
          if (phase === "reopen_unrelated") {
            if (args?.direction === "after") {
              return {
                events: unrelatedAppend,
                head: { root_id: `file-${authB.sessionId}`, revision: 4 },
                cursors: { before: null, after: { row_id: "c4" } },
                has_before: false,
                has_after: false,
                mode: "append",
              };
            }
            return {
              events: [...savedHead, ...unrelatedAppend],
              head: { root_id: `file-${authB.sessionId}`, revision: 4 },
              cursors: { before: null, after: { row_id: "c4" } },
              has_before: false,
              has_after: false,
              mode: "replace",
            };
          }
          if (args?.direction === "after") {
            return {
              events: exactCoverageAppend,
              head: { root_id: `file-${authB.sessionId}`, revision: 7 },
              cursors: { before: null, after: { row_id: "c7" } },
              has_before: false,
              has_after: false,
              mode: "append",
            };
          }
          return {
            events: [...savedHead, ...unrelatedAppend, ...exactCoverageAppend],
            head: { root_id: `file-${authB.sessionId}`, revision: 7 },
            cursors: { before: null, after: { row_id: "c7" } },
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

      // 1. Open B with saved head + unrecorded live reply, then park B by switching to A
      //    and let the 60s observer TTL expire (observe_stop) while keeping the parked lane.
      const releaseB1 = ui.retainSessionObserver("beta", authB.sessionId, authB);
      await ui.bootstrapSession("beta", authB.sessionId, true, authB);
      releaseB1();
      await Promise.resolve();

      const releaseA = ui.retainSessionObserver("alpha", authA.sessionId, authA);
      await ui.bootstrapSession("alpha", authA.sessionId, true, authA);
      await vi.advanceTimersByTimeAsync(61_000);

      // 2. Reopen B with an unrelated PACT append and held / failed / unchanged observe.
      phase = "reopen_unrelated";
      releaseA();
      await Promise.resolve();
      const releaseB2 = ui.retainSessionObserver("beta", authB.sessionId, authB);
      const reopenPromise = ui.bootstrapSession("beta", authB.sessionId, true, authB);
      try {
        if (observeMode === "held") {
          // Allow boundedObserve timeout (1750ms) to settle early PACT paint while observe_tail remains held.
          await vi.advanceTimersByTimeAsync(1_800);
          const earlyBodies = ui
            .sessionConversationRows("beta", "Supervisor", authB)
            .map((row) => row.body);
          expect(earlyBodies).toContain("Unrelated PACT append");
          expect(earlyBodies).toContain("Unrecorded live reply still lagging PACT");
          // Release held observe as unchanged and confirm reply remains preserved.
          heldObserve.resolve?.({
            events: [],
            live: true,
            activityLive: true,
            turnActive: false,
            tailRevision: "tail-rev-1",
            tailUnchanged: true,
            sourceGeneration: "gen-1",
          });
          await reopenPromise;
        } else {
          await reopenPromise;
        }

        const reopenedBodies = ui
          .sessionConversationRows("beta", "Supervisor", authB)
          .map((row) => row.body);
        expect(reopenedBodies).toContain("Unrelated PACT append");
        expect(reopenedBodies).toContain("Unrecorded live reply still lagging PACT");

        // 3. Exact PACT coverage later arrives for unrecordedReply plus a newer reply.
        phase = "exact_coverage";
        await ui.bootstrapSession("beta", authB.sessionId, false, authB);
        const coveredBodies = ui
          .sessionConversationRows("beta", "Supervisor", authB)
          .map((row) => row.body);
        expect(
          coveredBodies.filter((body) => body === "Unrecorded live reply still lagging PACT"),
        ).toHaveLength(1);
        expect(coveredBodies.at(-1)).toBe("Newer reply after exact coverage");
      } finally {
        heldObserve.resolve?.({
          events: [],
          live: false,
          activityLive: false,
          sourceGeneration: "gen-1",
        });
        releaseB2();
      }
    });
  }

  it("chat-switch: observe_stop carries observerEpoch so a delayed stop from closing B cannot kill a reopened B observer", async () => {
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
          localOperatorName: "Supervisor",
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

  it("chat-switch negative control: preserves live WS pushes received on parked warm lanes", async () => {
    vi.useFakeTimers();
    const listeners = new Map<string, Set<(event: unknown) => void>>();
    const emit = (channel: string, payload: unknown) => {
      for (const cb of listeners.get(channel) ?? []) cb(payload);
    };

    const savedB = [
      savedHook(authB, 1, { kind: "user_input", data: { text: "B prompt 1", clientMessageId: "cm-1" } }),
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
          localOperatorName: "Supervisor",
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
      if (verb === "session_transcript_cached") return null;
      if (verb === "session_transcript") {
        if (args?.sessionId === authB.sessionId) {
          if (args?.direction === "after") {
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
            events: savedB,
            head: { root_id: `file-${authB.sessionId}`, revision: 1 },
            cursors: { before: null, after: { row_id: "c1" } },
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

    const releaseB1 = ui.retainSessionObserver("beta", authB.sessionId, authB);
    await ui.bootstrapSession("beta", authB.sessionId, true, authB);
    // Mark B actively turning so desktop keeps this unrecorded lane parked as the sole copy.
    ui.sessionStream.apply({
      session: ui.sessionLaneKey("beta", authB),
      runtimeSessionId: authB.sessionId,
      op: "turn_active",
      turnActive: true,
    });
    releaseB1();
    await Promise.resolve();

    emit("session-stream", {
      session: "beta",
      gateway,
      agentId: authB.agentId,
      runtimeSessionId: authB.sessionId,
      sourceGeneration: "gen-1",
      op: "upsert",
      row: liveText("live-parked-push", "Live push while B was parked", 1_700_000_009_000),
    });
    await vi.advanceTimersByTimeAsync(20);

    const releaseB2 = ui.retainSessionObserver("beta", authB.sessionId, authB);
    await ui.bootstrapSession("beta", authB.sessionId, true, authB);
    try {
      const bodies = ui
        .sessionConversationRows("beta", "Supervisor", authB)
        .map((row) => row.body);
      expect(bodies).toContain("Live push while B was parked");
    } finally {
      releaseB2();
    }
  });

  it("unanchored chat-switch (evicted >100-row lane): preserves unanchored cached live rows causally before newer saved rows so newer messages render at the bottom", async () => {
    vi.useFakeTimers();
    const listeners = new Map<string, Set<(event: unknown) => void>>();
    const emit = (channel: string, payload: unknown) => {
      for (const cb of listeners.get(channel) ?? []) cb(payload);
    };

    // Saved rows deliberately omit itemId/occurrenceId so oldLiveB has NO exact anchor.
    const oldSavedB = Array.from({ length: 110 }, (_, idx) => {
      const rev = idx + 1;
      return savedHook(authB, rev, {
        kind: "text",
        data: { text: `B old saved message ${rev}` },
      });
    });
    const oldLiveB = [
      liveText("live-unanchored-109", "B old cached live message 109", 1_700_000_109_000),
      liveText("live-unanchored-110", "B old cached live message 110", 1_700_000_110_000),
    ];
    let bReceivedWhileAway = false;
    const newSavedWhileAwayB = [
      savedHook(authB, 111, {
        kind: "user_input",
        data: { text: "New prompt while Supervisor was on A", clientMessageId: "cm-unanchored-111" },
      }),
      savedHook(authB, 112, {
        kind: "text",
        data: { text: "B brand-new reply while Supervisor was on A" },
      }),
      savedHook(authB, 113, { kind: "turn_end", data: {} }),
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
          localOperatorName: "Supervisor",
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
        if (args?.sessionId === authB.sessionId) {
          return {
            events: bReceivedWhileAway ? [] : oldLiveB,
            live: true,
            activityLive: true,
            turnActive: false,
            tailRevision: bReceivedWhileAway ? "tail-b-fresh-empty" : "tail-b-old",
            sourceGeneration: "gen-1",
          };
        }
        return { events: [], live: true, activityLive: true, turnActive: false, sourceGeneration: "gen-1" };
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

    const releaseB1 = ui.retainSessionObserver("beta", authB.sessionId, authB);
    await ui.bootstrapSession("beta", authB.sessionId, true, authB);
    releaseB1();
    await Promise.resolve();

    const releaseA = ui.retainSessionObserver("alpha", authA.sessionId, authA);
    await ui.bootstrapSession("alpha", authA.sessionId, true, authA);
    bReceivedWhileAway = true;

    releaseA();
    await Promise.resolve();
    const releaseB2 = ui.retainSessionObserver("beta", authB.sessionId, authB);
    await ui.bootstrapSession("beta", authB.sessionId, true, authB);
    try {
      const renderedBodies = ui
        .sessionConversationRows("beta", "Supervisor", authB)
        .map((row) => row.body);

      // Newer saved messages render at the bottom (not buried above old rows).
      expect(renderedBodies.at(-1)).toBe("B brand-new reply while Supervisor was on A");
      expect(renderedBodies.at(-2)).toBe("New prompt while Supervisor was on A");
      // Direct PACT reload replaces the evicted lane directly from PACT without
      // injecting stale SQLite session_transcript_cached rows.
      expect(renderedBodies.join("\n")).toContain("B old saved message 110");
      expect(invoke.mock.calls.some(([verb]) => verb === "session_transcript_cached")).toBe(false);

      // Post-switch live WS push renders at the very bottom.
      emit("session-stream", {
        session: "beta",
        gateway,
        agentId: authB.agentId,
        runtimeSessionId: authB.sessionId,
        sourceGeneration: "gen-1",
        op: "upsert",
        row: liveText("live-post-switch-unanchored", "B fresh live push after unanchored switch", 1_700_000_200_000),
      });
      await vi.advanceTimersByTimeAsync(20);
      const afterPushBodies = ui
        .sessionConversationRows("beta", "Supervisor", authB)
        .map((row) => row.body);
      expect(afterPushBodies.at(-1)).toBe("B fresh live push after unanchored switch");
    } finally {
      releaseB2();
    }
  });

  it("unanchored chat-switch (warm lane after 60s observe_stop TTL): preserves unanchored prior live reply before newer saved rows", async () => {
    vi.useFakeTimers();

    const oldSavedB = [
      savedHook(authB, 1, { kind: "user_input", data: { text: "B old prompt", clientMessageId: "cm-1" } }),
      savedHook(authB, 2, { kind: "text", data: { text: "B old saved reply" } }),
      savedHook(authB, 3, { kind: "turn_end", data: {} }),
    ];
    const oldLiveB = [
      liveText("live-warm-unanchored", "B old live reply before close", 1_700_000_002_000),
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
          localOperatorName: "Supervisor",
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
          if (args?.direction === "after") {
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
            events: [...oldSavedB, ...newSavedWhileAwayB],
            head: { root_id: `file-${authB.sessionId}`, revision: 6 },
            cursors: { before: null, after: { row_id: "c6" } },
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
      events: { on: () => () => {} },
      storage: { get: (_k: string, f: unknown) => f, set: async () => {} },
      fail: vi.fn(),
    } as unknown as PluginContext;

    const ui = new NexusUi(ctx);
    instances.push(ui);
    await ui.store.refresh();

    const releaseB1 = ui.retainSessionObserver("beta", authB.sessionId, authB);
    await ui.bootstrapSession("beta", authB.sessionId, true, authB);
    releaseB1();
    await Promise.resolve();

    const releaseA = ui.retainSessionObserver("alpha", authA.sessionId, authA);
    await ui.bootstrapSession("alpha", authA.sessionId, true, authA);
    await vi.advanceTimersByTimeAsync(61_000);
    bReceivedWhileAway = true;

    releaseA();
    await Promise.resolve();
    const releaseB2 = ui.retainSessionObserver("beta", authB.sessionId, authB);
    await ui.bootstrapSession("beta", authB.sessionId, true, authB);
    try {
      const renderedBodies = ui
        .sessionConversationRows("beta", "Supervisor", authB)
        .map((row) => row.body);
      expect(renderedBodies.at(-1)).toBe("B new reply after TTL");
      expect(renderedBodies.at(-2)).toBe("B new prompt after TTL");
      const oldLiveIdx = renderedBodies.indexOf("B old live reply before close");
      const newPromptIdx = renderedBodies.indexOf("B new prompt after TTL");
      expect(oldLiveIdx).toBeGreaterThanOrEqual(0);
      expect(oldLiveIdx).toBeLessThan(newPromptIdx);
    } finally {
      releaseB2();
    }
  });

  it("unanchored chat-switch (anchorOnly cache + fresh replace page): orders stale cached live row before fresh saved window without deleting it", async () => {
    vi.useFakeTimers();

    const staleAnchorOnlyLive = [
      liveText("live-anchor-only-stale", "Stale live row from anchorOnly cache", 1_700_000_050_000),
    ];
    const freshSavedPage = [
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
          localOperatorName: "Supervisor",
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
      if (verb === "session_transcript_cached") {
        return {
          events: [],
          liveEvents: staleAnchorOnlyLive,
          head: null,
          cursors: { before: null, after: null },
          has_before: false,
          has_after: false,
          tailRevision: "tail-anchor-only-old",
          viewer,
        };
      }
      if (verb === "observe_tail") {
        return {
          events: [],
          live: true,
          activityLive: true,
          turnActive: false,
          tailRevision: "tail-fresh-after-replace",
          sourceGeneration: "gen-1",
        };
      }
      if (verb === "session_transcript") {
        return {
          events: freshSavedPage,
          head: { root_id: `file-${authB.sessionId}`, revision: 203 },
          cursors: { before: null, after: { row_id: "c203" } },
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

    const releaseB = ui.retainSessionObserver("beta", authB.sessionId, authB);
    await ui.bootstrapSession("beta", authB.sessionId, true, authB);
    try {
      const renderedBodies = ui
        .sessionConversationRows("beta", "Supervisor", authB)
        .map((row) => row.body);
      expect(renderedBodies.at(-1)).toBe("Fresh saved reply 202");
      expect(renderedBodies.at(-2)).toBe("Fresh saved prompt 201");
      // direct PACT load never injects stale SQLite cache rows on desktop cold open.
      expect(renderedBodies).not.toContain("Stale live row from anchorOnly cache");
      expect(invoke.mock.calls.some(([verb]) => verb === "session_transcript_cached")).toBe(false);
    } finally {
      releaseB();
    }
  });

  it("chat-switch recovery control (fresh empty observe): preserves unrecorded reply on unrelated append, keeps newer append at bottom, and anchors cleanly when exact coverage arrives", async () => {
    vi.useFakeTimers();

    const savedHead = [
      savedHook(authB, 1, { kind: "user_input", data: { text: "Prompt 1", clientMessageId: "cm-1" } }),
      savedHook(authB, 2, { kind: "text", data: { text: "Recorded reply 1", itemId: "msg-recorded-1", occurrenceId: "occ-recorded-1" } }),
      savedHook(authB, 3, { kind: "turn_end", data: {} }),
    ];
    const unrecordedReply = liveText(
      "msg-unrecorded-fresh",
      "Unrecorded live reply preserved across fresh empty tail",
      1_700_000_010_000,
      "agent",
      "occ-unrecorded-fresh",
    );
    const unrelatedAppend = [
      savedHook(authB, 4, { kind: "text", data: { text: "Unrelated PACT append", itemId: "msg-unrelated-4", occurrenceId: "occ-unrelated-4" } }),
    ];
    const exactCoverageAppend = [
      savedHook(authB, 5, {
        kind: "text",
        data: {
          text: "Unrecorded live reply preserved across fresh empty tail",
          itemId: "msg-unrecorded-fresh",
          occurrenceId: "occ-unrecorded-fresh",
        },
      }),
      savedHook(authB, 6, { kind: "turn_end", data: {} }),
      savedHook(authB, 7, { kind: "text", data: { text: "Newer reply after exact coverage", itemId: "msg-after-7", occurrenceId: "occ-after-7" } }),
    ];

    let phase: "initial" | "reopen_unrelated" | "exact_coverage" = "initial";
    const invoke = vi.fn(async (verb: string, args?: Record<string, unknown>) => {
      if (verb === "status") {
        return {
          configured: true,
          connected: true,
          writeAuthenticated: true,
          gatewayUrl: gateway,
          recordingMode: "gateway",
          sourceGeneration: "gen-1",
          localOperatorName: "Supervisor",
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
      if (verb === "queue_snapshot") return { sessionId: args?.sessionId, commands: [], sourceGeneration: "gen-1" };
      if (verb === "submission_recovery") return { sessionId: args?.sessionId, sourceGeneration: "gen-1", entries: [], dismissed: [] };
      if (verb === "observe_stop" || verb === "observe_park") return { ok: true };
      if (verb === "session_transcript_cached") return null;
      if (verb === "observe_tail") {
        if (args?.sessionId !== authB.sessionId) {
          return { events: [], live: true, activityLive: true, turnActive: false, sourceGeneration: "gen-1" };
        }
        return {
          events: phase === "initial" ? [unrecordedReply] : [],
          live: true,
          activityLive: true,
          turnActive: false,
          tailRevision: phase === "initial" ? "tail-rev-1" : "tail-rev-fresh-2",
          sourceGeneration: "gen-1",
        };
      }
      if (verb === "session_transcript") {
        if (args?.sessionId !== authB.sessionId) {
          return {
            events: [savedHook(authA, 1, { kind: "text", data: { text: "A hello" } })],
            head: { root_id: `file-${authA.sessionId}`, revision: 1 },
            cursors: { before: null, after: { row_id: "ca1" } },
            has_before: false,
            has_after: false,
            mode: "replace",
          };
        }
        if (phase === "initial") {
          return {
            events: savedHead,
            head: { root_id: `file-${authB.sessionId}`, revision: 3 },
            cursors: { before: null, after: { row_id: "c3" } },
            has_before: false,
            has_after: false,
            mode: "replace",
          };
        }
        if (phase === "reopen_unrelated") {
          if (args?.direction === "after") {
            return {
              events: unrelatedAppend,
              head: { root_id: `file-${authB.sessionId}`, revision: 4 },
              cursors: { before: null, after: { row_id: "c4" } },
              has_before: false,
              has_after: false,
              mode: "append",
            };
          }
          return {
            events: [...savedHead, ...unrelatedAppend],
            head: { root_id: `file-${authB.sessionId}`, revision: 4 },
            cursors: { before: null, after: { row_id: "c4" } },
            has_before: false,
            has_after: false,
            mode: "replace",
          };
        }
        if (args?.direction === "after") {
          return {
            events: exactCoverageAppend,
            head: { root_id: `file-${authB.sessionId}`, revision: 7 },
            cursors: { before: null, after: { row_id: "c7" } },
            has_before: false,
            has_after: false,
            mode: "append",
          };
        }
        return {
          events: [...savedHead, ...unrelatedAppend, ...exactCoverageAppend],
          head: { root_id: `file-${authB.sessionId}`, revision: 7 },
          cursors: { before: null, after: { row_id: "c7" } },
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

    const releaseB1 = ui.retainSessionObserver("beta", authB.sessionId, authB);
    await ui.bootstrapSession("beta", authB.sessionId, true, authB);
    releaseB1();
    await Promise.resolve();

    const releaseA = ui.retainSessionObserver("alpha", authA.sessionId, authA);
    await ui.bootstrapSession("alpha", authA.sessionId, true, authA);
    await vi.advanceTimersByTimeAsync(61_000);

    phase = "reopen_unrelated";
    releaseA();
    await Promise.resolve();
    const releaseB2 = ui.retainSessionObserver("beta", authB.sessionId, authB);
    await ui.bootstrapSession("beta", authB.sessionId, true, authB);
    try {
      const reopenedBodies = ui
        .sessionConversationRows("beta", "Supervisor", authB)
        .map((row) => row.body);
      expect(reopenedBodies).toContain("Unrecorded live reply preserved across fresh empty tail");
      expect(reopenedBodies.at(-1)).toBe("Unrelated PACT append");

      phase = "exact_coverage";
      await ui.bootstrapSession("beta", authB.sessionId, false, authB);
      const coveredBodies = ui
        .sessionConversationRows("beta", "Supervisor", authB)
        .map((row) => row.body);
      expect(
        coveredBodies.filter((body) => body === "Unrecorded live reply preserved across fresh empty tail"),
      ).toHaveLength(1);
      expect(coveredBodies.at(-1)).toBe("Newer reply after exact coverage");
    } finally {
      releaseB2();
    }
  });

  it("chat-switch negative control: keeps live reply at bottom when fresh observe_tail still witnesses it", async () => {
    vi.useFakeTimers();

    const savedHead = [
      savedHook(authB, 1, { kind: "user_input", data: { text: "Prompt 1", clientMessageId: "cm-1" } }),
      savedHook(authB, 2, { kind: "text", data: { text: "Recorded reply 1" } }),
      savedHook(authB, 3, { kind: "turn_end", data: {} }),
    ];
    const stillLiveReply = liveText(
      "msg-still-live",
      "Live reply still witnessed by fresh observe_tail",
      1_700_000_010_000,
    );
    const laggingPromptAppend = [
      savedHook(authB, 4, { kind: "user_input", data: { text: "Prompt 2 lagging into PACT", clientMessageId: "cm-2" } }),
    ];
    let phase: "initial" | "reopen" = "initial";

    const invoke = vi.fn(async (verb: string, args?: Record<string, unknown>) => {
      if (verb === "status") {
        return {
          configured: true,
          connected: true,
          writeAuthenticated: true,
          gatewayUrl: gateway,
          recordingMode: "gateway",
          sourceGeneration: "gen-1",
          localOperatorName: "Supervisor",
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
      if (verb === "queue_snapshot") return { sessionId: args?.sessionId, commands: [], sourceGeneration: "gen-1" };
      if (verb === "submission_recovery") return { sessionId: args?.sessionId, sourceGeneration: "gen-1", entries: [], dismissed: [] };
      if (verb === "observe_stop" || verb === "observe_park") return { ok: true };
      if (verb === "session_transcript_cached") return null;
      if (verb === "observe_tail") {
        if (args?.sessionId !== authB.sessionId) {
          return { events: [], live: true, activityLive: true, turnActive: false, sourceGeneration: "gen-1" };
        }
        return {
          events: [stillLiveReply],
          live: true,
          activityLive: true,
          turnActive: false,
          tailRevision: phase === "initial" ? "tail-1" : "tail-2",
          sourceGeneration: "gen-1",
        };
      }
      if (verb === "session_transcript") {
        if (args?.sessionId !== authB.sessionId) {
          return {
            events: [savedHook(authA, 1, { kind: "text", data: { text: "A hello" } })],
            head: { root_id: `file-${authA.sessionId}`, revision: 1 },
            cursors: { before: null, after: { row_id: "ca1" } },
            has_before: false,
            has_after: false,
            mode: "replace",
          };
        }
        if (phase === "initial") {
          return {
            events: savedHead,
            head: { root_id: `file-${authB.sessionId}`, revision: 3 },
            cursors: { before: null, after: { row_id: "c3" } },
            has_before: false,
            has_after: false,
            mode: "replace",
          };
        }
        if (args?.direction === "after") {
          return {
            events: laggingPromptAppend,
            head: { root_id: `file-${authB.sessionId}`, revision: 4 },
            cursors: { before: null, after: { row_id: "c4" } },
            has_before: false,
            has_after: false,
            mode: "append",
          };
        }
        return {
          events: [...savedHead, ...laggingPromptAppend],
          head: { root_id: `file-${authB.sessionId}`, revision: 4 },
          cursors: { before: null, after: { row_id: "c4" } },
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

    const releaseB1 = ui.retainSessionObserver("beta", authB.sessionId, authB);
    await ui.bootstrapSession("beta", authB.sessionId, true, authB);
    releaseB1();
    await Promise.resolve();

    phase = "reopen";
    const releaseB2 = ui.retainSessionObserver("beta", authB.sessionId, authB);
    await ui.bootstrapSession("beta", authB.sessionId, true, authB);
    try {
      const bodies = ui
        .sessionConversationRows("beta", "Supervisor", authB)
        .map((row) => row.body);
      expect(bodies.at(-2)).toBe("Prompt 2 lagging into PACT");
      expect(bodies.at(-1)).toBe("Live reply still witnessed by fresh observe_tail");
    } finally {
      releaseB2();
    }
  });
});
