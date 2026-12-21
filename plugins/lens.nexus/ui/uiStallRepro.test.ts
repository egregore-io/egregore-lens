// @vitest-environment jsdom
// failing repros on Lens main (f6db13a3f, including Worker's 9de8a2752):
// Proves concrete mechanisms where Lens rail and/or chat stop updating completely
// until a Ctrl+R reload.
import { fleetLanesFrom } from "./nexusLanes.testShim";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PluginContext } from "./plugin-api";
import { NexusUi } from "./runtime";

const gateway = "http://127.0.0.1:4100";
const localAgent = { agentId: "a_s_planner", sessionId: "s_planner" };
const instances: NexusUi[] = [];

afterEach(() => {
  instances.splice(0).forEach((ui) => ui.dispose());
  vi.useRealTimers();
});

type Doc = { kind: string; data: Record<string, unknown> };

function saved(
  binding: { agentId: string; sessionId: string },
  revision: number,
  document: Doc,
  when = 0,
) {
  const id = `nexus-hook:v1:${binding.sessionId}:${revision}`;
  return {
    id,
    occurrenceId: id,
    messageId: null,
    role: "evidence",
    when,
    tool: null,
    text: `Saved evidence · ${document.kind}`,
    evidence: {
      binding: { gateway, ...binding },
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
            binding: { gateway, ...binding },
            event: { document },
          },
        },
      },
    },
  };
}

function page(
  binding: { agentId: string; sessionId: string },
  events: unknown[],
  revision: number,
  after: string | null = null,
) {
  return {
    events,
    head: { root_id: `file-${binding.sessionId}`, revision },
    cursors: { before: null, after: after ? { row_id: after } : null },
    has_before: false,
    has_after: false,
  };
}

async function advance(ms: number) {
  for (let left = ms; left > 0; left -= 1_000) {
    await vi.advanceTimersByTimeAsync(Math.min(1_000, left));
  }
}

describe("Lens main UI stall-until-reload reproductions", () => {
  it("local chat keeps polling and receives new replies after backend token-rotation stale-scope error", async () => {
    vi.useFakeTimers();
    const replies: Array<unknown | Error> = [
      page(
        localAgent,
        [
          saved(localAgent, 1, { kind: "text", data: { text: "initial reply" } }, 10),
          saved(localAgent, 2, { kind: "turn_end", data: {} }, 11),
        ],
        2,
        "c2",
      ),
      // Exact error raised by backend.py:3722 / 1932 when a 2s history poll races
      // the 14.5-minute local-operator token rotation (not in STALE_SOURCE_READ_MARKERS).
      new Error("Gateway or operator changed; discard stale lane read"),
      page(
        localAgent,
        [
          saved(localAgent, 1, { kind: "text", data: { text: "initial reply" } }, 10),
          saved(localAgent, 2, { kind: "turn_end", data: {} }, 11),
          saved(localAgent, 3, { kind: "text", data: { text: "reply after rotation" } }, 20),
          saved(localAgent, 4, { kind: "turn_end", data: {} }, 21),
        ],
        4,
        "c4",
      ),
    ];
    let transcriptReads = 0;
    const invoke = vi.fn(async (verb: string, args?: Record<string, unknown>) => {
      if (verb === "status") {
        return {
          configured: true,
          connected: true,
          gatewayUrl: gateway,
          recordingMode: "gateway",
          sourceGeneration: "gen-1",
        };
      }
      if (verb === "members") {
        return {
          members: [{ name: "planner", ...localAgent, agent: "claude", presence: "online" }],
        };
      }
      if (verb === "threads") return { threads: [] };
      if (verb === "queue_snapshot") return { sessionId: args?.sessionId, commands: [] };
      if (verb === "observe_tail") return { live: true, turnActive: false, events: [] };
      if (verb === "session_transcript") {
        const reply = replies[Math.min(transcriptReads, replies.length - 1)];
        transcriptReads += 1;
        if (reply instanceof Error) throw reply;
        return reply;
      }
      if (verb === "submission_recovery") {
        return { sessionId: args?.sessionId, sourceGeneration: "gen-1", entries: [], dismissed: [] };
      }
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
      storage: { get: (_k: string, f: unknown) => f, set: async () => {} },
      fail: vi.fn(),
    } as unknown as PluginContext;
    const ui = new NexusUi(ctx);
    instances.push(ui);

    await ui.store.refresh();
    const release = ui.retainSessionObserver("planner", localAgent.sessionId, localAgent);
    await ui.bootstrapSession("planner", localAgent.sessionId, true, localAgent);
    await vi.advanceTimersByTimeAsync(0);
    try {
      // Push-driven read #2 hits the token-rotation stale-scope error; the bounded
      // quiet retry runs read #3 automatically and paints rev=2 without polling.
      listeners.get("session-stream")?.({
        session: "planner",
        gateway,
        agentId: localAgent.agentId,
        runtimeSessionId: localAgent.sessionId,
        op: "transcript_updated",
        latestSeq: 1,
      });
      await advance(2_000);
      const bodies = ui
        .sessionConversationRows("planner", "Supervisor", localAgent)
        .map((row) => row.body);
      expect(transcriptReads).toBeGreaterThanOrEqual(3);
      expect(bodies).toContain("reply after rotation");
    } finally {
      release();
    }
  });

  it("non-transport status() timeout in NexusStore.refreshOnce() auto-recovers rail and chat without Ctrl+R", async () => {
    vi.useFakeTimers();
    const listeners = new Map<string, Set<(event: unknown) => void>>();
    const emit = (channel: string, payload: unknown) => {
      for (const cb of listeners.get(channel) ?? []) cb(payload);
    };
    let failNextStatus = false;
    let statusCalls = 0;
    const invoke = vi.fn(async (verb: string, args?: Record<string, unknown>) => {
      if (verb === "status") {
        statusCalls += 1;
        if (failNextStatus) {
          failNextStatus = false;
          throw new Error("Electron bridge invoke timed out after 30s");
        }
        return {
          configured: true,
          connected: true,
          gatewayUrl: gateway,
          recordingMode: "gateway",
          sourceGeneration: "gen-1",
        };
      }
      if (verb === "members") {
        return {
          members: [{ name: "planner", ...localAgent, agent: "claude", presence: "online" }],
        };
      }
      if (verb === "threads") return { threads: [] };
      if (verb === "queue_snapshot") return { sessionId: args?.sessionId, commands: [] };
      if (verb === "observe_tail") return { live: true, turnActive: false, events: [] };
      if (verb === "session_transcript") return page(localAgent, [], 0);
      if (verb === "submission_recovery") {
        return { sessionId: args?.sessionId, sourceGeneration: "gen-1", entries: [], dismissed: [] };
      }
      return {};
    });
    const events = {
      on: (channel: string, cb: (event: unknown) => void) => {
        const set = listeners.get(channel) ?? new Set();
        set.add(cb);
        listeners.set(channel, set);
        return () => set.delete(cb);
      },
    };
    const ctx = {
      backend: { invoke },
      events,
      lanes: fleetLanesFrom(events),
      storage: { get: (_k: string, f: unknown) => f, set: async () => {} },
      fail: vi.fn(),
    } as unknown as PluginContext;
    const ui = new NexusUi(ctx);
    instances.push(ui);

    await ui.store.refresh();
    expect(ui.store.getSnapshot().status?.connected).toBe(true);
    const release = ui.retainSessionObserver("planner", localAgent.sessionId, localAgent);
    await ui.bootstrapSession("planner", localAgent.sessionId, true, localAgent);
    await vi.advanceTimersByTimeAsync(0);
    try {
      // One transient non-transport status() failure (e.g. 30s bridge timeout).
      failNextStatus = true;
      await ui.store.refresh();
      const callsAtFailure = statusCalls;

      // Advance well past any retry backoff; NexusUi should auto-recover without reload.
      await advance(35_000);
      expect(statusCalls).toBeGreaterThan(callsAtFailure);
      expect(ui.store.getSnapshot().status?.connected).toBe(true);

      // Live rail presence event carrying gatewayUrl must not be silently dropped.
      emit("fleet", {
        kind: "agent_lifecycle",
        lifecycle: "status",
        gatewayUrl: gateway,
        sessionId: localAgent.sessionId,
        data: { presence: "offline" },
      });
      expect(
        ui.store.getSnapshot().members.find((m) => m.sessionId === localAgent.sessionId)?.presence,
      ).toBe("offline");
    } finally {
      release();
    }
  });
});
