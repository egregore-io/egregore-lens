// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PluginContext } from "./plugin-api";
import { NexusUi } from "./runtime";

const GATEWAY = "http://127.0.0.1:4100";
const LANE = { agentId: "a_coordinator", sessionId: "s_coordinator" };
const instances: NexusUi[] = [];

afterEach(() => {
  instances.splice(0).forEach((ui) => ui.dispose());
  vi.useRealTimers();
});

function setup(options?: {
  promptHandler?: (args: Record<string, unknown>) => unknown;
}) {
  vi.useFakeTimers();
  const listeners = new Map<string, (payload: unknown) => void>();
  const promptsSent: Array<{ message: string; clientMessageId?: string }> = [];
  let snapshotCommands: unknown[] = [];
  let snapshotSeq = 1;

  const invoke = vi.fn(async (verb: string, args?: Record<string, unknown>): Promise<unknown> => {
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
        members: [{ name: "coordinator", ...LANE, agent: "claude", presence: "working" }],
      };
    }
    if (verb === "threads") return { threads: [] };
    if (verb === "queue_snapshot") {
      return {
        sessionId: LANE.sessionId,
        commands: snapshotCommands,
        sourceGeneration: "gen-1",
        sequence: snapshotSeq,
        revision: snapshotSeq,
      };
    }
    if (verb === "observe_tail") {
      return { events: [], turnActive: false, live: true, activityLive: true };
    }
    if (verb === "session_transcript") {
      return { events: [], head: null, cursors: {}, has_before: false, has_after: false };
    }
    if (verb === "native_submissions") {
      // Simulate the real-world failure mode: native_submissions never matches!
      return { sessionId: LANE.sessionId, matched: [] };
    }
    if (verb === "submission_recovery") {
      return { sessionId: LANE.sessionId, sourceGeneration: "gen-1", entries: [], dismissed: [] };
    }
    if (verb === "prompt") {
      const entry = {
        message: String(args?.message ?? ""),
        clientMessageId: typeof args?.clientMessageId === "string" ? args.clientMessageId : undefined,
      };
      promptsSent.push(entry);
      if (options?.promptHandler) {
        return options.promptHandler(args ?? {});
      }
      return {
        disposition: "acknowledged",
        accepted: true,
        sessionId: LANE.sessionId,
        clientMessageId: entry.clientMessageId,
      };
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
      session: "coordinator",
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
    const unobserve = ui.retainSessionObserver("coordinator", LANE.sessionId, LANE);
    await ui.bootstrapSession("coordinator", LANE.sessionId, true, LANE);
    await flush();
    return unobserve;
  };

  return {
    ui,
    invoke,
    emit,
    flush,
    openSession,
    promptsSent,
    setSnapshot: (cmds: unknown[], seq: number) => {
      snapshotCommands = cmds;
      snapshotSeq = seq;
    },
  };
}

describe("Immediate send and clear-on-accept/deliver (no stuck Dispatching)", () => {
  it("keeps a completed nativeQueued prompt mirrored in the queue until native submission retires it", async () => {
    const { ui, emit, flush, openSession } = setup();
    const unobserve = await openSession();

    // Agent is mid-turn; Operator sends from Lens, then Nexus marks the command completed with nativeQueued: true
    // because the headed harness (e.g. Claude) queued it inside its own TUI input queue.
    emit({ op: "turn_active", turnActive: true });
    ui.markQueueSaving("coordinator", "first message while working", "cm-1", LANE);
    emit({
      op: "queue_transition",
      queueSequence: 5,
      command: {
        commandId: "cmd-1",
        clientMessageId: "cm-1",
        sessionId: LANE.sessionId,
        text: "first message while working",
        state: "completed",
        nativeQueued: true,
        sequence: 5,
        revision: 2,
        createdAt: 10_000,
        correlationOwned: true,
      },
    });
    await flush();

    // must remain mirrored in queueProjection as native_queued (and NOT injected as Sent in transcript)
    // until the agent's TUI actually submits it.
    const proj = ui.queueProjection("coordinator", LANE);
    expect(proj.messages).toHaveLength(1);
    expect(proj.messages[0]).toMatchObject({
      commandId: "cmd-1",
      content: "first message while working",
      deliveryEvidence: "native_queued",
    });

    unobserve();
  });

  it("keeps an omitted completed nativeQueued prompt inspectable while observable tray is sending", async () => {
    const { ui, emit, flush, openSession } = setup();
    const unobserve = await openSession();

    emit({
      op: "native_queue_state",
      nativeQueue: {
        sessionId: LANE.sessionId,
        trayObservable: true,
        tray: [],
        trayCount: 0,
        trayMessageCount: 0,
        trayCapacity: 16,
        overflow: [],
        overflowCount: 0,
        sending: true,
        sendNowAvailable: false,
      },
    });
    ui.markQueueSaving("coordinator", "second message", "cm-2", LANE);
    emit({
      op: "queue_transition",
      queueSequence: 6,
      command: {
        commandId: "cmd-2",
        clientMessageId: "cm-2",
        sessionId: LANE.sessionId,
        text: "second message",
        state: "completed",
        nativeQueued: true,
        sequence: 6,
        revision: 2,
        createdAt: 11_000,
        correlationOwned: true,
      },
    });
    await flush();

    const proj = ui.queueProjection("coordinator", LANE);
    expect(proj.messages).toHaveLength(1);
    expect(proj.messages[0]).toMatchObject({
      commandId: "cmd-2",
      content: "second message",
      deliveryEvidence: "native_queued",
    });

    unobserve();
  });

  it("sends immediately while agent is working and clears the Dispatching row as soon as Nexus acknowledges", async () => {
    const { ui, emit, flush, openSession, promptsSent } = setup();
    const unobserve = await openSession();

    emit({ op: "turn_active", turnActive: true });
    await flush();

    await ui.send("session", "coordinator", "urgent note during tool run", {
      clientMessageId: "cm-urgent-1",
      sessionAuthority: LANE,
    });
    await flush();

    // Handed to Nexus immediately, no client-side turn hold.
    expect(promptsSent).toHaveLength(1);
    expect(promptsSent[0]!.message).toBe("urgent note during tool run");

    // Cleared immediately on Nexus acknowledgement — not stuck on Dispatching / Unconfirmed.
    const proj = ui.queueProjection("coordinator", LANE);
    expect(proj.messages).toHaveLength(0);

    unobserve();
  });

  it("clears started/Dispatching rows once the transcript shows the delivered user messages or an empty authoritative snapshot arrives", async () => {
    const { ui, emit, flush, openSession } = setup();
    const unobserve = await openSession();

    // Two messages enter Dispatching (started) while manager is working.
    emit({ op: "turn_active", turnActive: true });
    ui.markQueueSaving("coordinator", "hello one", "cm-disp-1", LANE);
    ui.markQueueSaving("coordinator", "hello two", "cm-disp-2", LANE);
    await flush();

    // Both messages arrive in manager's transcript (UserPromptSubmit fired) and manager goes idle,
    // and Nexus reports an empty queue snapshot (no pending obligations left).
    const deliveredAt = Date.now();
    emit({
      op: "upsert",
      sourceSeq: 10,
      row: {
        id: "user-row-1",
        role: "operator",
        when: deliveredAt,
        text: "hello one",
      },
    });
    emit({
      op: "upsert",
      sourceSeq: 11,
      row: {
        id: "user-row-2",
        role: "operator",
        when: deliveredAt + 100,
        text: "hello two",
      },
    });
    emit({
      op: "queue_snapshot",
      queueSequence: 12,
      queueRevision: 12,
      commands: [],
    });
    emit({ op: "turn_active", turnActive: false });
    await flush();

    // Neither message may remain stuck in 'Dispatching'.
    const proj = ui.queueProjection("coordinator", LANE);
    expect(proj.messages).toHaveLength(0);

    unobserve();
  });

  it("still surfaces rejected_before_submission failures cleanly", async () => {
    const { ui, openSession } = setup({
      promptHandler: (args) => ({
        disposition: "rejected_before_submission",
        sessionId: LANE.sessionId,
        clientMessageId: args.clientMessageId,
        error: "Session is offline",
      }),
    });
    const unobserve = await openSession();

    await expect(
      ui.send("session", "coordinator", "will reject", {
        clientMessageId: "cm-rej-1",
        sessionAuthority: LANE,
      }),
    ).rejects.toThrow("Session is offline");

    unobserve();
  });

  it("does not let an old identical message from 10 minutes ago falsely clear a newly saving send", async () => {
    const { ui, emit, flush, openSession } = setup();
    const unobserve = await openSession();

    const oldWhen = Date.now() - 10 * 60 * 1000;
    emit({
      op: "upsert",
      sourceSeq: 1,
      row: {
        id: "old-ok",
        role: "operator",
        when: oldWhen,
        text: "ok",
      },
    });
    await flush();

    // New send of the same short text while still in-flight (not yet acknowledged).
    ui.markQueueSaving("coordinator", "ok", "cm-new-ok", LANE);
    await flush();

    const proj = ui.queueProjection("coordinator", LANE);
    expect(proj.messages).toHaveLength(1);
    expect(proj.messages[0]!.clientMessageId).toBe("cm-new-ok");

    unobserve();
  });

  it("headed agent mid-turn: sending twice hands both to Nexus immediately, ends Dispatching once in terminal, mirrors harness queue, and dedupes on echo", async () => {
    let seq = 10;
    const { ui, emit, flush, openSession, promptsSent } = setup({
      promptHandler: (args) => {
        seq += 1;
        return {
          disposition: "acknowledged",
          sourceGeneration: "gen-1",
          sessionId: LANE.sessionId,
          clientMessageId: args.clientMessageId,
          receipt: {
            commandId: `cmd-${seq}`,
            clientMessageId: args.clientMessageId,
            sessionId: LANE.sessionId,
            state: "completed",
            revision: 1,
            seq,
          },
        };
      },
    });
    const unobserve = await openSession();

    // Headed Claude agent is mid-turn running tools.
    emit({ op: "turn_active", turnActive: true });
    await flush();

    // Operator sends twice back-to-back while manager is working.
    await ui.send("session", "coordinator", "first mid-turn send", {
      clientMessageId: "cm-mid-1",
      sessionAuthority: LANE,
    });
    await ui.send("session", "coordinator", "second mid-turn send", {
      clientMessageId: "cm-mid-2",
      sessionAuthority: LANE,
    });
    await flush();

    // Both handed to Nexus immediately with zero client-side turn hold.
    expect(promptsSent.map((p) => p.message)).toEqual([
      "first mid-turn send",
      "second mid-turn send",
    ]);

    // Dispatching ends immediately once Nexus completes terminal delivery.
    expect(ui.queueProjection("coordinator", LANE).messages).toHaveLength(0);

    // Both appear immediately as Operator's sent messages in the conversation.
    const sentRows = ui.sessionConversationRows("coordinator", "Principal", LANE);
    expect(sentRows.map((r) => r.body)).toEqual([
      "first mid-turn send",
      "second mid-turn send",
    ]);

    // When manager's hooks fire and the transcript echoes both, they dedupe cleanly (no duplicates).
    const now = Date.now();
    emit({
      op: "upsert",
      sourceSeq: 20,
      row: { id: "echo-1", role: "operator", when: now, text: "first mid-turn send" },
    });
    emit({
      op: "upsert",
      sourceSeq: 21,
      row: { id: "echo-2", role: "operator", when: now + 50, text: "second mid-turn send" },
    });
    await flush();

    const afterEcho = ui.sessionConversationRows("coordinator", "Principal", LANE);
    expect(afterEcho.map((r) => r.body)).toEqual([
      "first mid-turn send",
      "second mid-turn send",
    ]);
    expect(ui.queueProjection("coordinator", LANE).messages).toHaveLength(0);

    unobserve();
  });

  it("headless control: Nexus-owned queued commands remain visible in queueProjection until completed", async () => {
    const { ui, emit, flush, openSession } = setup();
    const unobserve = await openSession();

    emit({
      op: "queue_transition",
      queueSequence: 30,
      command: {
        commandId: "cmd-headless-q1",
        clientMessageId: "cm-headless-q1",
        sessionId: LANE.sessionId,
        text: "queued for headless agent",
        state: "queued",
        sequence: 30,
        revision: 1,
        createdAt: Date.now(),
        correlationOwned: true,
      },
    });
    await flush();

    const proj = ui.queueProjection("coordinator", LANE);
    expect(proj.messages).toHaveLength(1);
    expect(proj.messages[0]!.state).toBe("queued");
    expect(proj.messages[0]!.content).toBe("queued for headless agent");

    unobserve();
  });

  it("does not append historical completed commands from queue_snapshot (e.g. yesterday's messages) to the bottom of the chat", async () => {
    const { ui, emit, flush, openSession } = setup();
    const unobserve = await openSession();

    const now = Date.now();
    const yesterday = now - 18 * 60 * 60 * 1000;

    // Recent conversation tail from today.
    emit({
      op: "upsert",
      sourceSeq: 100,
      row: {
        id: "today-u1",
        role: "operator",
        when: now - 60_000,
        text: "today prompt",
      },
    });
    emit({
      op: "upsert",
      sourceSeq: 101,
      row: {
        id: "today-a1",
        role: "assistant",
        when: now - 30_000,
        text: "today reply",
        turnEnded: true,
      },
    });

    // Historical completed command hydrated from Gateway queue_snapshot (from 18h ago,
    // no longer in today's loaded tail window).
    emit({
      op: "queue_snapshot",
      queueSequence: 50,
      queueRevision: 50,
      commands: [
        {
          commandId: "cmd-yesterday-1",
          clientMessageId: "cm-yesterday-1",
          sessionId: LANE.sessionId,
          text: "yesterday 12:10 AM message",
          state: "completed",
          sequence: 5,
          revision: 2,
          createdAt: yesterday,
        },
      ],
    });
    await flush();

    const rows = ui.sessionConversationRows("coordinator", "Principal", LANE);
    expect(rows.map((r) => r.body)).toEqual(["today prompt", "today reply"]);

    unobserve();
  });

  it("does not let an already rendered identical send from one second ago falsely clear a newly saving send", async () => {
    const { ui, emit, flush, openSession } = setup();
    const unobserve = await openSession();

    const oldWhen = Date.now() - 1_000;
    emit({
      op: "upsert",
      sourceSeq: 1,
      row: {
        id: "old-ok",
        role: "operator",
        when: oldWhen,
        text: "ok",
      },
    });
    await flush();

    ui.markQueueSaving("coordinator", "ok", "cm-new-ok", LANE);
    await flush();

    const proj = ui.queueProjection("coordinator", LANE);
    expect(proj.messages).toHaveLength(1);
    expect(proj.messages[0]!.clientMessageId).toBe("cm-new-ok");

    unobserve();
  });
});
