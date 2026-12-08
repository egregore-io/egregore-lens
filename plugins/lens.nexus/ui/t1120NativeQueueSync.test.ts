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

    // Once agy drains its TUI tray without native inputs yet, the synthetic bus row clears
    // immediately and nativeQueueSummary disappears, while owned completed nativeQueued commands
    // stay inspectable separately from rows actually in the TUI until ONLY their exact matching
    // native input retires them (Finding 1).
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
    const projAwaitingReceipt = ui.queueProjection("agy", authority);
    expect(projAwaitingReceipt.nativeQueueSummary).toBeUndefined();
    expect(
      projAwaitingReceipt.messages.map((m) => [
        m.commandId,
        m.deliveryEvidence,
        m.queueLocation,
      ]),
    ).toEqual([
      ["cmd_1", "terminal_uncertain", undefined],
      ["cmd_2", "terminal_uncertain", undefined],
    ]);

    // Foreign or text-mismatched native input must NOT retire cmd_1 or cmd_2.
    ui.sessionStream.apply({
      session: "agy",
      laneKey,
      runtimeSessionId: "s_agy",
      op: "upsert",
      row: {
        id: "r_foreign",
        role: "operator",
        text: "wrong text for cm_1",
        when: 2050,
        messageId: "cm_1",
      },
    });
    expect(ui.queueProjection("agy", authority).messages.map((m) => m.commandId)).toEqual([
      "cmd_1",
      "cmd_2",
    ]);

    // Exact matching native input retires ONLY cmd_1.
    ui.sessionStream.apply({
      session: "agy",
      laneKey,
      runtimeSessionId: "s_agy",
      op: "upsert",
      row: {
        id: "r_cmd_1",
        role: "operator",
        text: "first operator message full text",
        when: 2100,
        messageId: "cm_1",
      },
    });
    expect(ui.queueProjection("agy", authority).messages.map((m) => m.commandId)).toEqual([
      "cmd_2",
    ]);

    // Exact matching native input retires cmd_2 -> queue clears completely.
    ui.sessionStream.apply({
      session: "agy",
      laneKey,
      runtimeSessionId: "s_agy",
      op: "upsert",
      row: {
        id: "r_cmd_2",
        role: "operator",
        text: "second operator message full text",
        when: 2200,
        messageId: "cm_2",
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
          correlationOwned: true,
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

  it("T-1120 r2 (Finding 1): partial observable tray keeps omitted owned nativeQueued command inspectable until its exact matching native input arrives", async () => {
    const { ui, authority } = await makeBusyAgyUi();
    const laneKey = ui.sessionLaneKey("agy", authority);

    ui.sessionStream.apply({
      session: "agy",
      laneKey,
      runtimeSessionId: "s_agy",
      correlationCurrent: true,
      op: "queue_snapshot",
      queueRevision: 2,
      queueSequence: 2,
      redirectMode: "none",
      commands: [
        {
          commandId: "cmd_omitted",
          clientMessageId: "cm_omitted",
          sessionId: "s_agy",
          text: "omitted from partial tray",
          state: "completed",
          nativeQueued: true,
          createdAt: 1001,
          revision: 1,
          sequence: 1,
          correlationOwned: true,
        },
        {
          commandId: "cmd_visible",
          clientMessageId: "cm_visible",
          sessionId: "s_agy",
          text: "still visible in tray",
          state: "completed",
          nativeQueued: true,
          createdAt: 1002,
          revision: 2,
          sequence: 2,
          correlationOwned: true,
        },
      ],
      nativeQueue: {
        sessionId: "s_agy",
        owner: "owner-1",
        revision: 2,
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
            preview: "still visible in tray",
            truncated: false,
            sendNow: true,
            origin: "operator",
            messageCount: 1,
            commandId: "cmd_visible",
            clientMessageId: "cm_visible",
          },
        ],
        overflowCount: 0,
        overflow: [],
      },
    });

    const proj = ui.queueProjection("agy", authority);
    expect(proj.nativeQueueSummary?.trayCount).toBe(1);
    expect(
      proj.messages.map((m) => [m.commandId, m.deliveryEvidence, m.queueLocation]),
    ).toEqual([
      ["cmd_visible", "native_queued", "agent_tray"],
      ["cmd_omitted", "terminal_uncertain", undefined],
    ]);

    // Exact matching input retires ONLY cmd_omitted; cmd_visible stays in agent_tray.
    ui.sessionStream.apply({
      session: "agy",
      laneKey,
      runtimeSessionId: "s_agy",
      op: "upsert",
      row: {
        id: "r_omitted",
        role: "operator",
        text: "omitted from partial tray",
        when: 2000,
        messageId: "cm_omitted",
      },
    });
    const afterReceipt = ui.queueProjection("agy", authority);
    expect(
      afterReceipt.messages.map((m) => [m.commandId, m.deliveryEvidence, m.queueLocation]),
    ).toEqual([["cmd_visible", "native_queued", "agent_tray"]]);
  });

  it("T-1120 r2 (Finding 2 + binding loss): held snapshot rev 4 stays at rev 5, delayed omission preserves tray, and mounted/reconnect binding loss revokes tray", async () => {
    let memberPresence = "busy";
    let runtimeActive = true;
    const { ui, authority } = await makeBusyAgyUi({
      members: () => ({
        members: [
          {
            agentId: "a_agy",
            name: "agy",
            sessionId: "s_agy",
            agent: "agy",
            role: null,
            presence: memberPresence,
            currentWork: null,
          },
        ],
      }),
      runtimes: () => ({
        runtimes: [
          {
            agentId: "a_agy",
            runtimeId: "s_agy",
            harness: "agy",
            presence: memberPresence,
            active: runtimeActive,
            ...(runtimeActive ? {} : { stoppedAt: 9000 }),
            startedAt: 1000,
          },
        ],
      }),
    });
    const laneKey = ui.sessionLaneKey("agy", authority);
    const makeNq = (rev: number, preview: string): NexusNativeQueueState => ({
      sessionId: "s_agy",
      owner: "owner-1",
      revision: rev,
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
          preview,
          truncated: false,
          sendNow: true,
          origin: "terminal",
          messageCount: 1,
        },
      ],
      overflowCount: 0,
      overflow: [],
    });

    // Hydrate at rev 3, then receive live rev 5.
    ui.sessionStream.apply({
      session: "agy",
      laneKey,
      runtimeSessionId: "s_agy",
      correlationCurrent: true,
      op: "queue_snapshot",
      queueRevision: 3,
      queueSequence: 3,
      commands: [],
      observation: {
        sessionId: "s_agy",
        state: "nativeOpen",
        owner: "owner-1",
        revision: 1,
        steerCapability: "none",
      },
      nativeQueue: makeNq(3, "rev3"),
    });
    ui.sessionStream.apply({
      session: "agy",
      laneKey,
      runtimeSessionId: "s_agy",
      op: "native_queue_state",
      nativeQueue: makeNq(5, "rev5-live"),
    });

    // Held snapshot returns valid durable membership + stale rev 4 -> stays at rev 5.
    ui.sessionStream.apply({
      session: "agy",
      laneKey,
      runtimeSessionId: "s_agy",
      correlationCurrent: true,
      op: "queue_snapshot",
      queueRevision: 4,
      queueSequence: 10,
      commands: [
        {
          commandId: "cmd_durable",
          clientMessageId: "cm_durable",
          sessionId: "s_agy",
          text: "durable command",
          state: "queued",
          mode: "queue",
          createdAt: 1500,
          revision: 1,
          sequence: 10,
          correlationOwned: true,
        },
      ],
      observation: {
        sessionId: "s_agy",
        state: "nativeOpen",
        owner: "owner-1",
        revision: 1,
        steerCapability: "none",
      },
      nativeQueue: makeNq(4, "rev4-stale"),
    });
    expect(ui.sessionStream.getSnapshot(laneKey).nativeQueue?.revision).toBe(5);
    expect(ui.sessionStream.getSnapshot(laneKey).nativeQueue?.tray[0]?.preview).toBe("rev5-live");
    expect(ui.sessionStream.getSnapshot(laneKey).queueCommands.has("cmd_durable")).toBe(true);

    // Delayed omission alone while live must NOT revoke tray or sendNowAvailable.
    ui.sessionStream.apply({
      session: "agy",
      laneKey,
      runtimeSessionId: "s_agy",
      correlationCurrent: true,
      op: "queue_snapshot",
      queueRevision: 4,
      queueSequence: 11,
      commands: [],
      observation: {
        sessionId: "s_agy",
        state: "nativeOpen",
        owner: "owner-1",
        revision: 1,
        steerCapability: "none",
      },
    });
    expect(ui.queueProjection("agy", authority).nativeQueueSummary?.trayCount).toBe(1);
    expect(ui.queueProjection("agy", authority).nativeQueueSummary?.sendNowAvailable).toBe(true);

    // Mounted binding-loss witness (Gateway 34bab7c7 retains stamped observation, runtime stops):
    memberPresence = "offline";
    runtimeActive = false;
    await ui.store.refresh();
    expect(ui.sessionStream.getSnapshot(laneKey).nativeQueue).toBeNull();
    expect(ui.queueProjection("agy", authority).nativeQueueSummary).toBeUndefined();
    await expect(ui.sendQueuedNow("agy", authority)).rejects.toThrow();

    // Reconnect binding-loss witness: restore live state, then receive ownerless unavailable
    // observation on a current read (or native_queue_revoked from ObserveReader reconnect).
    memberPresence = "busy";
    runtimeActive = true;
    await ui.store.refresh();
    ui.sessionStream.apply({
      session: "agy",
      laneKey,
      runtimeSessionId: "s_agy",
      op: "native_queue_state",
      nativeQueue: makeNq(6, "rev6-live"),
    });
    expect(ui.queueProjection("agy", authority).nativeQueueSummary?.trayCount).toBe(1);

    ui.sessionStream.apply({
      session: "agy",
      laneKey,
      runtimeSessionId: "s_agy",
      op: "queue_snapshot",
      queueRevision: 5,
      queueSequence: 12,
      commands: [],
      observationReadCurrent: true,
      observation: {
        sessionId: "s_agy",
        state: "unavailable",
        steerCapability: "none",
      },
    });
    expect(ui.sessionStream.getSnapshot(laneKey).nativeQueue).toBeNull();
    expect(ui.queueProjection("agy", authority).nativeQueueSummary).toBeUndefined();
  });

  it("T-1120 r2 (Finding 3): never joins conflicting commandId/clientMessageId or foreign same-clientId rows, keeping unmatched rows observational", async () => {
    const { ui, authority } = await makeBusyAgyUi();
    const laneKey = ui.sessionLaneKey("agy", authority);

    ui.sessionStream.apply({
      session: "agy",
      laneKey,
      runtimeSessionId: "s_agy",
      correlationCurrent: true,
      op: "queue_snapshot",
      queueRevision: 4,
      queueSequence: 4,
      redirectMode: "none",
      commands: [
        {
          commandId: "cmd_new",
          clientMessageId: "cm_reused",
          sessionId: "s_agy",
          text: "my real new command",
          state: "queued",
          mode: "queue",
          createdAt: 1001,
          revision: 1,
          sequence: 1,
          correlationOwned: true,
        },
        {
          commandId: "cmd_conflict_client",
          clientMessageId: "cm_mine",
          sessionId: "s_agy",
          text: "my command with different client id",
          state: "queued",
          mode: "queue",
          createdAt: 1002,
          revision: 1,
          sequence: 2,
          correlationOwned: true,
        },
        {
          commandId: "cmd_foreign",
          clientMessageId: "cm_foreign_shared",
          sessionId: "s_agy",
          text: "foreign caller command",
          state: "queued",
          mode: "queue",
          createdAt: 1003,
          revision: 1,
          sequence: 3,
          correlationOwned: false,
        },
        {
          commandId: "cmd_exact",
          clientMessageId: "cm_exact",
          sessionId: "s_agy",
          text: "exact owned command full text",
          state: "completed",
          nativeQueued: true,
          createdAt: 1004,
          revision: 1,
          sequence: 4,
          correlationOwned: true,
        },
      ],
      nativeQueue: {
        sessionId: "s_agy",
        owner: "owner-1",
        revision: 1,
        trayObservable: true,
        trayCount: 4,
        trayMessageCount: 4,
        trayCapacity: 16,
        autoSendNowThreshold: 10,
        sendNowAvailable: true,
        sending: false,
        tray: [
          {
            // Conflicting commandId (old) with reused clientMessageId -> must NOT join cmd_new!
            index: 0,
            preview: "retained old tray row",
            truncated: false,
            sendNow: false,
            origin: "operator",
            messageCount: 1,
            commandId: "cmd_old",
            clientMessageId: "cm_reused",
          },
          {
            // Matching commandId with conflicting clientMessageId -> must NOT join cmd_conflict_client!
            index: 1,
            preview: "conflicting client id tray row",
            truncated: false,
            sendNow: false,
            origin: "operator",
            messageCount: 1,
            commandId: "cmd_conflict_client",
            clientMessageId: "cm_other",
          },
          {
            // Foreign same-clientMessageId (no commandId) -> must NOT join cmd_foreign!
            index: 2,
            preview: "foreign client id tray row",
            truncated: false,
            sendNow: false,
            origin: "operator",
            messageCount: 1,
            clientMessageId: "cm_foreign_shared",
          },
          {
            // Exact owned match -> MUST join cmd_exact and use its full text!
            index: 3,
            preview: "exact owned...",
            truncated: true,
            sendNow: true,
            origin: "operator",
            messageCount: 1,
            commandId: "cmd_exact",
            clientMessageId: "cm_exact",
          },
        ],
        overflowCount: 0,
        overflow: [],
      },
    });

    const proj = ui.queueProjection("agy", authority);
    const trayRows = proj.messages.filter((m) => m.queueLocation === "agent_tray");
    const nonTrayRows = proj.messages.filter((m) => m.queueLocation !== "agent_tray");

    // 3 unmatched rows stay purely observational (own preview, dismissible: false); 1 exact match joins.
    expect(trayRows.map((m) => [m.content, m.dismissible ?? true])).toEqual([
      ["retained old tray row", false],
      ["conflicting client id tray row", false],
      ["foreign client id tray row", false],
      ["exact owned command full text", true],
    ]);

    // All 3 non-matched durable commands retain their real text and queued state separately!
    expect(nonTrayRows.map((m) => [m.commandId, m.content, m.state])).toEqual([
      ["cmd_new", "my real new command", "queued"],
      ["cmd_conflict_client", "my command with different client id", "queued"],
      ["cmd_foreign", "foreign caller command", "queued"],
    ]);
  });

  it("T-1120 r2 (Finding 5): actual Gateway ordering (state/snapshot with lastSendNow before queue.send_now) arms sending and never re-arms after drain", () => {
    const store = new NexusSessionStreamStore();
    const sendNowEv = {
      seq: 1,
      trigger: "manual" as const,
      trayCount: 2,
      messageCount: 2,
      triggeredAt: 2000,
    };
    const stateWithLastSendNow: NexusNativeQueueState = {
      sessionId: "s_agy",
      owner: "owner-1",
      revision: 2,
      trayObservable: true,
      trayCount: 2,
      trayMessageCount: 2,
      trayCapacity: 16,
      autoSendNowThreshold: 10,
      sendNowAvailable: false,
      sending: false,
      tray: [
        { index: 0, preview: "one", truncated: false, sendNow: false, origin: "operator", messageCount: 1 },
        { index: 1, preview: "two", truncated: false, sendNow: true, origin: "terminal", messageCount: 1 },
      ],
      overflowCount: 0,
      overflow: [],
      lastSendNow: sendNowEv,
    };

    // 1. queue.state carrying lastSendNow(seq=1) arrives BEFORE companion queue.send_now(seq=1).
    store.apply({
      session: "agy",
      runtimeSessionId: "s_agy",
      op: "native_queue_state",
      nativeQueue: stateWithLastSendNow,
    });
    expect(store.getSnapshot("agy").nativeQueue?.sending).toBe(false);

    // 2. Companion native_queue_send_now(seq=1) MUST arm sending=true even though lastSendNow.seq is already 1!
    store.apply({
      session: "agy",
      runtimeSessionId: "s_agy",
      op: "native_queue_send_now",
      owner: "owner-1",
      sendNowEvent: sendNowEv,
    });
    expect(store.getSnapshot("agy").nativeQueue?.sending).toBe(true);
    expect(store.getSnapshot("agy").nativeQueue?.sendNowAvailable).toBe(false);

    // 3. Same-revision refresh snapshot with sending=false preserves sending=true while trayCount > 0.
    store.apply({
      session: "agy",
      runtimeSessionId: "s_agy",
      op: "queue_snapshot",
      queueRevision: 2,
      queueSequence: 2,
      commands: [],
      nativeQueue: stateWithLastSendNow,
    });
    expect(store.getSnapshot("agy").nativeQueue?.sending).toBe(true);

    // 4. Tray drains at revision 3 -> clears sending=false.
    store.apply({
      session: "agy",
      runtimeSessionId: "s_agy",
      op: "native_queue_state",
      nativeQueue: {
        ...stateWithLastSendNow,
        revision: 3,
        trayCount: 0,
        trayMessageCount: 0,
        sending: false,
        tray: [],
      },
    });
    expect(store.getSnapshot("agy").nativeQueue?.sending).toBe(false);

    // 5. Historical/duplicate send_now(seq=1) after drain NEVER re-arms sending=true.
    store.apply({
      session: "agy",
      runtimeSessionId: "s_agy",
      op: "native_queue_send_now",
      owner: "owner-1",
      sendNowEvent: sendNowEv,
    });
    expect(store.getSnapshot("agy").nativeQueue?.sending).toBe(false);

    // 6. Fresh lane receiving drained snapshot carrying historical lastSendNow(seq=1) followed
    // by historical queue.send_now(seq=1) never arms sending=true.
    store.apply({
      session: "agy_fresh",
      runtimeSessionId: "s_agy_2",
      op: "queue_snapshot",
      queueRevision: 3,
      queueSequence: 3,
      commands: [],
      nativeQueue: {
        ...stateWithLastSendNow,
        sessionId: "s_agy_2",
        revision: 3,
        trayCount: 0,
        trayMessageCount: 0,
        sending: false,
        tray: [],
      },
    });
    store.apply({
      session: "agy_fresh",
      runtimeSessionId: "s_agy_2",
      op: "native_queue_send_now",
      owner: "owner-1",
      sendNowEvent: sendNowEv,
    });
    expect(store.getSnapshot("agy_fresh").nativeQueue?.sending).toBe(false);
  });
});
