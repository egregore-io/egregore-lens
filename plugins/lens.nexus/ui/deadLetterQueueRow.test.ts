import { describe, expect, it, vi } from "vitest";
import type { ObjectBinding } from "@egregore/nexus-sdk/objects";
import type { PluginContext } from "./plugin-api";
import { deadLetteredQueueRow, NexusUi } from "./runtime";

// Nexus dead-letters an undeliverable prompt/steer with error_json
// {code:-32004, reason:"runtime_stopped"|"undeliverable", dlqInFlightId:"dlq_<commandId>"}.
// The queue projection carries errorCode + errorReason; Lens derives the DLQ id.

function fakeCtx(responses: Record<string, unknown>) {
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
    events: { on: () => () => undefined },
    fail: vi.fn(),
  } as unknown as PluginContext;
  return { ctx, invoke };
}

const CONNECTED = {
  status: { configured: true, connected: true, gatewayUrl: "http://g", recordingMode: "gateway" },
  threads: { threads: [] },
  members: {
    members: [
      {
        agentId: "a_integrator",
        name: "integrator",
        sessionId: "s_integrator",
        agent: "claude",
        role: null,
        presence: "online",
        currentWork: null,
      },
    ],
  },
};

const failedRow = (
  commandId: string,
  extra: Record<string, unknown>,
): Record<string, unknown> => ({
  commandId,
  clientMessageId: `client-${commandId}`,
  seq: 1,
  revision: 2,
  sessionId: "s_integrator",
  text: `text ${commandId}`,
  state: "failed",
  mode: "queue",
  createdAt: 1,
  correlationOwned: true,
  ...extra,
});

function snapshotWith(commands: Record<string, unknown>[]) {
  return {
    sourceGeneration: "source",
    target: "integrator",
    sessionId: "s_integrator",
    turnActive: false,
    steerCapability: "none",
    seq: 1,
    revision: 2,
    commands,
    dismissed: [],
  };
}

const STOPPED = failedRow("cmd_stopped", {
  errorCode: -32004,
  errorReason: "runtime_stopped",
  error: "Message moved to dead-letter queue because the target runtime stopped before delivery.",
});
const EXPIRED = failedRow("cmd_expired", {
  errorCode: -32004,
  errorReason: "undeliverable",
});
const PLAIN = failedRow("cmd_plain", { errorCode: -32602, error: "boot failed" });

async function mount(responses: Record<string, unknown>) {
  const { ctx, invoke } = fakeCtx({
    ...CONNECTED,
    queue_snapshot: snapshotWith([STOPPED, EXPIRED, PLAIN]),
    submission_recovery: () => ({ ...snapshotWith([]), entries: [], dismissed: [] }),
    ...responses,
  });
  const ui = new NexusUi(ctx);
  await ui.store.refresh();
  ui.sessionStream.bindRuntimeSession("integrator", "s_integrator");
  await ui.refreshQueueProjection("integrator");
  return { ui, invoke };
}

const rowFor = (ui: NexusUi, commandId: string) =>
  ui.queueProjection("integrator").messages.find((m) => m.commandId === commandId);

const ack = (count: number) => (args: unknown) => {
  const a = args as Record<string, unknown>;
  return {
    sourceGeneration: a.sourceGeneration,
    sessionId: a.sessionId,
    inFlightId: a.inFlightId,
    count,
  };
};

describe("dead-lettered queue rows", () => {
  it("names both dead-letter reasons and only flags DLQ rows as discardable", async () => {
    const { ui } = await mount({});
    expect(rowFor(ui, "cmd_stopped")).toMatchObject({
      state: "failed",
      failureReason: "agent's session stopped",
      discardable: true,
    });
    expect(rowFor(ui, "cmd_expired")).toMatchObject({
      failureReason: "couldn't be delivered within 1h",
      discardable: true,
    });
    const plain = rowFor(ui, "cmd_plain");
    expect(plain?.failureReason).toBeUndefined();
    expect(plain?.discardable).toBeUndefined();
    // A live transition carries errorReason without errorCode: still a DLQ row.
    expect(
      deadLetteredQueueRow({
        commandId: "c1",
        text: "x",
        state: "failed",
        createdAt: 1,
        errorReason: "undeliverable",
      }),
    ).toEqual({ inFlightId: "dlq_c1", reasonText: "couldn't be delivered within 1h" });
    expect(
      deadLetteredQueueRow({
        commandId: "c1",
        text: "x",
        state: "failed",
        createdAt: 1,
        errorCode: -32011,
        errorReason: "undeliverable",
      }),
    ).toBeNull();
    ui.dispose();
  });

  it("Retry on a DLQ row calls the dlq retry route; a non-DLQ row keeps the clientMessageId re-send", async () => {
    const { ui, invoke } = await mount({
      dlq_retry: ack(1),
      prompt: () => ({ disposition: "ack_pending_uncertain", sessionId: "s_integrator" }),
    });
    await ui.retryQueuedMessage("integrator", "cmd_stopped");
    expect(invoke).toHaveBeenCalledWith("dlq_retry", {
      name: "integrator",
      agentId: "a_integrator",
      sessionId: "s_integrator",
      gateway: "http://g",
      sourceGeneration: "source",
      commandId: "cmd_stopped",
      inFlightId: "dlq_cmd_stopped",
    });
    expect(invoke.mock.calls.some(([verb]) => verb === "prompt")).toBe(false);

    await ui.retryQueuedMessage("integrator", "cmd_plain");
    expect(invoke).toHaveBeenCalledWith(
      "prompt",
      expect.objectContaining({
        message: "text cmd_plain",
        clientMessageId: "client-cmd_plain",
        retry: true,
      }),
    );
    expect(invoke.mock.calls.filter(([verb]) => verb === "dlq_retry")).toHaveLength(1);
    ui.dispose();
  });

  it("X calls the dlq discard route and clears the row", async () => {
    const { ui, invoke } = await mount({
      dlq_discard: ack(1),
      queue_dismiss: (args: unknown) => {
        const a = args as Record<string, unknown>;
        return {
          sourceGeneration: a.sourceGeneration,
          sessionId: a.sessionId,
          dismissed: [
            { commandId: a.commandId, clientMessageId: a.clientMessageId, evidence: a.evidence },
          ],
        };
      },
    });
    expect(rowFor(ui, "cmd_expired")).toBeDefined();
    await ui.discardQueuedMessage("integrator", "cmd_expired");
    expect(invoke).toHaveBeenCalledWith(
      "dlq_discard",
      expect.objectContaining({ commandId: "cmd_expired", inFlightId: "dlq_cmd_expired" }),
    );
    expect(invoke).toHaveBeenCalledWith(
      "queue_dismiss",
      expect.objectContaining({ commandId: "cmd_expired" }),
    );
    expect(rowFor(ui, "cmd_expired")).toBeUndefined();
    expect(rowFor(ui, "cmd_stopped")).toBeDefined();
    ui.dispose();
  });

  it("a failed discard or retry leaves the row with a visible error", async () => {
    const { ui } = await mount({
      dlq_discard: new Error("Gateway 503"),
      dlq_retry: ack(0),
    });
    await expect(ui.discardQueuedMessage("integrator", "cmd_stopped")).rejects.toThrow(
      "Discard failed: Gateway 503",
    );
    expect(rowFor(ui, "cmd_stopped")).toMatchObject({
      state: "failed",
      failureReason: "agent's session stopped",
      actionError: "Discard failed: Gateway 503",
    });

    await expect(ui.retryQueuedMessage("integrator", "cmd_expired")).rejects.toThrow(
      "Retry failed: this message is no longer in Nexus's dead-letter queue",
    );
    expect(rowFor(ui, "cmd_expired")).toMatchObject({
      state: "failed",
      actionError: "Retry failed: this message is no longer in Nexus's dead-letter queue",
    });
    ui.dispose();
  });

  it("a newer transition of the row clears the stale action error", async () => {
    const { ui } = await mount({ dlq_discard: new Error("Gateway 503") });
    await expect(ui.discardQueuedMessage("integrator", "cmd_stopped")).rejects.toThrow();
    expect(rowFor(ui, "cmd_stopped")?.actionError).toBeDefined();
    ui.sessionStream.apply({
      session: "integrator",
      runtimeSessionId: "s_integrator",
      op: "queue_transition",
      queueSequence: 5,
      queueRevision: 5,
      command: {
        commandId: "cmd_stopped",
        clientMessageId: "client-cmd_stopped",
        sessionId: "s_integrator",
        text: "text cmd_stopped",
        state: "queued",
        mode: "queue",
        createdAt: 1,
        sequence: 5,
        revision: 5,
        correlationOwned: true,
      },
      correlationCurrent: true,
    });
    const row = rowFor(ui, "cmd_stopped");
    expect(row?.state).toBe("queued");
    expect(row?.actionError).toBeUndefined();
    expect(row?.discardable).toBeUndefined();
    ui.dispose();
  });
});

// Nexus 8.3.71.x has no DLQ: command_intents error_json is a serialized RpcError
// {code,message,data} or interrupted_prompt_error_json {code:-32004, reason:"interrupted"};
// no path writes reason runtime_stopped | undeliverable, and /api/v1/dlq is unrouted.
describe("dead-letter UI against a Nexus without DLQ routes", () => {
  const OLD_STOPPED = failedRow("cmd_old_rpc", {
    errorCode: -32004,
    error: "Codex native turn failed",
  });
  const OLD_INTERRUPTED = failedRow("cmd_old_interrupted", {
    errorCode: -32004,
    errorReason: "interrupted",
    error: "prompt interrupted before reply",
  });
  const OLD_NO_CODE = failedRow("cmd_old_bare", { error: "boot failed" });

  it("old-Nexus failed rows keep the pre-DLQ row and Retry", async () => {
    const { ui, invoke } = await mount({
      queue_snapshot: snapshotWith([OLD_STOPPED, OLD_INTERRUPTED, OLD_NO_CODE]),
      prompt: () => ({ disposition: "ack_pending_uncertain", sessionId: "s_integrator" }),
    });
    for (const id of ["cmd_old_rpc", "cmd_old_interrupted", "cmd_old_bare"]) {
      const row = rowFor(ui, id);
      expect(row?.state).toBe("failed");
      expect(row?.discardable).toBeUndefined();
      expect(row?.failureReason).toBeUndefined();
    }
    await ui.retryQueuedMessage("integrator", "cmd_old_rpc");
    expect(invoke).toHaveBeenCalledWith(
      "prompt",
      expect.objectContaining({ clientMessageId: "client-cmd_old_rpc", retry: true }),
    );
    expect(invoke.mock.calls.some(([verb]) => String(verb).startsWith("dlq_"))).toBe(false);
    ui.dispose();
  });

  const unsupported = (args: unknown) => ({ ...ack(0)(args), unsupported: true });

  it("a dlq route 404 on Retry falls back to the clientMessageId re-send and hides the DLQ UI", async () => {
    const { ui, invoke } = await mount({
      dlq_retry: unsupported,
      prompt: () => ({ disposition: "ack_pending_uncertain", sessionId: "s_integrator" }),
    });
    expect(rowFor(ui, "cmd_stopped")?.discardable).toBe(true);
    await ui.retryQueuedMessage("integrator", "cmd_stopped");
    expect(invoke).toHaveBeenCalledWith(
      "prompt",
      expect.objectContaining({ clientMessageId: "client-cmd_stopped", retry: true }),
    );
    for (const id of ["cmd_stopped", "cmd_expired"]) {
      const row = rowFor(ui, id);
      expect(row?.discardable).toBeUndefined();
      expect(row?.failureReason).toBeUndefined();
      expect(row?.actionError).toBeUndefined();
    }
    // The source is known to lack DLQ routes: no second DLQ call.
    await ui.retryQueuedMessage("integrator", "cmd_expired");
    expect(invoke.mock.calls.filter(([verb]) => verb === "dlq_retry")).toHaveLength(1);
    ui.dispose();
  });

  it("a dlq route 404 on X falls back to the ordinary dismiss", async () => {
    const { ui, invoke } = await mount({
      dlq_discard: unsupported,
      queue_dismiss: (args: unknown) => {
        const a = args as Record<string, unknown>;
        return {
          sourceGeneration: a.sourceGeneration,
          sessionId: a.sessionId,
          dismissed: [
            { commandId: a.commandId, clientMessageId: a.clientMessageId, evidence: a.evidence },
          ],
        };
      },
    });
    await ui.discardQueuedMessage("integrator", "cmd_expired");
    expect(invoke).toHaveBeenCalledWith(
      "queue_dismiss",
      expect.objectContaining({ commandId: "cmd_expired" }),
    );
    expect(rowFor(ui, "cmd_expired")).toBeUndefined();
    expect(rowFor(ui, "cmd_stopped")?.discardable).toBeUndefined();
    ui.dispose();
  });
});

describe("resending failed messages after an agent session change", () => {
  function makeSdkBinding(
    onChatPrompt: (callId: string, params: Record<string, unknown>) => Record<string, unknown>,
  ): ObjectBinding {
    return {
      daemonBootId: "boot-resend-1",
      capabilities: [],
      signal: new AbortController().signal,
      current: () => true,
      observe: () => () => {},
      transport: {
        async write(bytes: Uint8Array) {
          const call = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
          if (call.method === "live.command") {
            const inner = call.params as Record<string, unknown>;
            if (inner.method === "chat.prompt") {
              const reply = onChatPrompt(
                String(inner.callId ?? ""),
                (inner.params ?? {}) as Record<string, unknown>,
              );
              return new TextEncoder().encode(JSON.stringify(reply));
            }
          }
          if (call.method === "agents.roster") {
            return new TextEncoder().encode(
              JSON.stringify({
                ok: true,
                daemonBootId: "boot-resend-1",
                livePosition: { bootId: "boot-resend-1", seq: 1 },
                agents: [
                  { agentId: "a_integrator", name: "integrator", sessionId: "s_after_restart" },
                ],
              }),
            );
          }
          throw new Error(`unexpected SDK call: ${JSON.stringify(call)}`);
        },
      },
    };
  }

  it("resends a confirmed-failed message once via Agent.send with a fresh clientMessageId and replaces the old row", async () => {
    const seenByCallId = new Map<string, string>([
      ["client-before-restart", JSON.stringify({ expectedSessionId: "s_before_restart", text: "please check" })],
    ]);
    const dispatched: Array<{ callId: string; expectedSessionId: string; text: string }> = [];
    const binding = makeSdkBinding((callId, params) => {
      const expectedSessionId = String(params.expectedSessionId ?? "");
      const text = String(params.text ?? "");
      const fingerprint = JSON.stringify({ expectedSessionId, text });
      const prior = seenByCallId.get(callId);
      if (prior !== undefined && prior !== fingerprint) {
        return {
          ok: false,
          callId,
          status: "rejected",
          code: -32602,
          message: "idempotency key already belongs to a different command request",
        };
      }
      seenByCallId.set(callId, fingerprint);
      dispatched.push({ callId, expectedSessionId, text });
      return {
        ok: true,
        callId,
        status: "done",
        result: {
          commandId: `cmd_new_${dispatched.length}`,
          status: "pending",
          createdAt: Date.now(),
          revision: 3,
          sessionId: expectedSessionId,
          seq: 10,
        },
      };
    });

    let activeSession = "s_before_restart";
    const { ctx } = fakeCtx({
      status: {
        configured: true,
        connected: true,
        gatewayUrl: "bridge://local",
        recordingMode: "gateway",
        sourceGeneration: "gen-local",
      },
      threads: { threads: [] },
      members: () => ({
        members: [
          {
            agentId: "a_integrator",
            name: "integrator",
            sessionId: activeSession,
            agent: "claude",
            role: null,
            presence: "online",
            currentWork: null,
          },
        ],
      }),
      runtimes: () => ({
        runtimes: [
          {
            agentId: "a_integrator",
            runtimeId: "s_before_restart",
            active: false,
            stoppedAt: 5,
            presence: "offline",
            harness: "claude",
          },
        ],
      }),
    });
    (ctx as unknown as { nexus: { connect: () => Promise<ObjectBinding>; retire: () => void } }).nexus = {
      connect: async () => binding,
      retire: () => {},
    };

    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    // Mark bridge agent/send readiness active on this local node.
    (ui as unknown as {
      bridgeAgents: { isActive: () => boolean; nodeId: () => string | null; refresh: () => Promise<void>; stop: () => void };
      bridgeCommands: { isAvailable: () => boolean };
    }).bridgeAgents = { isActive: () => true, nodeId: () => "node-local", refresh: async () => {}, stop: () => {} };
    (ui as unknown as { bridgeCommands: { isAvailable: () => boolean } }).bridgeCommands.isAvailable = () => true;

    const yesterday = Date.now() - 24 * 60 * 60 * 1000;
    ui.sessionStream.bindRuntimeSession("integrator", "s_before_restart");
    ui.sessionStream.apply({
      session: "integrator",
      runtimeSessionId: "s_before_restart",
      op: "queue_transition",
      queueSequence: 2,
      queueRevision: 2,
      command: {
        commandId: "cmd_before_restart",
        clientMessageId: "client-before-restart",
        sessionId: "s_before_restart",
        text: "please check",
        state: "failed",
        mode: "queue",
        createdAt: yesterday,
        errorCode: -32602,
        error:
          "expectedSessionId/expectedRuntimeId did not become active before the agent startup wait expired",
        correlationOwned: true,
      },
      correlationCurrent: true,
    });

    activeSession = "s_after_restart";
    await ui.store.refresh();

    const before = rowFor(ui, "cmd_before_restart");
    expect(before?.error).toBe("The agent did not finish starting up in time.");

    // Rapid double-invocation sends only once and replaces the old row cleanly.
    await Promise.all([
      ui.retryQueuedMessage("integrator", "cmd_before_restart"),
      ui.retryQueuedMessage("integrator", "cmd_before_restart"),
    ]);

    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]!.expectedSessionId).toBe("s_after_restart");
    expect(dispatched[0]!.callId).not.toBe("client-before-restart");
    expect(dispatched[0]!.text).toBe("please check");

    const rows = ui.queueProjection("integrator").messages;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.commandId).toBe("cmd_new_1");
    expect(rows[0]!.clientMessageId).toBe(dispatched[0]!.callId);
    expect(rows[0]!.sessionId).toBe("s_after_restart");
    expect(rows[0]!.state).toBe("queued");
    expect(rows[0]!.deliveryEvidence).toBeUndefined();
    ui.dispose();
  });

  it("refuses uncertain rows without sending and translates idempotency refusals into plain actionError text", async () => {
    const promptCalls: Array<Record<string, unknown>> = [];
    let activeSession = "s_before_restart";
    const { ctx } = fakeCtx({
      ...CONNECTED,
      members: () => ({
        members: [
          {
            agentId: "a_integrator",
            name: "integrator",
            sessionId: activeSession,
            agent: "claude",
            role: null,
            presence: "online",
            currentWork: null,
          },
        ],
      }),
      runtimes: () => ({
        runtimes: [
          {
            agentId: "a_integrator",
            runtimeId: "s_before_restart",
            active: false,
            stoppedAt: 5,
            presence: "offline",
            harness: "claude",
          },
        ],
      }),
      queue_snapshot: {
        ...snapshotWith([
          failedRow("cmd_uncertain_old", {
            sessionId: "s_before_restart",
            errorCode: -32011,
            deliveryEvidence: "ack_pending_uncertain",
          }),
          failedRow("cmd_refused_old", {
            sessionId: "s_before_restart",
            errorCode: -32602,
            error: "boot failed",
          }),
        ]),
        sessionId: "s_before_restart",
      },
      submission_recovery: () => ({
        ...snapshotWith([]),
        sessionId: activeSession,
        entries: [],
        dismissed: [],
      }),
      prompt: (args: unknown) => {
        const a = args as Record<string, unknown>;
        promptCalls.push(a);
        return {
          disposition: "rejected_before_submission",
          sessionId: a.sessionId,
          clientMessageId: a.clientMessageId,
          error: "idempotency key already belongs to a different command request",
        };
      },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    ui.sessionStream.bindRuntimeSession("integrator", "s_before_restart");
    await ui.refreshQueueProjection("integrator");
    activeSession = "s_after_restart";
    await ui.store.refresh();

    await expect(ui.retryQueuedMessage("integrator", "cmd_uncertain_old")).rejects.toThrow(
      "unconfirmed",
    );
    expect(promptCalls).toHaveLength(0);

    await expect(ui.retryQueuedMessage("integrator", "cmd_refused_old")).rejects.toThrow(
      /agent's session changed/i,
    );
    expect(promptCalls).toHaveLength(1);
    expect(promptCalls[0]!.clientMessageId).not.toBe("client-cmd_refused_old");
    expect(rowFor(ui, "cmd_refused_old")?.actionError).toMatch(/agent's session changed/i);
    expect(rowFor(ui, "cmd_refused_old")?.actionError).not.toContain("idempotency key");
    ui.dispose();
  });

  it("refuses an unrecorded outgoing row after restart in plain words instead of duplicating or reusing across sessions", async () => {
    const promptCalls: Array<Record<string, unknown>> = [];
    let activeSession = "s_before_restart";
    const { ctx } = fakeCtx({
      status: { configured: true, connected: true, gatewayUrl: "http://g", recordingMode: "gateway" },
      threads: { threads: [] },
      members: () => ({
        members: [
          {
            agentId: "a_integrator",
            name: "integrator",
            sessionId: activeSession,
            agent: "claude",
            role: null,
            presence: "online",
            currentWork: null,
          },
        ],
      }),
      prompt: (args: unknown) => {
        promptCalls.push((args ?? {}) as Record<string, unknown>);
        return { disposition: "acknowledged", sessionId: activeSession };
      },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    ui.sessionStream.bindRuntimeSession("integrator", "s_before_restart");
    ui.beginSessionOutgoing("integrator", "did it arrive", "cid-unrecorded");
    ui.sessionOutgoing.neverArrived("integrator", "cid-unrecorded", () => true);

    activeSession = "s_after_restart";
    await ui.store.refresh();
    ui.sessionStream.bindRuntimeSession("integrator", "s_after_restart");

    await expect(
      ui.retrySessionOutgoing("integrator", "outgoing:cid-unrecorded"),
    ).rejects.toThrow(/couldn't confirm whether this message arrived before the agent restarted/i);
    expect(promptCalls).toHaveLength(0);
    ui.dispose();
  });

  const GATEWAY_STATUS = {
    configured: true,
    connected: true,
    gatewayUrl: "http://g",
    recordingMode: "gateway",
    sourceGeneration: "gen-1",
  };
  const oldAuthority = {
    agentId: "a_integrator",
    sessionId: "s_before_restart",
    gatewayUrl: "http://g",
  };
  const newAuthority = { ...oldAuthority, sessionId: "s_after_restart" };
  const oldOfflineMember = {
    agentId: "a_integrator",
    name: "integrator",
    sessionId: "s_before_restart",
    agent: "claude",
    role: null,
    presence: "offline",
    currentWork: null,
  };
  const newOnlineMember = {
    ...oldOfflineMember,
    sessionId: "s_after_restart",
    presence: "online",
  };
  const failedOldRow = {
    commandId: "cmd_old",
    clientMessageId: "client-old",
    sessionId: "s_before_restart",
    text: "please check",
    state: "failed" as const,
    mode: "queue" as const,
    createdAt: 1,
    errorCode: -32602,
    error: "boot failed",
    correlationOwned: true,
  };
  const acceptedReceipt = (args: Record<string, unknown>) => ({
    disposition: "acknowledged",
    sessionId: args.sessionId,
    clientMessageId: args.clientMessageId,
    receipt: {
      commandId: "cmd_new",
      clientMessageId: args.clientMessageId,
      sessionId: args.sessionId,
      state: "queued",
      revision: 4,
      seq: 11,
    },
  });
  async function explicitLaneUi(responses: Record<string, unknown>) {
    const { ctx } = fakeCtx({
      status: GATEWAY_STATUS,
      threads: { threads: [] },
      members: { members: [oldOfflineMember, newOnlineMember] },
      ...responses,
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    const lane = ui.sessionLaneKey("integrator", oldAuthority);
    ui.sessionStream.bindRuntimeSession(lane, "s_before_restart");
    ui.sessionStream.apply({
      session: lane,
      laneKey: lane,
      runtimeSessionId: "s_before_restart",
      op: "queue_transition",
      command: failedOldRow,
      correlationCurrent: true,
    });
    return ui;
  }

  it("resends with explicit authority to the unique live successor when old is offline and new is online", async () => {
    const promptCalls: Array<Record<string, unknown>> = [];
    const ui = await explicitLaneUi({
      prompt: (args: unknown) => {
        const a = args as Record<string, unknown>;
        promptCalls.push(a);
        return acceptedReceipt(a);
      },
      submission_recovery: (args: unknown) => {
        const a = args as Record<string, unknown>;
        return { sessionId: a.sessionId, sourceGeneration: "gen-1", entries: [], dismissed: [] };
      },
    });
    await ui.retryQueuedMessage("integrator", "cmd_old", oldAuthority);
    expect(promptCalls).toHaveLength(1);
    expect(promptCalls[0]).toMatchObject({
      message: "please check",
      sessionId: "s_after_restart",
      expectedGatewayUrl: "http://g",
    });
    expect(promptCalls[0]!.clientMessageId).not.toBe("client-old");
    expect(ui.queueProjection("integrator", oldAuthority).messages).toEqual([]);
    expect(ui.queueProjection("integrator", newAuthority).messages).toEqual([
      expect.objectContaining({
        commandId: "cmd_new",
        clientMessageId: promptCalls[0]!.clientMessageId,
        sessionId: "s_after_restart",
        state: "queued",
      }),
    ]);
    ui.dispose();
  });

  it("resends with explicit authority when only the active successor runtime is known", async () => {
    const promptCalls: Array<Record<string, unknown>> = [];
    const { ctx } = fakeCtx({
      status: GATEWAY_STATUS,
      threads: { threads: [] },
      members: { members: [] },
      runtimes: {
        runtimes: [
          {
            agentId: "a_integrator",
            runtimeId: "s_after_restart",
            active: true,
            stoppedAt: null,
            presence: "online",
            harness: "claude",
          },
        ],
      },
      prompt: (args: unknown) => {
        const a = args as Record<string, unknown>;
        promptCalls.push(a);
        return acceptedReceipt(a);
      },
      submission_recovery: (args: unknown) => {
        const a = args as Record<string, unknown>;
        return { sessionId: a.sessionId, sourceGeneration: "gen-1", entries: [], dismissed: [] };
      },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    const lane = ui.sessionLaneKey("integrator", oldAuthority);
    ui.sessionStream.bindRuntimeSession(lane, "s_before_restart");
    ui.sessionStream.apply({
      session: lane,
      laneKey: lane,
      runtimeSessionId: "s_before_restart",
      op: "queue_transition",
      command: failedOldRow,
      correlationCurrent: true,
    });
    await ui.retryQueuedMessage("integrator", "cmd_old", oldAuthority);
    expect(promptCalls).toHaveLength(1);
    expect(promptCalls[0]).toMatchObject({
      sessionId: "s_after_restart",
      expectedGatewayUrl: "http://g",
    });
    expect(ui.queueProjection("integrator", newAuthority).messages).toEqual([
      expect.objectContaining({
        commandId: "cmd_new",
        sessionId: "s_after_restart",
        state: "queued",
      }),
    ]);
    ui.dispose();
  });

  it("refuses a name-only cross-session resend when the display name now belongs to another agent", async () => {
    const promptCalls: Array<Record<string, unknown>> = [];
    const { ctx } = fakeCtx({
      status: GATEWAY_STATUS,
      threads: { threads: [] },
      members: {
        members: [{ ...newOnlineMember, agentId: "a_replacement" }],
      },
      runtimes: {
        runtimes: [
          {
            agentId: "a_integrator",
            runtimeId: "s_before_restart",
            active: false,
            stoppedAt: 5,
            presence: "offline",
            harness: "claude",
          },
        ],
      },
      prompt: (args: unknown) => {
        promptCalls.push(args as Record<string, unknown>);
        return acceptedReceipt(args as Record<string, unknown>);
      },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    ui.sessionStream.bindRuntimeSession("integrator", "s_before_restart");
    ui.sessionStream.apply({
      session: "integrator",
      runtimeSessionId: "s_before_restart",
      op: "queue_transition",
      command: failedOldRow,
      correlationCurrent: true,
    });
    await expect(ui.retryQueuedMessage("integrator", "cmd_old")).rejects.toThrow(
      /matched to the same agent/i,
    );
    expect(promptCalls).toHaveLength(0);
    expect(rowFor(ui, "cmd_old")?.state).toBe("failed");
    ui.dispose();
  });

  it("refuses a name-only cross-session resend when the identity moved to another node", async () => {
    const promptCalls: Array<Record<string, unknown>> = [];
    const { ctx } = fakeCtx({
      status: GATEWAY_STATUS,
      threads: { threads: [] },
      members: {
        members: [{ ...newOnlineMember, remote: true, node: "other-computer" }],
      },
      runtimes: {
        runtimes: [
          {
            agentId: "a_integrator",
            runtimeId: "s_before_restart",
            active: false,
            stoppedAt: 5,
            presence: "offline",
            harness: "claude",
          },
        ],
      },
      prompt: (args: unknown) => {
        promptCalls.push(args as Record<string, unknown>);
        return acceptedReceipt(args as Record<string, unknown>);
      },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    ui.sessionStream.bindRuntimeSession("integrator", "s_before_restart");
    ui.sessionStream.apply({
      session: "integrator",
      runtimeSessionId: "s_before_restart",
      op: "queue_transition",
      command: failedOldRow,
      correlationCurrent: true,
    });
    await expect(ui.retryQueuedMessage("integrator", "cmd_old")).rejects.toThrow(
      /matched to the same agent/i,
    );
    expect(promptCalls).toHaveLength(0);
    ui.dispose();
  });

  it("watches the successor lane for a checking receipt until it settles", async () => {
    const recoveryCalls: Array<Record<string, unknown>> = [];
    let sentClientMessageId = "";
    const ui = await explicitLaneUi({
      prompt: (args: unknown) => {
        const a = args as Record<string, unknown>;
        sentClientMessageId = String(a.clientMessageId);
        return {
          disposition: "accepted",
          sessionId: "s_after_restart",
          clientMessageId: sentClientMessageId,
          status: "checking",
        };
      },
      submission_recovery: (args: unknown) => {
        const a = args as Record<string, unknown>;
        recoveryCalls.push(a);
        return {
          sessionId: a.sessionId,
          sourceGeneration: "gen-1",
          dismissed: [],
          entries: [
            {
              clientMessageId: sentClientMessageId,
              text: "please check",
              operation: "prompt",
              status: "accepted",
              lookupSequence: 12,
              lookupRevision: 12,
              command: {
                commandId: "cmd_settled",
                clientMessageId: sentClientMessageId,
                sessionId: "s_after_restart",
                text: "please check",
                state: "queued",
                mode: "queue",
                createdAt: 2,
                seq: 12,
                revision: 12,
                correlationOwned: true,
              },
            },
          ],
        };
      },
    });
    await ui.retryQueuedMessage("integrator", "cmd_old", oldAuthority);
    await vi.waitFor(() => {
      expect(ui.queueProjection("integrator", newAuthority).messages).toEqual([
        expect.objectContaining({
          commandId: "cmd_settled",
          clientMessageId: sentClientMessageId,
          sessionId: "s_after_restart",
          state: "queued",
        }),
      ]);
    });
    expect(recoveryCalls.length).toBeGreaterThan(0);
    expect(recoveryCalls[0]).toMatchObject({
      agentId: "a_integrator",
      sessionId: "s_after_restart",
      gateway: "http://g",
    });
    ui.dispose();
  });

  it("refuses a name-only resend with no failed-row sessionId when the display name belongs to another agent", async () => {
    const promptCalls: Array<Record<string, unknown>> = [];
    const { ctx } = fakeCtx({
      status: GATEWAY_STATUS,
      threads: { threads: [] },
      members: {
        members: [{ ...newOnlineMember, agentId: "a_replacement" }],
      },
      runtimes: {
        runtimes: [
          {
            agentId: "a_integrator",
            runtimeId: "s_before_restart",
            active: false,
            stoppedAt: 5,
            presence: "offline",
            harness: "claude",
          },
        ],
      },
      prompt: (args: unknown) => {
        promptCalls.push(args as Record<string, unknown>);
        return acceptedReceipt(args as Record<string, unknown>);
      },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    ui.sessionStream.bindRuntimeSession("integrator", "s_before_restart");
    ui.sessionStream.apply({
      session: "integrator",
      runtimeSessionId: "s_before_restart",
      op: "queue_transition",
      command: { ...failedOldRow, sessionId: null },
      correlationCurrent: true,
    });
    await expect(ui.retryQueuedMessage("integrator", "cmd_old")).rejects.toThrow(
      /matched to the same agent/i,
    );
    expect(promptCalls).toHaveLength(0);
    ui.dispose();
  });

  it.each([
    ["offline member", { presence: "offline" }, []],
    [
      "stopped runtime",
      { presence: "online" },
      [
        {
          agentId: "a_integrator",
          runtimeId: "s_before_restart",
          active: false,
          stoppedAt: 5,
          presence: "offline",
          harness: "claude",
        },
      ],
    ],
  ])("refuses a name-only retry onto a unique %s", async (_name, memberOverride, runtimes) => {
    const promptCalls: Array<Record<string, unknown>> = [];
    const { ctx } = fakeCtx({
      status: GATEWAY_STATUS,
      threads: { threads: [] },
      members: {
        members: [
          {
            ...newOnlineMember,
            sessionId: "s_before_restart",
            ...memberOverride,
          },
        ],
      },
      runtimes: { runtimes },
      prompt: (args: unknown) => {
        promptCalls.push(args as Record<string, unknown>);
        return acceptedReceipt(args as Record<string, unknown>);
      },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    ui.sessionStream.bindRuntimeSession("integrator", "s_before_restart");
    ui.sessionStream.apply({
      session: "integrator",
      runtimeSessionId: "s_before_restart",
      op: "queue_transition",
      command: failedOldRow,
      correlationCurrent: true,
    });
    await expect(ui.retryQueuedMessage("integrator", "cmd_old")).rejects.toThrow(
      /offline or its session stopped/i,
    );
    expect(promptCalls).toHaveLength(0);
    ui.dispose();
  });

  it("sends a proven name-only successor on the same remote node through the gateway with its node, not local SDK", async () => {
    const promptCalls: Array<Record<string, unknown>> = [];
    const { ctx } = fakeCtx({
      status: { ...GATEWAY_STATUS, gatewayUrl: "bridge://local" },
      threads: { threads: [] },
      members: {
        members: [{ ...newOnlineMember, remote: true, node: "other-computer" }],
      },
      runtimes: {
        runtimes: [
          {
            agentId: "a_integrator",
            runtimeId: "s_before_restart",
            active: false,
            stoppedAt: 5,
            presence: "offline",
            harness: "claude",
            remote: true,
            node: "other-computer",
          },
        ],
      },
      prompt: (args: unknown) => {
        const a = args as Record<string, unknown>;
        promptCalls.push(a);
        return acceptedReceipt(a);
      },
    });
    (ctx as unknown as { nexus: { connect: () => Promise<object>; retire: () => void } }).nexus = {
      connect: async () => ({}),
      retire: () => {},
    };
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    ui.sessionStream.bindRuntimeSession("integrator", "s_before_restart");
    ui.sessionStream.apply({
      session: "integrator",
      runtimeSessionId: "s_before_restart",
      op: "queue_transition",
      command: failedOldRow,
      correlationCurrent: true,
    });
    await ui.retryQueuedMessage("integrator", "cmd_old");
    expect(promptCalls).toHaveLength(1);
    expect(promptCalls[0]).toMatchObject({
      node: "other-computer",
      sessionId: "s_after_restart",
      message: "please check",
    });
    ui.dispose();
  });
});
