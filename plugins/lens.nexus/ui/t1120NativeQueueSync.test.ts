import { describe, expect, it, vi } from "vitest";
import type { PluginContext } from "./plugin-api";
import { NexusUi } from "./runtime";
import { NexusSessionStreamStore, type NexusNativeQueueState } from "./sessionStreamStore";

function fakeCtx(responses: Record<string, unknown>): {
  ctx: PluginContext;
  invoke: ReturnType<typeof vi.fn>;
} {
  const kv = new Map<string, unknown>();
  const invoke = vi.fn(async (verb: string, args?: unknown) => {
    const canned = responses[verb];
    if (canned instanceof Error) throw canned;
    if (typeof canned === "function") return canned(args);
    if (canned !== undefined) return canned;
    if (verb === "session_transcript") return { events: [], total: 0 };
    throw new Error(`unexpected verb ${verb}`);
  });
  const ctx = {
    manifest: { id: "lens.nexus", name: "Nexus", version: "0.0.1" },
    backend: { invoke },
    nav: { openSurface: vi.fn() },
    storage: {
      has: (key: string) => kv.has(key),
      get: <T>(key: string, fallback?: T): T | undefined =>
        kv.has(key) ? (kv.get(key) as T) : fallback,
      set: async (key: string, value: unknown) => void kv.set(key, value),
      delete: async (key: string) => void kv.delete(key),
      keys: () => [...kv.keys()],
      clear: async () => kv.clear(),
    },
    events: {
      on: () => () => {},
    },
    fail: vi.fn(),
  } as unknown as PluginContext;
  return { ctx, invoke };
}

async function makeBusyAgyUi(invokeOverrides: Record<string, unknown> = {}) {
  const { ctx, invoke } = fakeCtx({
    status: {
      configured: true,
      connected: true,
      gatewayUrl: "http://g",
      recordingMode: "gateway",
      sendNowAvailable: true,
    },
    threads: { threads: [] },
    members: {
      members: [
        {
          agentId: "a_agy",
          name: "agy",
          sessionId: "s_agy",
          agent: "agy",
          role: null,
          presence: "busy",
          currentWork: null,
        },
      ],
    },
    send_now: { ok: true },
    ...invokeOverrides,
  });
  const ui = new NexusUi(ctx);
  await ui.store.refresh();
  const authority = {
    gatewayUrl: "http://g",
    agentId: "a_agy",
    sessionId: "s_agy",
  };
  return { ui, invoke, authority };
}

describe("T-1120: Lens GUI and agy TUI queue synchronization", () => {
  it("T-1120: busy headed agy with 3 queued tray items shows 3 queued in Lens matching TUI order and origins, and Send now clears both", async () => {
    const { ui, invoke, authority } = await makeBusyAgyUi();
    const laneKey = ui.sessionLaneKey("agy", authority);
    const nativeQueue3: NexusNativeQueueState = {
      sessionId: "s_agy",
      owner: "owner-1",
      revision: 1,
      trayObservable: true,
      trayCount: 3,
      trayMessageCount: 3,
      trayCapacity: 16,
      autoSendNowThreshold: 10,
      sendNowAvailable: true,
      sending: false,
      tray: [
        {
          index: 0,
          preview: "first operator message",
          truncated: false,
          sendNow: false,
          origin: "operator",
          messageCount: 1,
          commandId: "cmd_1",
          clientMessageId: "cm_1",
        },
        {
          index: 1,
          preview: "second operator message",
          truncated: false,
          sendNow: false,
          origin: "operator",
          messageCount: 1,
          commandId: "cmd_2",
          clientMessageId: "cm_2",
        },
        {
          index: 2,
          preview: "bus msg from trisha",
          truncated: false,
          sendNow: true,
          origin: "bus",
          messageCount: 1,
          messageIds: ["m_3"],
        },
      ],
      overflowCount: 0,
      overflow: [],
    };

    ui.sessionStream.apply({
      session: "agy",
      laneKey,
      runtimeSessionId: "s_agy",
      correlationCurrent: true,
      op: "queue_snapshot",
      queueRevision: 2,
      queueSequence: 2,
      redirectMode: "none",
      observation: {
        sessionId: "s_agy",
        state: "nativeOpen",
        owner: "owner-1",
        revision: 1,
        steerCapability: "none",
      },
      commands: [
        {
          commandId: "cmd_1",
          clientMessageId: "cm_1",
          sessionId: "s_agy",
          text: "first operator message full text",
          state: "completed",
          nativeQueued: true,
          createdAt: 1001,
          revision: 1,
          sequence: 1,
          correlationOwned: true,
        },
        {
          commandId: "cmd_2",
          clientMessageId: "cm_2",
          sessionId: "s_agy",
          text: "second operator message full text",
          state: "completed",
          nativeQueued: true,
          createdAt: 1002,
          revision: 2,
          sequence: 2,
          correlationOwned: true,
        },
      ],
      nativeQueue: nativeQueue3,
    });

    const proj3 = ui.queueProjection("agy", authority);
    expect(proj3.messages).toHaveLength(3);
    expect(proj3.messages.map((m) => [m.content, m.deliveryEvidence, m.queueOrigin, m.queueLocation])).toEqual([
      ["first operator message full text", "native_queued", "operator", "agent_tray"],
      ["second operator message full text", "native_queued", "operator", "agent_tray"],
      ["bus msg from trisha", "native_queued", "bus", "agent_tray"],
    ]);
    expect(proj3.nativeQueueSummary).toMatchObject({
      trayCount: 3,
      trayMessageCount: 3,
      overflowCount: 0,
      sending: false,
      sendNowAvailable: true,
    });

    // Clicking Send now invokes send_now and live queue.send_now immediately transitions rows to dispatching.
    await ui.sendQueuedNow("agy", authority);
    expect(invoke).toHaveBeenCalledWith("send_now", expect.objectContaining({ sessionId: "s_agy" }));

    ui.sessionStream.apply({
      session: "agy",
      laneKey,
      runtimeSessionId: "s_agy",
      op: "native_queue_send_now",
      owner: "owner-1",
      sendNowEvent: {
        seq: 1,
        trigger: "manual",
        trayCount: 3,
        messageCount: 3,
        triggeredAt: 2000,
      },
    });
    const projSending = ui.queueProjection("agy", authority);
    expect(projSending.nativeQueueSummary?.sending).toBe(true);
    expect(projSending.nativeQueueSummary?.lastSendNowTrigger).toBe("manual");
    expect(projSending.messages.every((m) => m.deliveryEvidence === "dispatching")).toBe(true);

    // Once agy drains its TUI tray, Lens clears all 3 rows immediately (even completed nativeQueued commands).
    ui.sessionStream.apply({
      session: "agy",
      laneKey,
      runtimeSessionId: "s_agy",
      op: "native_queue_state",
      nativeQueue: {
        ...nativeQueue3,
        revision: 2,
        trayCount: 0,
        trayMessageCount: 0,
        sendNowAvailable: false,
        sending: false,
        tray: [],
        lastSendNow: {
          seq: 1,
          trigger: "manual",
          trayCount: 3,
          messageCount: 3,
          triggeredAt: 2000,
        },
      },
    });
    const projCleared = ui.queueProjection("agy", authority);
    expect(projCleared.messages).toEqual([]);
    expect(projCleared.nativeQueueSummary).toBeUndefined();
  });

  it("T-1120: Nexus FIFO overflow past cap 16 projects as Waiting in Nexus and auto-10 Send now reflects auto_threshold", async () => {
    const { ui, authority } = await makeBusyAgyUi();
    const laneKey = ui.sessionLaneKey("agy", authority);

    ui.sessionStream.apply({
      session: "agy",
      laneKey,
      runtimeSessionId: "s_agy",
      correlationCurrent: true,
      op: "queue_snapshot",
      queueRevision: 1,
      queueSequence: 1,
      redirectMode: "none",
      commands: [
        {
          commandId: "cmd_ov",
          clientMessageId: "cm_ov",
          sessionId: "s_agy",
          text: "operator overflow item",
          state: "queued",
          mode: "queue",
          createdAt: 1750,
          revision: 1,
          sequence: 1,
        },
      ],
      nativeQueue: {
        sessionId: "s_agy",
        owner: "owner-1",
        revision: 3,
        trayObservable: true,
        trayCount: 2,
        trayMessageCount: 10,
        trayCapacity: 16,
        autoSendNowThreshold: 10,
        sendNowAvailable: true,
        sending: false,
        tray: [
          {
            index: 0,
            preview: "coalesced bus batch",
            truncated: false,
            sendNow: false,
            origin: "bus",
            messageCount: 9,
            messageIds: ["m_1", "m_2"],
          },
          {
            index: 1,
            preview: "typed in terminal",
            truncated: false,
            sendNow: true,
            origin: "terminal",
            messageCount: 1,
          },
        ],
        overflowCount: 2,
        overflow: [
          {
            index: 0,
            origin: "bus",
            id: "m_17",
            from: "peeta",
            preview: "bus overflow #17",
            createdAt: 1700,
          },
          {
            index: 1,
            origin: "operator",
            id: "cmd_ov",
            preview: "operator overflow item",
            createdAt: 1750,
            clientMessageId: "cm_ov",
          },
        ],
      },
    });

    const proj = ui.queueProjection("agy", authority);
    expect(proj.messages.map((m) => [m.content, m.deliveryEvidence, m.queueOrigin, m.queueLocation, m.readOnly ?? false])).toEqual([
      ["coalesced bus batch", "native_queued", "bus", "agent_tray", true],
      ["typed in terminal", "native_queued", "terminal", "agent_tray", true],
      ["bus overflow #17", "nexus_overflow", "bus", "nexus_overflow", true],
      ["operator overflow item", "nexus_overflow", "operator", "nexus_overflow", false],
    ]);
    expect(proj.nativeQueueSummary).toMatchObject({
      trayCount: 2,
      trayMessageCount: 10,
      overflowCount: 2,
      sending: false,
    });

    // Send now also works when ONLY bus/terminal items sit in the TUI tray.
    await expect(ui.sendQueuedNow("agy", authority)).resolves.toBeUndefined();

    // Auto-threshold Send now event marks sending + auto_threshold trigger.
    ui.sessionStream.apply({
      session: "agy",
      laneKey,
      runtimeSessionId: "s_agy",
      op: "native_queue_send_now",
      owner: "owner-1",
      sendNowEvent: {
        seq: 1,
        trigger: "auto_threshold",
        trayCount: 2,
        messageCount: 10,
        triggeredAt: 2100,
      },
    });
    const projAuto = ui.queueProjection("agy", authority);
    expect(projAuto.nativeQueueSummary?.sending).toBe(true);
    expect(projAuto.nativeQueueSummary?.lastSendNowTrigger).toBe("auto_threshold");
  });

  it("T-1120: store fences stale owners, regressed revisions, and identical queue.state payloads without spurious commits", () => {
    const store = new NexusSessionStreamStore();
    const base: NexusNativeQueueState = {
      sessionId: "s_agy",
      owner: "owner-1",
      revision: 5,
      trayObservable: true,
      trayCount: 1,
      trayMessageCount: 1,
      trayCapacity: 16,
      autoSendNowThreshold: 10,
      sendNowAvailable: true,
      sending: false,
      tray: [
        {
          index: 0,
          preview: "waiting",
          truncated: false,
          sendNow: true,
          origin: "terminal",
          messageCount: 1,
        },
      ],
      overflowCount: 0,
      overflow: [],
    };
    store.apply({
      session: "agy",
      runtimeSessionId: "s_agy",
      op: "queue_snapshot",
      queueRevision: 1,
      queueSequence: 1,
      commands: [],
      observation: {
        sessionId: "s_agy",
        state: "nativeOpen",
        owner: "owner-1",
        revision: 1,
        steerCapability: "none",
      },
      nativeQueue: base,
    });
    const revAfterFirst = store.getSnapshot("agy").revision;

    // Identical queue.state does not bump store revision.
    store.apply({
      session: "agy",
      runtimeSessionId: "s_agy",
      op: "native_queue_state",
      nativeQueue: { ...base, tray: [...base.tray] },
    });
    expect(store.getSnapshot("agy").revision).toBe(revAfterFirst);

    // Regressed revision for same owner is ignored.
    store.apply({
      session: "agy",
      runtimeSessionId: "s_agy",
      op: "native_queue_state",
      nativeQueue: { ...base, revision: 4, trayCount: 0, trayMessageCount: 0, tray: [] },
    });
    expect(store.getSnapshot("agy").nativeQueue?.trayCount).toBe(1);

    // Foreign owner relative to observation fence is ignored.
    store.apply({
      session: "agy",
      runtimeSessionId: "s_agy",
      op: "native_queue_state",
      nativeQueue: { ...base, owner: "owner-stale", revision: 99, trayCount: 0, trayMessageCount: 0, tray: [] },
    });
    expect(store.getSnapshot("agy").nativeQueue?.owner).toBe("owner-1");
    expect(store.getSnapshot("agy").nativeQueue?.trayCount).toBe(1);

    // Owner change on queue_snapshot without nativeQueue clears stale owner-1 tray.
    store.apply({
      session: "agy",
      runtimeSessionId: "s_agy",
      op: "queue_snapshot",
      queueRevision: 2,
      queueSequence: 2,
      commands: [],
      observation: {
        sessionId: "s_agy",
        state: "nativeOpen",
        owner: "owner-2",
        revision: 1,
        steerCapability: "none",
      },
    });
    expect(store.getSnapshot("agy").nativeQueue).toBeNull();

    // native_queue_send_now for owner-2 never inherits stale tray from owner-1.
    store.apply({
      session: "agy",
      runtimeSessionId: "s_agy",
      op: "native_queue_send_now",
      owner: "owner-2",
      sendNowEvent: {
        seq: 1,
        trigger: "manual",
        trayCount: 2,
        messageCount: 2,
        triggeredAt: 3000,
      },
    });
    expect(store.getSnapshot("agy").nativeQueue?.owner).toBe("owner-2");
    expect(store.getSnapshot("agy").nativeQueue?.sending).toBe(true);
    expect(store.getSnapshot("agy").nativeQueue?.tray).toEqual([]);
  });

  it("T-1120: keeps Nexus FIFO overflow visible even when TUI tray is momentarily unobservable", async () => {
    const { ui, authority } = await makeBusyAgyUi();
    const laneKey = ui.sessionLaneKey("agy", authority);
    ui.sessionStream.apply({
      session: "agy",
      laneKey,
      runtimeSessionId: "s_agy",
      correlationCurrent: true,
      op: "queue_snapshot",
      queueRevision: 1,
      queueSequence: 1,
      redirectMode: "none",
      commands: [
        {
          commandId: "cmd_in_tray",
          clientMessageId: "cm_in_tray",
          sessionId: "s_agy",
          text: "operator waiting while screen redraws",
          state: "completed",
          nativeQueued: true,
          createdAt: 1000,
          revision: 1,
          sequence: 1,
          correlationOwned: true,
        },
      ],
      nativeQueue: {
        sessionId: "s_agy",
        owner: "owner-1",
        revision: 2,
        trayObservable: false,
        trayCount: 0,
        trayMessageCount: 0,
        trayCapacity: 16,
        autoSendNowThreshold: 10,
        sendNowAvailable: false,
        sending: false,
        tray: [],
        overflowCount: 1,
        overflow: [
          {
            index: 0,
            origin: "bus",
            id: "m_99",
            from: "trisha",
            preview: "overflow during redraw",
            createdAt: 1800,
          },
        ],
      },
    });

    const proj = ui.queueProjection("agy", authority);
    expect(proj.messages.map((m) => [m.content, m.deliveryEvidence])).toEqual([
      ["operator waiting while screen redraws", "native_queued"],
      ["overflow during redraw", "nexus_overflow"],
    ]);
    expect(proj.nativeQueueSummary).toMatchObject({
      overflowCount: 1,
      sendNowAvailable: false,
    });
  });
});
