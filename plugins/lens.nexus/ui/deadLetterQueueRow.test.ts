import { describe, expect, it, vi } from "vitest";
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
