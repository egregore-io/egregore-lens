// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PluginContext } from "./plugin-api";
import { NexusUi } from "./runtime";

const GATEWAY = "http://127.0.0.1:4100";
const LANE = { agentId: "a_planner", sessionId: "s_planner" };
const instances: NexusUi[] = [];

afterEach(() => {
  instances.splice(0).forEach((ui) => ui.dispose());
  vi.useRealTimers();
});

function setup() {
  vi.useFakeTimers();
  const listeners = new Map<string, (payload: unknown) => void>();
  const invoke = vi.fn(async (verb: string): Promise<unknown> => {
    if (verb === "status") {
      return {
        configured: true,
        connected: true,
        gatewayUrl: GATEWAY,
        recordingMode: "gateway",
      };
    }
    if (verb === "members") {
      return {
        members: [{ name: "planner", ...LANE, agent: "claude", presence: "working" }],
      };
    }
    if (verb === "threads") return { threads: [] };
    if (verb === "queue_snapshot") {
      return {
        sessionId: LANE.sessionId,
        commands: [],
        sourceGeneration: "gen-1",
        sequence: 1,
        revision: 1,
      };
    }
    if (verb === "observe_tail") {
      return { events: [], turnActive: true, live: true, activityLive: true };
    }
    if (verb === "session_transcript") {
      return { events: [], head: null, cursors: {}, has_before: false, has_after: false };
    }
    if (verb === "native_submissions") {
      return { sessionId: LANE.sessionId, matched: [] };
    }
    if (verb === "submission_recovery") {
      return { sessionId: LANE.sessionId, sourceGeneration: "gen-1", entries: [], dismissed: [] };
    }
    return {};
  });

  const ctx = {
    backend: { invoke },
    events: {
      on: (stream: string, listener: (payload: unknown) => void) => {
        listeners.set(stream, listener);
        return () => {
          listeners.delete(stream);
        };
      },
    },
    storage: { get: (_key: string, fallback: unknown) => fallback, set: async () => {} },
    fail: vi.fn(),
  } as unknown as PluginContext;

  const ui = new NexusUi(ctx);
  instances.push(ui);

  const emit = (payload: Record<string, unknown>) => {
    listeners.get("session-stream")?.({
      session: "planner",
      gateway: GATEWAY,
      agentId: LANE.agentId,
      runtimeSessionId: LANE.sessionId,
      sourceGeneration: "gen-1",
      ...payload,
    });
  };

  const flush = async (ms = 20) => {
    await vi.advanceTimersByTimeAsync(ms);
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
  };

  const openSession = async () => {
    await ui.store.refresh();
    const unobserve = ui.retainSessionObserver("planner", LANE.sessionId, LANE);
    await ui.bootstrapSession("planner", LANE.sessionId, true, LANE);
    await flush();
    return unobserve;
  };

  return { ui, emit, flush, openSession };
}

describe("headed agent TUI input queue mirrors in Lens queue", () => {
  it("retains completed+nativeQueued prompts in queueProjection across empty snapshots and hides them from Sent transcript until retired", async () => {
    const { ui, emit, flush, openSession } = setup();
    const unobserve = await openSession();

    const now = Date.now();
    ui.markQueueSaving("planner", "queued in claude tui", "cm-tray-1", LANE);
    emit({
      op: "queue_transition",
      queueSequence: 5,
      command: {
        commandId: "cmd-tray-1",
        clientMessageId: "cm-tray-1",
        sessionId: LANE.sessionId,
        text: "queued in claude tui",
        state: "completed",
        nativeQueued: true,
        sequence: 5,
        revision: 2,
        createdAt: now,
        correlationOwned: true,
      },
    });
    await flush();

    // Must remain mirrored in queueProjection as native_queued (not dropped by isCompletedByNexus).
    const proj1 = ui.queueProjection("planner", LANE);
    expect(proj1.messages).toHaveLength(1);
    expect(proj1.messages[0]).toMatchObject({
      commandId: "cmd-tray-1",
      clientMessageId: "cm-tray-1",
      content: "queued in claude tui",
      deliveryEvidence: "native_queued",
    });

    // Must NOT be prematurely projected as a Sent bubble in the transcript while still queued in TUI.
    const rowsWhileQueued = ui.sessionConversationRows("planner", "Supervisor", LANE);
    expect(rowsWhileQueued.some((r) => r.body === "queued in claude tui")).toBe(false);

    // Subsequent empty queue_snapshot must retain the unretired nativeQueued command.
    emit({
      op: "queue_snapshot",
      queueSequence: 6,
      queueRevision: 6,
      commands: [],
    });
    await flush();

    const projAfterSnapshot = ui.queueProjection("planner", LANE);
    expect(projAfterSnapshot.messages).toHaveLength(1);
    expect(projAfterSnapshot.messages[0]?.commandId).toBe("cmd-tray-1");

    // Once the agent's TUI actually submits the prompt, the matching native user_input retires it from queueProjection.
    emit({
      op: "upsert",
      sourceSeq: 10,
      row: {
        id: "r_tray_1",
        role: "operator",
        text: "queued in claude tui",
        when: now + 1_000,
        messageId: "cm-tray-1",
      },
    });
    await flush();

    expect(ui.queueProjection("planner", LANE).messages).toHaveLength(0);
    const rowsAfterSubmit = ui.sessionConversationRows("planner", "Supervisor", LANE);
    expect(rowsAfterSubmit.some((r) => r.body === "queued in claude tui")).toBe(true);
    unobserve();
  });

  it("still clears non-nativeQueued completed prompts from Dispatching immediately", async () => {
    const { ui, emit, flush, openSession } = setup();
    const unobserve = await openSession();

    ui.markQueueSaving("planner", "submitted immediately", "cm-tray-2", LANE);
    emit({
      op: "queue_transition",
      queueSequence: 7,
      command: {
        commandId: "cmd-tray-2",
        clientMessageId: "cm-tray-2",
        sessionId: LANE.sessionId,
        text: "submitted immediately",
        state: "completed",
        sequence: 7,
        revision: 2,
        createdAt: Date.now(),
        correlationOwned: true,
      },
    });
    await flush();

    expect(ui.queueProjection("planner", LANE).messages).toHaveLength(0);
    const rows = ui.sessionConversationRows("planner", "Supervisor", LANE);
    expect(rows.some((r) => r.body === "submitted immediately")).toBe(true);
    unobserve();
  });
});
