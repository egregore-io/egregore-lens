import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginContext } from "./plugin-api";
import { NexusUi } from "./runtime";
import { createNexusSessionModelProfile } from "./chatContract";
import { compactLane, CompactUncertainError } from "./composerCompact";
import {
  createRuntimeSnapshotState,
  reduceRuntimeSnapshotState,
} from "./runtimeSnapshotState";
import { nexusPaneContextFromParams } from "./nexusPaneContext";
import { assertPaneContextCompatible } from "@/ui/workbench/protocol/paneContextBinding";
import {
  SESSION_QUEUE_COMMAND_LIMIT,
  SESSION_STREAM_ROW_LIMIT,
  type NexusQueueCommand,
  type NexusStreamRow,
} from "./sessionStreamStore";
import manifest from "../lens-plugin.json";

function fakeCtx(responses: Record<string, unknown>): {
  ctx: PluginContext;
  invoke: ReturnType<typeof vi.fn>;
  emit: (stream: string, payload: unknown) => void;
} {
  const kv = new Map<string, unknown>();
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  const invoke = vi.fn(async (verb: string, _args?: unknown) => {
    const canned = responses[verb];
    if (canned instanceof Error) throw canned;
    if (typeof canned === "function") return canned(_args);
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
      on: (stream: string, listener: (payload: unknown) => void) => {
        const group = listeners.get(stream) ?? new Set();
        group.add(listener);
        listeners.set(stream, group);
        return () => group.delete(listener);
      },
    },
    fail: vi.fn(),
  } as unknown as PluginContext;
  return {
    ctx,
    invoke,
    emit: (stream, payload) => {
      for (const listener of listeners.get(stream) ?? []) listener(payload);
    },
  };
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

it("uses backend-confirmed local operator identity without a password wizard", async () => {
  const responses = { ...CONNECTED, status: { ...CONNECTED.status,
    writeAuthenticated: true, localOperatorName: "Human Supervisor", localOperatorProject: "default" } };
  const { ctx, invoke } = fakeCtx(responses);
  const ui = new NexusUi(ctx);
  expect(ui.showFirstBootWizard()).toBe(false);
  await ui.store.refresh();
  expect(ui.identityName()).toBe("Human Supervisor");
  expect(ui.needsFirstBoot()).toBe(false);
  expect(ui.showFirstBootWizard()).toBe(false);
  expect(ctx.storage.get("identity", null)).toBeNull();
  expect(invoke.mock.calls.some(([verb]) => verb === "login")).toBe(false);
  responses.status = { ...responses.status, writeAuthenticated: false };
  await ui.store.refresh();
  expect(ui.identityName()).toBe("operator");
  expect(ui.showFirstBootWizard()).toBe(true);
  ui.dispose();
});

it.each(["disconnected", "signed-out", "missing-project"])(
  "does not adopt local operator presentation when %s", async (failure) => {
    const { ctx } = fakeCtx({ ...CONNECTED, status: { ...CONNECTED.status,
      connected: failure !== "disconnected", writeAuthenticated: failure !== "signed-out",
      localOperatorName: "unverified", localOperatorProject: failure === "missing-project" ? null : "default" } });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    expect(ui.identityName()).toBe("operator");
    expect(ui.needsFirstBoot()).toBe(true);
    ui.dispose();
  },
);

it("captures side-chat brief identity in params, binding and restoration", async () => {
  const { ctx } = fakeCtx(CONNECTED);
  const ui = new NexusUi(ctx);
  await ui.store.refresh();
  ui.openSideChat("session", "integrator", undefined, "brief");
  const exact = { agentId: "a_integrator", sessionId: "s_integrator", gatewayUrl: "http://g" };
  expect(ctx.nav.openSurface).toHaveBeenCalledWith("nexus-conversation",
    expect.objectContaining(exact), expect.objectContaining({
      regionAffinity: "right",
      chatBinding: expect.objectContaining({ target: expect.objectContaining(exact) }),
    }));
  const surface = manifest.contributes.surfaces.find(surface => surface.id === "nexus-conversation")!;
  expect(surface.restorableParams).toEqual(expect.arrayContaining([...Object.keys(exact), "view"]));
  ui.dispose();
});

it("captures direct main author entry before a display name can be reused", async () => {
  const { ctx } = fakeCtx(CONNECTED);
  const ui = new NexusUi(ctx);
  await ui.store.refresh();
  ui.openConversation("session", "integrator");
  expect(ctx.nav.openSurface).toHaveBeenCalledWith("nexus-conversation",
    { mode: "session", target: "integrator", agentId: "a_integrator", sessionId: "s_integrator", gatewayUrl: "http://g" },
    expect.anything(), expect.anything());
  expect(ui.activeLane()).toMatchObject({ agentId: "a_integrator", sessionId: "s_integrator" });
  ui.dispose();
});

it("phone agent open leaves the transcript visible until Brief is requested", async () => {
  vi.stubGlobal("window", { dispatchEvent: vi.fn() });
  vi.stubGlobal("document", { documentElement: { hasAttribute: (key: string) => key === "data-lens-phone" } });
  const { ctx } = fakeCtx(CONNECTED);
  const ui = new NexusUi(ctx);
  try {
    await ui.store.refresh();
    ui.openAgentSession("integrator");
    expect(ctx.nav.openSurface).toHaveBeenCalledTimes(1);
    expect(ctx.nav.openSurface).toHaveBeenCalledWith("nexus-conversation",
      expect.objectContaining({ target: "integrator", agentId: "a_integrator", sessionId: "s_integrator" }), expect.anything(), expect.anything());
    ui.openAgentBrief("integrator");
    expect(ctx.nav.openSurface).toHaveBeenLastCalledWith("nexus-agent-brief",
      expect.objectContaining({ target: "integrator", agentId: "a_integrator", sessionId: "s_integrator" }), { title: "integrator" });
  } finally { ui.dispose(); vi.unstubAllGlobals(); }
});

it("opens only the desktop transcript until its Brief is requested", async () => {
  const dispatchEvent = vi.fn();
  vi.stubGlobal("window", { dispatchEvent });
  const { ctx } = fakeCtx(CONNECTED);
  const ui = new NexusUi(ctx);
  try {
    await ui.store.refresh();
    ui.openAgentSession("integrator");
    expect(ctx.nav.openSurface).toHaveBeenCalledTimes(1);
    expect(dispatchEvent).not.toHaveBeenCalledWith(expect.objectContaining({ type: "lens:nexus-agent-brief-params" }));
    ui.openAgentBrief("integrator");
    expect(ctx.nav.openSurface).toHaveBeenCalledWith("nexus-agent-brief",
      { target: "integrator", agentId: "a_integrator", sessionId: "s_integrator", gatewayUrl: "http://g" }, { title: "integrator" });
    expect(ctx.nav.openSurface).toHaveBeenCalledWith("nexus-conversation",
      expect.objectContaining({ target: "integrator", agentId: "a_integrator", sessionId: "s_integrator" }), expect.anything(), expect.anything());
    expect(dispatchEvent).toHaveBeenCalledWith(expect.objectContaining({ detail: expect.objectContaining({ agentId: "a_integrator", sessionId: "s_integrator" }) }));
  } finally { ui.dispose(); vi.unstubAllGlobals(); }
});

it("preserves reasoning when projecting the exact session stream", async () => {
  const { ctx } = fakeCtx(CONNECTED);
  const ui = new NexusUi(ctx);
  await ui.store.refresh();
  const authority = { agentId: "a_integrator", sessionId: "s_integrator" };
  const lane = ui.sessionLaneKey("old-name", authority);
  ui.sessionStream.apply({ session: lane, op: "upsert", row: { id: "thought", role: "agent", channel: "reasoning", text: "same", when: 0 } });
  expect(ui.sessionConversationRows("old-name", "operator", authority)[0]).toMatchObject({ channel: "reasoning", author: "integrator", authorKind: "claude" });
  ui.dispose();
});

function completedModelReceiptMutation(
  session: string,
  runtimeSessionId: string,
  clientId: string,
  catalogRevision: string,
  modelId: string,
  nativeAckId: string,
) {
  return {
    session,
    gateway: "http://g",
    agentId: "a_shared",
    runtimeSessionId,
    op: "command_receipt" as const,
    commandKind: "harness.prompt",
    commandId: `cmd:${clientId}`,
    clientId,
    sessionId: runtimeSessionId,
    state: "completed" as const,
    revision: 2,
    seq: 2,
    callerId: "s_operator",
    callerKind: "local.human",
    callerName: "Operator",
    callerSessionId: "s_operator",
    result: {
      delivered: true,
      appliedModel: {
        catalogRevision,
        modelId,
        runtimeId: `runtime:${runtimeSessionId}`,
        adapterGeneration: `adapter:${runtimeSessionId}`,
        nativeAckId,
      },
    },
  };
}

describe("NexusUi session runtime contract", () => {
  describe("native queue delivery", () => {
    const target = "integrator";
    const authority = {
      gatewayUrl: "http://g", agentId: "a_integrator", sessionId: "s_integrator",
    };

    function nativeCommand(sequence: number) {
      return {
        commandId: `command-${sequence}`,
        clientMessageId: `client-${sequence}`,
        sessionId: authority.sessionId,
        correlationOwned: true,
        text: "native queued prompt",
        state: "completed",
        nativeQueued: true,
        mode: "queue",
        createdAt: sequence,
        revision: sequence,
        sequence,
      } satisfies NexusQueueCommand;
    }

    function nativeInput(command: ReturnType<typeof nativeCommand>) {
      return {
        id: command.clientMessageId,
        messageId: command.clientMessageId,
        role: "operator",
        when: command.createdAt,
        text: command.text,
      };
    }

    function applySnapshot(
      ui: NexusUi, lane: string, sequence: number, commands: NexusQueueCommand[],
    ) {
      ui.sessionStream.apply({
        session: lane,
        op: "queue_snapshot",
        queueSequence: sequence,
        queueRevision: sequence,
        correlationCurrent: true,
        commands,
      });
    }

    it("requires a matching operator input in the same exact lane", () => {
      const { ctx } = fakeCtx(CONNECTED);
      const ui = new NexusUi(ctx);
      try {
        const other = { ...authority, sessionId: "s_other" };
        const lane = ui.sessionLaneKey(target, authority);
        const otherLane = ui.sessionLaneKey(target, other);
        const command = nativeCommand(1);
        const row = nativeInput(command);
        ui.sessionStream.bindRuntimeSession(lane, authority.sessionId);
        ui.sessionStream.bindRuntimeSession(otherLane, other.sessionId);
        applySnapshot(ui, lane, 1, [command]);
        applySnapshot(ui, otherLane, 1, [{ ...command, sessionId: other.sessionId }]);
        ui.sessionStream.apply({ session: otherLane, op: "upsert", row });

        for (const unrelated of [
          { ...row, id: "old-native-input", messageId: "old-native-client" },
          { ...row, text: "different text" },
          { ...row, role: "system" },
        ]) {
          ui.sessionStream.apply({ session: lane, op: "upsert", row: unrelated });
          expect(ui.queueProjection(target, authority).messages).toEqual([
            expect.objectContaining({
              commandId: command.commandId, deliveryEvidence: "native_queued",
            }),
          ]);
        }
        expect(ui.queueProjection(target, other).messages).toEqual([]);

        ui.sessionStream.apply({ session: lane, op: "upsert", row });
        expect(ui.queueProjection(target, authority).messages).toEqual([]);
      } finally {
        ui.dispose();
      }
    });

    describe("send now", () => {
      const exactArgs = {
        name: target, agentId: authority.agentId, sessionId: authority.sessionId,
        expectedGatewayUrl: authority.gatewayUrl,
      };

      async function queuedLane(responses: Record<string, unknown>, ...commands: NexusQueueCommand[]) {
        responses.status = { sendNowAvailable: true, ...(responses.status as object) };
        const { ctx, invoke } = fakeCtx(responses);
        const ui = new NexusUi(ctx);
        await ui.store.refresh();
        const lane = ui.sessionLaneKey(target, authority);
        ui.sessionStream.bindRuntimeSession(lane, authority.sessionId);
        applySnapshot(ui, lane, commands.length, commands);
        return { ui, lane, invoke };
      }

      const sendNowCalls = (invoke: ReturnType<typeof vi.fn>) =>
        invoke.mock.calls.filter(([verb]) => verb === "send_now");

      it("requires positive daemon support before invoking the queue action", async () => {
        const { ui, invoke } = await queuedLane({
          ...CONNECTED, status: { ...CONNECTED.status, sendNowAvailable: undefined },
          send_now: { ok: true },
        }, nativeCommand(1));
        try {
          await expect(ui.sendQueuedNow(target, authority)).rejects.toThrow(
            "Send queued now is unavailable on this Nexus daemon",
          );
          expect(sendNowCalls(invoke)).toHaveLength(0);
        } finally {
          ui.dispose();
        }
      });

      it("calls send_now on the exact lane and retires each row on its own native input", async () => {
        const first = nativeCommand(1);
        const second = nativeCommand(2);
        const { ui, lane, invoke } = await queuedLane({ ...CONNECTED, send_now: { ok: true } }, first, second);
        try {
          await ui.sendQueuedNow(target, authority);
          expect(sendNowCalls(invoke)).toEqual([["send_now", exactArgs]]);
          // No optimistic delivery: the RPC succeeding is not the agent's input.
          expect(ui.queueProjection(target, authority).messages).toEqual([
            expect.objectContaining({ commandId: first.commandId, deliveryEvidence: "native_queued" }),
            expect.objectContaining({ commandId: second.commandId, deliveryEvidence: "native_queued" }),
          ]);
          ui.sessionStream.apply({ session: lane, op: "upsert", row: nativeInput(first) });
          expect(ui.queueProjection(target, authority).messages).toEqual([
            expect.objectContaining({ commandId: second.commandId, deliveryEvidence: "native_queued" }),
          ]);
          ui.sessionStream.apply({ session: lane, op: "upsert", row: nativeInput(second) });
          expect(ui.queueProjection(target, authority).messages).toEqual([]);
        } finally {
          ui.dispose();
        }
      });

      it("refuses when the lane binding changed before sending", async () => {
        const command = nativeCommand(1);
        const responses: Record<string, unknown> = { ...CONNECTED, send_now: { ok: true } };
        const { ui, invoke } = await queuedLane(responses, command);
        try {
          responses.members = {
            members: [{ ...CONNECTED.members.members[0], sessionId: "s_replacement" }],
          };
          await ui.store.refresh();
          await expect(ui.sendQueuedNow(target, authority)).rejects.toThrow();
          expect(sendNowCalls(invoke)).toEqual([]);
        } finally {
          ui.dispose();
        }
      });

      it("two seats of one exact lane do not send the native hotkey twice", async () => {
        const command = nativeCommand(1);
        const releases: Array<(value: unknown) => void> = [];
        const { ui, invoke } = await queuedLane({
          ...CONNECTED, send_now: () => new Promise(resolve => releases.push(resolve)),
        }, command);
        try {
          const first = ui.sendQueuedNow(target, authority);
          await vi.waitFor(() => expect(sendNowCalls(invoke)).toHaveLength(1));
          let secondSettled = false;
          const second = ui.sendQueuedNow(target, { ...authority }).finally(() => { secondSettled = true; });
          await Promise.resolve();
          expect(secondSettled).toBe(false);
          const sentBeforeRelease = sendNowCalls(invoke).length;
          for (const release of releases) release({ ok: true });
          await Promise.all([first, second]);
          expect(sentBeforeRelease).toBe(1);
        } finally { ui.dispose(); }
      });

      it("a seat under a new operator source never joins or inherits the old in-flight send", async () => {
        const command = nativeCommand(1);
        const releases: Array<(value: unknown) => void> = [];
        const { ui, invoke } = await queuedLane({
          ...CONNECTED, send_now: () => new Promise(resolve => releases.push(resolve)),
        }, command);
        try {
          const first = ui.sendQueuedNow(target, authority);
          await vi.waitFor(() => expect(sendNowCalls(invoke)).toHaveLength(1));
          ui.store.noteAuthorityChange();
          await expect(ui.sendQueuedNow(target, { ...authority })).rejects.toThrow(/already in progress/u);
          expect(sendNowCalls(invoke)).toHaveLength(1);
          for (const release of releases) release({ ok: true });
          await first.catch(() => undefined);
        } finally { ui.dispose(); }
      });

      it("a retained native row cannot send while queue authority is unavailable", async () => {
        const command = nativeCommand(1);
        const { ui, lane, invoke } = await queuedLane({ ...CONNECTED, send_now: { ok: true } }, command);
        try {
          ui.sessionStream.apply({ session: lane, op: "queue_authority", available: false, error: "queue projection lost" });
          expect(ui.sessionStream.getSnapshot(lane).queueAuthority.available).toBe(false);
          expect(ui.queueProjection(target, authority).messages).toHaveLength(1);
          await expect(ui.sendQueuedNow(target, authority)).rejects.toThrow("Queue state unavailable");
          expect(sendNowCalls(invoke)).toHaveLength(0);
        } finally { ui.dispose(); }
      });

      it("reports a binding change while send_now was in flight", async () => {
        const command = nativeCommand(1);
        let release!: (value: unknown) => void;
        const responses: Record<string, unknown> = {
          ...CONNECTED,
          send_now: () => new Promise((resolve) => { release = resolve; }),
        };
        const { ui, invoke } = await queuedLane(responses, command);
        try {
          const sent = ui.sendQueuedNow(target, authority);
          await vi.waitFor(() => expect(sendNowCalls(invoke)).toHaveLength(1));
          responses.members = {
            members: [{ ...CONNECTED.members.members[0], sessionId: "s_replacement" }],
          };
          await ui.store.refresh();
          release({ ok: true });
          await expect(sent).rejects.toThrow(/binding changed/u);
          expect(sendNowCalls(invoke)).toEqual([["send_now", exactArgs]]);
        } finally {
          ui.dispose();
        }
      });

      it.each([
        ["a command still in the Lens queue", { state: "queued", nativeQueued: undefined }],
        ["another session's command", { sessionId: "s_other" }],
      ] as const)("refuses %s", async (_label, patch) => {
        const command = { ...nativeCommand(1), ...patch } as NexusQueueCommand;
        const { ui, invoke } = await queuedLane({ ...CONNECTED, send_now: { ok: true } }, command);
        try {
          await expect(ui.sendQueuedNow(target, authority)).rejects.toThrow(/No messages are waiting/u);
          expect(sendNowCalls(invoke)).toEqual([]);
        } finally {
          ui.dispose();
        }
      });
    });

    it("reconciles hydrated input with a later queue snapshot while ignoring approvals", () => {
      const { ctx } = fakeCtx(CONNECTED);
      const ui = new NexusUi(ctx);
      try {
        const lane = ui.sessionLaneKey(target, authority);
        const delivered = nativeCommand(1);
        const awaiting = nativeCommand(2);
        const saved = (command: ReturnType<typeof nativeCommand>, kind: string): NexusStreamRow => ({
          ...nativeInput(command),
          evidence: {
            binding: { gateway: authority.gatewayUrl, agentId: authority.agentId, sessionId: authority.sessionId },
            recordingId: "recording",
            nativeVersion: { fileIdentity: "file", branchId: "main", revision: 1 },
            kind,
            label: kind,
            entry: {
              revision: 1, ordinal: command.sequence, branch_id: "main",
              record: {
                schema: "nexus.recording.hook.v1",
                payload: { event: { document: { kind, data: { clientMessageId: command.clientMessageId, text: command.text } } } },
              },
            },
          },
        });
        ui.sessionStream.bindRuntimeSession(lane, authority.sessionId);
        ui.sessionStream.seed(lane, [saved(delivered, "user_input"), saved(awaiting, "approval")], false);
        applySnapshot(ui, lane, 2, [delivered, awaiting]);
        ui.sessionStream.clearTranscriptRows();

        expect(ui.queueProjection(target, authority).messages.map(({ commandId }) => commandId))
          .toEqual([awaiting.commandId]);
      } finally {
        ui.dispose();
      }
    });

    it.each(["completed", "started"] as const)("retires a command whose input arrives while %s and is evicted in the same batch", (state) => {
      const { ctx } = fakeCtx(CONNECTED);
      const ui = new NexusUi(ctx);
      try {
        const lane = ui.sessionLaneKey(target, authority);
        const command = nativeCommand(1);
        const row = nativeInput(command);
        ui.sessionStream.bindRuntimeSession(lane, authority.sessionId);
        applySnapshot(ui, lane, 1, [{ ...command, state, nativeQueued: state === "completed" }]);
        expect(ui.queueProjection(target, authority).messages).toHaveLength(1);

        ui.sessionStream.applyBatch([
          { session: lane, op: "upsert", row },
          ...Array.from({ length: SESSION_STREAM_ROW_LIMIT }, (_, index) => ({
            session: lane,
            op: "upsert" as const,
            row: { id: `filler-${index}`, role: "agent", when: index + 2, text: "later output" },
          })),
        ]);

        const snapshot = ui.sessionStream.getSnapshot(lane);
        expect(snapshot.rows.size).toBe(SESSION_STREAM_ROW_LIMIT);
        expect(snapshot.rows.has(row.id)).toBe(false);
        expect(snapshot.queueCommands.has(command.commandId)).toBe(true);
        if (state === "started") {
          applySnapshot(ui, lane, 2, [{ ...command, sequence: 2, revision: 2 }]);
        }
        expect(ui.queueProjection(target, authority).messages).toEqual([]);
      } finally {
        ui.dispose();
      }
    });

    it("keeps a delivered command retired after removal and same-source reconnect", async () => {
      const command = nativeCommand(1);
      const row = nativeInput(command);
      const status = {
        ...CONNECTED.status,
        localOperatorName: "operator",
        localOperatorProject: "default",
        writeAuthenticated: true,
      };
      const responses: Record<string, unknown> = {
        ...CONNECTED,
        status,
        queue_snapshot: {
          target, sessionId: authority.sessionId, sourceGeneration: "source",
          seq: 1, revision: 1, commands: [command],
        },
        observe_tail: { events: [], live: true, sourceGeneration: "source" },
        submission_recovery: {
          sessionId: authority.sessionId, sourceGeneration: "source", entries: [], dismissed: [],
        },
        session_transcript_cached: null,
      };
      const { ctx, invoke } = fakeCtx(responses);
      const ui = new NexusUi(ctx);
      try {
        await ui.store.refresh();
        await ui.bootstrapSession(target, authority.sessionId, true, authority);
        expect(ui.queueProjection(target, authority).messages).toHaveLength(1);
        const lane = ui.sessionLaneKey(target, authority);
        ui.sessionStream.applyBatch([
          { session: lane, op: "upsert", row },
          { session: lane, op: "remove", rowId: row.id },
        ]);
        expect(ui.sessionStream.getSnapshot(lane).rows.has(row.id)).toBe(false);
        expect(ui.queueProjection(target, authority).messages).toEqual([]);

        responses.status = {
          configured: false, connected: false, offlineGatewayUrl: authority.gatewayUrl,
        };
        await ui.store.refresh();
        expect(ui.store.getSnapshot().gatewayOffline).toBe(true);
        responses.status = status;
        await ui.store.refresh();
        expect(ui.store.getSnapshot().gatewayOffline).toBe(false);
        invoke.mockClear();
        await ui.bootstrapSession(target, authority.sessionId, true, authority);
        expect(invoke.mock.calls.some(([verb]) => verb === "queue_snapshot")).toBe(true);
        const snapshot = ui.sessionStream.getSnapshot(lane);
        expect(snapshot.rows.has(row.id)).toBe(false);
        expect(snapshot.queueCommands.has(command.commandId)).toBe(true);
        expect(ui.queueProjection(target, authority).messages).toEqual([]);
      } finally {
        ui.dispose();
      }
    });

    it("retains delivery only for commands within the queue capacity", () => {
      const { ctx } = fakeCtx(CONNECTED);
      const ui = new NexusUi(ctx);
      try {
        const lane = ui.sessionLaneKey(target, authority);
        const commands = Array.from(
          { length: SESSION_QUEUE_COMMAND_LIMIT }, (_, index) => nativeCommand(index + 1),
        );
        ui.sessionStream.bindRuntimeSession(lane, authority.sessionId);
        applySnapshot(ui, lane, SESSION_QUEUE_COMMAND_LIMIT, commands);
        ui.sessionStream.applyBatch(commands.flatMap((command) => {
          const row = nativeInput(command);
          return [
            { session: lane, op: "upsert" as const, row },
            { session: lane, op: "remove" as const, rowId: row.id },
          ];
        }));
        expect(ui.queueProjection(target, authority).messages).toHaveLength(0);
        expect(ui.sessionStream.getSnapshot(lane).nativeSubmissions.size)
          .toBe(SESSION_QUEUE_COMMAND_LIMIT);

        const next = nativeCommand(SESSION_QUEUE_COMMAND_LIMIT + 1);
        ui.sessionStream.apply({
          session: lane, op: "queue_transition", correlationCurrent: true, command: next,
        });
        const snapshot = ui.sessionStream.getSnapshot(lane);
        expect(snapshot.queueCommands.size).toBe(SESSION_QUEUE_COMMAND_LIMIT);
        expect(snapshot.queueCommands.has(commands[0].commandId)).toBe(false);
        expect(snapshot.nativeSubmissions.size).toBe(SESSION_QUEUE_COMMAND_LIMIT - 1);
        expect(snapshot.nativeSubmissions.has(commands[0].clientMessageId)).toBe(false);
        expect(ui.queueProjection(target, authority).messages.map(({ commandId }) => commandId))
          .toEqual([next.commandId]);

        const reused = {
          ...nativeCommand(SESSION_QUEUE_COMMAND_LIMIT + 2),
          clientMessageId: commands[0].clientMessageId,
        };
        applySnapshot(ui, lane, reused.sequence, [...commands.slice(2), next, reused]);
        expect(ui.queueProjection(target, authority).messages.map(({ commandId }) => commandId))
          .toEqual([next.commandId, reused.commandId]);
      } finally {
        ui.dispose();
      }
    });

    it("retires nativeQueued rows strictly from Nexus deliveryEvents catch-up and never polls reconcile_native_queued", async () => {
      const delivered = nativeCommand(1);
      const stillWaiting = nativeCommand(2);
      const status = {
        ...CONNECTED.status,
        recordingMode: "gateway",
        localOperatorName: "operator",
        localOperatorProject: "default",
        writeAuthenticated: true,
      };
      const responses: Record<string, unknown> = {
        ...CONNECTED,
        status,
        queue_snapshot: {
          target, sessionId: authority.sessionId, sourceGeneration: "source",
          seq: 2, revision: 2, commands: [delivered, stillWaiting],
        },
        observe_tail: {
          events: [],
          live: true,
          sourceGeneration: "source",
          deliveryEvents: [
            {
              stage: "in_context",
              sessionId: authority.sessionId,
              agentId: authority.agentId,
              clientMessageIds: [delivered.clientMessageId!],
              deliveredSeq: 12,
              cursor: "rev_12",
              ts: 2000,
            },
          ],
        },
        submission_recovery: {
          sessionId: authority.sessionId, sourceGeneration: "source", entries: [], dismissed: [],
        },
        session_transcript_cached: null,
        session_transcript: {
          events: [], has_before: true, has_after: false,
          cursors: { before: { row_id: "older-page" }, after: null },
          head: { root_id: "file-1", revision: 2600 },
          recording_mode: "gateway",
        },
      };
      const { ctx, invoke } = fakeCtx(responses);
      const ui = new NexusUi(ctx);
      try {
        await ui.store.refresh();
        const lane = ui.sessionLaneKey(target, authority);
        ui.beginSessionOutgoing(target, delivered.text, delivered.clientMessageId!, authority);
        ui.beginSessionOutgoing(target, stillWaiting.text, stillWaiting.clientMessageId!, authority);
        expect(ui.sessionOutgoing.project(lane, [], "operator")).toEqual([]);
        expect(ui.sessionOutgoing.pendingAuxMessages(lane).map((row) => row.clientMessageId))
          .toEqual([delivered.clientMessageId, stillWaiting.clientMessageId]);
        await ui.bootstrapSession(target, authority.sessionId, true, authority);
        await ui.refreshQueueProjection(target, authority);
        await ui.reconcileNativeQueued(target, authority);
        const reconcileCalls = invoke.mock.calls.filter(([verb]) => verb === "reconcile_native_queued");
        expect(reconcileCalls).toHaveLength(0);
        expect(ui.queueProjection(target, authority).messages.map(({ commandId }) => commandId))
          .toEqual([stillWaiting.commandId]);
        expect(ui.sessionStream.getSnapshot(lane).lastDeliveredSeq).toBe(12);
        expect(ui.sessionStream.getSnapshot(lane).deliveryCursor).toBe("rev_12");
      } finally {
        ui.dispose();
      }
    });

    it("never invokes reconcile_native_queued across transcript pushes or queue refreshes on headless/headed lanes", async () => {
      vi.useFakeTimers();
      const cmd = nativeCommand(9);
      const status = {
        ...CONNECTED.status,
        recordingMode: "gateway",
        localOperatorName: "Supervisor",
        localOperatorProject: "default",
        writeAuthenticated: true,
      };
      let queueSeq = 9;
      let historyRevision = 10;
      const { ctx, invoke, emit } = fakeCtx({
        ...CONNECTED,
        status,
        queue_snapshot: () => ({
          target, sessionId: authority.sessionId, sourceGeneration: "source",
          seq: queueSeq, revision: queueSeq, commands: [cmd],
        }),
        observe_tail: () => ({
          events: [],
          live: true,
          sourceGeneration: "source",
          queue: {
            target, sessionId: authority.sessionId, sourceGeneration: "source",
            seq: queueSeq, revision: queueSeq, commands: [cmd],
          },
        }),
        submission_recovery: {
          sessionId: authority.sessionId, sourceGeneration: "source", entries: [], dismissed: [],
        },
        session_transcript_cached: null,
        session_transcript: () => ({
          events: [], has_before: false, has_after: false,
          cursors: { before: null, after: null },
          head: { root_id: "file-1", revision: historyRevision },
          recording_mode: "gateway",
        }),
      });
      const ui = new NexusUi(ctx);
      let releaseObserver: (() => void) | null = null;
      try {
        await ui.store.refresh();
        const lane = ui.sessionLaneKey(target, authority);
        ui.sessionStream.bindRuntimeSession(lane, authority.sessionId);
        await ui.refreshQueueProjection(target, authority);
        releaseObserver = ui.retainSessionObserver(target, authority.sessionId, authority);
        let pushSeq = 0;
        for (let tick = 0; tick < 5; tick += 1) {
          await vi.advanceTimersByTimeAsync(2_000);
          emit("session-stream", {
            session: target,
            gateway: status.gatewayUrl,
            agentId: authority.agentId,
            runtimeSessionId: authority.sessionId,
            op: "transcript_updated",
            latestSeq: ++pushSeq,
          });
          await vi.advanceTimersByTimeAsync(16);
        }
        expect(invoke.mock.calls.filter(([verb]) => verb === "reconcile_native_queued")).toHaveLength(0);
        // Delivery event immediately retires the queued row without any history scan.
        emit("session-stream", {
          session: target,
          gateway: status.gatewayUrl,
          agentId: authority.agentId,
          runtimeSessionId: authority.sessionId,
          sourceGeneration: "source",
          op: "delivery_status",
          delivery: {
            stage: "accepted_by_harness",
            transport: "acp",
            sessionId: authority.sessionId,
            agentId: authority.agentId,
            clientMessageIds: [cmd.clientMessageId!],
            deliveredSeq: 1,
            ts: Date.now(),
          },
        });
        await vi.advanceTimersByTimeAsync(16);
        expect(ui.queueProjection(target, authority).messages).toEqual([]);
        expect(invoke.mock.calls.filter(([verb]) => verb === "reconcile_native_queued")).toHaveLength(0);
      } finally {
        releaseObserver?.();
        ui.dispose();
        vi.useRealTimers();
      }
    });

    it("restart missed while disconnected marks pre-restart outgoing Resend, advances cursor, and preserves new sends across reconnects", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(1_000);
      const preRestartCmd = { ...nativeCommand(1), createdAt: 1_000 };
      const postRestartCmd = { ...nativeCommand(2), createdAt: 5_000 };
      const status = {
        ...CONNECTED.status,
        recordingMode: "gateway",
        localOperatorName: "Supervisor",
        localOperatorProject: "default",
        writeAuthenticated: true,
      };
      let phase: "reconnect1" | "reconnect2_same_epoch" | "reconnect3_new_epoch" = "reconnect1";
      const observeTailCalls: Array<Record<string, unknown>> = [];
      let queueSeq = 1;
      let queueCommands = [preRestartCmd];
      const { ctx, invoke } = fakeCtx({
        ...CONNECTED,
        status,
        queue_snapshot: () => ({
          target,
          sessionId: authority.sessionId,
          sourceGeneration: "source",
          seq: queueSeq,
          revision: queueSeq,
          commands: queueCommands,
        }),
        observe_tail: (args: Record<string, unknown>) => {
          observeTailCalls.push({ ...args });
          if (phase === "reconnect1") {
            return {
              events: [],
              live: true,
              activityLive: true,
              sourceGeneration: "source",
              deliveryEpoch: "de_reader_1",
              deliveryEvents: [
                {
                  kind: "runtime_restarted",
                  sessionId: authority.sessionId,
                  agentId: authority.agentId,
                  deliveryEpoch: "de_reader_1",
                  deliveredSeq: 5,
                  cursor: "rev_5",
                  ts: 3_000,
                },
                // Foreign-session restart must never affect this lane.
                {
                  kind: "runtime_restarted",
                  sessionId: "s_other_session",
                  agentId: authority.agentId,
                  deliveryEpoch: "de_reader_1",
                  deliveredSeq: 6,
                  ts: 3_500,
                },
              ],
            };
          }
          if (phase === "reconnect2_same_epoch") {
            // Even if the same-epoch restart is replayed, cursor fencing keeps it idempotent.
            return {
              events: [],
              live: true,
              activityLive: true,
              sourceGeneration: "source",
              deliveryEpoch: "de_reader_1",
              deliveryEvents: [
                {
                  kind: "runtime_restarted",
                  sessionId: authority.sessionId,
                  agentId: authority.agentId,
                  deliveryEpoch: "de_reader_1",
                  deliveredSeq: 5,
                  cursor: "rev_5",
                  ts: 3_000,
                },
              ],
            };
          }
          // Replacement reader with new epoch replaying the historical restart (ts=3000)
          // must still never touch postRestartCmd (createdAt=5000).
          return {
            events: [],
            live: true,
            activityLive: true,
            sourceGeneration: "source",
            deliveryEpoch: "de_reader_2",
            deliveryEvents: [
              {
                kind: "runtime_restarted",
                sessionId: authority.sessionId,
                agentId: authority.agentId,
                deliveryEpoch: "de_reader_2",
                deliveredSeq: 1,
                cursor: "rev_5",
                ts: 3_000,
              },
            ],
          };
        },
        submission_recovery: {
          sessionId: authority.sessionId,
          sourceGeneration: "source",
          entries: [],
          dismissed: [],
        },
        session_transcript_cached: null,
        session_transcript: {
          events: [],
          has_before: false,
          has_after: false,
          cursors: { before: null, after: null },
          head: { root_id: "file-1", revision: 10 },
          recording_mode: "gateway",
        },
      });

      const ui = new NexusUi(ctx);
      try {
        await ui.store.refresh();
        const lane = ui.sessionLaneKey(target, authority);
        ui.sessionStream.bindRuntimeSession(lane, authority.sessionId);
        // Pre-restart send at t=1000 sits in harness queue while disconnected.
        ui.beginSessionOutgoing(target, preRestartCmd.text, preRestartCmd.clientMessageId!, authority);
        applySnapshot(ui, lane, 1, [preRestartCmd]);
        expect(ui.queueProjection(target, authority).messages.map((m) => m.commandId)).toEqual([
          preRestartCmd.commandId,
        ]);

        // Reconnect #1: catch-up delivers missed runtime_restarted (seq=5, ts=3000).
        vi.setSystemTime(4_000);
        await ui.bootstrapSession(target, authority.sessionId, true, authority);
        expect(ui.queueProjection(target, authority).messages).toEqual([]);
        expect(ui.sessionStream.getSnapshot(lane).deliveryEpoch).toBe("de_reader_1");
        expect(ui.sessionStream.getSnapshot(lane).lastDeliveredSeq).toBe(5);
        const afterReconnect1 = ui.sessionOutgoing.project(lane, [], "Supervisor");
        expect(afterReconnect1).toHaveLength(1);
        expect(afterReconnect1[0]).toMatchObject({
          clientMessageId: preRestartCmd.clientMessageId,
          outgoingStatus: "failed",
          outgoingReason: "not delivered, the agent restarted",
          outgoingRetryable: true,
        });

        // User sends a NEW message on the same session at t=5000 (after restart ts=3000).
        vi.setSystemTime(5_000);
        ui.beginSessionOutgoing(target, postRestartCmd.text, postRestartCmd.clientMessageId!, authority);
        queueSeq = 2;
        queueCommands = [postRestartCmd];
        applySnapshot(ui, lane, 2, [postRestartCmd]);
        expect(ui.queueProjection(target, authority).messages.map((m) => m.commandId)).toEqual([
          postRestartCmd.commandId,
        ]);

        // Reconnect #2 (same reader epoch): observe_tail sends afterDeliverySeq=5 + afterDeliveryEpoch=de_reader_1,
        // and even a replayed seq=5 restart leaves postRestartCmd untouched!
        phase = "reconnect2_same_epoch";
        await ui.bootstrapSession(target, authority.sessionId, true, authority);
        expect(observeTailCalls[1]).toMatchObject({
          afterDeliverySeq: 5,
          afterDeliveryEpoch: "de_reader_1",
        });
        expect(ui.queueProjection(target, authority).messages.map((m) => m.commandId)).toEqual([
          postRestartCmd.commandId,
        ]);
        expect(
          ui.sessionOutgoing
            .project(lane, [], "Supervisor")
            .find((r) => r.clientMessageId === postRestartCmd.clientMessageId)?.outgoingStatus,
        ).toBe("sent");

        // Apply 64 further same-session restarts (rev_6..rev_69) before sending postRestartCmd's
        // delivery confirmation (rev_70) to prove earlier applied restart rev_5 is never evicted
        // during the session lifetime.
        for (let seq = 6; seq <= 69; seq += 1) {
          ui.sessionStream.apply({
            session: target,
            laneKey: lane,
            runtimeSessionId: authority.sessionId,
            agentId: authority.agentId,
            op: "delivery_status",
            delivery: {
              kind: "runtime_restarted",
              sessionId: authority.sessionId,
              agentId: authority.agentId,
              clientMessageIds: [`cmsg_other_restart_${seq}`],
              deliveryEpoch: "de_reader_1",
              deliveredSeq: seq,
              cursor: `rev_${seq}`,
              ts: 4_500 + seq,
            },
          });
        }

        // A later non-restart delivery advances deliveryCursor past rev_5..rev_69 to rev_70.
        ui.sessionStream.apply({
          session: target,
          laneKey: lane,
          runtimeSessionId: authority.sessionId,
          agentId: authority.agentId,
          op: "delivery_status",
          delivery: {
            stage: "queued_in_tui",
            sessionId: authority.sessionId,
            agentId: authority.agentId,
            clientMessageIds: [postRestartCmd.clientMessageId!],
            deliveryEpoch: "de_reader_1",
            deliveredSeq: 70,
            cursor: "rev_70",
            ts: 5_500,
          },
        });
        expect(ui.sessionStream.getSnapshot(lane).deliveryCursor).toBe("rev_70");
        expect(ui.queueProjection(target, authority).messages.map((m) => m.commandId)).toEqual([
          postRestartCmd.commandId,
        ]);

        // Reconnect #3 (replacement reader epoch de_reader_2): cursor advances to de_reader_2/seq=1,
        // and replaying historical restart rev_5 (even after 64+ later restarts and rev_70)
        // still leaves postRestartCmd intact in both queueProjection and sessionOutgoing!
        phase = "reconnect3_new_epoch";
        await ui.bootstrapSession(target, authority.sessionId, true, authority);
        expect(ui.sessionStream.getSnapshot(lane).deliveryEpoch).toBe("de_reader_2");
        expect(ui.sessionStream.getSnapshot(lane).lastDeliveredSeq).toBe(1);
        expect(ui.queueProjection(target, authority).messages.map((m) => m.commandId)).toEqual([
          postRestartCmd.commandId,
        ]);
        expect(
          ui.sessionOutgoing
            .project(lane, [], "Supervisor")
            .find((r) => r.clientMessageId === postRestartCmd.clientMessageId)?.outgoingStatus,
        ).toBe("sent");
        expect(invoke.mock.calls.filter(([verb]) => verb === "reconcile_native_queued")).toHaveLength(0);
      } finally {
        ui.dispose();
        vi.useRealTimers();
      }
    });

    it("explicit clientMessageIds=[A] on runtime_restarted (live and catch-up) discards only A and preserves pre-restart B + nativeQueue", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(1_000);
      const cmdA: NexusQueueCommand = {
        ...nativeCommand(31),
        clientMessageId: "cmsg_pre_a",
        text: "first pre-restart message",
        createdAt: 1_000,
      };
      const cmdB: NexusQueueCommand = {
        ...nativeCommand(32),
        clientMessageId: "cmsg_pre_b",
        text: "second pre-restart message",
        createdAt: 1_500,
      };
      const nativeQueue = {
        sessionId: authority.sessionId,
        revision: 1,
        trayObservable: true,
        trayCount: 2,
        trayMessageCount: 2,
        trayCapacity: 10,
        autoSendNowThreshold: 1,
        sendNowAvailable: true,
        sending: false,
        tray: [],
        overflowCount: 0,
        overflow: [],
      };
      const status = {
        ...CONNECTED.status,
        recordingMode: "gateway",
        sourceGeneration: "source",
      };
      const { ctx } = fakeCtx({
        ...CONNECTED,
        status,
        queue_snapshot: () => ({
          target,
          sessionId: authority.sessionId,
          sourceGeneration: "source",
          seq: 1,
          revision: 1,
          commands: [cmdA, cmdB],
          nativeQueue,
        }),
        submission_recovery: {
          sessionId: authority.sessionId,
          sourceGeneration: "source",
          entries: [],
          dismissed: [],
        },
        session_transcript_cached: null,
        session_transcript: () => ({
          events: [],
          has_before: false,
          has_after: false,
          cursors: { before: null, after: null },
          head: { root_id: "file-1", revision: 10 },
          recording_mode: "gateway",
        }),
        observe_tail: () => ({
          events: [],
          live: true,
          activityLive: true,
          sourceGeneration: "source",
          deliveryEpoch: "de_scoped_1",
          deliveryEvents: [
            {
              kind: "runtime_restarted",
              stage: "failed",
              tier: "acp",
              sessionId: authority.sessionId,
              agentId: authority.agentId,
              clientMessageIds: [cmdA.clientMessageId],
              reason: "not delivered, the agent restarted",
              ts: 3_000,
              deliveredSeq: 1,
              deliveryEpoch: "de_scoped_1",
            },
          ],
        }),
      });
      const ui = new NexusUi(ctx);
      try {
        await ui.store.refresh();
        const lane = ui.sessionLaneKey(target, authority);
        ui.sessionStream.bindRuntimeSession(lane, authority.sessionId);
        ui.beginSessionOutgoing(target, cmdA.text, cmdA.clientMessageId!, authority);
        vi.setSystemTime(1_500);
        ui.beginSessionOutgoing(target, cmdB.text, cmdB.clientMessageId!, authority);
        ui.sessionStream.apply({
          session: lane,
          runtimeSessionId: authority.sessionId,
          op: "queue_snapshot",
          correlationCurrent: true,
          queueSequence: 1,
          queueRevision: 1,
          commands: [cmdA, cmdB],
          nativeQueue,
        });

        // 1. Catch-up runtime_restarted naming only A discards A, preserves B in both queueCommands & outgoing, and preserves nativeQueue.
        vi.setSystemTime(4_000);
        await ui.bootstrapSession(target, authority.sessionId, true, authority);
        const snapAfterCatchup = ui.sessionStream.getSnapshot(lane);
        expect(ui.queueProjection(target, authority).messages.map((m) => m.clientMessageId)).toEqual([
          cmdB.clientMessageId,
        ]);
        expect(snapAfterCatchup.nativeQueue).not.toBeNull();
        expect(snapAfterCatchup.nativeQueue?.trayCount).toBe(2);
        const outAfterCatchup = ui.sessionOutgoing.project(lane, [], "Supervisor");
        expect(outAfterCatchup.find((r) => r.clientMessageId === cmdA.clientMessageId)).toMatchObject({
          outgoingStatus: "failed",
          outgoingReason: "not delivered, the agent restarted",
          outgoingRetryable: true,
        });
        expect(outAfterCatchup.find((r) => r.clientMessageId === cmdB.clientMessageId)).toMatchObject({
          outgoingStatus: "sent",
        });

        // 2. Live runtime_restarted on the same epoch naming B now discards B (the last remaining item).
        ui.sessionStream.apply({
          session: lane,
          runtimeSessionId: authority.sessionId,
          op: "delivery_status",
          delivery: {
            kind: "runtime_restarted",
            stage: "failed",
            tier: "acp",
            sessionId: authority.sessionId,
            agentId: authority.agentId,
            clientMessageIds: [cmdB.clientMessageId!],
            reason: "not delivered, the agent restarted",
            ts: 4_500,
            deliveredSeq: 2,
            deliveryEpoch: "de_scoped_1",
          },
        });
        expect(ui.queueProjection(target, authority).messages).toEqual([]);
      } finally {
        ui.dispose();
        vi.useRealTimers();
      }
    });

    it("matches saved user_input records across evidence.v1 occurrence and processing.v1 schemas", () => {
      const { ctx } = fakeCtx(CONNECTED);
      const ui = new NexusUi(ctx);
      try {
        const lane = ui.sessionLaneKey(target, authority);
        const occCmd = nativeCommand(1);
        const procCmd = nativeCommand(2);
        const rejectedCmd = nativeCommand(3);
        ui.sessionStream.bindRuntimeSession(lane, authority.sessionId);
        applySnapshot(ui, lane, 3, [occCmd, procCmd, rejectedCmd]);
        const binding = {
          gateway: authority.gatewayUrl,
          agentId: authority.agentId,
          sessionId: authority.sessionId,
        };
        const evidenceRow = {
          id: "nexus-evidence:v1:occ-1",
          role: "evidence",
          when: 0,
          text: "",
          evidence: {
            binding,
            recordingId: "rec-1",
            nativeVersion: { fileIdentity: "f1", branchId: "main", revision: 1 },
            kind: "user_input",
            label: "source observation",
            entry: {
              revision: 1,
              ordinal: 0,
              branch_id: "main",
              record: {
                schema: "nexus.recording.evidence.v1",
                kind: "nexus.recording.evidence.v1",
                record_id: "rec-occ-1",
                payload: {
                  version: 1,
                  binding,
                  ordinal: 1,
                  type: "occurrence",
                  envelope: {
                    event: {
                      type: "agent.update",
                      sessionId: authority.sessionId,
                      kind: "user_input",
                      data: { text: occCmd.text, clientMessageId: occCmd.clientMessageId },
                    },
                  },
                },
              },
            },
          },
        };
        const processingRow = {
          id: "nexus-processing:v1:proc-1",
          role: "evidence",
          when: 0,
          text: "",
          evidence: {
            binding,
            recordingId: "rec-1",
            nativeVersion: { fileIdentity: "f1", branchId: "main", revision: 2 },
            kind: "user_input",
            label: "processing observation",
            entry: {
              revision: 2,
              ordinal: 0,
              branch_id: "main",
              record: {
                schema: "nexus.recording.processing.v1",
                kind: "nexus.recording.processing.v1",
                record_id: "rec-proc-1",
                payload: {
                  version: 1,
                  binding,
                  handoff: {
                    event: "agent.output",
                    binding: { agentId: authority.agentId, runtimeId: authority.sessionId, sessionId: authority.sessionId },
                    prepared: {
                      resolution: {
                        action: "continue",
                        document: {
                          kind: "user_input",
                          data: { text: procCmd.text, clientMessageId: procCmd.clientMessageId },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        };
        const rejectedRow = {
          id: "nexus-processing:v1:proc-rej",
          role: "evidence",
          when: 0,
          text: "",
          evidence: {
            binding,
            recordingId: "rec-1",
            nativeVersion: { fileIdentity: "f1", branchId: "main", revision: 3 },
            kind: "user_input",
            label: "processing observation",
            entry: {
              revision: 3,
              ordinal: 0,
              branch_id: "main",
              record: {
                schema: "nexus.recording.processing.v1",
                kind: "nexus.recording.processing.v1",
                record_id: "rec-proc-rej",
                payload: {
                  version: 1,
                  binding,
                  handoff: {
                    event: "agent.input",
                    binding: { agentId: authority.agentId, runtimeId: authority.sessionId, sessionId: authority.sessionId },
                    prepared: {
                      resolution: {
                        action: "reject_input",
                        document: {
                          kind: "user_input",
                          data: { text: rejectedCmd.text, clientMessageId: rejectedCmd.clientMessageId },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        };
        ui.sessionStream.seed(lane, [evidenceRow, processingRow, rejectedRow], false, 0);
        expect(ui.queueProjection(target, authority).messages.map(({ commandId }) => commandId))
          .toEqual([rejectedCmd.commandId]);
      } finally {
        ui.dispose();
      }
    });

    it("clears a nativeQueued row immediately when Nexus sends a newer completed transition without nativeQueued", () => {
      const { ctx } = fakeCtx(CONNECTED);
      const ui = new NexusUi(ctx);
      try {
        const lane = ui.sessionLaneKey(target, authority);
        const cmd = nativeCommand(1);
        ui.sessionStream.bindRuntimeSession(lane, authority.sessionId);
        applySnapshot(ui, lane, 1, [cmd]);
        expect(ui.queueProjection(target, authority).messages.map(({ commandId }) => commandId))
          .toEqual([cmd.commandId]);

        ui.sessionStream.apply({
          session: lane,
          op: "queue_transition",
          correlationCurrent: true,
          queueSequence: 2,
          queueRevision: 2,
          command: {
            commandId: cmd.commandId,
            clientMessageId: cmd.clientMessageId,
            sessionId: cmd.sessionId,
            text: cmd.text,
            state: "completed",
            mode: "queue",
            createdAt: cmd.createdAt,
            sequence: 2,
            revision: 2,
            correlationOwned: true,
          },
        });
        expect(ui.queueProjection(target, authority).messages).toEqual([]);
        expect(ui.sessionStream.getSnapshot(lane).queueCommands.get(cmd.commandId)?.nativeQueued)
          .toBeUndefined();
      } finally {
        ui.dispose();
      }
    });

    it("keeps a busy agy prompt visible as native_queued across raced receipt and omitting snapshot until user_input arrives", async () => {
      vi.useFakeTimers();
      vi.stubGlobal("window", {
        setTimeout: globalThis.setTimeout,
        clearTimeout: globalThis.clearTimeout,
      });
      let snapshotSeq = 0;
      const { ctx, emit } = fakeCtx({
        ...CONNECTED,
        queue_snapshot: () => ({
          target,
          sessionId: authority.sessionId,
          sourceGeneration: "source",
          turnActive: true,
          steerCapability: "none",
          seq: snapshotSeq,
          revision: snapshotSeq,
          commands: [],
        }),
      });
      const ui = new NexusUi(ctx);
      try {
        await ui.store.refresh();
        const lane = ui.sessionLaneKey(target, authority);
        ui.sessionStream.bindRuntimeSession(lane, authority.sessionId);
        await ui.refreshQueueProjection(target, authority);

        const clientMessageId = "cm-agy-1";
        const commandId = "cmd-agy-1";
        const text = "follow up for busy agy";
        ui.markQueueSaving(target, text, clientMessageId, authority);

        // Admission -> queued
        emit("session-stream", {
          session: target,
          laneKey: lane,
          gateway: authority.gatewayUrl,
          agentId: authority.agentId,
          runtimeSessionId: authority.sessionId,
          sourceGeneration: "source",
          op: "queue_transition",
          queueSequence: 1,
          queueRevision: 1,
          command: {
            commandId,
            clientMessageId,
            sessionId: authority.sessionId,
            text,
            state: "queued",
            mode: "queue",
            createdAt: 100,
            sequence: 1,
            revision: 1,
            correlationOwned: true,
          },
        });
        await vi.advanceTimersByTimeAsync(16);

        // command_receipt races ahead of command.transition(nativeQueued: true) in the same 16ms buffer.
        emit("session-stream", {
          session: target,
          laneKey: lane,
          gateway: authority.gatewayUrl,
          agentId: authority.agentId,
          runtimeSessionId: authority.sessionId,
          sourceGeneration: "source",
          op: "command_receipt",
          commandKind: "harness.prompt",
          commandId,
          clientId: clientMessageId,
          sessionId: authority.sessionId,
          state: "completed",
          seq: 2,
          revision: 2,
          callerId: "s_operator",
          callerKind: "local.human",
          callerName: "Operator",
          callerSessionId: "s_operator",
          result: { delivered: true },
        });
        emit("session-stream", {
          session: target,
          laneKey: lane,
          gateway: authority.gatewayUrl,
          agentId: authority.agentId,
          runtimeSessionId: authority.sessionId,
          sourceGeneration: "source",
          op: "queue_transition",
          queueSequence: 2,
          queueRevision: 2,
          command: {
            commandId,
            clientMessageId,
            sessionId: authority.sessionId,
            text,
            state: "completed",
            nativeQueued: true,
            mode: "queue",
            createdAt: 100,
            sequence: 2,
            revision: 2,
            correlationOwned: true,
          },
        });
        await vi.advanceTimersByTimeAsync(16);

        expect(ui.queueProjection(target, authority).messages).toEqual([
          expect.objectContaining({
            commandId,
            clientMessageId,
            content: text,
            state: "completed",
            deliveryEvidence: "native_queued",
          }),
        ]);

        // Subsequent omitting queue_snapshot keeps it visible as native_queued.
        snapshotSeq = 5;
        await ui.refreshQueueProjection(target, authority);
        expect(ui.queueProjection(target, authority).messages).toEqual([
          expect.objectContaining({
            commandId,
            deliveryEvidence: "native_queued",
          }),
        ]);

        // Once agy actually posts user_input, it retires from the queue.
        emit("session-stream", {
          session: target,
          laneKey: lane,
          gateway: authority.gatewayUrl,
          agentId: authority.agentId,
          runtimeSessionId: authority.sessionId,
          sourceGeneration: "source",
          op: "upsert",
          row: {
            id: clientMessageId,
            messageId: clientMessageId,
            role: "operator",
            when: 200,
            text,
          },
        });
        await vi.advanceTimersByTimeAsync(16);

        expect(ui.queueProjection(target, authority).messages).toEqual([]);
      } finally {
        ui.dispose();
        vi.unstubAllGlobals();
        vi.useRealTimers();
      }
    });

    it("keeps a sendPrompt validTerminal completion visible when buffered queue_transition(nativeQueued: true) arrives at the same clock", async () => {
      vi.useFakeTimers();
      vi.stubGlobal("window", {
        setTimeout: globalThis.setTimeout,
        clearTimeout: globalThis.clearTimeout,
      });
      let snapshotSeq = 0;
      const clientMessageId = "cm-valid-terminal";
      const commandId = "cmd-valid-terminal";
      const text = "valid terminal prompt";
      const { ctx, emit } = fakeCtx({
        ...CONNECTED,
        commands: { harness: "agy", catalogVersion: "1", commands: [] },
        submission_recovery: {
          sessionId: authority.sessionId,
          sourceGeneration: "source",
          entries: [],
          dismissed: [],
        },
        prompt: {
          disposition: "acknowledged",
          sessionId: authority.sessionId,
          clientMessageId,
          sourceGeneration: "source",
          terminal: {
            t: "command.receipt",
            commandKind: "harness.prompt",
            commandId,
            clientId: clientMessageId,
            sessionId: authority.sessionId,
            state: "completed",
            revision: 2,
            seq: 2,
            callerId: "s_operator",
            callerKind: "local.human",
            callerName: "Operator",
            callerSessionId: "s_operator",
            result: { delivered: true },
          },
        },
        queue_snapshot: () => ({
          target,
          sessionId: authority.sessionId,
          sourceGeneration: "source",
          turnActive: true,
          steerCapability: "none",
          seq: snapshotSeq,
          revision: snapshotSeq,
          commands: [],
        }),
      });
      const ui = new NexusUi(ctx);
      try {
        await ui.store.refresh();
        const lane = ui.sessionLaneKey(target, authority);
        ui.sessionStream.bindRuntimeSession(lane, authority.sessionId);
        await ui.refreshQueueProjection(target, authority);

        await ui.send("session", target, text, {
          clientMessageId,
          sessionAuthority: authority,
        });

        emit("session-stream", {
          session: target,
          laneKey: lane,
          gateway: authority.gatewayUrl,
          agentId: authority.agentId,
          runtimeSessionId: authority.sessionId,
          sourceGeneration: "source",
          op: "queue_transition",
          queueSequence: 2,
          queueRevision: 2,
          command: {
            commandId,
            clientMessageId,
            sessionId: authority.sessionId,
            text,
            state: "completed",
            nativeQueued: true,
            mode: "queue",
            createdAt: 100,
            sequence: 2,
            revision: 2,
            correlationOwned: true,
          },
        });
        await vi.advanceTimersByTimeAsync(16);

        expect(ui.queueProjection(target, authority).messages).toEqual([
          expect.objectContaining({
            commandId,
            clientMessageId,
            content: text,
            state: "completed",
            deliveryEvidence: "native_queued",
          }),
        ]);

        snapshotSeq = 4;
        await ui.refreshQueueProjection(target, authority);
        expect(ui.queueProjection(target, authority).messages).toEqual([
          expect.objectContaining({
            commandId,
            deliveryEvidence: "native_queued",
          }),
        ]);
      } finally {
        ui.dispose();
        vi.unstubAllGlobals();
        vi.useRealTimers();
      }
    });

    it("forwards strict terminalReceiptOnly: true from live stream input.ack mutations so same-clock nativeQueued restores", async () => {
      vi.useFakeTimers();
      vi.stubGlobal("window", {
        setTimeout: globalThis.setTimeout,
        clearTimeout: globalThis.clearTimeout,
      });
      let snapshotSeq = 0;
      const { ctx, emit } = fakeCtx({
        ...CONNECTED,
        queue_snapshot: () => ({
          target,
          sessionId: authority.sessionId,
          sourceGeneration: "source",
          turnActive: true,
          steerCapability: "none",
          seq: snapshotSeq,
          revision: snapshotSeq,
          commands: [],
        }),
      });
      const ui = new NexusUi(ctx);
      try {
        await ui.store.refresh();
        const lane = ui.sessionLaneKey(target, authority);
        ui.sessionStream.bindRuntimeSession(lane, authority.sessionId);
        await ui.refreshQueueProjection(target, authority);

        // 1) A live stream queue_transition tagged terminalReceiptOnly: true (observe.py input.ack completed)
        // must survive fenceSessionMutation -> flushSessionMutations intact.
        const cmd1 = "cmd-input-ack-1";
        const cm1 = "cm-input-ack-1";
        const text1 = "input ack completed";
        emit("session-stream", {
          session: target,
          laneKey: lane,
          gateway: authority.gatewayUrl,
          agentId: authority.agentId,
          runtimeSessionId: authority.sessionId,
          sourceGeneration: "source",
          op: "queue_transition",
          terminalReceiptOnly: true,
          queueSequence: 2,
          queueRevision: 2,
          command: {
            commandId: cmd1,
            clientMessageId: cm1,
            sessionId: authority.sessionId,
            text: text1,
            state: "completed",
            mode: "queue",
            createdAt: 100,
            sequence: 2,
            revision: 2,
            correlationOwned: true,
          },
        });
        await vi.advanceTimersByTimeAsync(16);

        emit("session-stream", {
          session: target,
          laneKey: lane,
          gateway: authority.gatewayUrl,
          agentId: authority.agentId,
          runtimeSessionId: authority.sessionId,
          sourceGeneration: "source",
          op: "queue_transition",
          queueSequence: 2,
          queueRevision: 2,
          command: {
            commandId: cmd1,
            clientMessageId: cm1,
            sessionId: authority.sessionId,
            text: text1,
            state: "completed",
            nativeQueued: true,
            mode: "queue",
            createdAt: 100,
            sequence: 2,
            revision: 2,
            correlationOwned: true,
          },
        });
        await vi.advanceTimersByTimeAsync(16);

        expect(ui.queueProjection(target, authority).messages).toEqual([
          expect.objectContaining({
            commandId: cmd1,
            clientMessageId: cm1,
            deliveryEvidence: "native_queued",
          }),
        ]);

        // 2) Non-boolean terminalReceiptOnly ("true") must NOT be treated as true.
        const cmd2 = "cmd-input-ack-2";
        const cm2 = "cm-input-ack-2";
        emit("session-stream", {
          session: target,
          laneKey: lane,
          gateway: authority.gatewayUrl,
          agentId: authority.agentId,
          runtimeSessionId: authority.sessionId,
          sourceGeneration: "source",
          op: "queue_transition",
          terminalReceiptOnly: "true",
          queueSequence: 3,
          queueRevision: 3,
          command: {
            commandId: cmd2,
            clientMessageId: cm2,
            sessionId: authority.sessionId,
            text: "non-boolean tag",
            state: "completed",
            mode: "queue",
            createdAt: 101,
            sequence: 3,
            revision: 3,
            correlationOwned: true,
          },
        });
        await vi.advanceTimersByTimeAsync(16);
        emit("session-stream", {
          session: target,
          laneKey: lane,
          gateway: authority.gatewayUrl,
          agentId: authority.agentId,
          runtimeSessionId: authority.sessionId,
          sourceGeneration: "source",
          op: "queue_transition",
          queueSequence: 3,
          queueRevision: 3,
          command: {
            commandId: cmd2,
            clientMessageId: cm2,
            sessionId: authority.sessionId,
            text: "non-boolean tag",
            state: "completed",
            nativeQueued: true,
            mode: "queue",
            createdAt: 101,
            sequence: 3,
            revision: 3,
            correlationOwned: true,
          },
        });
        await vi.advanceTimersByTimeAsync(16);
        expect(ui.sessionStream.getSnapshot(lane).queueCommands.get(cmd2)?.nativeQueued).toBeUndefined();
      } finally {
        ui.dispose();
        vi.unstubAllGlobals();
        vi.useRealTimers();
      }
    });
  });

  describe("persistent queue dismissal", () => {
    const selector = { commandId: "original", clientMessageId: "original" };
    const snapshot = {
      target: "integrator", sessionId: "s_integrator", sourceGeneration: "source",
      commands: [], seq: 1, revision: 1,
    };
    const unknownEntry = {
      clientMessageId: "original", text: "not confirmed", createdAt: 1,
      operation: "prompt", status: "unknown",
    };

    /** The live read of a chat, with what Lens kept of it. */
    const told = (open: number, dismissed: () => object[] = () => []) => () => ({
      events: [], live: true, sourceGeneration: "source", submissions: { open, dismissed: dismissed() },
    });

    afterEach(() => vi.useRealTimers());

    it.each(["dismiss", "resend"])("keeps a failed local message hidden after %s across restarts only for this viewer", async action => {
      const status = { ...CONNECTED.status, gatewayUrl: "http://127.0.0.1:4100",
        localGatewayUrl: "http://127.0.0.1:4100", nodeId: "n_local",
        localOperatorName: "operator", localOperatorProject: "default", writeAuthenticated: true };
      const { ctx, invoke } = fakeCtx({ ...CONNECTED, status });
      const write = vi.fn();
      Object.assign(ctx, { nexus: { retire: vi.fn(), connect: async () => ({ nodeId: status.nodeId,
        signal: new AbortController().signal, current: () => true, capabilities: [], transport: { write } }) } });
      const open = async (upgrade = false) => {
        const ui = new NexusUi({ ...ctx });
        await ui.store.refresh();
        vi.spyOn(ui.bridgeAgents, "nodeId").mockReturnValue(status.nodeId);
        vi.spyOn(ui.bridgeCommands, "isAvailable").mockReturnValue(true);
        vi.spyOn(ui.bridgeCommands, "readSessionQueue").mockResolvedValue({
          ...snapshot, dismissed: upgrade ? [
            { commandId: "old", clientMessageId: "old", evidence: "other" },
            { commandId: "original", clientMessageId: "unrelated" },
            { commandId: "different", clientMessageId: "original" },
          ] : [],
          commands: [{ commandId: "old", clientMessageId: "old", sessionId: snapshot.sessionId,
            state: "failed", createdAt: 1, text: "previously dismissed", seq: 1, revision: 1 },
            { ...selector, sessionId: snapshot.sessionId,
            state: "failed", createdAt: 1, text: "old prompt", seq: 1, revision: 1 }],
        });
        await ui.refreshQueueProjection("integrator");
        return ui;
      };
      const first = await open(true);
      expect(first.queueProjection("integrator").messages).toHaveLength(1);
      const prompt = vi.spyOn(first.bridgeCommands, "promptChat").mockImplementation(async ({ clientMessageId }) => ({
        status: "done" as const, callId: "resend", result: { commandId: "replacement", status: "pending",
          sessionId: snapshot.sessionId, revision: 2, seq: 2, clientMessageId },
      }));
      if (action === "resend") {
        await first.retryQueuedMessage("integrator", "original");
        expect(prompt).toHaveBeenCalledTimes(1);
        expect(first.queueProjection("integrator").messages.map(m => m.commandId)).toEqual(["replacement"]);
      } else {
        vi.spyOn(ctx.storage, "set").mockRejectedValueOnce(new Error("disk full"));
        await expect(first.dismissQueueMessage("integrator", "original")).rejects.toThrow("disk full");
        expect(first.queueProjection("integrator").messages).toHaveLength(1);
        await first.dismissQueueMessage("integrator", "original");
        expect(first.queueProjection("integrator").messages).toHaveLength(0);
      }
      first.dispose();
      const restarted = await open();
      expect(restarted.queueProjection("integrator").messages).toHaveLength(0);
      await restarted.retryQueuedMessage("integrator", "original");
      restarted.dispose();
      status.localOperatorName = "another";
      const other = await open();
      expect(other.queueProjection("integrator").messages).toHaveLength(2);
      other.dispose();
      expect(write).not.toHaveBeenCalled();
      expect(invoke.mock.calls.filter(([verb]) => ["queue_dismiss", "queue_snapshot", "prompt"].includes(verb))).toEqual([]);
    });

    it("waits for persistence, then restores dismissal in a fresh UI without resending", async () => {
      vi.useFakeTimers();
      const write = deferred<unknown>();
      let dismissed: typeof selector[] = [];
      const { ctx, invoke } = fakeCtx({
        ...CONNECTED,
        queue_snapshot: snapshot,
        queue_dismiss: () => write.promise,
        observe_tail: told(1, () => dismissed.map(row => ({ ...row, evidence: "unconfirmed" }))),
        submission_recovery: () => ({
          ...snapshot, entries: [unknownEntry], dismissed,
        }),
      });
      const first = new NexusUi(ctx);
      await first.store.refresh();
      await first.bootstrapSession("integrator");
      await vi.advanceTimersByTimeAsync(0);
      const removal = first.dismissQueueMessage("integrator", "original");
      expect(first.queueProjection("integrator").messages).toHaveLength(1);
      expect(invoke).toHaveBeenCalledWith("queue_dismiss", {
        name: "integrator", agentId: "a_integrator", sessionId: "s_integrator",
        gateway: "http://g", sourceGeneration: "source", ...selector, evidence: "unconfirmed",
      });
      dismissed = [selector];
      write.resolve({ ...snapshot, dismissed });
      await removal;
      expect(first.queueProjection("integrator").messages).toEqual([]);
      expect(first.sessionStream.getSnapshot("integrator").queueCommands.size).toBe(1);
      first.dispose();

      const restarted = new NexusUi(ctx);
      await restarted.store.refresh();
      await restarted.bootstrapSession("integrator");
      await vi.advanceTimersByTimeAsync(0);
      expect(restarted.queueProjection("integrator").messages).toEqual([]);
      expect(restarted.sessionStream.getSnapshot("integrator").queueCommands.size).toBe(1);
      expect(invoke.mock.calls.filter(([verb]) => ["prompt", "steer", "queue_mutate"].includes(verb))).toEqual([]);
      restarted.dispose();
    });

    it("retains the row when persistence fails", async () => {
      const { ctx } = fakeCtx({
        ...CONNECTED, queue_snapshot: snapshot,
        queue_dismiss: new Error("dismissal storage unavailable"),
      });
      const ui = new NexusUi(ctx);
      await ui.store.refresh();
      await ui.refreshQueueProjection("integrator");
      ui.markQueueSaving("integrator", "not confirmed", "original");
      await expect(ui.dismissQueueMessage("integrator", "original")).rejects.toThrow("storage unavailable");
      expect(ui.queueProjection("integrator").messages).toHaveLength(1);
      ui.dispose();
    });

    //: a dismissed Unconfirmed row must not come back on
    // every restart. The click records what it acknowledged (the row was
    // unconfirmed).
    it("sends what the click acknowledged: an unconfirmed row's dismissal says so", async () => {
      vi.useFakeTimers();
      const { ctx, invoke } = fakeCtx({
        ...CONNECTED,
        queue_snapshot: snapshot,
        queue_dismiss: () => ({ ...snapshot, dismissed: [{ ...selector, evidence: "unconfirmed" }] }),
        observe_tail: told(1),
        submission_recovery: () => ({ ...snapshot, entries: [unknownEntry], dismissed: [] }),
      });
      const ui = new NexusUi(ctx);
      await ui.store.refresh();
      await ui.bootstrapSession("integrator");
      await vi.advanceTimersByTimeAsync(0);
      expect(ui.queueProjection("integrator").messages).toHaveLength(1);
      await ui.dismissQueueMessage("integrator", "original");
      expect(invoke).toHaveBeenCalledWith("queue_dismiss", expect.objectContaining({ ...selector, evidence: "unconfirmed" }));
      expect(ui.queueProjection("integrator").messages).toEqual([]);
      ui.dispose();
    });

    it.each(["session", "source", "dispose"])("does not hide a replacement after %s changes during persistence", async (replacement) => {
      const write = deferred<unknown>();
      const responses = { ...CONNECTED, queue_snapshot: snapshot, queue_dismiss: () => write.promise };
      const { ctx } = fakeCtx(responses);
      const ui = new NexusUi(ctx);
      await ui.store.refresh();
      await ui.refreshQueueProjection("integrator");
      await ui.bootstrapSession("integrator", "s_integrator", false);
      ui.markQueueSaving("integrator", "old", "original");
      const removal = ui.dismissQueueMessage("integrator", "original");
      if (replacement === "session") ui.sessionStream.bindRuntimeSession("integrator", "replacement");
      else if (replacement === "source") {
        responses.queue_snapshot = { ...snapshot, sourceGeneration: "replacement" };
        await ui.refreshQueueProjection("integrator");
      } else ui.dispose();
      ui.sessionStream.apply({ session: "integrator", op: "queue_transition", command: {
        commandId: "original", clientMessageId: "original", text: "new",
        state: "saving", createdAt: 1,
      } });
      const before = ui.sessionStream.getSnapshot("integrator");
      write.resolve({ ...snapshot, dismissed: [selector] });
      await removal;
      expect(ui.sessionStream.getSnapshot("integrator")).toBe(before);
      expect(ui.queueProjection("integrator").messages.length).toBeGreaterThan(0);
      ui.dispose();
    });

    it.each([
      { sessionId: "foreign" },
      { sourceGeneration: "foreign" },
      { dismissed: [{ commandId: "foreign" }] },
    ])("rejects a mismatched persistence acknowledgement (%j)", async (foreign) => {
      const { ctx } = fakeCtx({
        ...CONNECTED, queue_snapshot: snapshot,
        queue_dismiss: { ...snapshot, dismissed: [selector], ...foreign },
      });
      const ui = new NexusUi(ctx);
      await ui.store.refresh();
      await ui.refreshQueueProjection("integrator");
      ui.markQueueSaving("integrator", "not confirmed", "original");
      await expect(ui.dismissQueueMessage("integrator", "original")).rejects.toThrow(/dismiss/i);
      expect(ui.queueProjection("integrator").messages).toHaveLength(1);
      ui.dispose();
    });

    it("keeps a dismissed row away that comes with the live read or long after it, without asking about any message", async () => {
      vi.useFakeTimers();
      const observe = deferred<unknown>();
      const durable = {
        commandId: "durable", clientMessageId: "original", sessionId: "s_integrator",
        text: "not confirmed", state: "claimed" as const, createdAt: 1,
        sequence: 2, revision: 2, correlationOwned: true,
      };
      const { ctx, invoke } = fakeCtx({
        ...CONNECTED,
        login: { sourceGeneration: "source" },
        queue_snapshot: new Error("snapshot unavailable"),
        observe_tail: () => observe.promise,
      });
      const ui = new NexusUi(ctx);
      await ui.completeFirstBoot("Operator", "test-password");
      const bootstrap = ui.bootstrapSession("integrator");
      await vi.advanceTimersByTimeAsync(0);
      observe.resolve({ ...told(0, () => [{ commandId: "durable", clientMessageId: "original", evidence: "other" }, { commandId: "late", evidence: "other" }])(),
        activityLive: true, queue: { ...snapshot, commands: [{ ...durable, seq: durable.sequence }], seq: 2, revision: 2 } });
      await bootstrap;
      await vi.advanceTimersByTimeAsync(0);
      expect(ui.queueProjection("integrator").messages).toEqual([]);
      expect(ui.sessionStream.getSnapshot("integrator").queueCommands.get("durable")?.state).toBe("claimed");
      for (const commandId of ["late", "other"]) {
        ui.sessionStream.apply({ session: "integrator", op: "queue_transition", command: {
          commandId, sessionId: "s_integrator", text: commandId, state: "claimed", createdAt: 1, sequence: 3, revision: 2,
        } });
      }
      await vi.advanceTimersByTimeAsync(80_000);
      expect(ui.queueProjection("integrator").messages.map(row => row.commandId)).toEqual(["other"]);
      expect(invoke.mock.calls.filter(([verb]) => verb === "submission_recovery")).toEqual([]);
      ui.dispose();
    });

    it.each(["session", "authentication"])("ignores dismissal recovery after %s replacement", async (replacement) => {
      vi.useFakeTimers();
      const read = deferred<unknown>();
      let reads = 0;
      let generation = "source";
      const responses = { ...CONNECTED, queue_snapshot: snapshot,
        submission_recovery: () => ++reads === 1 ? read.promise : {
          ...snapshot, sourceGeneration: generation, entries: [], dismissed: [],
        },
      };
      const { ctx } = fakeCtx(responses);
      const ui = new NexusUi(ctx);
      await ui.store.refresh();
      await ui.bootstrapSession("integrator");
      await vi.advanceTimersByTimeAsync(0);
      if (replacement === "session") ui.sessionStream.bindRuntimeSession("integrator", "replacement");
      else {
        generation = "replacement";
        responses.queue_snapshot = { ...snapshot, sourceGeneration: "replacement" };
        await ui.refreshQueueProjection("integrator");
      }
      ui.sessionStream.apply({ session: "integrator", op: "queue_transition", command: {
        commandId: "original", clientMessageId: "original", text: "new caller",
        state: "saving", createdAt: 1,
      } });
      read.resolve({ ...snapshot, entries: [], dismissed: [selector] });
      await vi.advanceTimersByTimeAsync(0);
      expect(ui.queueProjection("integrator").messages).toHaveLength(1);
      expect(ui.sessionStream.isQueueCommandDismissed("integrator", "original")).toBe(false);
      ui.dispose();
    });

    it("persists only the command identity for a foreign caller's matching client alias", async () => {
      const { ctx, invoke } = fakeCtx({ ...CONNECTED, queue_snapshot: snapshot,
        queue_dismiss: { ...snapshot, dismissed: [{ commandId: "foreign", clientMessageId: null }] },
      });
      const ui = new NexusUi(ctx);
      await ui.store.refresh();
      await ui.bootstrapSession("integrator");
      ui.sessionStream.apply({ session: "integrator", op: "queue_transition", command: {
        commandId: "foreign", clientMessageId: "original", sessionId: "s_integrator",
        text: "foreign", state: "claimed", sequence: 2, revision: 2, createdAt: 1,
        correlationOwned: false,
      } });
      await ui.dismissQueueMessage("integrator", "foreign");
      const args = invoke.mock.calls.find(([verb]) => verb === "queue_dismiss")?.[1];
      expect(args).not.toHaveProperty("clientMessageId");
      ui.markQueueSaving("integrator", "mine", "original");
      expect(ui.queueProjection("integrator").messages.map((row) => row.id)).toEqual(["original"]);
      ui.dispose();
    });

    it("recovers a backend-proved promoted original prompt without resending", async () => {
      vi.useFakeTimers();
      const { ctx, invoke } = fakeCtx({
        ...CONNECTED, queue_snapshot: snapshot, observe_tail: told(1),
        submission_recovery: () => ({
          ...snapshot, dismissed: [], entries: [{
            ...unknownEntry, status: "accepted", lookupSequence: 923, lookupRevision: 923,
            command: { commandId: "promoted", clientMessageId: "original", sessionId: "s_integrator",
              text: "not confirmed", mode: "redirect", state: "completed", seq: 923,
              revision: 5, correlationOwned: true },
          }],
        }),
      });
      const ui = new NexusUi(ctx);
      await ui.store.refresh();
      await ui.bootstrapSession("integrator");
      await vi.advanceTimersByTimeAsync(80_000);
      expect(ui.queueProjection("integrator").messages).toEqual([]);
      expect(ui.sessionStream.getSnapshot("integrator").queueCommands.get("promoted")).toMatchObject({
        clientMessageId: "original", mode: "redirect", state: "completed", correlationOwned: true,
      });
      expect(invoke.mock.calls.filter(([verb]) => verb === "submission_recovery")).toHaveLength(1);
      expect(invoke.mock.calls.filter(([verb]) => ["prompt", "steer", "queue_mutate"].includes(verb))).toEqual([]);
      ui.dispose();
    });
  });

  it("does not install a source or invalidate correlations after disposal during a read", async () => {
    let release!: (value: unknown) => void;
    const { ctx } = fakeCtx({
      ...CONNECTED,
      queue_snapshot: () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    const invalidate = vi.spyOn(
      ui.sessionStream,
      "invalidateCallerCorrelations",
    );
    const pending = ui.refreshQueueProjection("integrator");
    ui.dispose();
    release({
      target: "integrator",
      sessionId: "s_integrator",
      sourceGeneration: "new-source",
      commands: [],
      seq: 1,
      revision: 1,
    });
    await expect(pending).rejects.toThrow("disposed");
    expect(invalidate).not.toHaveBeenCalled();
  });
  it.each(["prompt", "steer"] as const)(
    "recovers an original lost %s ACK through reads, including a fresh UI instance",
    async (operation) => {
      vi.useFakeTimers();
      const command = {
        commandId: "durable-original",
        clientMessageId: "original",
        sessionId: "s_integrator",
        text: "hello",
        mode: operation === "prompt" ? "queue" : "redirect",
        state: "started",
        seq: 9,
        revision: 2,
        correlationOwned: true,
      };
      const { ctx, invoke } = fakeCtx({
        ...CONNECTED,
        prompt: new Error("reply disappeared"),
        steer: new Error("reply disappeared"),
        queue_snapshot: {
          target: "integrator",
          sessionId: "s_integrator",
          commands: [],
          sourceGeneration: "source",
          seq: 9,
        },
        observe_tail: () => ({ events: [], live: true, sourceGeneration: "source", submissions: { open: 1, dismissed: [] } }),
        submission_recovery: () => ({
          sessionId: "s_integrator",
          sourceGeneration: "source",
          dismissed: [],
          entries: [
                {
                  clientMessageId: "original",
                  text: "hello",
                  createdAt: 1,
                  operation,
                  status: "accepted",
                  lookupSequence: 9,
                  lookupRevision: 9,
                  command,
                },
              ],
        }),
      });
      const first = new NexusUi(ctx);
      await first.store.refresh();
      if (operation === "prompt") {
        await first.send("session", "integrator", "hello", {
          clientMessageId: "original",
        });
      } else {
        await first.steerSession("integrator", "hello", "original");
      }
      first.dispose();
      const restarted = new NexusUi(ctx);
      await restarted.store.refresh();
      await restarted.bootstrapSession("integrator");
      await vi.advanceTimersByTimeAsync(3000);
      expect(
        invoke.mock.calls.filter(([verb]) => verb === operation),
      ).toHaveLength(1);
      expect(
        invoke.mock.calls.some(([verb]) => verb === "submission_recovery"),
      ).toBe(true);
      expect([
        ...restarted.sessionStream.getSnapshot("integrator").queueCommands.values(),
      ]).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            commandId: "durable-original",
            clientMessageId: "original",
            state: "started",
            correlationOwned: true,
          }),
        ]),
      );
      restarted.dispose();
      vi.useRealTimers();
    },
  );

  it("proven local rejection fails the original row rather than pretending admission is uncertain", async () => {
    const { ctx } = fakeCtx({
      ...CONNECTED,
      prompt: {
        disposition: "rejected_before_submission",
        clientMessageId: "original",
        sessionId: "s_integrator",
        error: "Inspection storage unavailable; no input enqueued",
      },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    await expect(
      ui.send("session", "integrator", "hello", { clientMessageId: "original" }),
    ).rejects.toThrow("no input enqueued");
    expect([
      ...ui.sessionStream.getSnapshot("integrator").queueCommands.values(),
    ]).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          state: "failed",
          clientMessageId: "original",
        }),
      ]),
    );
    ui.dispose();
  });
  it("first authenticated read revokes caller ownership established by an earlier unbound prompt ACK", async () => {
    const responses = {
      ...CONNECTED,
      prompt: {
        disposition: "acknowledged",
        sourceGeneration: "OLD",
        sessionId: "s_integrator",
        clientMessageId: "same",
        receipt: {
          commandId: "old-command",
          clientMessageId: "same",
          sessionId: "s_integrator",
          state: "queued",
          seq: 1,
          revision: 1,
        },
      },
      queue_snapshot: {
        target: "integrator",
        sessionId: "s_integrator",
        sourceGeneration: "NEW",
        seq: 2,
        revision: 2,
        commands: [
          {
            commandId: "old-command",
            clientMessageId: "same",
            sessionId: "s_integrator",
            text: "OLD original",
            state: "queued",
            seq: 1,
            revision: 1,
            correlationOwned: false,
          },
        ],
      },
    };
    const { ctx, invoke } = fakeCtx(responses);
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    ui.sessionStream.bindRuntimeSession("integrator", "s_integrator");
    await ui.send("session", "integrator", "OLD original", {
      clientMessageId: "same",
    });
    expect(
      ui.sessionStream.getSnapshot("integrator").queueCommands.get("old-command")
        ?.correlationOwned,
    ).toBe(true);
    await ui.refreshQueueProjection("integrator");
    expect(
      ui.sessionStream.getSnapshot("integrator").queueCommands.get("old-command")
        ?.correlationOwned,
    ).toBe(false);
    responses.prompt = {
      disposition: "ack_pending_uncertain",
      sourceGeneration: "NEW",
      sessionId: "s_integrator",
      clientMessageId: "same",
    } as any;
    await ui.send("session", "integrator", "NEW original", {
      clientMessageId: "same",
    });
    expect(ui.queueProjection("integrator").messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          commandId: "old-command",
          content: "OLD original",
        }),
        expect.objectContaining({
          content: "NEW original",
          clientMessageId: "same",
          deliveryEvidence: "ack_pending_uncertain",
        }),
      ]),
    );
    expect(
      invoke.mock.calls.filter(([verb]) => verb === "prompt"),
    ).toHaveLength(2);
    ui.dispose();
  });
  it("login retires only caller model claims while preserving frozen selection and desired/native state", async () => {
    const { ctx } = fakeCtx({
      ...CONNECTED,
      models: {
        agentId: "a_integrator",
        sessionId: "s_integrator",
        runtimeId: "runtime-integrator",
        adapterGeneration: "adapter-1",
        catalogRevision: "catalog-1",
        availability: "selectable",
        models: [{ id: "model-1", displayName: "Model 1" }],
      },
      login: { sourceGeneration: "NEW" },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    await ui.refreshSessionModelCatalog("integrator");
    ui.setDesiredSessionModel("integrator", {
      catalogRevision: "catalog-1",
      modelId: "model-1",
    });
    const original = ui.freezeSessionModelPrompt("integrator", {
      clientMessageId: "same",
      text: "OLD original",
    })!;
    const binding = {
      gateway: "http://g",
      agentId: "a_integrator",
      sessionId: "s_integrator",
    };
    const before = ui.sessionModelSnapshot("integrator");
    await ui.completeFirstBoot("NEW human", "fixture");
    expect(ui.sessionModels.isFrozenPromptPending(binding, original)).toBe(
      false,
    );
    expect(ui.sessionModelSnapshot("integrator")).toEqual(before);
    expect(original.text).toBe("OLD original");
    expect(original.selection.modelId).toBe("model-1");
    const current = ui.freezeSessionModelPrompt("integrator", {
      clientMessageId: "same",
      text: "NEW original",
    })!;
    expect(ui.sessionModels.isFrozenPromptPending(binding, current)).toBe(true);
    expect(current.text).toBe("NEW original");
    expect(ui.sessionModelSnapshot("integrator").retryDraft).toBeNull();
    ui.dispose();
  });
  it.each([
    "owned-before-login",
    "owned-before-source-switch",
    "unowned-shared",
    "local-before-login",
  ])(
    "isolates NEW original from %s sharing its client ID",
    async (scenario) => {
      const oldCommand = {
        commandId: "old-command",
        clientMessageId: "same",
        sessionId: "s_integrator",
        text: "old human",
        state: "queued",
        createdAt: 1,
        revision: 1,
        seq: 1,
        correlationOwned: scenario.startsWith("owned-before"),
      };
      const responses = {
        ...CONNECTED,
        queue_snapshot: {
          target: "integrator",
          sessionId: "s_integrator",
          sourceGeneration: "OLD",
          seq: 1,
          revision: 1,
          commands: scenario === "local-before-login" ? [] : [oldCommand],
        },
        login: { sourceGeneration: "NEW" },
        prompt: {
          disposition: "ack_pending_uncertain",
          sessionId: "s_integrator",
          clientMessageId: "same",
          sourceGeneration: scenario === "unowned-shared" ? "OLD" : "NEW",
        },
      };
      const { ctx, invoke } = fakeCtx(responses);
      const ui = new NexusUi(ctx);
      await ui.store.refresh();
      await ui.refreshQueueProjection("integrator");
      if (scenario === "local-before-login") {
        ui.markQueueSaving("integrator", "old unknown original", "same");
      }
      if (scenario === "owned-before-source-switch") {
        responses.queue_snapshot = {
          ...responses.queue_snapshot,
          sourceGeneration: "NEW",
          commands: [{ ...oldCommand, correlationOwned: false }],
        };
        await ui.refreshQueueProjection("integrator");
      } else if (scenario !== "unowned-shared")
        await ui.completeFirstBoot("new human", "fixture");
      await ui.send("session", "integrator", "NEW original", {
        clientMessageId: "same",
      });
      expect(
        invoke.mock.calls.filter(([verb]) => verb === "prompt"),
      ).toHaveLength(1);
      const projected = ui.queueProjection("integrator").messages;
      expect(projected).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            clientMessageId: "same",
            content: "NEW original",
            deliveryEvidence: "ack_pending_uncertain",
          }),
          expect.objectContaining({
            content:
              scenario === "local-before-login"
                ? "old unknown original"
                : "old human",
          }),
        ]),
      );
      expect(new Set(projected.map((row) => row.id)).size).toBe(
        projected.length,
      );
      responses.queue_snapshot = {
        target: "integrator",
        sessionId: "s_integrator",
        sourceGeneration: scenario === "unowned-shared" ? "OLD" : "NEW",
        seq: 2,
        revision: 2,
        commands: [
          {
            ...oldCommand,
            state: "failed",
            seq: 2,
            revision: 2,
            correlationOwned: false,
            errorCode: -32011,
          } as any,
        ],
      };
      await ui.refreshQueueProjection("integrator");
      expect(
        ui.sessionStream.getSnapshot("integrator").queueCommands.get("old-command")
          ?.correlationOwned,
      ).toBe(false);
      expect(ui.queueProjection("integrator").messages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            content: "NEW original",
            deliveryEvidence: "ack_pending_uncertain",
          }),
        ]),
      );
      responses.prompt = {
        disposition: "acknowledged",
        sessionId: "s_integrator",
        clientMessageId: "same",
        sourceGeneration: scenario === "unowned-shared" ? "OLD" : "NEW",
        receipt: {
          commandId: "new-command",
          clientMessageId: "same",
          sessionId: "s_integrator",
          state: "queued",
          seq: 3,
          revision: 1,
        },
      } as any;
      await ui.send("session", "integrator", "NEW original", {
        clientMessageId: "same",
      });
      expect(ui.queueProjection("integrator").messages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            commandId: "new-command",
            content: "NEW original",
            state: "queued",
          }),
          expect.objectContaining({
            commandId: "old-command",
            content: "old human",
          }),
        ]),
      );
      if (scenario === "local-before-login")
        expect(ui.queueProjection("integrator").messages).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ content: "old unknown original" }),
          ]),
        );
      const prompts = invoke.mock.calls.filter(([verb]) => verb === "prompt");
      expect(prompts).toHaveLength(2);
      expect(prompts[0][1]).toEqual(prompts[1][1]);
      ui.dispose();
    },
  );
  it("a held OLD prompt response cannot overwrite NEW same-ID local inspection after login", async () => {
    const old = deferred<unknown>();
    let prompts = 0;
    const { ctx, invoke } = fakeCtx({
      ...CONNECTED,
      queue_snapshot: {
        target: "integrator",
        sessionId: "s_integrator",
        sourceGeneration: "OLD",
        seq: 1,
        revision: 1,
        commands: [],
      },
      login: { sourceGeneration: "NEW" },
      prompt: () =>
        ++prompts === 1
          ? old.promise
          : {
              disposition: "ack_pending_uncertain",
              sessionId: "s_integrator",
              clientMessageId: "same",
              sourceGeneration: "NEW",
            },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    await ui.refreshQueueProjection("integrator");
    const oldSend = ui.send("session", "integrator", "OLD original", {
      clientMessageId: "same",
    });
    await vi.waitFor(() =>
      expect(
        invoke.mock.calls.filter(([verb]) => verb === "prompt"),
      ).toHaveLength(1),
    );
    await ui.completeFirstBoot("new human", "fixture");
    await ui.send("session", "integrator", "NEW original", {
      clientMessageId: "same",
    });
    old.resolve({
      disposition: "acknowledged",
      sessionId: "s_integrator",
      clientMessageId: "same",
      sourceGeneration: "OLD",
      receipt: {
        commandId: "old-command",
        clientMessageId: "same",
        sessionId: "s_integrator",
        state: "queued",
        seq: 2,
        revision: 1,
      },
    });
    await oldSend;
    expect(
      ui
        .queueProjection("integrator")
        .messages.map((row) => [
          row.content,
          row.clientMessageId,
          row.deliveryEvidence,
        ]),
    ).toEqual([
      ["OLD original", "same", "ack_pending_uncertain"],
      ["NEW original", "same", "ack_pending_uncertain"],
    ]);
    expect(
      ui.sessionStream.getSnapshot("integrator").queueCommands.has("old-command"),
    ).toBe(false);
    ui.dispose();
  });
  it("keeps current caller correlation across routine same-source queue refreshes", async () => {
    const responses = {
      ...CONNECTED,
      queue_snapshot: {
        target: "integrator",
        sessionId: "s_integrator",
        sourceGeneration: "SAME",
        seq: 1,
        revision: 1,
        commands: [],
      },
      prompt: {
        disposition: "ack_pending_uncertain",
        sessionId: "s_integrator",
        clientMessageId: "same",
        sourceGeneration: "SAME",
      },
    };
    const { ctx } = fakeCtx(responses);
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    await ui.refreshQueueProjection("integrator");
    await ui.send("session", "integrator", "current original", {
      clientMessageId: "same",
    });
    const original = ui.sessionStream
      .getSnapshot("integrator")
      .queueCommands.get("same");
    await ui.refreshQueueProjection("integrator");
    expect(ui.sessionStream.getSnapshot("integrator").queueCommands.get("same")).toBe(
      original,
    );
    expect(ui.queueProjection("integrator").messages).toEqual([
      expect.objectContaining({
        id: "same",
        content: "current original",
        deliveryEvidence: "ack_pending_uncertain",
      }),
    ]);
    ui.dispose();
  });
  it("first authenticated source installation fences an older outstanding public queue read", async () => {
    const old = deferred<unknown>();
    const fresh = deferred<unknown>();
    let reads = 0;
    const { ctx } = fakeCtx({
      ...CONNECTED,
      queue_snapshot: () => (++reads === 1 ? old.promise : fresh.promise),
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    ui.sessionStream.bindRuntimeSession("integrator", "s_integrator");
    ui.markQueueSaving("integrator", "original", "original");
    const oldRead = ui.refreshQueueProjection("integrator");
    const rejected = expect(oldRead).rejects.toThrow(
      /authentication source changed/,
    );
    const freshRead = ui.refreshQueueProjection("integrator");
    fresh.resolve({
      target: "integrator",
      sessionId: "s_integrator",
      sourceGeneration: "new-source",
      seq: 3,
      revision: 1,
      commands: [
        {
          commandId: "new-command",
          clientMessageId: "new-client",
          sessionId: "s_integrator",
          state: "queued",
          seq: 3,
          revision: 1,
          correlationOwned: true,
        },
      ],
    });
    await freshRead;
    expect(
      ui.sessionStream.getSnapshot("integrator").queueCommands.has("new-command"),
    ).toBe(true);
    old.resolve({
      target: "integrator",
      sessionId: "s_integrator",
      sourceGeneration: "old-source",
      seq: 4,
      revision: 1,
      commands: [
        {
          commandId: "old-command",
          clientMessageId: "original",
          sessionId: "s_integrator",
          state: "failed",
          seq: 4,
          revision: 1,
          errorCode: -32011,
          correlationOwned: true,
        },
      ],
    });
    await rejected;
    expect(ui.queueProjection("integrator").messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          commandId: "original",
          clientMessageId: "original",
          content: "original",
          deliveryEvidence: "ack_pending_uncertain",
        }),
      ]),
    );
    expect(
      ui.sessionStream.getSnapshot("integrator").queueCommands.has("old-command"),
    ).toBe(false);
    ui.dispose();
  });
  it.each([false, true])(
    "handles an unconfirmed prompt without a new identity or fake durable receipt (lost IPC=%s)",
    async (lostIpc) => {
      const { ctx, invoke } = fakeCtx({
        ...CONNECTED,
        commands: { commands: [] },
        prompt: lostIpc
          ? new Error("IPC response lost after enqueue")
          : {
              disposition: "ack_pending_uncertain",
              sessionId: "s_integrator",
              clientMessageId: "original",
            },
      });
      const ui = new NexusUi(ctx);
      await ui.store.refresh();
      ui.markQueueSaving("integrator", "frozen text", "original");
      await expect(
        ui.send("session", "integrator", "frozen text", {
          clientMessageId: "original",
        }),
      ).resolves.toBeUndefined();
      expect(
        invoke.mock.calls.filter(([verb]) => verb === "prompt"),
      ).toHaveLength(1);
      expect(ui.queueProjection("integrator").messages).toEqual([
        expect.objectContaining({
          clientMessageId: "original",
          content: "frozen text",
          state: "saving",
          deliveryEvidence: "ack_pending_uncertain",
        }),
      ]);
      ui.dispose();
    },
  );
  it("fences delayed explicit observation reads while retaining their queue facts", async () => {
    let resolve: (value: unknown) => void = () => {};
    const { ctx } = fakeCtx({
      ...CONNECTED,
      queue_snapshot: () =>
        new Promise((done) => {
          resolve = done;
        }),
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    ui.sessionStream.bindRuntimeSession("integrator", "s_integrator");
    const pending = ui.refreshQueueProjection("integrator");
    ui.sessionStream.apply({
      session: "integrator",
      op: "queue_snapshot",
      observation: {
        sessionId: "s_integrator",
        state: "nativeOpen",
        owner: "NEW",
        revision: 1,
        steerCapability: "none",
      },
    } as any);
    resolve({
      target: "integrator",
      sessionId: "s_integrator",
      seq: 4,
      revision: 4,
      commands: [
        { commandId: "retained", text: "work", state: "queued", seq: 4 },
      ],
      observation: {
        sessionId: "s_integrator",
        state: "verifiedIdle",
        owner: "OLD",
        revision: 99,
        steerCapability: "native_steer",
      },
    });
    await pending;
    expect(ui.sessionStream.getSnapshot("integrator").turnActive).toBe(true);
    expect(
      ui.sessionStream.getSnapshot("integrator").queueCommands.has("retained"),
    ).toBe(true);
    expect(
      (ui.sessionStream.getSnapshot("integrator") as any).observation?.owner,
    ).toBe("NEW");
    ui.dispose();
  });

  it("installs a current explicit native observation at an unchanged queue cursor", async () => {
    const { ctx } = fakeCtx({
      ...CONNECTED,
      queue_snapshot: {
        target: "integrator",
        sessionId: "s_integrator",
        seq: 0,
        revision: 0,
        commands: [],
        observation: {
          sessionId: "s_integrator",
          state: "nativeOpen",
          owner: "A",
          revision: 1,
          steerCapability: "none",
        },
      },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    ui.sessionStream.bindRuntimeSession("integrator", "s_integrator");
    await ui.refreshQueueProjection("integrator");
    expect(ui.sessionStream.getSnapshot("integrator").turnActive).toBe(true);
    ui.dispose();
  });

  it.each([
    "send",
    "steer",
    "interrupt",
    "cancel",
    "edit",
    "reorder",
    "redirect_now",
  ])(
    "rejects stale explicit runtime authority before %s invoke",
    async (operation) => {
      const { ctx, invoke } = fakeCtx(CONNECTED);
      const ui = new NexusUi(ctx);
      await ui.store.refresh();
      invoke.mockClear();
      const old = { agentId: "a_integrator", sessionId: "s_old" };
      const action =
        operation === "send"
          ? ui.send("session", "integrator", "draft", { sessionAuthority: old })
          : operation === "steer"
            ? ui.steerSession("integrator", "draft", "stable", old)
            : operation === "interrupt"
              ? ui.interruptSession("integrator", "stable", old)
              : ui.mutateQueue(
                  "integrator",
                  operation as "cancel",
                  { commandId: "cmd", expectedRevision: 1 },
                  old,
                );
      await expect(action).rejects.toThrow(/session|binding|authority/);
      expect(invoke).not.toHaveBeenCalled();
      ui.dispose();
    },
  );

  it.each(["missing", "duplicate", "no gateway"])(
    "refuses ordinary Send without unique captured authority: %s",
    async (scenario) => {
      const { ctx, invoke } = fakeCtx({
        ...CONNECTED,
        members: {
          members:
            scenario === "missing"
              ? []
              : scenario === "duplicate"
                ? [...CONNECTED.members.members, ...CONNECTED.members.members]
                : CONNECTED.members.members,
        },
        status:
          scenario === "no gateway"
            ? { configured: true, connected: true }
            : CONNECTED.status,
      });
      const ui = new NexusUi(ctx);
      await ui.store.refresh();
      invoke.mockClear();
      await expect(ui.send("session", "integrator", "draft")).rejects.toThrow();
      expect(invoke).not.toHaveBeenCalled();
      ui.dispose();
    },
  );

  it.each(["send", "steer", "interrupt"])(
    "requires matching actual %s acknowledgement",
    async (operation) => {
      for (const sessionId of [undefined, "s_other"]) {
        const { ctx, invoke } = fakeCtx({
          ...CONNECTED,
          commands: { commands: [] },
          prompt: {
            commandId: "cmd",
            clientMessageId: "stable",
            sessionId,
            state: "queued",
            revision: 1,
            seq: 1,
          },
          steer: { accepted: true, sessionId },
          interrupt: { interrupted: true, sessionId },
        });
        const ui = new NexusUi(ctx);
        await ui.store.refresh();
        const action =
          operation === "send"
            ? ui.send("session", "integrator", "draft", { clientMessageId: "stable" })
            : operation === "steer"
              ? ui.steerSession("integrator", "draft", "stable")
              : ui.interruptSession("integrator", "stable");
        if (operation === "send" || operation === "steer")
          await expect(action).resolves.toBeUndefined();
        else
          await expect(action).rejects.toThrow(/acknowledge|accepted|session/);
        expect(invoke).toHaveBeenCalledWith(
          operation === "send" ? "prompt" : operation,
          expect.objectContaining({
            agentId: "a_integrator",
            sessionId: "s_integrator",
            expectedGatewayUrl: "http://g",
          }),
        );
        if (operation === "send" || operation === "steer")
          expect(ui.queueProjection("integrator").messages).toEqual([
            expect.objectContaining({
              clientMessageId: "stable",
              deliveryEvidence:
                operation === "steer" ? "reconciling" : "ack_pending_uncertain",
            }),
          ]);
        else
          expect(ui.sessionStream.getSnapshot("integrator").queueCommands.size).toBe(
            0,
          );
        ui.dispose();
      }
    },
  );

  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<T>((yes, no) => {
      resolve = yes;
      reject = no;
    });
    return { promise, resolve, reject };
  }

  it.each(["resolve", "reject"])("does not restore an attempted steer after runtime replacement and %s", async (settlement) => {
    const pending = deferred<unknown>();
    const responses = { ...CONNECTED, steer: () => pending.promise };
    const { ctx, invoke } = fakeCtx(responses);
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    const action = ui.steerSession("integrator", "original", "original-id");
    const handled = expect(action).resolves.toBeUndefined();
    responses.members = { members: CONNECTED.members.members.map((member) => ({ ...member, sessionId: "s_new" })) };
    await ui.store.refresh();
    if (settlement === "resolve") pending.resolve({ sessionId: "s_integrator", accepted: true });
    else pending.reject(new Error("old reply lost"));
    await handled;
    expect(invoke.mock.calls.filter(([verb]) => verb === "steer")).toHaveLength(1);
    expect(invoke.mock.calls.filter(([verb]) => verb === "prompt")).toHaveLength(0);
    expect([...ui.sessionStream.getSnapshot("integrator").queueCommands.values()].some((row) => row.sessionId === "s_new")).toBe(false);
    ui.dispose();
  });

  it.each(["send", "steer", "interrupt"])(
    "does not project delayed %s success into a replacement Gateway or runtime",
    async (operation) => {
      for (const replacement of ["gateway", "runtime"]) {
        const pending = deferred<unknown>();
        const responses = {
          ...CONNECTED,
          commands: { commands: [] },
          prompt: () => pending.promise,
          steer: () => pending.promise,
          interrupt: () => pending.promise,
        };
        const { ctx, invoke } = fakeCtx(responses);
        const ui = new NexusUi(ctx);
        await ui.store.refresh();
        const action =
          operation === "send"
            ? ui.send("session", "integrator", "draft", { clientMessageId: "stable" })
            : operation === "steer"
              ? ui.steerSession("integrator", "draft", "stable")
              : ui.interruptSession("integrator", "stable");
        const rejected =
          operation === "send" || operation === "steer"
            ? expect(action).resolves.toBeUndefined()
            : expect(action).rejects.toThrow(/session|binding|accepted/);
        if (replacement === "gateway")
          responses.status = { ...CONNECTED.status, gatewayUrl: "http://new" };
        else
          responses.members = {
            members: CONNECTED.members.members.map((member) => ({
              ...member,
              sessionId: "s_new",
            })),
          };
        await ui.store.refresh();
        pending.resolve({
          ...(operation === "send"
            ? {
                disposition: "acknowledged",
                receipt: {
                  commandId: "cmd",
                  clientMessageId: "stable",
                  sessionId: "s_integrator",
                  state: "queued",
                  revision: 1,
                  seq: 1,
                },
              }
            : {}),
          sessionId: "s_integrator",
          clientMessageId: "stable",
          commandId: "cmd",
          state: "queued",
          revision: 1,
          seq: 1,
        });
        await rejected;
        expect(
          invoke.mock.calls.filter(
            ([verb]) => verb === (operation === "send" ? "prompt" : operation),
          ),
        ).toHaveLength(1);
        expect(
          ui.sessionStream.getSnapshot("integrator").queueCommands.has("cmd"),
        ).toBe(false);
        if (operation === "send" || operation === "steer")
          expect(
            ui.sessionStream.getSnapshot("integrator").queueCommands.get("stable")
              ?.sessionId,
          ).toBe("s_integrator");
        else
          expect(ui.sessionStream.getSnapshot("integrator").queueCommands.size).toBe(
            0,
          );
        ui.dispose();
      }
    },
  );

  const reorderCommands = ["A", "B"].map((commandId) => ({
    commandId,
    sessionId: "s_integrator",
    text: commandId,
    state: "queued" as const,
    createdAt: 1,
    revision: 1,
    sequence: 1,
  }));

  it.each(["equal", "below", "newer concurrent", "read failure"])(
    "awaits one authoritative snapshot after reorder acknowledgement: %s",
    async (scenario) => {
      const read = deferred<unknown>();
      const { ctx, invoke } = fakeCtx({
        ...CONNECTED,
        queue_mutate: {
          commandId: null,
          sessionId: "s_integrator",
          state: "queued",
          steerCapability: "none",
          seq: 5,
        },
        queue_snapshot: () => read.promise,
      });
      const ui = new NexusUi(ctx);
      await ui.store.refresh();
      ui.sessionStream.bindRuntimeSession("integrator", "s_integrator");
      ui.sessionStream.apply({
        session: "integrator",
        runtimeSessionId: "s_integrator",
        op: "queue_snapshot",
        commands: reorderCommands,
        queueSequence: 1,
      });
      let settled = false;
      const result = ui
        .mutateQueue("integrator", "reorder", {
          commandIds: ["B", "A"],
          expectedRevision: 1,
        })
        .then(
          () => {
            settled = true;
            return null;
          },
          (error: unknown) => {
            settled = true;
            return error;
          },
        );
      await vi.waitFor(() =>
        expect(
          invoke.mock.calls.filter(([verb]) => verb === "queue_snapshot"),
        ).toHaveLength(1),
      );
      expect(settled).toBe(false);
      expect([
        ...ui.sessionStream.getSnapshot("integrator").queueCommands.keys(),
      ]).toEqual(["A", "B"]);
      if (scenario === "newer concurrent") {
        ui.sessionStream.apply({
          session: "integrator",
          runtimeSessionId: "s_integrator",
          op: "queue_snapshot",
          commands: reorderCommands,
          queueSequence: 6,
        });
      }
      if (scenario === "read failure")
        read.reject(new Error("command revision changed during snapshot read"));
      else
        read.resolve({
          sessionId: "s_integrator",
          steerCapability: "none",
          seq: scenario === "below" ? 4 : 5,
          revision: 5,
          commands: [...reorderCommands].reverse(),
        });
      const error = await result;
      if (scenario === "below" || scenario === "read failure")
        expect(String(error)).toMatch(
          /reorder.*accepted.*projection.*refresh.*failed/iu,
        );
      else expect(error).toBeNull();
      expect([
        ...ui.sessionStream.getSnapshot("integrator").queueCommands.keys(),
      ]).toEqual(scenario === "equal" ? ["B", "A"] : ["A", "B"]);
      expect(
        invoke.mock.calls.filter(([verb]) => verb === "queue_mutate"),
      ).toHaveLength(1);
      expect(
        invoke.mock.calls.filter(([verb]) => verb === "queue_snapshot"),
      ).toHaveLength(1);
    },
  );

  it.each(["mutation", "read"])(
    "ignores an old Gateway reorder response during %s",
    async (phase) => {
      const mutation = deferred<unknown>();
      const read = deferred<unknown>();
      let gateway = "http://g";
      const { ctx, invoke } = fakeCtx({
        ...CONNECTED,
        status: () => ({ ...CONNECTED.status, gatewayUrl: gateway }),
        queue_mutate: () => mutation.promise,
        queue_snapshot: () => read.promise,
      });
      const ui = new NexusUi(ctx);
      await ui.store.refresh();
      const authority = { agentId: "a_integrator", sessionId: "s_integrator" };
      const oldKey = ui.sessionLaneKey("integrator", authority);
      ui.sessionStream.bindRuntimeSession(oldKey, "s_integrator");
      ui.sessionStream.apply({
        session: "integrator",
        laneKey: oldKey,
        runtimeSessionId: "s_integrator",
        op: "queue_snapshot",
        commands: reorderCommands,
        queueSequence: 1,
      });
      const result = ui.mutateQueue(
        "integrator",
        "reorder",
        { commandIds: ["B", "A"] },
        authority,
      );
      if (phase === "read") {
        mutation.resolve({
          commandId: null,
          sessionId: "s_integrator",
          state: "queued",
          steerCapability: "none",
          seq: 5,
        });
        await vi.waitFor(() =>
          expect(
            invoke.mock.calls.filter(([verb]) => verb === "queue_snapshot"),
          ).toHaveLength(1),
        );
      }
      gateway = "http://replacement";
      await ui.store.refresh();
      const replacementKey = ui.sessionLaneKey("integrator", authority);
      const replacement = ui.sessionStream.getSnapshot(replacementKey);
      mutation.resolve({
        commandId: null,
        sessionId: "s_integrator",
        state: "queued",
        steerCapability: "none",
        seq: 5,
      });
      read.resolve({
        sessionId: "s_integrator",
        seq: 5,
        commands: [...reorderCommands].reverse(),
      });
      if (phase === "read")
        await expect(result).rejects.toThrow(/source changed/);
      else await result;
      expect(ui.sessionStream.getSnapshot(replacementKey)).toBe(replacement);
      expect([
        ...ui.sessionStream.getSnapshot(oldKey).queueCommands.keys(),
      ]).toEqual(["A", "B"]);
      expect(
        invoke.mock.calls.filter(([verb]) => verb === "queue_snapshot"),
      ).toHaveLength(phase === "read" ? 1 : 0);
      expect(
        invoke.mock.calls.filter(([verb]) => verb === "queue_mutate"),
      ).toHaveLength(1);
    },
  );

  it.each(["receipt", "missing receipt session", "snapshot"])(
    "rejects foreign-session reorder %s confirmation without rebinding",
    async (foreign) => {
      const { ctx, invoke } = fakeCtx({
        ...CONNECTED,
        queue_mutate: {
          commandId: null,
          ...(foreign === "missing receipt session"
            ? {}
            : { sessionId: foreign === "receipt" ? "s_foreign" : "s_integrator" }),
          state: "queued",
          steerCapability: "none",
          seq: 5,
        },
        queue_snapshot: {
          sessionId: "s_foreign",
          seq: 5,
          commands: [...reorderCommands].reverse(),
        },
        observe_tail: { events: [], live: true },
      });
      const ui = new NexusUi(ctx);
      await ui.store.refresh();
      ui.sessionStream.bindRuntimeSession("integrator", "s_integrator");
      ui.sessionStream.apply({
        session: "integrator",
        runtimeSessionId: "s_integrator",
        op: "queue_snapshot",
        commands: reorderCommands,
        queueSequence: 1,
      });
      const before = ui.sessionStream.getSnapshot("integrator");
      const error = await ui
        .mutateQueue("integrator", "reorder", { commandIds: ["B", "A"] })
        .catch((error: unknown) => error);
      expect(error).toBeInstanceOf(Error);
      if (foreign === "snapshot") {
        expect(String(error)).toMatch(
          /reorder.*accepted.*projection.*refresh.*failed/iu,
        );
      } else {
        expect(String(error)).toMatch(
          /reorder.*outcome.*unconfirmed.*acknowledgement.*session/iu,
        );
        expect(String(error)).not.toMatch(/accepted/iu);
      }
      expect(ui.sessionStream.getSnapshot("integrator")).toBe(before);
      expect(
        invoke.mock.calls.filter(([verb]) => verb === "queue_mutate"),
      ).toHaveLength(1);
      expect(
        invoke.mock.calls.filter(([verb]) => verb === "queue_snapshot"),
      ).toHaveLength(foreign === "snapshot" ? 1 : 0);
      expect(
        invoke.mock.calls.filter(([verb]) => verb === "observe_tail"),
      ).toHaveLength(0);
    },
  );

  it.each(["mutation", "read"])(
    "ignores a reorder response after runtime-session replacement during %s",
    async (phase) => {
      const mutation = deferred<unknown>();
      const read = deferred<unknown>();
      const { ctx, invoke } = fakeCtx({
        ...CONNECTED,
        queue_mutate: () => mutation.promise,
        queue_snapshot: () => read.promise,
      });
      const ui = new NexusUi(ctx);
      await ui.store.refresh();
      ui.sessionStream.bindRuntimeSession("integrator", "s_integrator");
      const result = ui.mutateQueue("integrator", "reorder", {
        commandIds: ["B", "A"],
      });
      if (phase === "read") {
        mutation.resolve({
          commandId: null,
          sessionId: "s_integrator",
          state: "queued",
          steerCapability: "none",
          seq: 5,
        });
        await vi.waitFor(() =>
          expect(
            invoke.mock.calls.filter(([verb]) => verb === "queue_snapshot"),
          ).toHaveLength(1),
        );
      }
      ui.sessionStream.bindRuntimeSession("integrator", "s_replacement");
      const replacement = ui.sessionStream.getSnapshot("integrator");
      mutation.resolve({
        commandId: null,
        sessionId: "s_integrator",
        state: "queued",
        steerCapability: "none",
        seq: 5,
      });
      read.resolve({ sessionId: "s_integrator", seq: 5, commands: reorderCommands });
      await result;
      expect(ui.sessionStream.getSnapshot("integrator")).toBe(replacement);
      expect(
        invoke.mock.calls.filter(([verb]) => verb === "queue_snapshot"),
      ).toHaveLength(phase === "read" ? 1 : 0);
    },
  );

  it.each(["queue_transition", "queue_snapshot"] as const)(
    "keeps a dismissed local failure hidden after durable %s correlation",
    (op) => {
      const { ctx, invoke } = fakeCtx(CONNECTED);
      const ui = new NexusUi(ctx);
      ui.sessionStream.bindRuntimeSession("integrator", "s_integrator");
      ui.markQueueFailed(
        "integrator",
        "same text",
        "client-A",
        new Error("local failure"),
      );
      ui.markQueueSaving("integrator", "same text", "client-B");
      ui.dismissQueueMessage("integrator", "client-A");
      const command = {
        commandId: "durable-A",
        clientMessageId: "client-A",
        sessionId: "s_integrator",
        correlationOwned: true,
        text: "same text",
        state: "claimed" as const,
        createdAt: 1,
        sequence: 3,
        revision: 3,
      };
      ui.sessionStream.apply({
        session: "integrator",
        op,
        runtimeSessionId: "s_integrator",
        correlationCurrent: true,
        command,
        commands: [command],
        queueSequence: 3,
      });
      expect(
        ui.queueProjection("integrator").messages.map((message) => message.id),
      ).toEqual(["client-B"]);
      expect(
        ui.sessionStream.getSnapshot("integrator").queueCommands.get("durable-A")
          ?.state,
      ).toBe("claimed");
      expect(
        ui.sessionStream.getSnapshot("integrator").queueCommands.has("client-A"),
      ).toBe(false);
      expect(invoke).not.toHaveBeenCalled();
    },
  );

  it.each([true, false])(
    "keeps sparse local dismissal only through authenticated durable ownership (%s)",
    (owned) => {
      const { ctx } = fakeCtx(CONNECTED);
      const ui = new NexusUi(ctx);
      ui.sessionStream.bindRuntimeSession("integrator", "s_integrator");
      const command = {
        commandId: "local-A",
        text: "same",
        state: "failed" as const,
        createdAt: 1,
      };
      ui.sessionStream.apply({
        session: "integrator",
        op: "queue_transition",
        command,
      });
      ui.dismissQueueMessage("integrator", "local-A");
      ui.sessionStream.apply({
        session: "integrator",
        op: "queue_transition",
        command: { ...command, clientMessageId: "client-A" },
      });
      ui.sessionStream.apply({
        session: "integrator",
        op: "queue_transition",
        runtimeSessionId: "s_integrator",
        correlationCurrent: true,
        command: {
          ...command,
          commandId: "durable-A",
          clientMessageId: "client-A",
          sessionId: "s_integrator",
          correlationOwned: owned,
          sequence: 2,
          state: "claimed",
        },
      });
      expect(ui.queueProjection("integrator").messages).toEqual(
        owned
          ? []
          : [
              expect.objectContaining({
                commandId: "durable-A",
                state: "claimed",
              }),
            ],
      );
      expect(
        ui.sessionStream.getSnapshot("integrator").queueCommands.get("durable-A")
          ?.state,
      ).toBe("claimed");
    },
  );

  it("isolates queue dismissal by exact lane and resets it with the runtime binding", () => {
    const { ctx } = fakeCtx(CONNECTED);
    const ui = new NexusUi(ctx);
    const old = { agentId: "a_integrator", sessionId: "old" };
    const next = { agentId: "a_integrator", sessionId: "new" };
    const command = {
      commandId: "A",
      clientMessageId: "client-A",
      text: "same",
      state: "claimed" as const,
      createdAt: 1,
      sequence: 1,
    };
    for (const authority of [old, next]) {
      const key = ui.sessionLaneKey("integrator", authority);
      ui.sessionStream.bindRuntimeSession(key, authority.sessionId);
      ui.sessionStream.apply({ session: key, op: "queue_transition", command });
    }
    ui.dismissQueueMessage("integrator", "A", old);
    expect(ui.queueProjection("integrator", old).messages).toEqual([]);
    expect(ui.queueProjection("integrator", next).messages).toHaveLength(1);
    const key = ui.sessionLaneKey("integrator", old);
    ui.sessionStream.bindRuntimeSession(key, "replacement");
    ui.sessionStream.apply({ session: key, op: "queue_transition", command });
    expect(ui.queueProjection("integrator", old).messages).toHaveLength(1);
  });

  describe("activity read freshness", () => {
    beforeEach(() => {
      vi.useFakeTimers();
      vi.stubGlobal("window", {
        setTimeout: globalThis.setTimeout,
        clearTimeout: globalThis.clearTimeout,
      });
    });
    afterEach(() => {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    });

    it("fences already-emitted old facts at login and flush without installing authority from a callback", async () => {
      let finishLogin!: (value: unknown) => void;
      const responses = {
        ...CONNECTED,
        queue_snapshot: {
          target: "integrator",
          sessionId: "s_integrator",
          sourceGeneration: "z-old",
          seq: 1,
          commands: [],
        },
        login: () =>
          new Promise((resolve) => {
            finishLogin = resolve;
          }),
      };
      const { ctx, emit } = fakeCtx(responses);
      const ui = new NexusUi(ctx);
      await ui.store.refresh();
      await ui.refreshQueueProjection("integrator");
      const old = {
        session: "integrator",
        gateway: "http://g",
        agentId: "a_integrator",
        runtimeSessionId: "s_integrator",
        sourceGeneration: "z-old",
        op: "queue_transition",
        command: {
          commandId: "old-command",
          clientMessageId: "same",
          sessionId: "s_integrator",
          state: "failed",
          text: "old caller",
          seq: 2,
          sequence: 2,
          revision: 2,
          createdAt: 1,
          correlationOwned: true,
        },
      };
      emit("session-stream", old); // emitted, but still in the 16 ms batch
      const login = ui.completeFirstBoot("new human", "fixture");
      ui.markQueueSaving("integrator", "new caller original", "same");
      emit("session-stream", old); // ingress during login
      finishLogin({ sourceGeneration: "a-new" });
      await login;
      emit("session-stream", old); // saved old callback after login
      await vi.advanceTimersByTimeAsync(16);
      expect(ui.queueProjection("integrator").messages).toEqual([
        expect.objectContaining({
          content: "new caller original",
          state: "saving",
          clientMessageId: "same",
        }),
      ]);
      ui.dispose();
    });

    it("rejects an outstanding old-source read after login before it can retire a new original", async () => {
      let finishRead!: (value: unknown) => void;
      const { ctx } = fakeCtx({
        ...CONNECTED,
        queue_snapshot: () =>
          new Promise((resolve) => {
            finishRead = resolve;
          }),
        login: { sourceGeneration: "new" },
      });
      const ui = new NexusUi(ctx);
      await ui.store.refresh();
      const oldRead = ui.refreshQueueProjection("integrator");
      const rejected = expect(oldRead).rejects.toThrow(/authentication source/);
      await ui.completeFirstBoot("new human", "fixture");
      ui.markQueueSaving("integrator", "new original", "same");
      finishRead({
        target: "integrator",
        sessionId: "s_integrator",
        sourceGeneration: "old",
        seq: 2,
        commands: [
          {
            commandId: "old",
            clientMessageId: "same",
            sessionId: "s_integrator",
            state: "failed",
            seq: 2,
            revision: 2,
            correlationOwned: true,
          },
        ],
      });
      await rejected;
      expect(ui.queueProjection("integrator").messages[0]).toMatchObject({
        state: "saving",
        content: "new original",
      });
      ui.dispose();
    });

    const historyPage = {
      events: [],
      has_before: false,
      has_after: false,
      cursors: { after: { row_id: "tail", seq: 1 } },
      head: { root_id: "root", revision: 1 },
    };

    function seedActivity(
      ui: NexusUi,
      cached: boolean,
      turnActive: boolean,
      key = "integrator",
    ) {
      ui.sessionStream.seed(
        key,
        [],
        turnActive,
        0,
        cached
          ? {
              hasBefore: false,
              hasAfter: false,
              beforeCursor: null,
              afterCursor: { rowId: "tail", seq: 1 },
              headRootId: "root",
              headRevision: 1,
            }
          : undefined,
      );
    }

    it.each(
      [false, true].flatMap((cached) =>
        [false, true].flatMap((observed) =>
          [false, true].map((sameValue) => ({ cached, observed, sameValue })),
        ),
      ),
    )(
      "preserves newer explicit activity while delayed history releases (%j)",
      async ({ cached, observed, sameValue }) => {
        let releaseHistory!: (value: typeof historyPage) => void;
        const history = new Promise<typeof historyPage>((resolve) => {
          releaseHistory = resolve;
        });
        const { ctx, emit, invoke } = fakeCtx({
          ...CONNECTED,
          session_transcript: () => history,
          observe_tail: {
            events: [],
            live: true,
            activityLive: true,
            turnActive: observed,
            queue: {
              seq: 3,
              revision: 3,
              turnActive: observed,
              commands: [
                {
                  commandId: "queued",
                  text: "retained",
                  state: "queued",
                  seq: 3,
                },
              ],
            },
          },
        });
        const ui = new NexusUi(ctx);
        await ui.store.refresh();
        const live = !observed;
        seedActivity(ui, cached, sameValue ? live : observed);
        const read = ui.bootstrapSession("integrator", null, false);
        expect(invoke).toHaveBeenCalledWith("observe_tail", expect.anything(), { read: true });
        await Promise.resolve();
        emit("session-stream", {
          session: "integrator",
          op: "turn_active",
          turnActive: live,
        });
        await vi.advanceTimersByTimeAsync(16);
        expect(ui.turnActive("integrator")).toBe(live);
        releaseHistory(historyPage);
        await read;
        expect(ui.turnActive("integrator")).toBe(live);
        expect(
          ui.sessionStream.getSnapshot("integrator").queueCommands.has("queued"),
        ).toBe(true);
        ui.dispose();
      },
    );

    it.each([false, true])(
      "rejects old activity after the same lane is discarded and rebound (cached=%s)",
      async (cached) => {
        let releaseHistory!: (value: typeof historyPage) => void;
        const history = new Promise<typeof historyPage>((resolve) => {
          releaseHistory = resolve;
        });
        const { ctx } = fakeCtx({
          ...CONNECTED,
          session_transcript: () => history,
          observe_tail: { events: [], live: true, activityLive: true, turnActive: true },
        });
        const ui = new NexusUi(ctx);
        await ui.store.refresh();
        seedActivity(ui, cached, false);
        const read = ui.bootstrapSession("integrator", null, false);
        ui.sessionStream.discard("integrator");
        ui.sessionStream.bindRuntimeSession("integrator", "replacement");
        releaseHistory(historyPage);
        await read;
        expect(ui.turnActive("integrator")).toBe(false);
        ui.dispose();
      },
    );

    it.each(["gateway", "session"] as const)(
      "cannot apply old exact-lane activity to the current %s binding",
      async (changed) => {
        let releaseHistory!: (value: typeof historyPage) => void;
        const history = new Promise<typeof historyPage>((resolve) => {
          releaseHistory = resolve;
        });
        const responses: Record<string, unknown> = {
          ...CONNECTED,
          session_transcript: () => history,
          observe_tail: { events: [], live: true, activityLive: true, turnActive: true },
        };
        const { ctx } = fakeCtx(responses);
        const ui = new NexusUi(ctx);
        await ui.store.refresh();
        const oldAuthority = { agentId: "a_integrator", sessionId: "s_integrator" };
        const read = ui.bootstrapSession("integrator", "s_integrator", false, oldAuthority);
        if (changed === "gateway")
          responses.status = {
            ...CONNECTED.status,
            gatewayUrl: "http://new-gateway",
          };
        else
          responses.members = {
            members: [{ ...CONNECTED.members.members[0], sessionId: "s_new" }],
          };
        await ui.store.refresh();
        const currentAuthority = {
          ...oldAuthority,
          sessionId: changed === "session" ? "s_new" : "s_integrator",
        };
        const key = ui.sessionLaneKey("integrator", currentAuthority);
        ui.sessionStream.bindRuntimeSession(key, currentAuthority.sessionId);
        seedActivity(ui, false, false, key);
        releaseHistory(historyPage);
        await read;
        expect(ui.turnActive("integrator", currentAuthority)).toBe(false);
        ui.dispose();
      },
    );

    it.each([false, true])(
      "does not invent idle when observation omits turnActive (cached=%s)",
      async (cached) => {
        const { ctx } = fakeCtx({
          ...CONNECTED,
          session_transcript: historyPage,
          observe_tail: {
            events: [],
            queue: { seq: 1, commands: [], turnActive: false },
          },
        });
        const ui = new NexusUi(ctx);
        await ui.store.refresh();
        seedActivity(ui, cached, true);
        await ui.bootstrapSession("integrator", null, false);
        expect(ui.turnActive("integrator")).toBe(true);
        ui.dispose();
      },
    );

    it.each([false, true])(
      "does not let transcript-only revisions veto fresh observed activity (cached=%s)",
      async (cached) => {
        let releaseHistory!: (value: typeof historyPage) => void;
        const history = new Promise<typeof historyPage>((resolve) => {
          releaseHistory = resolve;
        });
        const { ctx, emit } = fakeCtx({
          ...CONNECTED,
          session_transcript: () => history,
          observe_tail: { events: [], live: true, activityLive: true, turnActive: true },
        });
        const ui = new NexusUi(ctx);
        await ui.store.refresh();
        seedActivity(ui, cached, false);
        const read = ui.bootstrapSession("integrator", null, false);
        emit("session-stream", {
          session: "integrator",
          op: "upsert",
          row: { id: "live-row", role: "agent", when: 1, text: "new row" },
        });
        await vi.advanceTimersByTimeAsync(16);
        releaseHistory(historyPage);
        await read;
        expect(ui.turnActive("integrator")).toBe(true);
        ui.dispose();
      },
    );
  });

  it("renames an agent through the stable-id backend boundary", async () => {
    const { ctx, invoke } = fakeCtx({
      ...CONNECTED,
      rename_agent: {
        agentId: "a_integrator",
        sessionId: "s_integrator",
        name: "apollo",
        previous: "integrator",
      },
    });
    const ui = new NexusUi(ctx);

    const renamed = await ui.renameAgent("a_integrator", "integrator", "apollo");

    expect(renamed).toBe("apollo");
    expect(invoke).toHaveBeenCalledWith("rename_agent", {
      source: "a_integrator",
      newName: "apollo",
    });
  });

  it("retargets only an already-active renamed session lane", async () => {
    const { ctx } = fakeCtx({
      ...CONNECTED,
      rename_agent: {
        agentId: "a_integrator",
        sessionId: "s_integrator",
        name: "apollo",
        previous: "integrator",
      },
    });
    const ui = new NexusUi(ctx);
    ui.openConversation("session", "integrator");
    const openRenamed = vi
      .spyOn(ui, "openAgentSession")
      .mockImplementation(() => {});

    await ui.renameAgent("a_integrator", "integrator", "apollo");

    expect(openRenamed).toHaveBeenCalledOnce();
    expect(openRenamed).toHaveBeenCalledWith("apollo", {
      agentId: "a_integrator",
      sessionId: "s_integrator",
    });
  });

  it("kills a runtime through the stable-id backend boundary", async () => {
    let membersRead = 0;
    const { ctx, invoke } = fakeCtx({
      ...CONNECTED,
      kill_agent: { ok: true },
      members: () => ({
        members: [
          {
            ...CONNECTED.members.members[0],
            presence: membersRead++ === 0 ? "online" : "offline",
          },
        ],
      }),
    });
    const ui = new NexusUi(ctx);

    await ui.killAgent("a_integrator");

    expect(invoke).toHaveBeenCalledWith("kill_agent", { name: "a_integrator" });
    expect(membersRead).toBe(2);
    expect(ctx.nav.openSurface).not.toHaveBeenCalled();
  });

  it("deletes through stable identity and clears only its active lane", async () => {
    const { ctx, invoke } = fakeCtx({
      ...CONNECTED,
      delete_agent: { ok: true },
      observe_stop: { ok: true },
      members: { members: [] },
    });
    const ui = new NexusUi(ctx);
    ui.openConversation("session", "integrator");
    vi.mocked(ctx.nav.openSurface).mockClear();

    await ui.deleteAgent("a_integrator", "integrator");

    expect(invoke).toHaveBeenCalledWith("delete_agent", { name: "a_integrator" });
    expect(invoke).toHaveBeenCalledWith("observe_stop", {
      name: "integrator",
      agentId: "a_integrator",
    }, { cleanup: expect.anything() });
    expect(ui.activeLane()).toBeNull();
    expect(ctx.nav.openSurface).toHaveBeenCalledWith(
      "nexus-agents",
      {},
      { title: "Agents" },
    );
  });

  it("delayed deletion does not stop a replacement's same-name reader", async () => {
    const original = CONNECTED.members.members[0]!;
    const replacement = { ...original, agentId: "a_integrator_new", sessionId: "s_integrator_new" };
    let roster = [original];
    let replacementReaderRunning = false;
    let resolveDelete!: () => void;
    const deleteResult = new Promise<{ ok: true }>((resolve) => {
      resolveDelete = () => resolve({ ok: true });
    });
    const { ctx } = fakeCtx({
      ...CONNECTED,
      runtimes: { runtimes: [] },
      members: () => ({ members: roster }),
      delete_agent: () => deleteResult,
      observe_stop: (input: { name: string; agentId?: string; sessionId?: string; gateway?: string }) => {
        // B is the only matching reader left. The real registry matches all
        // supplied IDs, but a call with only the name matches B.
        if (input.name === replacement.name &&
            (input.agentId === undefined || input.agentId === replacement.agentId) &&
            (input.sessionId === undefined || input.sessionId === replacement.sessionId)) {
          replacementReaderRunning = false;
        }
        return { ok: true };
      },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    const deleting = ui.deleteAgent(original.agentId, original.name);
    roster = [replacement];
    await ui.store.refresh();
    ui.openConversation("session", replacement.name, {
      agentId: replacement.agentId, sessionId: replacement.sessionId, gatewayUrl: "http://g",
    });
    replacementReaderRunning = true;
    try {
      resolveDelete();
      await deleting;
      expect(ui.activeLane()).toMatchObject({ agentId: replacement.agentId, sessionId: replacement.sessionId });
      expect(replacementReaderRunning).toBe(true);
    } finally {
      ui.dispose();
    }
  });

  it("an ID-less stale ghost must never dispatch destructive delete by display name", async () => {
    const legacy = { ...CONNECTED.members.members[0]!, agentId: null };
    const { ctx, invoke } = fakeCtx({
      ...CONNECTED,
      runtimes: { runtimes: [] },
      members: { members: [legacy] },
      delete_agent: { ok: true },
      observe_stop: { ok: true },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    try {
      await ui.deleteAgent(legacy.name, legacy.name).catch(() => undefined);
      expect(invoke).not.toHaveBeenCalledWith("delete_agent", expect.objectContaining({ name: legacy.name }));
    } finally {
      ui.dispose();
    }
  });

  it("successful durable deletion hides the same agent across stale session rollover", async () => {
    const original = CONNECTED.members.members[0]!;
    const advanced = { ...original, sessionId: "s_integrator_new" };
    let roster = [original];
    const { ctx } = fakeCtx({
      ...CONNECTED,
      runtimes: { runtimes: [] },
      members: () => ({ members: roster }),
      delete_agent: () => {
        roster = [advanced];
        return { ok: true };
      },
      observe_stop: { ok: true },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    try {
      await ui.deleteAgent(original.agentId, original.name);
      expect(ui.store.getSnapshot().members.map((member) => member.agentId)).not.toContain(original.agentId);
    } finally {
      ui.dispose();
    }
  });

  it("fences delete_agent with captured gateway and operator when connected", async () => {
    const { ctx, invoke } = fakeCtx({
      ...CONNECTED,
      status: {
        ...CONNECTED.status,
        writeAuthenticated: true,
        localOperatorName: "supervisor",
        localOperatorProject: "default",
      },
      runtimes: { runtimes: [] },
      delete_agent: { ok: true },
      observe_stop: { ok: true },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    try {
      await ui.deleteAgent("a_integrator", "integrator");
      expect(invoke).toHaveBeenCalledWith("delete_agent", {
        name: "a_integrator",
        expectedGatewayUrl: "http://g",
        expectedOperator: {
          localOperatorName: "supervisor",
          localOperatorProject: "default",
        },
      });
      expect(invoke).toHaveBeenCalledWith("observe_stop", {
        name: "integrator",
        agentId: "a_integrator",
        sessionId: "s_integrator",
        gateway: "http://g",
      }, { cleanup: expect.anything() });
    } finally {
      ui.dispose();
    }
  });

  it("same-Gateway login pending does not allow delete from the old roster", async () => {
    let installedPrincipal = "old";
    let releaseLogin!: () => void;
    const pendingLogin = new Promise<{ sourceGeneration: string }>((resolve) => {
      releaseLogin = () => resolve({ sourceGeneration: "new-cookie-scope" });
    });
    const destructiveDispatches: string[] = [];
    const { ctx } = fakeCtx({
      ...CONNECTED,
      status: { ...CONNECTED.status, writeAuthenticated: true },
      runtimes: { runtimes: [] },
      login: () => {
        // Cookie installation precedes the real bridge's awaited whoami.
        installedPrincipal = "new";
        return pendingLogin;
      },
      delete_agent: () => {
        destructiveDispatches.push(installedPrincipal);
        return { ok: true };
      },
      observe_stop: { ok: true },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    const login = ui.completeFirstBoot("new", "fake-password");
    try {
      expect(installedPrincipal).toBe("new");
      await ui.deleteAgent("a_integrator", "integrator").catch(() => undefined);
      expect(destructiveDispatches).toEqual([]);
    } finally {
      releaseLogin();
      await login;
      ui.dispose();
    }
  });

  it("a durable deletion suppresses a trailing ownerless row for its exact session", async () => {
    const original = CONNECTED.members.members[0]!;
    let roster: Array<Omit<typeof original, "agentId"> & { agentId: string | null }> = [original];
    const { ctx } = fakeCtx({
      ...CONNECTED,
      runtimes: { runtimes: [] },
      members: () => ({ members: roster }),
      delete_agent: () => {
        roster = [{ ...original, agentId: null }];
        return { ok: true };
      },
      observe_stop: { ok: true },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    try {
      await ui.deleteAgent(original.agentId, original.name);
      expect(ui.store.getSnapshot().members.map((member) => member.sessionId)).not.toContain(original.sessionId);
    } finally {
      ui.dispose();
    }
  });

  it("a durable deletion also retires the active rolled-over session of that same agent", async () => {
    const original = CONNECTED.members.members[0]!;
    const advanced = { ...original, sessionId: "s_integrator_advanced" };
    let roster = [original];
    let finishDelete!: () => void;
    const pendingDelete = new Promise<{ ok: true }>((resolve) => {
      finishDelete = () => resolve({ ok: true });
    });
    const { ctx, invoke } = fakeCtx({
      ...CONNECTED,
      runtimes: { runtimes: [] },
      members: () => ({ members: roster }),
      delete_agent: () => pendingDelete,
      observe_stop: { ok: true },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    const deleting = ui.deleteAgent(original.agentId, original.name);
    try {
      roster = [advanced];
      await ui.store.refresh();
      ui.openConversation("session", advanced.name, {
        agentId: advanced.agentId, sessionId: advanced.sessionId, gatewayUrl: "http://g",
      });
      finishDelete();
      await deleting;
      expect(ui.store.getSnapshot().members).toEqual([]);
      expect(ui.activeLane()).toBeNull();
      expect(invoke).toHaveBeenCalledWith("observe_stop", {
        name: advanced.name,
        agentId: advanced.agentId,
        sessionId: advanced.sessionId,
        gateway: "http://g",
      }, { cleanup: expect.anything() });
    } finally {
      finishDelete();
      await deleting.catch(() => undefined);
      ui.dispose();
    }
  });

  it("fences delete_agent with captured sourceGeneration witness when present on status", async () => {
    const { ctx, invoke } = fakeCtx({
      ...CONNECTED,
      status: {
        ...CONNECTED.status,
        writeAuthenticated: true,
        sourceGeneration: "gen-witness-1",
      },
      runtimes: { runtimes: [] },
      delete_agent: { ok: true },
      observe_stop: { ok: true },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    try {
      await ui.deleteAgent("a_integrator", "integrator");
      expect(invoke).toHaveBeenCalledWith("delete_agent", {
        name: "a_integrator",
        expectedGatewayUrl: "http://g",
        expectedSourceGeneration: "gen-witness-1",
      });
    } finally {
      ui.dispose();
    }
  });

  it("retires confirmation consent across same-Gateway explicit sign-in rotating sourceGeneration", async () => {
    let sourceGeneration = "gen-1";
    let holdMembers = false;
    const pendingMembers: { release?: () => void } = {};
    const { ctx, invoke } = fakeCtx({
      ...CONNECTED,
      status: () => ({
        ...CONNECTED.status,
        writeAuthenticated: true,
        localOperatorName: "supervisor",
        localOperatorProject: "default",
        sourceGeneration,
      }),
      login: () => {
        sourceGeneration = "gen-2";
        return { sourceGeneration: "gen-2" };
      },
      members: async () => {
        if (holdMembers) {
          await new Promise<void>((resolve) => {
            pendingMembers.release = resolve;
          });
        }
        return CONNECTED.members;
      },
      runtimes: { runtimes: [] },
      delete_agent: { ok: true },
      observe_stop: { ok: true },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    try {
      const before = ui.store.getSnapshot();
      const capturedConsent = {
        gatewayUrl: before.status?.gatewayUrl ?? "",
        sourceEpoch: before.sourceEpoch ?? 0,
        rosterEpoch: before.rosterEpoch ?? null,
        sourceGeneration: before.status?.sourceGeneration ?? null,
        agentId: "a_integrator",
        sessionId: "s_integrator",
      };

      holdMembers = true;
      const loginPromise = ui.completeFirstBoot("supervisor", "password");
      await vi.waitFor(() => {
        expect(ui.store.getSnapshot().sourceEpoch).toBeGreaterThan(
          capturedConsent.sourceEpoch,
        );
      });
      // While the new-generation roster is still pending, rosterEpoch is cleared
      // and prior consent cannot dispatch delete_agent.
      expect(ui.store.getSnapshot().rosterEpoch).toBeNull();
      await expect(
        ui.deleteAgentConfirmed("a_integrator", "integrator", capturedConsent),
      ).rejects.toThrow(/Sign-in is in progress|Roster is refreshing|authority changed|authentication changed/i);

      pendingMembers.release?.();
      await loginPromise;
      expect(ui.store.getSnapshot().status?.sourceGeneration).toBe("gen-2");
      expect(ui.store.getSnapshot().rosterEpoch).toBe(
        ui.store.getSnapshot().sourceEpoch,
      );

      // Even after the new-generation roster finishes, the prior confirmation's
      // consent cannot silently capture "gen-2".
      await expect(
        ui.deleteAgentConfirmed("a_integrator", "integrator", capturedConsent),
      ).rejects.toThrow(/authority changed|authentication changed/i);
      expect(invoke).not.toHaveBeenCalledWith("delete_agent", expect.anything());
    } finally {
      pendingMembers.release?.();
      ui.dispose();
    }
  });

  it("destructive action guard refuses already-tombstoned agent without dispatching delete_agent", async () => {
    const serverMembers = [...CONNECTED.members.members];
    const { ctx, invoke } = fakeCtx({
      ...CONNECTED,
      status: {
        ...CONNECTED.status,
        writeAuthenticated: true,
        sourceGeneration: "gen-1",
      },
      // Simulate a trailing stale Gateway ghost row so the tombstone stays active.
      members: () => ({ members: serverMembers }),
      runtimes: { runtimes: [] },
      delete_agent: { ok: true },
      observe_stop: { ok: true },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    try {
      await ui.deleteAgent("a_integrator", "integrator");
      const deleteCallsAfterFirst = invoke.mock.calls.filter(
        ([verb]) => verb === "delete_agent",
      ).length;
      expect(deleteCallsAfterFirst).toBe(1);

      await expect(ui.deleteAgent("a_integrator", "integrator")).rejects.toThrow(
        /already been deleted/i,
      );
      expect(
        invoke.mock.calls.filter(([verb]) => verb === "delete_agent").length,
      ).toBe(1);
    } finally {
      ui.dispose();
    }
  });

  it("retires an older mounted side-pane observer in sessionObserverRefs on delete without touching a distinct same-name agent", async () => {
    vi.useFakeTimers();
    const original = CONNECTED.members.members[0]!;
    const currentDeleted = { ...original, sessionId: "s_integrator_current" };
    const distinctSameName = {
      ...original,
      agentId: "a_integrator_other",
      sessionId: "s_integrator_other",
    };
    let serverMembers = [currentDeleted, distinctSameName];
    const transcriptRequests: string[] = [];
    const { ctx, invoke, emit } = fakeCtx({
      ...CONNECTED,
      status: {
        ...CONNECTED.status,
        writeAuthenticated: true,
        sourceGeneration: "gen-1",
      },
      members: () => ({ members: serverMembers }),
      runtimes: { runtimes: [] },
      session_transcript: (args: { sessionId?: string }) => {
        if (args.sessionId) transcriptRequests.push(args.sessionId);
        return {
          sessionId: args.sessionId,
          events: [],
          liveEvents: [],
          hasOlder: false,
        };
      },
      delete_agent: () => {
        serverMembers = [distinctSameName];
        return { ok: true };
      },
      observe_stop: { ok: true },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();

    const oldSidePaneAuthority = {
      agentId: "a_integrator",
      sessionId: "s_integrator_old",
      gatewayUrl: "http://g",
    };
    const otherSidePaneAuthority = {
      agentId: "a_integrator_other",
      sessionId: "s_integrator_other",
      gatewayUrl: "http://g",
    };
    const releaseOld = ui.retainSessionObserver(
      "integrator",
      "s_integrator_old",
      oldSidePaneAuthority,
    );
    const releaseOther = ui.retainSessionObserver(
      "integrator",
      "s_integrator_other",
      otherSidePaneAuthority,
    );
    const releaseOldLegacy = ui.retainSessionObserver("integrator", "s_integrator_old");
    const oldLaneKey = ui.sessionLaneKey("integrator", oldSidePaneAuthority);
    const otherLaneKey = ui.sessionLaneKey("integrator", otherSidePaneAuthority);
    ui.sessionStream.seed(
      oldLaneKey,
      [{ id: "m_old", role: "agent", when: 1, text: "old pane" }],
      true,
    );
    ui.sessionStream.seed(
      otherLaneKey,
      [{ id: "m_other", role: "agent", when: 2, text: "other pane" }],
      true,
    );
    ui.sessionStream.seed(
      "integrator",
      [{ id: "m_other_legacy", role: "agent", when: 3, text: "replacement name lane" }],
      true,
    );

    try {
      await ui.deleteAgent("a_integrator", "integrator");

      expect(invoke).toHaveBeenCalledWith("observe_stop", {
        name: "integrator",
        agentId: "a_integrator",
        sessionId: "s_integrator_old",
        gateway: "http://g",
      }, { cleanup: expect.anything() });
      expect(invoke).toHaveBeenCalledWith("observe_stop", {
        name: "integrator",
        agentId: "a_integrator",
        sessionId: "s_integrator_current",
        gateway: "http://g",
      }, { cleanup: expect.anything() });
      expect(invoke).not.toHaveBeenCalledWith(
        "observe_stop",
        expect.objectContaining({ agentId: "a_integrator_other" }), { cleanup: expect.anything() },
      );
      expect(ui.sessionStream.getSnapshot(oldLaneKey).rows.size).toBe(0);
      expect(ui.sessionStream.getSnapshot(otherLaneKey).rows.size).toBe(1);
      expect(ui.sessionStream.getSnapshot("integrator").rows.size).toBe(1);

      transcriptRequests.length = 0;
      emit("session-stream", {
        session: "integrator",
        gateway: "http://g",
        agentId: "a_integrator",
        runtimeSessionId: "s_integrator_old",
        op: "transcript_updated",
        latestSeq: 1,
      });
      emit("session-stream", {
        session: "integrator",
        gateway: "http://g",
        agentId: "a_integrator_other",
        runtimeSessionId: "s_integrator_other",
        op: "transcript_updated",
        latestSeq: 1,
      });
      await vi.advanceTimersByTimeAsync(32);
      expect(transcriptRequests).not.toContain("s_integrator_old");
      expect(transcriptRequests).toContain("s_integrator_other");
    } finally {
      releaseOld();
      releaseOther();
      releaseOldLegacy();
      ui.dispose();
      vi.useRealTimers();
    }
  });

  it("keeps an unrelated lane open when another agent is deleted", async () => {
    const { ctx } = fakeCtx({
      ...CONNECTED,
      delete_agent: { ok: true },
      observe_stop: { ok: true },
      members: { members: [] },
    });
    const ui = new NexusUi(ctx);
    ui.openConversation("session", "other");
    vi.mocked(ctx.nav.openSurface).mockClear();

    await ui.deleteAgent("a_integrator", "integrator");

    expect(ui.activeLane()).toEqual({ mode: "session", target: "other" });
    expect(ctx.nav.openSurface).not.toHaveBeenCalled();
  });

  it.each([
    ["That agent no longer exists", new Error("That agent no longer exists")],
    [
      "IPC-wrapped no longer exists",
      new Error(
        "Error invoking remote method 'lens:invoke': Error: nexus.delete_agent: That agent no longer exists",
      ),
    ],
    ["404 gateway error", new Error('nexus gateway 404 on /api/v1/agents/orbit: {"error":"agent absent"}')],
    ["agent_not_found", new Error("agent_not_found")],
    ["-32003 RPC error", new Error("RPC error -32003: agent not found")],
  ])(
    "treats already-absent delete (%s) as idempotent success, clears lane, and keeps ghost removed on stale refresh",
    async (_label, gone) => {
      const ghostOrbit = {
        agentId: "a_orbit",
        sessionId: "s_01234567008c29a1fce35b19805fb6d6",
        name: "orbit",
        agent: "codex",
        role: null,
        presence: "offline",
        currentWork: null,
      };
      let serverMembers = [ghostOrbit, ...CONNECTED.members.members];
      const { ctx, invoke } = fakeCtx({
        ...CONNECTED,
        delete_agent: gone,
        observe_stop: { ok: true },
        members: () => ({ members: serverMembers }),
      });
      const ui = new NexusUi(ctx);
      await ui.store.refresh();
      expect(ui.store.getSnapshot().members.map((m) => m.name)).toEqual([
        "orbit",
        "integrator",
      ]);

      ui.openConversation("session", "orbit", {
        agentId: ghostOrbit.agentId,
        sessionId: ghostOrbit.sessionId,
        gatewayUrl: "http://g",
      });
      vi.mocked(ctx.nav.openSurface).mockClear();

      await expect(ui.deleteAgent("a_orbit", "orbit")).resolves.toBeUndefined();

      expect(ctx.fail).not.toHaveBeenCalled();
      expect(invoke).toHaveBeenCalledWith("observe_stop", {
        name: "orbit",
        agentId: "a_orbit",
        sessionId: "s_01234567008c29a1fce35b19805fb6d6",
        gateway: "http://g",
      }, { cleanup: expect.anything() });
      expect(ui.activeLane()).toBeNull();
      expect(ctx.nav.openSurface).toHaveBeenCalledWith(
        "nexus-agents",
        {},
        { title: "Agents" },
      );
      expect(ui.store.getSnapshot().members.map((m) => m.name)).toEqual(["integrator"]);

      // A subsequent refresh that still returns the stale ghost row MUST NOT resurrect it.
      await ui.store.refresh();
      expect(ui.store.getSnapshot().members.map((m) => m.name)).toEqual(["integrator"]);

      // A brand-new agent named "orbit" with new IDs MUST NOT be shadowed.
      const newOrbit = {
        agentId: "a_orbit_new",
        sessionId: "s_orbit_new",
        name: "orbit",
        agent: "codex",
        role: null,
        presence: "online",
        currentWork: null,
      };
      serverMembers = [ghostOrbit, newOrbit, ...CONNECTED.members.members];
      await ui.store.refresh();
      expect(
        ui.store.getSnapshot().members.map((m) => `${m.name}:${m.sessionId}`),
      ).toEqual(["orbit:s_orbit_new", "integrator:s_integrator"]);
      ui.dispose();
    },
  );

  it("fails closed without dispatching delete_agent for a ghost without agentId", async () => {
    const ghostOrbit = {
      agentId: null,
      sessionId: "s_01234567008c29a1fce35b19805fb6d6",
      name: "orbit",
      agent: "codex",
      role: null,
      presence: "offline",
      currentWork: null,
    };
    const { ctx, invoke } = fakeCtx({
      ...CONNECTED,
      delete_agent: { ok: true },
      observe_stop: { ok: true },
      members: { members: [ghostOrbit] },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();

    await expect(ui.deleteAgent("orbit", "orbit")).rejects.toThrow(
      /stable agent id/i,
    );
    expect(invoke).not.toHaveBeenCalledWith("delete_agent", expect.anything());
    expect(invoke).not.toHaveBeenCalledWith("observe_stop", expect.anything(), { cleanup: expect.anything() });
    expect(ui.store.getSnapshot().members.map((m) => m.name)).toEqual(["orbit"]);
    ui.dispose();
  });

  it.each([
    [
      "404 missing gateway route",
      new Error(
        'nexus gateway 404 on /api/v1/agents/a_orbit: {"error":{"code":"not_found","message":"no route for DELETE /api/v1/agents/a_orbit"}}',
      ),
    ],
    ["bare not_found", new Error("not_found")],
    ["403 forbidden", new Error("nexus gateway 403 on /api/v1/agents/a_orbit: forbidden")],
    ["502 bad gateway", new Error("nexus gateway 502 on /api/v1/agents/a_orbit: bad gateway")],
    [
      "network error",
      new Error("nexus gateway unreachable at http://g: connect ECONNREFUSED"),
    ],
  ])(
    "still fails and keeps the row when delete fails with %s",
    async (_label, failure) => {
      const orbit = {
        agentId: "a_orbit",
        sessionId: "s_01234567008c29a1fce35b19805fb6d6",
        name: "orbit",
        agent: "codex",
        role: null,
        presence: "online",
        currentWork: null,
      };
      const { ctx, invoke } = fakeCtx({
        ...CONNECTED,
        delete_agent: failure,
        observe_stop: { ok: true },
        members: { members: [orbit] },
      });
      const ui = new NexusUi(ctx);
      await ui.store.refresh();
      ui.openConversation("session", "orbit");
      vi.mocked(ctx.nav.openSurface).mockClear();

      await expect(ui.deleteAgent("a_orbit", "orbit")).rejects.toBe(failure);

      expect(ctx.fail).toHaveBeenCalledWith("nexus.delete_agent(a_orbit)", failure);
      expect(invoke).not.toHaveBeenCalledWith("observe_stop", expect.anything(), { cleanup: expect.anything() });
      expect(ui.activeLane()).toEqual({
        mode: "session",
        target: "orbit",
        agentId: "a_orbit",
        sessionId: "s_01234567008c29a1fce35b19805fb6d6",
      });
      expect(ctx.nav.openSurface).not.toHaveBeenCalled();
      expect(ui.store.getSnapshot().members.map((m) => m.name)).toEqual(["orbit"]);
      ui.dispose();
    },
  );

  it("reports a kill of a vanished agent as a failure", async () => {
    const gone = new Error("That agent no longer exists");
    const { ctx } = fakeCtx({ ...CONNECTED, kill_agent: gone });
    const ui = new NexusUi(ctx);

    await expect(ui.killAgent("a_gone")).rejects.toBe(gone);

    expect(ctx.fail).toHaveBeenCalledWith("nexus.kill_agent(a_gone)", gone);
  });

  it("discards a deleted identity's live transcript and queue projection", async () => {
    const { ctx } = fakeCtx({
      ...CONNECTED,
      delete_agent: { ok: true },
      observe_stop: { ok: true },
      members: { members: [] },
    });
    const ui = new NexusUi(ctx);
    ui.sessionStream.seed(
      "integrator",
      [{ id: "m1", role: "agent", when: 1, text: "stale" }],
      true,
    );

    await ui.deleteAgent("a_integrator", "integrator");

    expect(ui.sessionStream.getSnapshot("integrator").rows.size).toBe(0);
    expect(ui.sessionStream.getSnapshot("integrator").turnActive).toBe(false);
  });

  it("preserves same-content history rows with distinct canonical message ids", async () => {
    const { ctx } = fakeCtx({
      thread_history: {
        entries: [
          {
            messageId: "m_1",
            from: "integrator",
            when: 1,
            summary: "same",
            body: "Same body",
          },
          {
            messageId: "m_2",
            from: "integrator",
            when: 1,
            summary: "same",
            body: "Same body",
          },
        ],
      },
    });
    const ui = new NexusUi(ctx);

    const rows = await ui.conversationRows("thread", "core-leads");

    expect(rows.map((row) => row.key)).toEqual(["message:m_1", "message:m_2"]);
  });

  it("dedupes replay carrying the same canonical message id", async () => {
    const entry = {
      messageId: "m_replayed",
      from: "integrator",
      when: 1,
      summary: "same",
      body: "Same body",
    };
    const { ctx } = fakeCtx({
      thread_history: { entries: [entry, { ...entry }] },
    });
    const ui = new NexusUi(ctx);

    const rows = await ui.conversationRows("thread", "core-leads");

    expect(rows.map((row) => row.key)).toEqual(["message:m_replayed"]);
  });

  it("keys gateway history by stable content and dedupes replay across reordering", async () => {
    const responses: Record<string, unknown> = {
      thread_history: {
        entries: [
          { from: "integrator", when: 1, summary: "one", body: "First" },
          { from: "integrator", when: 1, summary: "one", body: "First" },
          { from: "integrator", when: 1, summary: "two", body: "Second" },
        ],
      },
    };
    const { ctx } = fakeCtx(responses);
    const ui = new NexusUi(ctx);

    const first = await ui.conversationRows("thread", "core-leads");
    responses.thread_history = {
      entries: [
        { from: "integrator", when: 1, summary: "two", body: "Second" },
        { from: "integrator", when: 1, summary: "one", body: "First" },
        { from: "integrator", when: 1, summary: "one", body: "First" },
      ],
    };
    const replay = await ui.conversationRows("thread", "core-leads");

    expect(first).toHaveLength(2);
    expect(replay).toHaveLength(2);
    expect(Object.fromEntries(first.map((row) => [row.body, row.key]))).toEqual(
      Object.fromEntries(replay.map((row) => [row.body, row.key])),
    );
    expect(new Set(first.map((row) => row.key)).size).toBe(2);
  });

  it("keys session observe rows by stable AG-UI stream ids", async () => {
    const { ctx } = fakeCtx({
      ...CONNECTED,
      observe_tail: {
        events: [
          {
            id: "m_aaaaaaaaaaaaaaaa",
            messageId: "m_aaaaaaaaaaaaaaaa",
            streamEventId: "cursor-1",
            role: "operator",
            from: null,
            when: 1,
            text: "status?",
          },
          {
            id: "m_bbbbbbbbbbbbbbbb",
            messageId: "m_bbbbbbbbbbbbbbbb",
            streamEventId: "cursor-2",
            role: "agent",
            from: null,
            when: 2,
            text: "deploying now",
          },
        ],
        live: true,
      },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();

    const rows = await ui.conversationRows("session", "integrator");

    expect(rows.map((row) => row.key)).toEqual([
      "cursor-1:m_aaaaaaaaaaaaaaaa",
      "cursor-2:m_bbbbbbbbbbbbbbbb",
    ]);
    expect(rows.map((row) => row.messageId)).toEqual([
      "m_aaaaaaaaaaaaaaaa",
      "m_bbbbbbbbbbbbbbbb",
    ]);
  });

  it("gives distinct observe rows unique keys even when a stream id is reused", async () => {
    const { ctx } = fakeCtx({
      ...CONNECTED,
      observe_tail: {
        events: [
          {
            id: "s_integrator:msg:1",
            messageId: "s_integrator:msg:1",
            streamEventId: "cursor-shared",
            role: "agent",
            from: null,
            when: 1,
            text: "First response.",
          },
          {
            id: "s_integrator:msg:2",
            messageId: "s_integrator:msg:2",
            streamEventId: "cursor-shared",
            role: "agent",
            from: null,
            when: 2,
            text: "Second response.",
          },
        ],
        live: true,
      },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();

    const rows = await ui.conversationRows("session", "integrator");

    expect(rows.map((row) => row.key)).toEqual([
      "cursor-shared:s_integrator:msg:1",
      "cursor-shared:s_integrator:msg:2",
    ]);
  });

  it("preserves distinct stable message ids even when stream id and text match", async () => {
    const { ctx } = fakeCtx({
      ...CONNECTED,
      observe_tail: {
        events: [
          {
            id: "s_integrator:user:1",
            messageId: "s_integrator:user:1",
            streamEventId: "cursor-input",
            role: "operator",
            from: null,
            when: 1,
            text: "tell me what was the hardest part and a postmortem",
          },
          {
            id: "s_integrator:user:3",
            messageId: "s_integrator:user:3",
            streamEventId: "cursor-input",
            role: "operator",
            from: null,
            when: 2,
            text: "tell me what was the hardest part and a postmortem",
          },
          {
            id: "s_integrator:msg:2",
            messageId: "s_integrator:msg:2",
            streamEventId: "cursor-answer",
            role: "agent",
            from: null,
            when: 3,
            text: "The hardest part was separating three layers.",
          },
        ],
        live: true,
      },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();

    const rows = await ui.conversationRows("session", "integrator");

    expect(rows.map((row) => row.key)).toEqual([
      "cursor-input:s_integrator:user:1",
      "cursor-input:s_integrator:user:3",
      "cursor-answer:s_integrator:msg:2",
    ]);
    expect(rows.filter((row) => row.mine)).toHaveLength(2);
  });

  it("hydrates settled PACT history and overlays the live WebStream tail by stable id", async () => {
    const { ctx } = fakeCtx({
      ...CONNECTED,
      session_transcript: {
        total: 2,
        events: [
          {
            id: "old",
            messageId: "old",
            role: "operator",
            when: 1,
            text: "durable history",
          },
          {
            id: "shared",
            messageId: "shared",
            role: "agent",
            when: 2,
            text: "partial durable",
            sourceSeq: "10",
          },
        ],
      },
      observe_tail: {
        events: [
          {
            id: "shared",
            messageId: "shared",
            role: "agent",
            when: 2,
            text: "complete live redraw",
            sourceSeq: "11",
          },
          {
            id: "new",
            messageId: "new",
            role: "agent",
            when: 3,
            text: "in flight",
          },
        ],
        live: true,
        activityLive: true,
        turnActive: true,
        queue: {
          target: "integrator",
          sessionId: "s_integrator",
          turnActive: false,
          steerCapability: "native_steer",
          seq: 1,
          revision: 1,
          commands: [],
        },
      },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();

    await ui.bootstrapSession("integrator");

    expect(ui.sessionConversationRows("integrator").map((row) => row.body)).toEqual([
      "durable history",
      "complete live redraw",
      "in flight",
    ]);
    expect(ui.sessionStream.getSnapshot("integrator").turnActive).toBe(true);
    expect(ui.sessionStream.getSnapshot("integrator").redirectMode).toBe(
      "native_steer",
    );
  });

  it.each(["different later text", "first text"])(
    "hydrates both occurrences sharing one native message id: %s",
    async (secondText) => {
      const first = {
        id: "occurrence:first",
        occurrenceId: "occurrence:first",
        messageId: "native-reused",
        streamEventId: "boot:10",
        sourceSeq: 12,
        role: "agent",
        when: 1,
        text: "first text",
      };
      const second = {
        ...first,
        id: "occurrence:second",
        occurrenceId: "occurrence:second",
        streamEventId: "boot:20",
        sourceSeq: 22,
        when: 2,
        text: secondText,
      };
      const { ctx } = fakeCtx({
        ...CONNECTED,
        session_transcript: { events: [first, second], total: 2 },
        observe_tail: {
          events: [second, { ...second, streamEventId: "boot:22" }],
          live: true,
          turnActive: false,
        },
      });
      const ui = new NexusUi(ctx);
      await ui.store.refresh();

      await ui.bootstrapSession("integrator", "s_integrator", false);
      await ui.bootstrapSession("integrator", "s_integrator", false);

      expect(ui.sessionConversationRows("integrator")).toEqual([
        expect.objectContaining({
          key: "occurrence:first",
          messageId: "native-reused",
          body: "first text",
        }),
        expect.objectContaining({
          key: "occurrence:second",
          messageId: "native-reused",
          body: secondText,
        }),
      ]);
      ui.dispose();
    },
  );

  it.each(["later result", "first result"])(
    "hydrates marked tool occurrences without collapsing native tool provenance: %s",
    async (laterResult) => {
      const first = {
        id: "occurrence:tool:first",
        occurrenceId: "occurrence:tool:first",
        messageId: null,
        streamEventId: "boot:10",
        sourceSeq: 12,
        role: "tool",
        when: 1,
        text: "",
        tool: {
          id: "native-tool-reused",
          name: "exec",
          status: "done",
          args: '{"command":"fixture"}',
          result: "first result",
        },
      };
      const second = {
        ...first,
        id: "occurrence:tool:second",
        occurrenceId: "occurrence:tool:second",
        streamEventId: "boot:20",
        sourceSeq: 22,
        when: 2,
        tool: { ...first.tool, result: laterResult },
      };
      const legacy = {
        ...first,
        id: "tool:native-tool-reused",
        occurrenceId: null,
        streamEventId: "boot:1",
        sourceSeq: 2,
        when: 0,
        tool: { ...first.tool, result: "legacy result" },
      };
      const { ctx } = fakeCtx({
        ...CONNECTED,
        session_transcript: { events: [legacy, first, second], total: 3 },
        observe_tail: {
          events: [
            {
              ...first,
              sourceSeq: 11,
              tool: { ...first.tool, status: "running", args: "{", result: "" },
            },
            second,
            { ...second, streamEventId: "boot:22" },
          ],
          live: true,
          turnActive: false,
        },
      });
      const ui = new NexusUi(ctx);
      await ui.store.refresh();

      try {
        for (let hydrate = 0; hydrate < 2; hydrate += 1) {
          await ui.bootstrapSession("integrator", "s_integrator", false);
          const rows = ui.sessionConversationRows("integrator");
          expect(rows).toHaveLength(3);
          expect(rows.slice(1).map((row) => row.key)).toEqual([
            "occurrence:tool:first", "occurrence:tool:second",
          ]);
          expect(rows.slice(1).map((row) => row.occurrenceId)).toEqual([
            "occurrence:tool:first", "occurrence:tool:second",
          ]);
          expect(new Set(rows.map((row) => row.key)).size).toBe(3);
          expect(rows.map((row) => row.tool)).toEqual([
            legacy.tool, first.tool, second.tool,
          ]);
        }
      } finally {
        ui.dispose();
      }
    },
  );

  it("keeps the occurrence presentation key across live-to-durable redraw", async () => {
    const partial = {
      id: "occurrence:first",
      occurrenceId: "occurrence:first",
      messageId: "native-reused",
      streamEventId: "boot:10",
      sourceSeq: 11,
      role: "agent",
      when: 1,
      text: "partial",
    };
    const { ctx } = fakeCtx({
      ...CONNECTED,
      session_transcript: {
        events: [
          {
            ...partial,
            streamEventId: "boot:12",
            sourceSeq: 12,
            text: "complete",
          },
        ],
        total: 1,
      },
      observe_tail: { events: [], live: true, turnActive: false },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    ui.sessionStream.bindRuntimeSession("integrator", "s_integrator");
    ui.sessionStream.apply({ session: "integrator", op: "upsert", row: partial });
    const liveKey = ui.sessionConversationRows("integrator")[0].key;

    await ui.bootstrapSession("integrator", "s_integrator", false);

    expect(ui.sessionConversationRows("integrator")).toEqual([
      expect.objectContaining({ key: liveKey, body: "complete" }),
    ]);
    expect(liveKey).toBe("occurrence:first");
    ui.dispose();
  });

  it("replaces only a matching stale occurrence overlay with canonical text", async () => {
    const settled = {
      id: "occurrence:first",
      occurrenceId: "occurrence:first",
      messageId: "native-reused",
      streamEventId: "boot:10",
      sourceSeq: 12,
      role: "agent",
      when: 1,
      text: "complete canonical text",
    };
    const newer = {
      ...settled,
      id: "occurrence:second",
      occurrenceId: "occurrence:second",
      streamEventId: "boot:20",
      sourceSeq: 20,
      when: 2,
      text: "earlier second text",
    };
    const { ctx } = fakeCtx({
      ...CONNECTED,
      session_transcript: { events: [settled, newer], total: 2 },
      observe_tail: {
        events: [
          { ...settled, sourceSeq: 11, text: "partial" },
          { ...newer, sourceSeq: 21, text: "newer live text" },
          {
            ...newer,
            id: "occurrence:third",
            occurrenceId: "occurrence:third",
            when: 3,
            sourceSeq: 30,
            text: "third text",
          },
        ],
        live: true,
        turnActive: true,
      },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();

    await ui.bootstrapSession("integrator", "s_integrator", false);

    expect(ui.sessionConversationRows("integrator").map((row) => row.body)).toEqual([
      "complete canonical text",
      "newer live text",
      "third text",
    ]);
    ui.dispose();
  });

  it("keeps the live WebStream usable when the temporary PACT limit rejects hydration", async () => {
    const { ctx } = fakeCtx({
      ...CONNECTED,
      session_transcript: new Error(
        "session.pact exceeds the temporary PACT safety limit",
      ),
      observe_tail: {
        events: [
          {
            id: "live",
            messageId: "live",
            role: "agent",
            when: 3,
            text: "current live answer",
          },
        ],
        live: true,
        activityLive: true,
        turnActive: true,
      },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();

    await expect(ui.bootstrapSession("integrator")).rejects.toThrow(
      "session.pact exceeds the temporary PACT safety limit",
    );

    expect(ui.sessionConversationRows("integrator").map((row) => row.body)).toEqual([
      "current live answer",
    ]);
    expect(ui.sessionStream.getSnapshot("integrator").turnActive).toBe(true);
  });

  it("retains the committed Gateway window and concurrent open rows across a latest page", async () => {
    let resolvePact!: (value: unknown) => void;
    const pact = new Promise((resolve) => {
      resolvePact = resolve;
    });
    const { ctx, invoke } = fakeCtx({
      ...CONNECTED,
      session_transcript: () => pact,
      observe_tail: { events: [], live: true, turnActive: false },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    ui.sessionStream.seed(
      "integrator",
      [
        {
          id: "stale-replay",
          messageId: "stale-replay",
          role: "operator",
          when: 1,
          text: "historical replay",
        },
      ],
      false,
      0,
      {
        hasBefore: false,
        beforeCursor: null,
        headRootId: "root-latest",
        headRevision: 1,
        canonicalRowIds: ["stale-replay"],
      },
    );

    const bootstrap = ui.bootstrapSession("integrator");
    await vi.waitFor(() =>
      expect(
        invoke.mock.calls.filter(([verb]) => verb === "session_transcript"),
      ).toHaveLength(1),
    );
    ui.sessionStream.apply({
      session: "integrator",
      op: "upsert",
      row: {
        id: "live-tool",
        messageId: "live-tool",
        role: "agent",
        when: 3,
        text: "",
        tool: {
          id: "live-tool",
          name: "shell",
          status: "running",
          args: "{}",
          result: "",
        },
      },
      sourceEventId: "live-event",
      sourceSeq: "3",
    });
    resolvePact({
      total: 1,
      events: [
        {
          id: "canonical",
          messageId: "canonical",
          role: "agent",
          when: 2,
          text: "canonical latest row",
        },
      ],
      has_before: false,
      has_after: false,
      cursors: {
        before: { row_id: "canonical", seq: 2 },
        after: { row_id: "canonical", seq: 2 },
      },
      head: { root_id: "root-latest", revision: 2 },
    });
    await bootstrap;

    expect(ui.sessionConversationRows("integrator").map((row) => row.body)).toEqual([
      "historical replay",
      "canonical latest row",
      "",
    ]);
    expect(ui.sessionStream.getSnapshot("integrator")).toMatchObject({
      pactRootId: "root-latest",
      hasBefore: false,
    });
    expect(ui.sessionStream.getSnapshot("integrator").rows.has("stale-replay")).toBe(
      true,
    );
    expect(
      ui.sessionStream.getSnapshot("integrator").openRowIds.has("live-tool"),
    ).toBe(true);
  });

  it.each([false, true])(
    "rejects failed durable history while retaining live rows (cached=%s)",
    async (cached) => {
      const responses: Record<string, unknown> = {
        ...CONNECTED,
        session_transcript: {
          events: [
            {
              id: "verified",
              role: "agent",
              when: 1,
              text: "verified history",
            },
          ],
        },
        observe_tail: { events: [], turnActive: false },
      };
      const { ctx } = fakeCtx(responses);
      const ui = new NexusUi(ctx);
      await ui.store.refresh();
      if (cached) await ui.bootstrapSession("integrator", null, false);
      responses.session_transcript = new Error("durable history unavailable");
      responses.observe_tail = {
        events: [{ id: "live", role: "agent", when: 2, text: "live reply" }],
        live: true,
        activityLive: true,
        turnActive: true,
      };

      await expect(ui.bootstrapSession("integrator", null, false)).rejects.toThrow(
        "durable history unavailable",
      );
      expect(ui.sessionConversationRows("integrator").map((row) => row.body)).toEqual(
        cached ? ["verified history", "live reply"] : ["live reply"],
      );
      expect(ui.sessionStream.getSnapshot("integrator").turnActive).toBe(true);

      responses.session_transcript = {
        events: [
          {
            id: "recovered",
            role: "agent",
            when: 3,
            text: "recovered history",
          },
        ],
      };
      responses.observe_tail = { events: [], turnActive: false };
      await expect(
        ui.bootstrapSession("integrator", null, false),
      ).resolves.toBeUndefined();
      // Absence from a recovered page is not commit or deletion evidence for
      // a visible live reply that has never appeared in canonical history.
      expect(ui.sessionConversationRows("integrator").map((row) => row.body)).toEqual(
        cached ? ["verified history", "recovered history", "live reply"] : ["recovered history", "live reply"],
      );
    },
  );

  it("keeps recording health separate from saved history and requires explicit healthy proof", async () => {
    const page = {
      events: [{ id: "saved", role: "agent", when: 1, text: "saved history" }],
    };
    const responses: Record<string, unknown> = {
      ...CONNECTED,
      session_transcript: { ...page, recording_warning: "retained predecessor" },
      observe_tail: { events: [], turnActive: false },
    };
    const { ctx } = fakeCtx(responses);
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    await expect(ui.bootstrapSession("integrator", null, false)).resolves.toBeUndefined();
    expect(ui.sessionConversationRows("integrator").map((row) => row.body)).toEqual(["saved history"]);
    expect(ui.sessionRecordingWarning("integrator")).toBe("retained predecessor");
    expect(ctx.fail).not.toHaveBeenCalled();
    responses.session_transcript = page;
    await ui.bootstrapSession("integrator", null, false);
    expect(ui.sessionRecordingWarning("integrator")).toBe("retained predecessor");
    responses.session_transcript = new Error("native read failed");
    await expect(ui.bootstrapSession("integrator", null, false)).rejects.toThrow("native read failed");
    expect(ui.sessionRecordingWarning("integrator")).toBe("retained predecessor");
    responses.session_transcript = { ...page, recording_warning: null };
    await ui.bootstrapSession("integrator", null, false);
    expect(ui.sessionRecordingWarning("integrator")).toBeNull();
    ui.dispose();
  });

  it.each(["before", "latest"] as const)("projects recording warnings without breaking %s pagination", async (direction) => {
    const responses: Record<string, unknown> = {
      ...CONNECTED,
      session_transcript: {
        events: [{ id: "m2", role: "agent", when: 2, text: "two" }],
        has_before: true,
        has_after: false,
        cursors: { before: { row_id: "m2", seq: 2 }, after: { row_id: "m2", seq: 2 } },
        head: { root_id: "root", revision: 1 },
        recording_warning: null,
      },
      observe_tail: { events: [], turnActive: false },
    };
    const { ctx, invoke } = fakeCtx(responses);
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    await ui.bootstrapSession("integrator", null, false);
    const seq = direction === "before" ? 1 : 3;
    responses.session_transcript = {
      events: [{ id: `m${seq}`, role: "agent", when: seq, text: String(seq) }],
      has_before: false,
      has_after: false,
      cursors: { before: { row_id: `m${seq}`, seq }, after: { row_id: `m${seq}`, seq } },
      head: { root_id: "root", revision: 1 },
      recording_warning: "recording stopped",
    };
    if (direction === "before") await ui.loadEarlierSessionPage("integrator");
    else await ui.refreshSessionDelta("integrator");
    expect(ui.sessionConversationRows("integrator").map((row) => row.body)).toEqual(direction === "before" ? ["1", "two"] : ["two", "3"]);
    expect(ui.sessionRecordingWarning("integrator")).toBe("recording stopped");
    expect(invoke.mock.calls.filter(([verb]) => verb === "session_transcript").at(-1)?.[1]).toEqual({
      name: "integrator", agentId: "a_integrator", sessionId: "s_integrator", expectedGatewayUrl: "http://g",
      direction: direction === "before" ? "before" : "after", limit: 80,
      anchorRowId: "m2", anchorSeq: direction === "before" ? 2 : 1,
      ...(direction === "latest" ? { syncLatest: true, anchorRootId: "root" } : {}),
    });
    expect(ctx.fail).not.toHaveBeenCalled();
    ui.dispose();
  });

  it("does not restore recording health after disposal during a saved-history read", async () => {
    const held = deferred<unknown>();
    const { ctx } = fakeCtx({ ...CONNECTED, session_transcript: () => held.promise, observe_tail: { events: [] } });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    const pending = ui.bootstrapSession("integrator", null, false);
    ui.dispose();
    held.resolve({ events: [], recording_warning: "late warning" });
    await pending;
    expect(ui.sessionRecordingWarning("integrator")).toBeNull();
  });

  it.each([null, "old warning"])("does not replace newer recording health with an older overlapping page (%s)", async (olderWarning) => {
    const page = (seq: number, warning: string | null) => ({
      events: [{ id: `m${seq}`, role: "agent", when: seq, text: String(seq) }],
      has_before: seq > 1,
      has_after: false,
      cursors: { before: { row_id: `m${seq}`, seq }, after: { row_id: `m${seq}`, seq } },
      head: { root_id: "root", revision: 1 },
      recording_warning: warning,
    });
    const responses: Record<string, unknown> = { ...CONNECTED, session_transcript: page(2, "initial"), observe_tail: { events: [] } };
    const { ctx } = fakeCtx(responses);
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    await ui.bootstrapSession("integrator", null, false);
    const older = deferred<unknown>();
    responses.session_transcript = () => older.promise;
    const pending = ui.loadEarlierSessionPage("integrator");
    const newerWarning = olderWarning === null ? "new warning" : null;
    responses.session_transcript = page(3, newerWarning);
    const latest = ui.refreshSessionDelta("integrator");
    older.resolve(page(1, olderWarning));
    await pending;
    await latest;
    expect(ui.sessionRecordingWarning("integrator")).toBe(newerWarning);
    expect(ui.sessionConversationRows("integrator").map((row) => row.body)).toEqual(["1", "2", "3"]);
    ui.dispose();
  });

  it.each(["before", "latest"] as const)("ignores stale %s recording health after exact Gateway replacement", async (direction) => {
    const page = {
      events: [{ id: "m2", role: "agent", when: 2, text: "two" }],
      has_before: true,
      cursors: { before: { row_id: "m2", seq: 2 }, after: { row_id: "m2", seq: 2 } },
      head: { root_id: "root", revision: 1 },
      recording_warning: "old warning",
    };
    const responses: Record<string, unknown> = { ...CONNECTED, session_transcript: page, observe_tail: { events: [] } };
    const { ctx } = fakeCtx(responses);
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    const authority = { agentId: "a_integrator", sessionId: "s_integrator" };
    const oldKey = ui.sessionLaneKey("integrator", authority);
    if (direction === "before") await ui.bootstrapSession("integrator", "s_integrator", false, authority);
    const held = deferred<unknown>();
    responses.session_transcript = () => held.promise;
    const pending = direction === "before"
      ? ui.loadEarlierSessionPage("integrator", authority)
      : ui.bootstrapSession("integrator", "s_integrator", false, authority);
    responses.status = { ...CONNECTED.status, gatewayUrl: "http://new-gateway" };
    await ui.store.refresh();
    const newKey = ui.sessionLaneKey("integrator", authority);
    responses.session_transcript = { ...page, recording_warning: "new warning" };
    await ui.bootstrapSession("integrator", "s_integrator", false, authority);
    held.resolve({ ...page, recording_warning: null, events: [{ id: "m1", role: "agent", when: 1, text: "old page" }], cursors: { before: { row_id: "m1", seq: 1 }, after: { row_id: "m1", seq: 1 } } });
    await pending;
    expect(ui.sessionRecordingWarning(newKey)).toBe("new warning");
    expect(ui.sessionRecordingWarning(oldKey)).toBe(direction === "before" ? "old warning" : null);
    ui.dispose();
  });

  it("surfaces a Gateway refresh failure without clearing verified history", async () => {
    const responses: Record<string, unknown> = {
      ...CONNECTED,
      session_transcript: {
        events: [
          { id: "verified", role: "agent", when: 1, text: "saved history" },
        ],
      },
      observe_tail: { events: [], turnActive: false },
    };
    const { ctx } = fakeCtx(responses);
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    await ui.bootstrapSession("integrator", null, false);
    const historyChanged = vi.fn();
    ui.subscribeSessionHistory("integrator", historyChanged);
    const failure = new Error("PACT recording stopped: uncertain seal");
    responses.session_transcript = failure;
    await expect(ui.refreshSessionDelta("integrator")).rejects.toBe(failure);
    expect(ui.sessionConversationRows("integrator").map((row) => row.body)).toEqual([
      "saved history",
    ]);
    expect(historyChanged).toHaveBeenCalledWith(failure.message);
    ui.dispose();
  });

  describe("settled live retention", () => {
    const saved: NexusStreamRow = {
      id: "retained:saved",
      role: "operator",
      when: 0,
      sourceSeq: 10,
      text: "Previously saved prompt",
    };
    const liveFinal: NexusStreamRow = {
      id: "retained:final",
      occurrenceId: "retained:final",
      messageId: "native:retained-final",
      role: "agent",
      when: 1750000000000,
      sourceSeq: 20,
      text: "This complete final was already visible before the history read.",
    };
    const page = (
      events: NexusStreamRow[],
      seq: number,
      root = "retention-root",
    ) => ({
      events,
      total: seq,
      has_before: seq > events.length,
      has_after: false,
      cursors: {
        before: { row_id: events[0].id, seq },
        after: { row_id: events.at(-1)!.id, seq },
      },
      head: { root_id: root, revision: seq },
      recording_warning: "paused",
    });
    const renderAndSettle = (ui: NexusUi) => {
      ui.sessionStream.apply({
        session: "integrator",
        op: "upsert",
        row: liveFinal,
        sourceEventId: "retention-boot:20",
        sourceSeq: 20,
      });
      ui.sessionStream.apply({
        session: "integrator",
        op: "settle",
        rowId: "retained:final",
        sourceEventId: "retention-boot:21",
        sourceSeq: 21,
      });
      expect(
        ui.sessionConversationRows("integrator").map((row) => row.body),
      ).toEqual([saved.text, liveFinal.text]);
      expect(ui.sessionStream.getSnapshot("integrator").openRowIds.size).toBe(0);
    };

    it.each(["empty", "rejected"] as const)(
      "retains an already-rendered settled final through cursorless latest refresh with %s live observation",
      async (observation) => {
        const responses: Record<string, unknown> = {
          ...CONNECTED,
          session_transcript: page([saved], 1),
          observe_tail: { events: [], turnActive: false },
        };
        const { ctx, invoke } = fakeCtx(responses);
        const ui = new NexusUi(ctx);
        await ui.store.refresh();
        try {
          await ui.bootstrapSession("integrator", "s_integrator", false);
          renderAndSettle(ui);
          responses.session_transcript = page([saved], 2);
          responses.observe_tail =
            observation === "rejected"
              ? new Error("live observation unavailable")
              : { events: [], turnActive: false };

          await ui.bootstrapSession("integrator", "s_integrator", false);

          expect(
            ui.sessionConversationRows("integrator").map((row) => row.body),
          ).toEqual([saved.text, liveFinal.text]);
          expect(ui.sessionRecordingWarning("integrator")).toBe("paused");
          expect(ui.sessionStream.getSnapshot("integrator").openRowIds.size).toBe(0);
          expect(
            invoke.mock.calls
              .filter(([verb]) => verb === "session_transcript")
              .map(([, args]) => (args as { direction: string }).direction),
          ).toEqual(["before", "after"]);

          responses.session_transcript = page([saved], 3);
          ui.sessionStream.invalidatePactCursors("integrator");
          await ui.bootstrapSession("integrator", "s_integrator", false);
          expect(
            ui.sessionConversationRows("integrator").map((row) => row.body),
          ).toEqual([saved.text, liveFinal.text]);

          responses.session_transcript = page(
            [{ ...liveFinal, when: 0, sourceSeq: 21 }],
            4,
          );
          await ui.bootstrapSession("integrator", "s_integrator", false);

          expect(
            ui.sessionConversationRows("integrator").map((row) => row.body),
          ).toEqual([saved.text, liveFinal.text]);
          expect(
            ui.sessionConversationRows("integrator").filter(
              (row) => row.key === liveFinal.id,
            ),
          ).toEqual([expect.objectContaining({ body: liveFinal.text, when: 0 })]);
          expect(ctx.fail).not.toHaveBeenCalled();
        } finally {
          ui.dispose();
        }
      },
    );

    it.each(["live mutation", "hydration tail"] as const)(
      "requires canonical version confirmation before evicting a final from %s",
      async (source) => {
        const partial = {
          ...liveFinal,
          when: 0,
          sourceSeq: 19,
          text: "This complete final was",
        };
        const responses: Record<string, unknown> = {
          ...CONNECTED,
          session_transcript: page([saved, partial], 2),
          observe_tail: {
            events: source === "hydration tail" ? [liveFinal] : [],
            turnActive: false,
          },
        };
        const { ctx, invoke } = fakeCtx(responses);
        const ui = new NexusUi(ctx);
        await ui.store.refresh();
        try {
          await ui.bootstrapSession("integrator", "s_integrator", false);
          if (source === "live mutation") renderAndSettle(ui);
          expect(
            ui.sessionConversationRows("integrator").map((row) => row.body),
          ).toEqual([saved.text, liveFinal.text]);
          expect(ui.sessionStream.getSnapshot("integrator").openRowIds.size).toBe(0);

          responses.observe_tail = { events: [], turnActive: false };
          responses.session_transcript = page([saved], 3);

          await ui.bootstrapSession("integrator", "s_integrator", false);

          // The saved partial proves this occurrence existed, not that the
          // newer final shown by either live path has been committed.
          expect(
            ui.sessionConversationRows("integrator").map((row) => row.body),
          ).toEqual([saved.text, liveFinal.text]);
          expect(
            ui.sessionConversationRows("integrator").filter(
              (row) => row.key === liveFinal.id,
            ),
          ).toEqual([expect.objectContaining({ body: liveFinal.text })]);
          expect(ui.sessionRecordingWarning("integrator")).toBe("paused");
          expect(
            invoke.mock.calls
              .filter(([verb]) => verb === "session_transcript")
              .map(([, args]) => (args as { direction: string }).direction),
          ).toEqual(["before", "after"]);
          expect(ctx.fail).not.toHaveBeenCalled();
        } finally {
          ui.dispose();
        }
      },
    );

    it("does not inherit a settled live final into an explicit replacement root", async () => {
      const responses: Record<string, unknown> = {
        ...CONNECTED,
        session_transcript: page([saved], 1),
        observe_tail: { events: [], turnActive: false },
      };
      const { ctx } = fakeCtx(responses);
      const ui = new NexusUi(ctx);
      await ui.store.refresh();
      try {
        await ui.bootstrapSession("integrator", "s_integrator", false);
        renderAndSettle(ui);
        const replacement = {
          id: "replacement:row",
          role: "operator",
          when: 0,
          text: "Other root",
        };
        responses.session_transcript = page(
          [replacement], 1, "replacement-root",
        );
        ui.sessionStream.invalidatePactCursors("integrator");

        await ui.bootstrapSession("integrator", "s_integrator", false);

        expect(
          ui.sessionConversationRows("integrator").map((row) => row.body),
        ).toEqual([replacement.text]);
        expect(ui.sessionStream.getSnapshot("integrator").pactRootId).toBe(
          "replacement-root",
        );
      } finally {
        ui.dispose();
      }
    });
  });

  describe("canonical row ordering", () => {
    it.each(["cold", "warm"] as const)(
      "keeps all 200 observed rows in order around an 80-row canonical window on %s hydration",
      async (phase) => {
        const all: NexusStreamRow[] = Array.from({ length: 200 }, (_, index) => ({
          id: `overlap:${index}`, occurrenceId: `overlap:${index}`,
          messageId: `native:${index}`, role: "agent", when: 0,
          sourceSeq: index + 1, text: `reply ${index}`,
        }));
        all[199].text = "Lens is open again. No Nexus restart or history reset.";
        const saved = all.slice(-80);
        const responses: Record<string, unknown> = {
          ...CONNECTED,
          session_transcript: page(saved, 121, 1),
          observe_tail: { events: phase === "cold" ? all : [], turnActive: false },
        };
        const { ctx, invoke } = fakeCtx(responses);
        const ui = new NexusUi(ctx);
        await ui.store.refresh();
        invoke.mockClear();
        try {
          await ui.bootstrapSession("integrator", "s_integrator", false);
          if (phase === "warm") {
            responses.session_transcript = page([], 201, 1);
            responses.observe_tail = { events: all, turnActive: false };
            await ui.refreshSessionDelta("integrator");
          }
          expect(ui.sessionConversationRows("integrator").map((r) => r.key))
            .toEqual(all.map((r) => r.id));
          expect(ui.sessionConversationRows("integrator").at(-1)?.body)
            .toBe(all[199].text);
          expect(invoke.mock.calls.every(([verb]) =>
            ["observe_tail", "session_transcript", "session_transcript_cached"].includes(verb))).toBe(true);
          responses.session_transcript = page([], 201, 1);
          await ui.refreshSessionDelta("integrator");
          expect(ui.sessionConversationRows("integrator").map((r) => r.key))
            .toEqual(all.map((r) => r.id));
        } finally { ui.dispose(); }
      },
    );

    const finalText =
      "Yes—that confirms it. Lens shows the final reply before the opening commentary and your prompt.\n\n" +
      "The content isn’t missing; it’s out of order. The fix is to preserve native message order when merging saved and live rows, rather than sorting by their inconsistent timestamps.";
    const initial: NexusStreamRow = {
      id: "order:initial",
      occurrenceId: "order:initial",
      messageId: "native:initial",
      role: "operator",
      when: 0,
      sourceSeq: 35001,
      text: "Check the row order.",
    };
    const commentary: NexusStreamRow = {
      id: "order:commentary",
      occurrenceId: "order:commentary",
      messageId: "native:commentary",
      role: "agent",
      when: 0,
      sourceSeq: 35004,
      text: "I am checking the saved and live rows.",
    };
    const final: NexusStreamRow = {
      id: "order:final",
      occurrenceId: "order:final",
      messageId: "native:final",
      role: "agent",
      when: 0,
      sourceSeq: 35005,
      text: finalText,
    };
    const nextUser: NexusStreamRow = {
      id: "order:next-user",
      occurrenceId: "order:next-user",
      messageId: "native:next-user",
      role: "operator",
      when: 0,
      sourceSeq: 35010,
      text: "What comes next?",
    };
    const canonicalRows = [initial, commentary, final, nextUser];
    const page = (
      events: NexusStreamRow[],
      firstSeq: number,
      revision: number,
    ) => ({
      events,
      total: firstSeq + events.length - 1,
      has_before: firstSeq > 1,
      has_after: false,
      cursors: events.length
        ? {
            before: { row_id: events[0].id, seq: firstSeq },
            after: {
              row_id: events.at(-1)!.id,
              seq: firstSeq + events.length - 1,
            },
          }
        : {},
      head: { root_id: "row-order-root", revision },
    });

    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-09-15T00:00:00Z"));
      vi.stubGlobal("window", {
        setTimeout: globalThis.setTimeout,
        clearTimeout: globalThis.clearTimeout,
      });
    });
    afterEach(() => {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    });

    it("keeps latest-page slots when matching live rows have positive receipt times", async () => {
      const { ctx } = fakeCtx({
        ...CONNECTED,
        session_transcript: page(canonicalRows, 1, 1),
        observe_tail: {
          events: [
            { ...commentary, when: Date.now(), sourceSeq: 35006 },
            { ...nextUser, when: Date.now() + 1, sourceSeq: 35011 },
          ],
          turnActive: false,
        },
      });
      const ui = new NexusUi(ctx);
      await ui.store.refresh();
      try {
        await ui.bootstrapSession("integrator", "s_integrator", false);

        expect(
          ui.sessionConversationRows("integrator").map((row) => row.key),
        ).toEqual(canonicalRows.map((row) => row.id));
        expect(ui.sessionConversationRows("integrator")[2].body).toBe(finalText);
        expect(ui.sessionConversationRows("integrator")[1].when).toBeGreaterThan(0);
      } finally {
        ui.dispose();
      }
    });

    it.each(["commentary", "final"] as const)(
      "places a Gateway latest page before the next user when only %s was already live",
      async (alreadyLive) => {
        const responses: Record<string, unknown> = {
          ...CONNECTED,
          session_transcript: page([initial], 1, 1),
          observe_tail: { events: [], turnActive: false },
        };
        const { ctx, invoke, emit } = fakeCtx(responses);
        const ui = new NexusUi(ctx);
        try {
          await ui.store.refresh();
          await ui.bootstrapSession("integrator", "s_integrator", false);
          const liveRow =
            alreadyLive === "commentary"
              ? { ...commentary, when: Date.now(), sourceSeq: 35006 }
              : { ...final, when: Date.now() };
          const liveNextUser = { ...nextUser, when: Date.now() + 1 };
          for (const row of [liveRow, liveNextUser]) {
            emit("session-stream", {
              session: "integrator",
              runtimeSessionId: "s_integrator",
              op: "upsert",
              row,
              sourceEventId: `order-boot:${row.sourceSeq}`,
              sourceSeq: row.sourceSeq,
            });
          }
          await vi.advanceTimersByTimeAsync(16);
          expect(
            ui.sessionConversationRows("integrator").map((row) => row.key),
          ).toEqual([initial.id, liveRow.id, nextUser.id]);

          responses.session_transcript = page([commentary, final], 2, 2);
          responses.observe_tail = {
            events: [liveRow, liveNextUser],
            turnActive: false,
          };
          const historyChanged = vi.fn();
          ui.subscribeSessionHistory(ui.sessionLaneKey("integrator"), historyChanged);
          await ui.refreshSessionDelta("integrator");
          expect(historyChanged).toHaveBeenCalledWith(null);

          expect(
            ui.sessionConversationRows("integrator").map((row) => row.key),
          ).toEqual(canonicalRows.map((row) => row.id));
          expect(ui.sessionConversationRows("integrator")[2].body).toBe(finalText);
          expect(invoke).toHaveBeenCalledWith("session_transcript", {
            name: "integrator",
            agentId: "a_integrator", sessionId: "s_integrator", expectedGatewayUrl: "http://g",
            direction: "before", syncLatest: true,
            limit: 40,
          }, { read: true });

          responses.session_transcript = page([], 4, 2);
          for (let refresh = 0; refresh < 2; refresh += 1) {
            historyChanged.mockClear();
            await ui.refreshSessionDelta("integrator");
            expect(historyChanged).toHaveBeenCalledWith(null);
            expect(
              ui.sessionConversationRows("integrator").map((row) => row.key),
            ).toEqual(canonicalRows.map((row) => row.id));
            expect(ui.sessionConversationRows("integrator")[2].body).toBe(finalText);
          }
          expect(
            ui.sessionStream.getSnapshot(ui.sessionLaneKey("integrator")).rows.size,
          ).toBe(4);
          expect(ctx.fail).not.toHaveBeenCalled();
        } finally {
          ui.dispose();
        }

        responses.session_transcript = page(canonicalRows, 1, 3);
        responses.observe_tail = { events: [], turnActive: false };
        const reopened = new NexusUi(ctx);
        try {
          await reopened.store.refresh();
          await reopened.bootstrapSession("integrator", "s_integrator", false);
          expect(
            reopened.sessionConversationRows("integrator").map((row) => row.key),
          ).toEqual(canonicalRows.map((row) => row.id));
          expect(reopened.sessionConversationRows("integrator")[2].body).toBe(finalText);
          expect(
            invoke.mock.calls
              .filter(([verb]) => verb === "session_transcript")
              .at(-1),
          ).toEqual([
            "session_transcript",
            { name: "integrator", agentId: "a_integrator", sessionId: "s_integrator", expectedGatewayUrl: "http://g", direction: "before", limit: 40, syncLatest: true },
            { read: true },
          ]);
        } finally {
          reopened.dispose();
        }
      },
    );
  });

  it("reuses cached Gateway rows and requests changes from the retained cursor", async () => {
    const responses: Record<string, unknown> = {
      ...CONNECTED,
      session_transcript: {
        total: 1,
        events: [
          { id: "m1", messageId: "m1", role: "agent", when: 1, text: "one" },
        ],
        has_before: false,
        has_after: false,
        cursors: {
          before: { row_id: "turn-1", seq: 1 },
          after: { row_id: "turn-1", seq: 1 },
        },
        head: { root_id: "root-1", revision: 1 },
      },
      observe_tail: { events: [], live: true },
    };
    const { ctx, invoke } = fakeCtx(responses);
    const ui = new NexusUi(ctx);
    await ui.store.refresh();

    await ui.bootstrapSession("integrator");
    responses.session_transcript = {
      mode: "append",
      total: 1,
      events: [],
      has_before: false,
      has_after: false,
      cursors: {},
      head: { root_id: "root-1", revision: 1 },
    };
    await ui.bootstrapSession("integrator");
    expect(
      invoke.mock.calls.filter(([verb]) => verb === "session_transcript"),
    ).toHaveLength(2);
    expect(
      invoke.mock.calls
        .filter(([verb]) => verb === "session_transcript")
        .at(-1),
    ).toEqual([
      "session_transcript",
      {
        name: "integrator",
        agentId: "a_integrator", sessionId: "s_integrator", expectedGatewayUrl: "http://g",
        direction: "after", syncLatest: true, anchorRowId: "turn-1", anchorSeq: 1,
        anchorRootId: "root-1",
        limit: 80,
      },
      { read: true },
    ]);

    responses.session_transcript = {
      total: 2,
      events: [
        { id: "m2", messageId: "m2", role: "agent", when: 2, text: "two" },
      ],
      has_before: true,
      has_after: false,
      cursors: {
        before: { row_id: "turn-2", seq: 2 },
        after: { row_id: "turn-2", seq: 2 },
      },
      head: { root_id: "root-1", revision: 2 },
    };
    await ui.refreshSessionDelta("integrator");
    expect(invoke.mock.calls.filter(([verb]) => verb === "session_transcript")).toHaveLength(3);
    responses.session_transcript = {
      total: 2,
      events: [],
      has_before: true,
      has_after: false,
      cursors: {},
      head: { root_id: "root-1", revision: 2 },
    };
    await ui.bootstrapSession("integrator");

    expect(
      invoke.mock.calls.filter(([verb]) => verb === "session_transcript"),
    ).toHaveLength(4);
    expect(
      invoke.mock.calls
        .filter(([verb]) => verb === "session_transcript")
        .map(([, args]) => (args as { direction?: string }).direction),
    ).toEqual(["before", "after", "after", "after"]);
    expect(ui.sessionConversationRows("integrator").map((row) => row.body)).toEqual([
      "one",
      "two",
    ]);
  });

  it("keeps cached rows and cursors on failure until an explicit latest retry succeeds", async () => {
    let resolveLatest!: (value: unknown) => void;
    const latest = new Promise((resolve) => {
      resolveLatest = resolve;
    });
    const transcriptResponses: unknown[] = [
      {
        total: 1,
        events: [
          { id: "m1", messageId: "m1", role: "agent", when: 1, text: "one" },
        ],
        has_before: false,
        has_after: false,
        cursors: {
          before: { row_id: "turn-1", seq: 1 },
          after: { row_id: "turn-1", seq: 1 },
        },
        head: { root_id: "root-1", revision: 1 },
      },
      new Error("Gateway request failed: HTTP 503"),
      latest,
    ];
    const { ctx, invoke } = fakeCtx({
      ...CONNECTED,
      session_transcript: () => {
        const next = transcriptResponses.shift();
        if (next instanceof Error) throw next;
        return next;
      },
      observe_tail: { events: [], live: true },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    await ui.bootstrapSession("integrator");

    await expect(ui.bootstrapSession("integrator")).rejects.toThrow("HTTP 503");
    expect(invoke.mock.calls.filter(([verb]) => verb === "session_transcript")).toHaveLength(2);

    expect(ui.sessionConversationRows("integrator").map((row) => row.body)).toEqual([
      "one",
    ]);
    expect(ui.sessionStream.getSnapshot("integrator")).toMatchObject({
      beforeCursor: { rowId: "turn-1", seq: 1 },
      afterCursor: { rowId: "turn-1", seq: 1 },
    });

    const refreshing = ui.bootstrapSession("integrator");
    await vi.waitFor(() => expect(invoke.mock.calls.filter(([verb]) => verb === "session_transcript")).toHaveLength(3));
    expect(ui.sessionConversationRows("integrator").map((row) => row.body)).toEqual(["one"]);
    resolveLatest({
      total: 2,
      events: [
        { id: "m2", messageId: "m2", role: "agent", when: 2, text: "two" },
      ],
      has_before: true,
      has_after: false,
      cursors: {
        before: { row_id: "turn-2", seq: 2 },
        after: { row_id: "turn-2", seq: 2 },
      },
      head: { root_id: "root-1", revision: 2 },
    });
    await refreshing;

    expect(
      invoke.mock.calls
        .filter(([verb]) => verb === "session_transcript")
        .map(([, args]) => [
          (args as { direction?: string }).direction,
          (args as { anchorRowId?: string }).anchorRowId ?? null,
        ]),
    ).toEqual([
      ["before", null],
      ["after", "turn-1"],
      ["after", "turn-1"],
    ]);
    expect(ui.sessionConversationRows("integrator").map((row) => row.body)).toEqual([
      "one",
      "two",
    ]);
    expect(ui.sessionStream.getSnapshot("integrator")).toMatchObject({
      afterCursor: { rowId: "turn-2", seq: 2 },
      pactRevision: 2,
    });
  });

  it("keeps an unavailable older cursor visible without auto-reset and clears loading", async () => {
    const transcriptResponses: unknown[] = [
      {
        total: 2,
        events: [
          { id: "m2", messageId: "m2", role: "agent", when: 2, text: "two" },
        ],
        has_before: true,
        has_after: false,
        cursors: {
          before: { row_id: "turn-2", seq: 2 },
          after: { row_id: "turn-2", seq: 2 },
        },
        head: { root_id: "root-1", revision: 2 },
      },
      new Error("Gateway request failed: HTTP 503"),
      {
        total: 1,
        events: [
          { id: "m3", messageId: "m3", role: "agent", when: 3, text: "three" },
        ],
        has_before: false,
        has_after: false,
        cursors: {
          before: { row_id: "turn-3", seq: 3 },
          after: { row_id: "turn-3", seq: 3 },
        },
        head: { root_id: "root-2", revision: 1 },
      },
    ];
    const { ctx, invoke } = fakeCtx({
      ...CONNECTED,
      session_transcript: () => {
        const next = transcriptResponses.shift();
        if (next instanceof Error) throw next;
        return next;
      },
      observe_tail: { events: [], live: true },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    await ui.bootstrapSession("integrator");

    await expect(ui.loadEarlierSessionPage("integrator")).rejects.toThrow("HTTP 503");
    expect(invoke.mock.calls.filter(([verb]) => verb === "session_transcript")).toHaveLength(2);
    expect(ui.sessionConversationRows("integrator").map((row) => row.body)).toEqual(["two"]);
    expect(ui.sessionStream.getSnapshot("integrator")).toMatchObject({
      loadingBefore: false,
      pactRootId: "root-1",
      beforeCursor: { rowId: "turn-2", seq: 2 },
      afterCursor: { rowId: "turn-2", seq: 2 },
    });
    await ui.refreshSessionDelta("integrator");

    expect(
      invoke.mock.calls
        .filter(([verb]) => verb === "session_transcript")
        .map(([, args]) => (args as { direction?: string }).direction),
    ).toEqual(["before", "before", "after"]);
    expect(ui.sessionConversationRows("integrator").map((row) => row.body)).toEqual([
      "three",
    ]);
    expect(ui.sessionStream.getSnapshot("integrator")).toMatchObject({
      loadingBefore: false,
      pactRootId: "root-2",
      afterCursor: { rowId: "turn-3", seq: 3 },
    });
  });

  it("serializes latest behind an older page and does not inherit rows into a replacement root", async () => {
    let resolveOlder!: (value: unknown) => void;
    const older = new Promise((resolve) => {
      resolveOlder = resolve;
    });
    const transcriptResponses: unknown[] = [
      {
        events: [
          { id: "m2", messageId: "m2", role: "agent", when: 2, text: "two" },
        ],
        has_before: true,
        has_after: false,
        cursors: {
          before: { row_id: "turn-2", seq: 2 },
          after: { row_id: "turn-2", seq: 2 },
        },
        head: { root_id: "root-1", revision: 2 },
      },
      older,
      {
        events: [
          { id: "new", messageId: "new", role: "agent", when: 3, text: "new" },
        ],
        has_before: false,
        has_after: false,
        cursors: {
          before: { row_id: "turn-3", seq: 3 },
          after: { row_id: "turn-3", seq: 3 },
        },
        head: { root_id: "root-2", revision: 1 },
      },
    ];
    const { ctx, invoke } = fakeCtx({
      ...CONNECTED,
      session_transcript: () => {
        const next = transcriptResponses.shift();
        if (next instanceof Error) throw next;
        return next;
      },
      observe_tail: { events: [], live: true },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    await ui.bootstrapSession("integrator");

    const oldHistory = ui.loadEarlierSessionPage("integrator");
    const latest = ui.bootstrapSession("integrator");
    expect(invoke.mock.calls.filter(([verb]) => verb === "session_transcript")).toHaveLength(2);
    resolveOlder({
      events: [
        { id: "old", messageId: "old", role: "agent", when: 1, text: "old" },
      ],
      has_before: false,
      has_after: true,
      cursors: {
        before: { row_id: "turn-1", seq: 1 },
        after: { row_id: "turn-1", seq: 1 },
      },
      head: { root_id: "root-1", revision: 2 },
    });
    await oldHistory;
    expect(ui.sessionConversationRows("integrator").map((row) => row.body)).toEqual(["old", "two"]);
    await latest;

    expect(
      invoke.mock.calls.filter(([verb]) => verb === "session_transcript"),
    ).toHaveLength(3);
    expect(ui.sessionConversationRows("integrator").map((row) => row.body)).toEqual([
      "new",
    ]);
    expect(ui.sessionStream.getSnapshot("integrator")).toMatchObject({
      pactRootId: "root-2",
      afterCursor: { rowId: "turn-3", seq: 3 },
    });
  });

  it("keeps verified Nexus rows and cursors across a failed explicit latest retry", async () => {
    const transcriptResponses: unknown[] = [
      {
        events: [
          { id: "m1", messageId: "m1", role: "agent", when: 1, text: "one" },
        ],
        has_before: false,
        has_after: false,
        cursors: {
          before: { row_id: "turn-1", seq: 1 },
          after: { row_id: "turn-1", seq: 1 },
        },
        head: { root_id: "root-1", revision: 1 },
      },
      new Error("Gateway request failed: HTTP 503"),
      new Error("latest Gateway page unavailable"),
    ];
    const { ctx, invoke } = fakeCtx({
      ...CONNECTED,
      session_transcript: () => {
        const next = transcriptResponses.shift();
        if (next instanceof Error) throw next;
        return next;
      },
      observe_tail: { events: [], live: true },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    await ui.bootstrapSession("integrator");

    await expect(ui.bootstrapSession("integrator")).rejects.toThrow("HTTP 503");
    expect(invoke.mock.calls.filter(([verb]) => verb === "session_transcript")).toHaveLength(2);
    expect(ui.sessionConversationRows("integrator").map((row) => row.body)).toEqual(["one"]);
    await expect(ui.bootstrapSession("integrator")).rejects.toThrow(
      "latest Gateway page unavailable",
    );

    expect(
      invoke.mock.calls.filter(([verb]) => verb === "session_transcript"),
    ).toHaveLength(3);
    expect(ui.sessionConversationRows("integrator").map((row) => row.body)).toEqual([
      "one",
    ]);
    expect(ui.sessionStream.getSnapshot("integrator")).toMatchObject({
      beforeCursor: { rowId: "turn-1", seq: 1 },
      afterCursor: { rowId: "turn-1", seq: 1 },
    });
  });

  it("pages older PACT history once per cursor and prepends it", async () => {
    let resolveOlder!: (value: unknown) => void;
    const older = new Promise((resolve) => {
      resolveOlder = resolve;
    });
    const responses: Record<string, unknown> = {
      ...CONNECTED,
      session_transcript: {
        total: 3,
        events: [
          { id: "m2", messageId: "m2", role: "agent", when: 2, text: "two" },
          { id: "m3", messageId: "m3", role: "agent", when: 3, text: "three" },
        ],
        has_before: true,
        has_after: false,
        cursors: {
          before: { row_id: "turn-2", seq: 2 },
          after: { row_id: "turn-3", seq: 3 },
        },
        head: { root_id: "root-1", revision: 4 },
      },
      observe_tail: { events: [], live: true },
    };
    const { ctx, invoke } = fakeCtx(responses);
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    await ui.bootstrapSession("integrator");
    responses.session_transcript = older;

    const first = ui.loadEarlierSessionPage("integrator");
    const second = ui.loadEarlierSessionPage("integrator");
    expect(first).toBe(second);
    expect(
      invoke.mock.calls.filter(([verb]) => verb === "session_transcript"),
    ).toHaveLength(2);
    expect(invoke).toHaveBeenLastCalledWith("session_transcript", {
      name: "integrator",
      agentId: "a_integrator", sessionId: "s_integrator", expectedGatewayUrl: "http://g",
      anchorRowId: "turn-2",
      anchorSeq: 2,
      direction: "before",
      limit: 80,
    }, { read: true });

    resolveOlder({
      total: 3,
      events: [
        { id: "m1", messageId: "m1", role: "agent", when: 1, text: "one" },
      ],
      has_before: false,
      has_after: true,
      cursors: {
        before: { row_id: "turn-1", seq: 1 },
        after: { row_id: "turn-1", seq: 1 },
      },
      head: { root_id: "root-1", revision: 4 },
    });
    await first;

    expect(ui.sessionConversationRows("integrator").map((row) => row.body)).toEqual([
      "one",
      "two",
      "three",
    ]);
    expect(ui.sessionStream.getSnapshot("integrator").hasBefore).toBe(false);
  });

  it("blocks a legacy before page whose cursor does not advance", async () => {
    const responses: Record<string, unknown> = {
      ...CONNECTED,
      session_transcript: {
        total: 2,
        events: [
          { id: "m2", messageId: "m2", role: "agent", when: 2, text: "two" },
        ],
        has_before: true,
        has_after: false,
        cursors: {
          before: { row_id: "turn-2", seq: 2 },
          after: { row_id: "turn-2", seq: 2 },
        },
        head: { root_id: "root-1", revision: 2 },
      },
      observe_tail: { events: [], live: true },
    };
    const { ctx, invoke } = fakeCtx(responses);
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    await ui.bootstrapSession("integrator");
    responses.session_transcript = {
      total: 2,
      events: [
        { id: "m2", messageId: "m2", role: "agent", when: 2, text: "two" },
      ],
      has_before: true,
      has_after: true,
      cursors: {
        before: { row_id: "turn-2", seq: 2 },
        after: { row_id: "turn-2", seq: 2 },
      },
      head: { root_id: "root-1", revision: 2 },
    };

    await expect(ui.loadEarlierSessionPage("integrator")).rejects.toThrow(
      /before cursor did not advance/,
    );
    await ui.loadEarlierSessionPage("integrator");

    expect(
      invoke.mock.calls.filter(([verb]) => verb === "session_transcript"),
    ).toHaveLength(2);
  });

  it("sends session prompts with stable agent identity and client message id", async () => {
    const { ctx, invoke } = fakeCtx({
      ...CONNECTED,
      prompt: (args: Record<string, unknown>) => ({
        commandId: "cmd",
        clientMessageId: args.clientMessageId,
        sessionId: "s_integrator",
        state: "queued",
        revision: 1,
        seq: 1,
      }),
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();

    await ui.send("session", "integrator", "carry on");

    expect(invoke).toHaveBeenCalledWith("prompt", {
      name: "integrator",
      agentId: "a_integrator",
      sessionId: "s_integrator",
      expectedGatewayUrl: "http://g",
      message: "carry on",
      clientMessageId: expect.stringMatching(/^lens:nexus:integrator:/),
    });
  });

  it("preserves a caller-provided optimistic message id on the prompt envelope", async () => {
    const { ctx, invoke } = fakeCtx({
      ...CONNECTED,
      prompt: {
        disposition: "acknowledged",
        sessionId: "s_integrator",
        clientMessageId: "lens:nexus:integrator:pending-1",
        receipt: {
          commandId: "cmd-1",
          clientMessageId: "lens:nexus:integrator:pending-1",
          sessionId: "s_integrator",
          state: "queued",
          revision: 1,
          seq: 7,
        },
      },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();

    await ui.send("session", "integrator", "carry on", {
      clientMessageId: "lens:nexus:integrator:pending-1",
    });

    expect(invoke).toHaveBeenCalledWith("prompt", {
      name: "integrator",
      agentId: "a_integrator",
      sessionId: "s_integrator",
      expectedGatewayUrl: "http://g",
      message: "carry on",
      clientMessageId: "lens:nexus:integrator:pending-1",
    });
    expect(ui.queueProjection("integrator").messages).toEqual([
      expect.objectContaining({
        commandId: "cmd-1",
        clientMessageId: "lens:nexus:integrator:pending-1",
        state: "queued",
        content: "carry on",
      }),
    ]);
  });

  it("sends one configured prompt with the exact frozen selection and leaves active unproven", async () => {
    const { ctx, invoke } = fakeCtx({
      ...CONNECTED,
      models: {
        agentId: "a_integrator",
        sessionId: "s_integrator",
        runtimeId: "runtime-integrator",
        adapterGeneration: "adapter-1",
        catalogRevision: "catalog-1",
        availability: "selectable",
        models: [{ id: "model-1", displayName: "Model 1" }],
      },
      prompt: {
        commandId: "cmd-configured-1",
        clientMessageId: "client-configured-1",
        sessionId: "s_integrator",
        state: "queued",
        revision: 1,
        seq: 1,
      },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    await ui.refreshSessionModelCatalog("integrator");
    ui.setDesiredSessionModel("integrator", {
      catalogRevision: "catalog-1",
      modelId: "model-1",
    });
    const frozen = ui.freezeSessionModelPrompt("integrator", {
      clientMessageId: "client-configured-1",
      text: "configured once",
    });
    expect(frozen).not.toBeNull();

    await ui.send("session", "integrator", "configured once", {
      clientMessageId: "client-configured-1",
      modelPrompt: frozen!,
    });

    expect(invoke).toHaveBeenCalledWith("prompt", {
      name: "integrator",
      agentId: "a_integrator",
      sessionId: "s_integrator",
      expectedGatewayUrl: "http://g",
      message: "configured once",
      clientMessageId: "client-configured-1",
      modelSelection: {
        catalogRevision: "catalog-1",
        modelId: "model-1",
        expectedSessionId: "s_integrator",
        expectedRuntimeId: "runtime-integrator",
        expectedAdapterGeneration: "adapter-1",
      },
    });
    expect(ui.sessionModelSnapshot("integrator").reportedActive).toBeNull();
  });

  it("correlates same-text configured prompts to the selection frozen for each client id", async () => {
    const promptCalls: Array<Record<string, unknown>> = [];
    const { ctx } = fakeCtx({
      ...CONNECTED,
      models: {
        agentId: "a_integrator",
        sessionId: "s_integrator",
        runtimeId: "runtime-integrator",
        adapterGeneration: "adapter-1",
        catalogRevision: "catalog-1",
        availability: "selectable",
        models: [
          { id: "model-one", displayName: "Model One" },
          { id: "model-two", displayName: "Model Two" },
        ],
      },
      prompt: (args: unknown) => {
        const prompt = args as Record<string, unknown>;
        promptCalls.push(prompt);
        return {
          commandId: `cmd-${promptCalls.length}`,
          clientMessageId: prompt.clientMessageId,
          sessionId: "s_integrator",
          state: "queued",
          revision: promptCalls.length,
          seq: promptCalls.length,
        };
      },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    await ui.refreshSessionModelCatalog("integrator");

    ui.setDesiredSessionModel("integrator", {
      catalogRevision: "catalog-1",
      modelId: "model-one",
    });
    const first = ui.freezeSessionModelPrompt("integrator", {
      clientMessageId: "client-one",
      text: "same text",
    });
    await ui.send("session", "integrator", "same text", {
      clientMessageId: "client-one",
      modelPrompt: first!,
    });

    ui.setDesiredSessionModel("integrator", {
      catalogRevision: "catalog-1",
      modelId: "model-two",
    });
    const second = ui.freezeSessionModelPrompt("integrator", {
      clientMessageId: "client-two",
      text: "same text",
    });
    await ui.send("session", "integrator", "same text", {
      clientMessageId: "client-two",
      modelPrompt: second!,
    });

    expect(
      promptCalls.map((call) => ({
        clientMessageId: call.clientMessageId,
        modelSelection: call.modelSelection,
      })),
    ).toEqual([
      {
        clientMessageId: "client-one",
        modelSelection: expect.objectContaining({ modelId: "model-one" }),
      },
      {
        clientMessageId: "client-two",
        modelSelection: expect.objectContaining({ modelId: "model-two" }),
      },
    ]);
    expect(ui.sessionModelSnapshot("integrator").reportedActive).toBeNull();
  });

  it("rejects a configured prompt after catalog drift without invoking prompt", async () => {
    const { ctx, invoke } = fakeCtx({
      ...CONNECTED,
      models: {
        agentId: "a_integrator",
        sessionId: "s_integrator",
        runtimeId: "runtime-integrator",
        adapterGeneration: "adapter-1",
        catalogRevision: "catalog-1",
        availability: "selectable",
        models: [{ id: "model-1", displayName: "Model 1" }],
      },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    await ui.refreshSessionModelCatalog("integrator");
    ui.setDesiredSessionModel("integrator", {
      catalogRevision: "catalog-1",
      modelId: "model-1",
    });
    const frozen = ui.freezeSessionModelPrompt("integrator", {
      clientMessageId: "client-stale",
      text: "stale configured",
    });
    ui.sessionModels.replaceCatalog(
      { gateway: "http://g", agentId: "a_integrator", sessionId: "s_integrator" },
      {
        agentId: "a_integrator",
        sessionId: "s_integrator",
        runtimeId: "runtime-integrator",
        adapterGeneration: "adapter-2",
        catalogRevision: "catalog-2",
        availability: "selectable",
        models: [{ id: "model-1", displayName: "Model 1" }],
      },
    );

    await expect(
      ui.send("session", "integrator", "stale configured", {
        clientMessageId: "client-stale",
        modelPrompt: frozen!,
      }),
    ).rejects.toThrow(/no longer matches the exact bound session catalog/);
    expect(invoke.mock.calls.filter(([verb]) => verb === "prompt")).toEqual([]);
  });

  it("does not create a fresh-ID model retry from an ordinary durable failure", async () => {
    const { ctx } = fakeCtx({
      ...CONNECTED,
      models: {
        agentId: "a_integrator",
        sessionId: "s_integrator",
        runtimeId: "runtime-integrator",
        adapterGeneration: "adapter-1",
        catalogRevision: "catalog-1",
        availability: "selectable",
        models: [{ id: "model-1", displayName: "Model 1" }],
      },
      prompt: new Error("queue rejected"),
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    await ui.refreshSessionModelCatalog("integrator");
    ui.setDesiredSessionModel("integrator", {
      catalogRevision: "catalog-1",
      modelId: "model-1",
    });
    ui.freezeSessionModelPrompt("integrator", {
      clientMessageId: "client-failed",
      text: "retry exactly",
    });
    ui.sessionModels.acceptReceipt(
      { gateway: "http://g", agentId: "a_integrator", sessionId: "s_integrator" },
      {
        commandKind: "harness.prompt",
        commandId: "cmd-failed",
        clientId: "client-failed",
        sessionId: "s_integrator",
        state: "failed",
        revision: 2,
        seq: 2,
        callerId: "s_operator",
        callerKind: "human",
        callerName: "Operator",
        callerSessionId: "s_operator",
        error: { code: -32001, message: "apply failed" },
      },
    );
    const retryDraft = ui.sessionModelSnapshot("integrator").retryDraft;
    const frozen = ui.freezeSessionModelRetry("integrator", "client-rejected");

    expect(retryDraft).toBeNull();
    expect(frozen).toBeNull();
    expect(ui.sessionModelSnapshot("integrator").desired?.modelId).toBe("model-1");
  });

  it.each([
    {
      label: "missing session and client ids",
      receipt: {
        commandId: "cmd-missing-binding",
        state: "queued",
        revision: 1,
        seq: 1,
      },
    },
    {
      label: "foreign session id",
      receipt: {
        commandId: "cmd-foreign-session",
        clientMessageId: "client-bound",
        sessionId: "s_foreign",
        state: "queued",
        revision: 1,
        seq: 1,
      },
    },
    {
      label: "foreign client id",
      receipt: {
        commandId: "cmd-foreign-client",
        clientMessageId: "client-foreign",
        sessionId: "s_integrator",
        state: "queued",
        revision: 1,
        seq: 1,
      },
    },
  ])(
    "retains configured input uncertainty for a queue receipt with $label",
    async ({ receipt }) => {
      const { ctx } = fakeCtx({
        ...CONNECTED,
        models: {
          agentId: "a_integrator",
          sessionId: "s_integrator",
          runtimeId: "runtime-integrator",
          adapterGeneration: "adapter-1",
          catalogRevision: "catalog-1",
          availability: "selectable",
          models: [{ id: "model-1", displayName: "Model 1" }],
        },
        prompt: {
          disposition: "acknowledged",
          sessionId: "s_integrator",
          clientMessageId: "client-bound",
          receipt,
        },
      });
      const ui = new NexusUi(ctx);
      await ui.store.refresh();
      await ui.refreshSessionModelCatalog("integrator");
      ui.setDesiredSessionModel("integrator", {
        catalogRevision: "catalog-1",
        modelId: "model-1",
      });
      const frozen = ui.freezeSessionModelPrompt("integrator", {
        clientMessageId: "client-bound",
        text: "bound configured",
      });

      await expect(
        ui.send("session", "integrator", "bound configured", {
          clientMessageId: "client-bound",
          modelPrompt: frozen!,
        }),
      ).resolves.toBeUndefined();
      expect(ui.queueProjection("integrator").messages).toEqual([
        expect.objectContaining({
          clientMessageId: "client-bound",
          deliveryEvidence: "ack_pending_uncertain",
        }),
      ]);
      expect(ui.sessionModelSnapshot("integrator").retryDraft).toBeNull();
    },
  );

  it("stores only an exact target-returned model catalog under the gateway binding", async () => {
    const { ctx, invoke } = fakeCtx({
      ...CONNECTED,
      models: {
        agentId: "a_integrator",
        sessionId: "s_integrator",
        runtimeId: "runtime-integrator",
        adapterGeneration: "adapter-1",
        catalogRevision: "catalog-1",
        availability: "selectable",
        models: [{ id: "model-1", displayName: "Model 1" }],
      },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();

    await ui.refreshSessionModelCatalog("integrator");

    expect(invoke).toHaveBeenCalledWith("models", {
      name: "integrator",
      agentId: "a_integrator",
      sessionId: "s_integrator",
    }, { read: true });
    expect(ui.sessionModelSnapshot("integrator").catalog).toEqual(
      expect.objectContaining({
        agentId: "a_integrator",
        sessionId: "s_integrator",
        catalogRevision: "catalog-1",
      }),
    );
  });

  it("fails closed on duplicate display names and binds only an explicitly selected member row", async () => {
    const lanes = [
      {
        agentId: "a_one",
        name: "duplicate",
        sessionId: "s_one",
        agent: "codex",
        presence: "online",
      },
      {
        agentId: "a_two",
        name: "duplicate",
        sessionId: "s_two",
        agent: "claude",
        presence: "online",
      },
    ];
    const { ctx, invoke } = fakeCtx({
      ...CONNECTED,
      members: { members: lanes },
      models: (args: unknown) => {
        const request = args as { agentId: string; sessionId: string };
        return {
          agentId: request.agentId,
          sessionId: request.sessionId,
          runtimeId: `runtime:${request.sessionId}`,
          adapterGeneration: `adapter:${request.sessionId}`,
          catalogRevision: `catalog:${request.sessionId}`,
          availability: "selectable",
          models: [{ id: `model:${request.sessionId}`, displayName: "Model" }],
        };
      },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();

    await expect(ui.refreshSessionModelCatalog("duplicate")).rejects.toThrow(
      /stable agent id.*runtime session id/i,
    );
    expect(invoke.mock.calls.filter(([verb]) => verb === "models")).toEqual([]);

    const selected = { agentId: "a_two", sessionId: "s_two" };
    await ui.refreshSessionModelCatalog("duplicate", selected);
    expect(
      ui.sessionModelSnapshot("duplicate", selected).catalog,
    ).toMatchObject({
      agentId: "a_two",
      sessionId: "s_two",
      catalogRevision: "catalog:s_two",
    });
    expect(invoke).toHaveBeenCalledWith("models", {
      name: "duplicate",
      agentId: "a_two",
      sessionId: "s_two",
    }, { read: true });
  });

  it("keeps one stable agent's two runtime-session model lanes distinct", async () => {
    const lanes = [
      {
        agentId: "a_shared",
        name: "worker",
        sessionId: "s_old",
        agent: "codex",
        presence: "online",
      },
      {
        agentId: "a_shared",
        name: "worker",
        sessionId: "s_new",
        agent: "codex",
        presence: "online",
      },
    ];
    const { ctx } = fakeCtx({
      ...CONNECTED,
      members: { members: lanes },
      models: (args: unknown) => {
        const request = args as { agentId: string; sessionId: string };
        return {
          agentId: request.agentId,
          sessionId: request.sessionId,
          runtimeId: `runtime:${request.sessionId}`,
          adapterGeneration: `adapter:${request.sessionId}`,
          catalogRevision: `catalog:${request.sessionId}`,
          availability: "selectable",
          models: [
            {
              id: `model:${request.sessionId}`,
              displayName: `Model ${request.sessionId}`,
            },
          ],
        };
      },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    const oldLane = { agentId: "a_shared", sessionId: "s_old" };
    const newLane = { agentId: "a_shared", sessionId: "s_new" };

    await ui.refreshSessionModelCatalog("worker", oldLane);
    await ui.refreshSessionModelCatalog("worker", newLane);

    expect(
      ui.sessionModelSnapshot("worker", oldLane).catalog?.catalogRevision,
    ).toBe("catalog:s_old");
    expect(
      ui.sessionModelSnapshot("worker", newLane).catalog?.catalogRevision,
    ).toBe("catalog:s_new");
    expect(
      ui.setDesiredSessionModel(
        "worker",
        {
          catalogRevision: "catalog:s_old",
          modelId: "model:s_old",
        },
        oldLane,
      ),
    ).toBe(true);
    expect(
      ui.setDesiredSessionModel(
        "worker",
        {
          catalogRevision: "catalog:s_new",
          modelId: "model:s_new",
        },
        newLane,
      ),
    ).toBe(true);
    expect(ui.sessionModelSnapshot("worker", oldLane).desired?.modelId).toBe(
      "model:s_old",
    );
    expect(ui.sessionModelSnapshot("worker", newLane).desired?.modelId).toBe(
      "model:s_new",
    );
  });

  it("settles a terminal receipt only into its exact runtime-session lane", async () => {
    const lanes = [
      {
        agentId: "a_shared",
        name: "worker",
        sessionId: "s_old",
        agent: "codex",
        presence: "online",
      },
      {
        agentId: "a_shared",
        name: "worker",
        sessionId: "s_new",
        agent: "codex",
        presence: "online",
      },
    ];
    const { ctx } = fakeCtx({
      ...CONNECTED,
      members: { members: lanes },
      models: (args: unknown) => {
        const request = args as { agentId: string; sessionId: string };
        return {
          agentId: request.agentId,
          sessionId: request.sessionId,
          runtimeId: `runtime:${request.sessionId}`,
          adapterGeneration: `adapter:${request.sessionId}`,
          catalogRevision: `catalog:${request.sessionId}`,
          availability: "selectable",
          models: [
            {
              id: `model:${request.sessionId}`,
              displayName: `Model ${request.sessionId}`,
            },
          ],
        };
      },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    const oldLane = { agentId: "a_shared", sessionId: "s_old" };
    const newLane = { agentId: "a_shared", sessionId: "s_new" };
    await ui.refreshSessionModelCatalog("worker", oldLane);
    await ui.refreshSessionModelCatalog("worker", newLane);
    ui.setDesiredSessionModel(
      "worker",
      {
        catalogRevision: "catalog:s_old",
        modelId: "model:s_old",
      },
      oldLane,
    );
    ui.setDesiredSessionModel(
      "worker",
      {
        catalogRevision: "catalog:s_new",
        modelId: "model:s_new",
      },
      newLane,
    );
    ui.freezeSessionModelPrompt(
      "worker",
      { clientMessageId: "client-old", text: "same text" },
      oldLane,
    );
    ui.freezeSessionModelPrompt(
      "worker",
      { clientMessageId: "client-new", text: "same text" },
      newLane,
    );
    const oldLaneKey = ui.sessionLaneKey("worker", oldLane);
    ui.sessionStream.bindRuntimeSession(oldLaneKey, "s_old");
    ui.sessionStream.apply({
      session: "worker",
      laneKey: oldLaneKey,
      runtimeSessionId: "s_old",
      op: "queue_transition",
      correlationCurrent: true,
      command: {
        commandId: "cmd-old",
        clientMessageId: "client-old",
        sessionId: "s_old",
        text: "same text",
        state: "queued",
        createdAt: 1,
        revision: 1,
        sequence: 1,
        correlationOwned: true,
      },
    });

    ui.sessionStream.apply({
      session: "worker",
      laneKey: oldLaneKey,
      runtimeSessionId: "s_old",
      op: "command_receipt",
      commandKind: "harness.prompt",
      commandId: "cmd-old",
      clientId: "client-old",
      sessionId: "s_old",
      state: "completed",
      revision: 2,
      seq: 2,
      callerId: "s_operator",
      callerKind: "local.human",
      callerName: "Operator",
      callerSessionId: "s_operator",
      result: {
        delivered: true,
        appliedModel: {
          catalogRevision: "catalog:s_old",
          modelId: "model:s_old",
          runtimeId: "runtime:s_old",
          adapterGeneration: "adapter:s_old",
          nativeAckId: "native-old",
        },
      },
    });

    expect(
      ui.sessionModelSnapshot("worker", oldLane).reportedActive?.nativeAckId,
    ).toBe("native-old");
    expect(
      ui.sessionModelSnapshot("worker", newLane).reportedActive,
    ).toBeNull();
  });

  it("keeps two mounted exact-session panes live and settles out-of-order receipts independently", async () => {
    const lanes = [
      {
        agentId: "a_shared",
        name: "worker",
        sessionId: "s_old",
        agent: "codex",
        presence: "online",
      },
      {
        agentId: "a_shared",
        name: "worker",
        sessionId: "s_new",
        agent: "codex",
        presence: "online",
      },
    ];
    const { ctx, emit } = fakeCtx({
      ...CONNECTED,
      members: { members: lanes },
      models: (args: unknown) => {
        const request = args as { agentId: string; sessionId: string };
        return {
          agentId: request.agentId,
          sessionId: request.sessionId,
          runtimeId: `runtime:${request.sessionId}`,
          adapterGeneration: `adapter:${request.sessionId}`,
          catalogRevision: `catalog:${request.sessionId}`,
          availability: "selectable",
          models: [
            {
              id: `model:${request.sessionId}`,
              displayName: `Model ${request.sessionId}`,
            },
          ],
        };
      },
      queue_snapshot: (args: unknown) => {
        const sessionId = (args as { sessionId?: string }).sessionId;
        return {
          sourceGeneration: "fixture-source",
          target: "worker",
          sessionId,
          turnActive: false,
          steerCapability: "native_steer",
          seq: 1,
          revision: 1,
          commands: [
            {
              commandId: `queued:${sessionId}`,
              clientMessageId: `queued:${sessionId}`,
              sessionId,
              text: `queued for ${sessionId}`,
              state: "queued",
              createdAt: 1,
              revision: 1,
              seq: 1,
            },
          ],
        };
      },
      observe_tail: (args: unknown) => {
        const sessionId = (args as { sessionId?: string }).sessionId;
        return {
          sourceGeneration: "fixture-source",
          events: [
            {
              id: `live:${sessionId}`,
              messageId: `live:${sessionId}`,
              role: "agent",
              when: sessionId === "s_old" ? 1 : 2,
              text: `live:${sessionId}`,
            },
          ],
          live: true,
          queue: {
            target: "worker",
            sessionId,
            turnActive: false,
            steerCapability: "native_steer",
            seq: 1,
            revision: 1,
            commands: [
              {
                commandId: `queued:${sessionId}`,
                clientMessageId: `queued:${sessionId}`,
                sessionId,
                text: `queued for ${sessionId}`,
                state: "queued",
                createdAt: 1,
                revision: 1,
                seq: 1,
              },
            ],
          },
        };
      },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    const oldLane = { agentId: "a_shared", sessionId: "s_old" };
    const newLane = { agentId: "a_shared", sessionId: "s_new" };
    await ui.refreshSessionModelCatalog("worker", oldLane);
    await ui.refreshSessionModelCatalog("worker", newLane);
    ui.setDesiredSessionModel(
      "worker",
      { catalogRevision: "catalog:s_old", modelId: "model:s_old" },
      oldLane,
    );
    ui.setDesiredSessionModel(
      "worker",
      { catalogRevision: "catalog:s_new", modelId: "model:s_new" },
      newLane,
    );
    ui.freezeSessionModelPrompt(
      "worker",
      { clientMessageId: "client-old-mounted", text: "same text" },
      oldLane,
    );
    ui.freezeSessionModelPrompt(
      "worker",
      { clientMessageId: "client-new-mounted", text: "same text" },
      newLane,
    );

    const exactUi = ui as NexusUi & {
      retainSessionObserver(
        target: string,
        sessionId: string,
        authority: { agentId: string; sessionId: string },
      ): () => void;
      bootstrapSession(
        target: string,
        sessionId: string,
        verifyRuntime: boolean,
        authority: { agentId: string; sessionId: string },
      ): Promise<void>;
    };
    const releaseOld = exactUi.retainSessionObserver(
      "worker",
      "s_old",
      oldLane,
    );
    const releaseNew = exactUi.retainSessionObserver(
      "worker",
      "s_new",
      newLane,
    );
    await exactUi.bootstrapSession("worker", "s_old", true, oldLane);
    await exactUi.bootstrapSession("worker", "s_new", true, newLane);

    expect(
      ui.sessionModelSnapshot("worker", oldLane).catalog?.catalogRevision,
    ).toBe("catalog:s_old");
    expect(
      ui.sessionModelSnapshot("worker", newLane).catalog?.catalogRevision,
    ).toBe("catalog:s_new");
    expect(ui.sessionModelSnapshot("worker", oldLane).desired?.modelId).toBe(
      "model:s_old",
    );
    expect(ui.sessionModelSnapshot("worker", newLane).desired?.modelId).toBe(
      "model:s_new",
    );
    expect(
      ui
        .sessionConversationRows("worker", "Operator", oldLane)
        .map((row) => row.body),
    ).toEqual(["live:s_old"]);
    expect(
      ui
        .sessionConversationRows("worker", "Operator", newLane)
        .map((row) => row.body),
    ).toEqual(["live:s_new"]);
    expect(
      ui
        .queueProjection("worker", oldLane)
        .messages.map((message) => message.commandId),
    ).toEqual(["queued:s_old"]);
    expect(
      ui
        .queueProjection("worker", newLane)
        .messages.map((message) => message.commandId),
    ).toEqual(["queued:s_new"]);

    vi.stubGlobal("window", {
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
    });
    for (const [sessionId, clientMessageId] of [
      ["s_new", "client-new-mounted"],
      ["s_old", "client-old-mounted"],
    ]) {
      emit("session-stream", {
        session: "worker",
        gateway: "http://g",
        agentId: "a_shared",
        runtimeSessionId: sessionId,
        sourceGeneration: "fixture-source",
        op: "queue_transition",
        command: {
          commandId: `cmd:${clientMessageId}`,
          clientMessageId,
          sessionId,
          text: "same text",
          state: "queued",
          createdAt: 1,
          revision: 1,
          sequence: 2,
          correlationOwned: true,
        },
      });
    }
    emit("session-stream", {
      ...completedModelReceiptMutation(
        "worker",
        "s_new",
        "client-new-mounted",
        "catalog:s_new",
        "model:s_new",
        "native-new-mounted",
      ),
      sourceGeneration: "fixture-source",
    });
    emit("session-stream", {
      ...completedModelReceiptMutation(
        "worker",
        "s_old",
        "client-old-mounted",
        "catalog:s_old",
        "model:s_old",
        "native-old-mounted",
      ),
      sourceGeneration: "fixture-source",
    });

    await vi.waitFor(() => {
      expect(
        ui.sessionModelSnapshot("worker", newLane).reportedActive?.nativeAckId,
      ).toBe("native-new-mounted");
      expect(
        ui.sessionModelSnapshot("worker", oldLane).reportedActive?.nativeAckId,
      ).toBe("native-old-mounted");
    });
    vi.unstubAllGlobals();
    releaseOld();
    releaseNew();
  });

  it("invalidates exact-lane model authority across a connected Gateway switch", async () => {
    let gatewayUrl = "http://gateway-a";
    const lane = { agentId: "a_integrator", sessionId: "s_integrator" };
    const { ctx, invoke } = fakeCtx({
      ...CONNECTED,
      status: () => ({
        ...CONNECTED.status,
        gatewayUrl,
      }),
      models: {
        agentId: "a_integrator",
        sessionId: "s_integrator",
        runtimeId: "runtime-integrator",
        adapterGeneration: "adapter-1",
        catalogRevision: "catalog-1",
        availability: "selectable",
        models: [{ id: "model-1", displayName: "Model 1" }],
      },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    await ui.refreshSessionModelCatalog("integrator", lane);
    ui.setDesiredSessionModel(
      "integrator",
      { catalogRevision: "catalog-1", modelId: "model-1" },
      lane,
    );
    const frozen = ui.freezeSessionModelPrompt(
      "integrator",
      { clientMessageId: "client-old-gateway", text: "must not cross" },
      lane,
    );

    gatewayUrl = "http://gateway-b";
    await ui.store.refresh();

    expect(ui.sessionModelSnapshot("integrator", lane)).toMatchObject({
      catalog: null,
      desired: null,
      reportedActive: null,
      retryDraft: null,
    });
    await expect(
      ui.send("session", "integrator", "must not cross", {
        clientMessageId: "client-old-gateway",
        modelPrompt: frozen!,
        sessionAuthority: lane,
      }),
    ).rejects.toThrow(/exact bound session catalog/);
    expect(invoke.mock.calls.filter(([verb]) => verb === "prompt")).toEqual([]);
  });

  it("does not let delayed old-Gateway cleanup discard the new exact model binding", async () => {
    let gatewayUrl = "http://gateway-a";
    const lane = { agentId: "a_integrator", sessionId: "s_integrator" };
    const { ctx, invoke } = fakeCtx({
      ...CONNECTED,
      status: () => ({
        ...CONNECTED.status,
        gatewayUrl,
      }),
      observe_stop: { ok: true },
      models: () => ({
        agentId: "a_integrator",
        sessionId: "s_integrator",
        runtimeId: gatewayUrl.endsWith("-a") ? "runtime-a" : "runtime-b",
        adapterGeneration: gatewayUrl.endsWith("-a")
          ? "adapter-a"
          : "adapter-b",
        catalogRevision: gatewayUrl.endsWith("-a") ? "catalog-a" : "catalog-b",
        availability: "selectable",
        models: [
          {
            id: gatewayUrl.endsWith("-a") ? "model-a" : "model-b",
            displayName: gatewayUrl.endsWith("-a") ? "Model A" : "Model B",
          },
        ],
      }),
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    const releaseOld = ui.retainSessionObserver("integrator", "s_integrator", lane);
    await ui.refreshSessionModelCatalog("integrator", lane);

    gatewayUrl = "http://gateway-b";
    await ui.store.refresh();
    const releaseNew = ui.retainSessionObserver("integrator", "s_integrator", lane);
    await ui.refreshSessionModelCatalog("integrator", lane);
    ui.setDesiredSessionModel(
      "integrator",
      { catalogRevision: "catalog-b", modelId: "model-b" },
      lane,
    );
    const frozen = ui.freezeSessionModelPrompt(
      "integrator",
      { clientMessageId: "client-b", text: "stay on gateway b" },
      lane,
    );
    expect(frozen).not.toBeNull();

    releaseOld();
    await Promise.resolve();
    await Promise.resolve();

    expect(ui.sessionModelSnapshot("integrator", lane)).toMatchObject({
      catalog: { catalogRevision: "catalog-b" },
      desired: { catalogRevision: "catalog-b", modelId: "model-b" },
    });
    expect(
      ui.sessionModels.isFrozenPromptPending(
        {
          gateway: "http://gateway-b",
          agentId: "a_integrator",
          sessionId: "s_integrator",
        },
        frozen!,
      ),
    ).toBe(true);
    expect(invoke).toHaveBeenCalledWith("observe_stop", {
      name: "integrator",
      agentId: "a_integrator",
      sessionId: "s_integrator",
      gateway: "http://gateway-a",
      observerEpoch: 1,
    }, { cleanup: expect.anything() });
    expect(
      invoke.mock.calls.filter(([verb]) => verb === "observe_stop"),
    ).toHaveLength(1);

    releaseNew();
    await Promise.resolve();
  });

  it("shares one in-flight catalog read so an older response cannot overwrite a newer one", async () => {
    const resolvers: Array<(value: unknown) => void> = [];
    const { ctx } = fakeCtx({
      ...CONNECTED,
      models: () =>
        new Promise((resolve) => {
          resolvers.push(resolve);
        }),
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();

    // Concurrent reads for one session share one request, so an older
    // response can never land after a newer one for the same binding.
    const first = ui.refreshSessionModelCatalog("integrator");
    const second = ui.refreshSessionModelCatalog("integrator");
    expect(resolvers).toHaveLength(1);
    resolvers[0]({
      agentId: "a_integrator",
      sessionId: "s_integrator",
      runtimeId: "runtime-integrator",
      adapterGeneration: "adapter-1",
      catalogRevision: "catalog-newer",
      availability: "selectable",
      models: [{ id: "model-1", displayName: "Model 1" }],
    });
    await Promise.all([first, second]);

    expect(ui.sessionModelSnapshot("integrator").catalog?.catalogRevision).toBe(
      "catalog-newer",
    );
  });

  it("shares one in-flight catalog read by canonical binding across display aliases", async () => {
    const resolvers: Array<(value: unknown) => void> = [];
    const { ctx } = fakeCtx({
      ...CONNECTED,
      models: () =>
        new Promise((resolve) => {
          resolvers.push(resolve);
        }),
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    vi.spyOn(ui, "memberForAgent").mockImplementation((name) => ({
      ...CONNECTED.members.members[0],
      name,
    }));

    // Concurrent reads for one session share one request, so an older
    // response can never land after a newer one for the same binding.
    const first = ui.refreshSessionModelCatalog("integrator");
    const second = ui.refreshSessionModelCatalog("apollo");
    expect(resolvers).toHaveLength(1);
    resolvers[0]({
      agentId: "a_integrator",
      sessionId: "s_integrator",
      runtimeId: "runtime-integrator",
      adapterGeneration: "adapter-1",
      catalogRevision: "catalog-newer",
      availability: "selectable",
      models: [{ id: "model-1", displayName: "Model 1" }],
    });
    await Promise.all([first, second]);

    expect(ui.sessionModelSnapshot("apollo").catalog?.catalogRevision).toBe(
      "catalog-newer",
    );
  });

  it("preserves canonical model state across a display-name rename", async () => {
    let renamed = false;
    const { ctx } = fakeCtx({
      ...CONNECTED,
      members: () => ({
        members: [
          {
            ...CONNECTED.members.members[0],
            name: renamed ? "apollo" : "integrator",
          },
        ],
      }),
      models: {
        agentId: "a_integrator",
        sessionId: "s_integrator",
        runtimeId: "runtime-integrator",
        adapterGeneration: "adapter-1",
        catalogRevision: "catalog-1",
        availability: "selectable",
        models: [{ id: "model-1", displayName: "Model 1" }],
      },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    await ui.refreshSessionModelCatalog("integrator");

    renamed = true;
    await ui.store.refresh();

    expect(ui.sessionModelSnapshot("apollo").catalog?.catalogRevision).toBe(
      "catalog-1",
    );
  });

  it("invalidates and does not resurrect model state after disconnect", async () => {
    let connected = true;
    let resolveCatalog: ((value: unknown) => void) | null = null;
    const { ctx } = fakeCtx({
      ...CONNECTED,
      status: () =>
        connected
          ? CONNECTED.status
          : {
              configured: true,
              connected: false,
              gatewayUrl: "http://g",
              error: "unreachable",
            },
      models: () =>
        new Promise((resolve) => {
          resolveCatalog = resolve;
        }),
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    const pending = ui.refreshSessionModelCatalog("integrator");

    connected = false;
    await ui.store.refresh();
    resolveCatalog!({
      agentId: "a_integrator",
      sessionId: "s_integrator",
      runtimeId: "runtime-integrator",
      adapterGeneration: "adapter-1",
      catalogRevision: "catalog-stale",
      availability: "selectable",
      models: [{ id: "model-1", displayName: "Model 1" }],
    });
    await pending;

    expect(ui.sessionModelSnapshot("integrator")).toMatchObject({
      catalog: null,
      desired: null,
      reportedActive: null,
      retryDraft: null,
    });
  });

  it("captures the explicit queue refresh gateway and passes strict evidence fields", async () => {
    const { ctx, invoke } = fakeCtx({
      ...CONNECTED,
      queue_snapshot: {
        sourceGeneration: "fixture-source",
        target: "integrator",
        sessionId: "s_integrator",
        turnActive: false,
        steerCapability: "none",
        seq: 1,
        revision: 1,
        commands: [
          {
            commandId: "cmd_old",
            clientMessageId: "client-old",
            seq: 1,
            revision: 1,
            sessionId: "s_integrator",
            text: "old",
            state: "failed",
            createdAt: 1,
            errorCode: -32602,
            correlationOwned: true,
          },
        ],
      },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    ui.sessionStream.bindRuntimeSession("integrator", "s_integrator");
    await ui.refreshQueueProjection("integrator");
    expect(invoke).toHaveBeenCalledWith("queue_snapshot", {
      name: "integrator",
      agentId: "a_integrator",
      sessionId: "s_integrator",
      gateway: "http://g",
    }, { read: true });
    expect([
      ...ui.sessionStream.getSnapshot("integrator").queueCommands.values(),
    ]).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          commandId: "cmd_old",
          errorCode: -32602,
          correlationOwned: true,
        }),
      ]),
    );
  });

  it("invalidates model state when the same stable agent rebinds sessions", async () => {
    let queueSessionId = "s_integrator";
    const responses = {
      ...CONNECTED,
      models: {
        agentId: "a_integrator",
        sessionId: "s_integrator",
        runtimeId: "runtime-integrator",
        adapterGeneration: "adapter-1",
        catalogRevision: "catalog-1",
        availability: "selectable",
        models: [{ id: "model-1", displayName: "Model 1" }],
      },
      queue_snapshot: () => ({
        target: "integrator",
        sessionId: queueSessionId,
        turnActive: false,
        steerCapability: "none",
        seq: 0,
        revision: 0,
        commands: [],
      }),
    };
    const { ctx } = fakeCtx(responses);
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    ui.sessionStream.bindRuntimeSession("integrator", "s_integrator");
    await ui.refreshSessionModelCatalog("integrator");
    expect(ui.sessionModelSnapshot("integrator").catalog).not.toBeNull();

    queueSessionId = "s_rebound";
    await expect(ui.refreshQueueProjection("integrator")).rejects.toThrow(
      /captured session/,
    );
    expect(ui.sessionModelSnapshot("integrator").catalog).not.toBeNull();
    responses.members = {
      members: CONNECTED.members.members.map((member) => ({
        ...member,
        sessionId: "s_rebound",
      })),
    };
    await ui.store.refresh();
    await ui.refreshQueueProjection("integrator");

    expect(ui.sessionModelSnapshot("integrator")).toMatchObject({
      catalog: null,
      desired: null,
      reportedActive: null,
      retryDraft: null,
    });
  });

  it("feeds only a completed exact-session prompt receipt into reported active", async () => {
    const { ctx } = fakeCtx({
      ...CONNECTED,
      models: {
        agentId: "a_integrator",
        sessionId: "s_integrator",
        runtimeId: "runtime-integrator",
        adapterGeneration: "adapter-1",
        catalogRevision: "catalog-1",
        availability: "selectable",
        models: [{ id: "model-1", displayName: "Model 1" }],
      },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    ui.sessionStream.bindRuntimeSession("integrator", "s_integrator");
    await ui.refreshSessionModelCatalog("integrator");
    ui.setDesiredSessionModel("integrator", {
      catalogRevision: "catalog-1",
      modelId: "model-1",
    });
    ui.freezeSessionModelPrompt("integrator", {
      clientMessageId: "client-1",
      text: "configured",
    });
    ui.sessionStream.apply({
      session: "integrator",
      runtimeSessionId: "s_integrator",
      op: "queue_transition",
      correlationCurrent: true,
      command: {
        commandId: "cmd-1",
        clientMessageId: "client-1",
        sessionId: "s_integrator",
        text: "configured",
        state: "queued",
        createdAt: 1,
        revision: 1,
        sequence: 1,
        correlationOwned: true,
      },
    });

    ui.sessionStream.apply({
      session: "integrator",
      runtimeSessionId: "s_integrator",
      op: "command_receipt",
      commandKind: "harness.prompt",
      commandId: "cmd-1",
      clientId: "client-1",
      sessionId: "s_integrator",
      state: "completed",
      revision: 2,
      seq: 3,
      callerId: "s_human",
      callerKind: "local.human",
      callerName: "Operator",
      callerSessionId: "s_human",
      result: {
        delivered: true,
        appliedModel: {
          catalogRevision: "catalog-1",
          modelId: "model-1",
          runtimeId: "runtime-integrator",
          adapterGeneration: "adapter-1",
          nativeAckId: "native-1",
        },
      },
    });

    expect(ui.sessionModelSnapshot("integrator").reportedActive).toEqual({
      catalogRevision: "catalog-1",
      modelId: "model-1",
      runtimeId: "runtime-integrator",
      adapterGeneration: "adapter-1",
      nativeAckId: "native-1",
    });
  });

  it("does not recreate a released binding from a late terminal receipt", async () => {
    let members: unknown[] = CONNECTED.members.members;
    const { ctx } = fakeCtx({
      ...CONNECTED,
      members: () => ({ members }),
      observe_stop: { ok: true },
      models: {
        agentId: "a_integrator",
        sessionId: "s_integrator",
        runtimeId: "runtime-integrator",
        adapterGeneration: "adapter-1",
        catalogRevision: "catalog-1",
        availability: "selectable",
        models: [{ id: "model-1", displayName: "Model 1" }],
      },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    ui.sessionStream.bindRuntimeSession("integrator", "s_integrator");
    await ui.refreshSessionModelCatalog("integrator");
    const release = ui.retainSessionObserver("integrator", "s_integrator");
    release();
    // Warm model catalogs intentionally stay cached while the session remains live on the roster;
    // retire the member from the roster so the binding is truly released.
    members = [];
    await ui.store.refresh();
    await Promise.resolve();
    const replaceBinding = vi.spyOn(ui.sessionModels, "replaceBinding");

    ui.sessionStream.apply({
      session: "integrator",
      runtimeSessionId: "s_integrator",
      op: "command_receipt",
      commandKind: "harness.prompt",
      commandId: "cmd-late",
      clientId: "client-late",
      sessionId: "s_integrator",
      state: "completed",
      revision: 2,
      seq: 3,
      callerId: "s_human",
      callerKind: "local.human",
      callerName: "Operator",
      callerSessionId: "s_human",
      result: { delivered: true },
    });

    expect(replaceBinding).not.toHaveBeenCalled();
    expect(
      ui.sessionModels.getSnapshot({
        gateway: "http://g",
        agentId: "a_integrator",
        sessionId: "s_integrator",
      }).catalog,
    ).toBeNull();
    expect(
      (
        ui as unknown as {
          sessionModelCatalogRequests: Map<string, number>;
        }
      ).sessionModelCatalogRequests.size,
    ).toBe(0);
  });

  it("does not let a stale stream receipt replace the current model binding", async () => {
    const { ctx } = fakeCtx({
      ...CONNECTED,
      models: {
        agentId: "a_integrator",
        sessionId: "s_integrator",
        runtimeId: "runtime-integrator",
        adapterGeneration: "adapter-1",
        catalogRevision: "catalog-1",
        availability: "selectable",
        models: [{ id: "model-1", displayName: "Model 1" }],
      },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    await ui.refreshSessionModelCatalog("integrator");
    ui.sessionStream.bindRuntimeSession("integrator", "s_stale");

    ui.sessionStream.apply({
      session: "integrator",
      runtimeSessionId: "s_stale",
      op: "command_receipt",
      commandKind: "harness.prompt",
      commandId: "cmd-stale",
      clientId: "client-stale",
      sessionId: "s_stale",
      state: "completed",
      revision: 2,
      seq: 3,
      callerId: "s_human",
      callerKind: "local.human",
      callerName: "Operator",
      callerSessionId: "s_human",
      result: {
        delivered: true,
        appliedModel: {
          catalogRevision: "catalog-1",
          modelId: "model-1",
          runtimeId: "runtime-integrator",
          adapterGeneration: "adapter-1",
          nativeAckId: "native-stale",
        },
      },
    });

    expect(ui.sessionModelSnapshot("integrator").catalog).toEqual(
      expect.objectContaining({
        sessionId: "s_integrator",
        catalogRevision: "catalog-1",
      }),
    );
    expect(ui.sessionModelSnapshot("integrator").reportedActive).toBeNull();
  });

  it("rebinds observation by runtime session and clears the previous queue projection", async () => {
    const { ctx, invoke } = fakeCtx({
      ...CONNECTED,
      session_transcript: {
        events: [],
        total: 0,
        has_before: false,
        has_after: false,
        head: { root_id: "root-current", revision: 1 },
      },
      observe_tail: (args: unknown) => ({
        events: [],
        live: true,
        activityLive: true,
        queue: {
          target: "integrator",
          sessionId: (args as { sessionId?: string }).sessionId,
          turnActive: false,
          steerCapability: "native_steer",
          seq: 0,
          revision: 0,
          commands: [],
        },
      }),
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    ui.sessionStream.bindRuntimeSession("integrator", "s_previous");
    ui.sessionStream.apply({
      session: "integrator",
      runtimeSessionId: "s_previous",
      op: "queue_snapshot",
      commands: [
        {
          commandId: "stale-command",
          sessionId: "s_previous",
          text: "stale",
          state: "queued",
          createdAt: 1,
          revision: 8,
          sequence: 8,
        },
      ],
      queueRevision: 8,
      queueSequence: 8,
    });

    await ui.bootstrapSession("integrator", "s_current");

    expect(invoke).toHaveBeenCalledWith("observe_tail", {
      name: "integrator",
      agentId: "a_integrator",
      sessionId: "s_current",
    }, { read: true });
    expect(ui.sessionStream.getSnapshot("integrator").runtimeSessionId).toBe(
      "s_current",
    );
    expect(ui.queueProjection("integrator").messages).toEqual([]);
  });

  it("does not rebind an exact mounted session from a foreign snapshot header", async () => {
    const { ctx, invoke } = fakeCtx({
      ...CONNECTED,
      session_transcript: { events: [], total: 0 },
      observe_tail: { events: [], live: true },
      queue_snapshot: {
        target: "integrator",
        sessionId: "s_current",
        turnActive: false,
        steerCapability: "native_steer",
        seq: 4,
        revision: 4,
        commands: [],
      },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();

    await ui.bootstrapSession("integrator", "s_stale_roster");

    expect(ui.sessionStream.getSnapshot("integrator").runtimeSessionId).toBe(
      "s_stale_roster",
    );
    expect(invoke).not.toHaveBeenCalledWith(
      "observe_tail",
      expect.objectContaining({ sessionId: "s_current" }), { read: true },
    );
  });

  it("clears stale active-turn state (even with observation owner) and sends as a normal new prompt when steer is refused with no active turn", async () => {
    const { ctx, invoke } = fakeCtx({
      ...CONNECTED,
      steer: {
        disposition: "refused_no_turn",
        clientMessageId: "client-1",
        sessionId: "s_integrator",
      },
      queue_snapshot: {
        target: "integrator",
        sessionId: "s_integrator",
        turnActive: true,
        steerCapability: "native_steer",
        seq: 9,
        revision: 9,
        commands: [],
      },
      prompt: (args: unknown) => {
        const prompt = args as Record<string, unknown>;
        return {
          commandId: "cmd-fallback-1",
          clientMessageId: prompt.clientMessageId,
          sessionId: "s_integrator",
          state: "queued",
          revision: 10,
          seq: 10,
        };
      },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    ui.sessionStream.bindRuntimeSession("integrator", "s_integrator");
    ui.sessionStream.apply({
      session: "integrator",
      runtimeSessionId: "s_integrator",
      op: "queue_snapshot",
      turnActive: true,
      redirectMode: "native_steer",
      queueRevision: 8,
      queueSequence: 8,
      observation: {
        sessionId: "s_integrator",
        state: "nativeOpen",
        owner: "acp-owner-1",
        revision: 2,
        steerCapability: "native_steer",
      },
    });
    expect(ui.sessionStream.getSnapshot("integrator").turnActive).toBe(true);

    await expect(
      ui.steerSession("integrator", "follow the corrected direction", "client-1"),
    ).resolves.toBeUndefined();

    expect(ui.sessionStream.getSnapshot("integrator").turnActive).toBe(false);
    expect(ui.sessionStream.getSnapshot("integrator").observation?.state).toBe("verifiedIdle");
    const promptCalls = invoke.mock.calls.filter(([verb]) => verb === "prompt");
    expect(promptCalls).toHaveLength(1);
    expect(promptCalls[0]?.[1]).toEqual(
      expect.objectContaining({
        name: "integrator",
        sessionId: "s_integrator",
        message: "follow the corrected direction",
      }),
    );
    expect(promptCalls[0]?.[1]).toMatchObject({ clientMessageId: "client-1:prompt", retry: true });
    expect(invoke.mock.calls.some(([verb]) => verb === "queue_snapshot")).toBe(false);
  });

  it("coalesces concurrent interruptSession calls on the same lane and clears stale observation busy on idle", async () => {
    let resolveInterrupt!: (value: unknown) => void;
    const { ctx, invoke } = fakeCtx({
      ...CONNECTED,
      interrupt: () =>
        new Promise((resolve) => {
          resolveInterrupt = resolve;
        }),
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    ui.sessionStream.bindRuntimeSession("integrator", "s_integrator");
    ui.sessionStream.apply({
      session: "integrator",
      runtimeSessionId: "s_integrator",
      op: "queue_snapshot",
      turnActive: true,
      redirectMode: "native_steer",
      queueRevision: 3,
      queueSequence: 3,
      observation: {
        sessionId: "s_integrator",
        state: "unknown",
        owner: "acp-resumed",
        revision: 1,
        steerCapability: "native_steer",
      },
    });
    // Live TurnEnd on an Unknown observation also clears stale turnActive.
    ui.sessionStream.apply({
      session: "integrator",
      runtimeSessionId: "s_integrator",
      op: "turn_active",
      turnActive: true,
      turnEndObserved: false,
    });

    const p1 = ui.interruptSession("integrator", "cm_int_1");
    const p2 = ui.interruptSession("integrator", "cm_int_2");
    const p3 = ui.interruptSession("integrator", "cm_int_3");
    await Promise.resolve();
    expect(invoke.mock.calls.filter(([verb]) => verb === "interrupt")).toHaveLength(1);

    resolveInterrupt({ sessionId: "s_integrator", interrupted: false, held: true, reason: "idle" });
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(r1.reason).toBe("idle");
    expect(r2.reason).toBe("idle");
    expect(r3.reason).toBe("idle");
    expect(ui.sessionStream.getSnapshot("integrator").turnActive).toBe(false);
    expect(ui.sessionStream.getSnapshot("integrator").observation?.state).toBe("verifiedIdle");
  });

  it("stops a session observer only after its final mounted consumer releases it", async () => {
    const { ctx, invoke } = fakeCtx({
      ...CONNECTED,
      observe_stop: { ok: true },
      models: {
        agentId: "a_integrator",
        sessionId: "s_integrator",
        runtimeId: "runtime-integrator",
        adapterGeneration: "adapter-1",
        catalogRevision: "catalog-1",
        availability: "selectable",
        models: [{ id: "model-1", displayName: "Model 1" }],
      },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    await ui.refreshSessionModelCatalog("integrator");
    const releaseMain = ui.retainSessionObserver("integrator", "s_integrator");
    const releaseSide = ui.retainSessionObserver("integrator", "s_integrator");

    releaseMain();
    await Promise.resolve();
    expect(invoke).not.toHaveBeenCalledWith("observe_stop", expect.anything(), { cleanup: expect.anything() });

    releaseSide();
    await Promise.resolve();
    expect(invoke).toHaveBeenCalledWith("observe_stop", {
      name: "integrator",
      sessionId: "s_integrator",
      gateway: "http://g",
      observerEpoch: 1,
    }, { cleanup: expect.anything() });
    // Warm catalog remains cached while the session is still live on the connected roster.
    expect(ui.sessionModelSnapshot("integrator").catalog?.catalogRevision).toBe("catalog-1");
  });

  it("reconciles an already-settled cancel conflict from the authoritative queue", async () => {
    const { ctx, invoke } = fakeCtx({
      ...CONNECTED,
      queue_mutate: () => {
        throw new Error("one or more commands are no longer queued");
      },
      queue_snapshot: {
        target: "integrator",
        sessionId: "s_integrator",
        turnActive: false,
        steerCapability: "native_steer",
        seq: 12,
        revision: 12,
        commands: [],
      },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    ui.sessionStream.bindRuntimeSession("integrator", "s_integrator");
    ui.sessionStream.apply({
      session: "integrator",
      runtimeSessionId: "s_integrator",
      op: "queue_snapshot",
      commands: [
        {
          commandId: "stale-command",
          sessionId: "s_integrator",
          text: "already settled",
          state: "queued",
          createdAt: 1,
          revision: 7,
          sequence: 7,
        },
      ],
      queueRevision: 7,
      queueSequence: 7,
    });

    await expect(
      ui.mutateQueue("integrator", "cancel", {
        commandId: "stale-command",
        expectedRevision: 7,
      }),
    ).resolves.toBeUndefined();

    expect(invoke).toHaveBeenCalledWith("queue_snapshot", {
      name: "integrator",
      agentId: "a_integrator",
      sessionId: "s_integrator",
      gateway: "http://g",
    }, { read: true });
    expect(ui.queueProjection("integrator").messages).toEqual([]);
  });

  it("reconciles a claim that wins the refreshed cancel retry", async () => {
    let snapshotReads = 0;
    const { ctx } = fakeCtx({
      ...CONNECTED,
      queue_mutate: () => {
        throw new Error(
          "command revision changed or command is no longer queued",
        );
      },
      queue_snapshot: () => {
        snapshotReads += 1;
        const claimed = snapshotReads > 1;
        return {
          target: "integrator",
          sessionId: "s_integrator",
          turnActive: claimed,
          steerCapability: "native_steer",
          seq: claimed ? 9 : 8,
          revision: claimed ? 9 : 8,
          commands: [
            {
              commandId: "racing-command",
              sessionId: "s_integrator",
              text: "claim wins",
              state: claimed ? "claimed" : "queued",
              createdAt: 1,
              revision: claimed ? 9 : 8,
              seq: claimed ? 9 : 8,
            },
          ],
        };
      },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    ui.sessionStream.bindRuntimeSession("integrator", "s_integrator");
    ui.sessionStream.apply({
      session: "integrator",
      runtimeSessionId: "s_integrator",
      op: "queue_snapshot",
      commands: [
        {
          commandId: "racing-command",
          sessionId: "s_integrator",
          text: "claim wins",
          state: "queued",
          createdAt: 1,
          revision: 7,
          sequence: 7,
        },
      ],
      queueRevision: 7,
      queueSequence: 7,
    });

    await expect(
      ui.mutateQueue("integrator", "cancel", {
        commandId: "racing-command",
        expectedRevision: 7,
      }),
    ).resolves.toBeUndefined();

    expect(snapshotReads).toBe(2);
    expect(ui.queueProjection("integrator").messages[0]).toMatchObject({
      commandId: "racing-command",
      state: "claimed",
      revision: 9,
    });
  });

  it("reconciles a successful redirect receipt before another queue action", async () => {
    const { ctx, invoke } = fakeCtx({
      ...CONNECTED,
      queue_mutate: {
        clientMutationId: "mutation-1",
        commandId: "cmd-1",
        sessionId: "s_integrator",
        state: "queued",
        steerCapability: "native_steer",
        revision: 2,
        seq: 2,
      },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    ui.sessionStream.apply({
      session: "integrator",
      op: "queue_snapshot",
      commands: [
        {
          commandId: "cmd-1",
          clientMessageId: "client-1",
          sessionId: "s_integrator",
          text: "redirect this",
          state: "queued",
          mode: "queue",
          createdAt: 1,
          revision: 1,
          sequence: 1,
        },
      ],
      queueRevision: 1,
      queueSequence: 1,
      redirectMode: "native_steer",
    });

    await ui.mutateQueue("integrator", "redirect_now", {
      commandId: "cmd-1",
      expectedRevision: 1,
    });

    expect(invoke).toHaveBeenCalledWith(
      "queue_mutate",
      expect.objectContaining({
        name: "integrator",
        agentId: "a_integrator",
        action: "redirect_now",
        commandId: "cmd-1",
        expectedRevision: 1,
      }),
    );
    expect(ui.queueProjection("integrator").messages[0]).toMatchObject({
      commandId: "cmd-1",
      mode: "redirect",
      state: "queued",
      revision: 2,
      sequence: 2,
    });
  });

  it("openConversation self-declares paneContextBinding from its own {mode,target} params (C16 B4, params-only)", () => {
    const { ctx } = fakeCtx({});
    const ui = new NexusUi(ctx);
    ui.openConversation("thread", "t1");
    expect(ctx.nav.openSurface).toHaveBeenCalledWith(
      "nexus-conversation",
      { mode: "thread", target: "t1" },
      expect.anything(),
      nexusPaneContextFromParams({ mode: "thread", target: "t1" }),
    );
  });

  it("opens an exact session surface with stable lane identity in its durable params", () => {
    const { ctx } = fakeCtx({});
    const ui = new NexusUi(ctx);

    ui.openConversation("session", "duplicate", {
      agentId: "a_two",
      sessionId: "s_two",
    });

    const params = {
      mode: "session" as const,
      target: "duplicate",
      agentId: "a_two",
      sessionId: "s_two",
    };
    expect(ctx.nav.openSurface).toHaveBeenCalledWith(
      "nexus-conversation",
      params,
      expect.objectContaining({
        title: "duplicate",
        chatBinding: expect.objectContaining({
          resolverId: "lens.nexus.conversation",
          target: params,
        }),
      }),
      nexusPaneContextFromParams(params),
    );
    expect(ui.activeLane()).toEqual(params);
  });

  it("opens a remote peer agent tab with paneContextBinding compatible with chatBinding", () => {
    const { ctx } = fakeCtx({
      status: {
        configured: true,
        connected: true,
        gatewayUrl: "http://127.0.0.1:4100",
      },
    });
    const ui = new NexusUi(ctx);

    ui.openConversation("session", "RemoteAgent@builder-1", {
      agentId: "a_af48001a",
      sessionId: "s_af48001a",
      node: "builder-1",
      gatewayUrl: "http://127.0.0.1:4100",
    });

    const openSurface = ctx.nav.openSurface as ReturnType<typeof vi.fn>;
    expect(openSurface).toHaveBeenCalledTimes(1);
    const [, params, options, paneContextBinding] = openSurface.mock.calls[0];
    expect(params).toMatchObject({
      mode: "session",
      target: "RemoteAgent@builder-1",
      agentId: "a_af48001a",
      sessionId: "s_af48001a",
      node: "builder-1",
    });
    expect(options.chatBinding.bindingRef.subject.id).toBe("a_af48001a@builder-1");
    expect(() =>
      assertPaneContextCompatible({
        paneContextBinding,
        chatBinding: options.chatBinding,
      }),
    ).not.toThrow();
    expect(paneContextBinding.subject.id).toBe("a_af48001a@builder-1");
  });

  it("ignores whitespace-only target and omits empty/whitespace gatewayUrl in session mode", () => {
    const { ctx } = fakeCtx({
      status: { configured: true, connected: false, gatewayUrl: "   " },
      members: {
        members: [{ name: "integrator", agentId: "a_integrator", sessionId: "s_integrator", agent: "claude", presence: "online" }],
      },
    });
    const ui = new NexusUi(ctx);

    ui.openConversation("session", "   ");
    ui.openSideChat("thread", "   ");
    expect(ctx.nav.openSurface).not.toHaveBeenCalled();

    ui.openConversation("session", "  integrator  ", {
      agentId: " a_integrator ",
      sessionId: " s_integrator ",
      gatewayUrl: "   ",
    });
    expect(ctx.nav.openSurface).toHaveBeenCalledTimes(1);
    const [, params, placement] = vi.mocked(ctx.nav.openSurface).mock.calls[0]!;
    expect(params).toEqual({
      mode: "session",
      target: "integrator",
      agentId: "a_integrator",
      sessionId: "s_integrator",
    });
    expect("gatewayUrl" in params!).toBe(false);
    expect((placement as { chatBinding?: { target?: Record<string, unknown> } }).chatBinding?.target).toEqual({
      mode: "session",
      target: "integrator",
      agentId: "a_integrator",
      sessionId: "s_integrator",
    });
  });

  it("forwards moveToRegion: true when opening a channel side chat in the right rail", () => {
    const { ctx } = fakeCtx({
      status: { configured: true, connected: true, gatewayUrl: "http://nexus.test" },
    });
    const ui = new NexusUi(ctx);

    ui.openSideChat("thread", "egregore-lens", undefined, undefined, {
      moveToRegion: true,
    });
    expect(ctx.nav.openSurface).toHaveBeenCalledTimes(1);
    const [, params, placement] = vi.mocked(ctx.nav.openSurface).mock.calls[0]!;
    expect(params).toEqual({
      mode: "thread",
      target: "egregore-lens",
    });
    expect(placement).toMatchObject({
      regionAffinity: "right",
      moveToRegion: true,
    });
  });

  it("openAgentSessionInRail requests right-rail moveToRegion placement for both remote DMs and local sessions", () => {
    const { ctx } = fakeCtx({
      status: {
        configured: true,
        connected: true,
        gatewayUrl: "http://127.0.0.1:4281",
      },
      members: {
        members: [
          {
            name: "integrator",
            agentId: "a_integrator",
            sessionId: "s_integrator",
            agent: "claude",
            presence: "online",
          },
          {
            name: "echo@echo-fixture",
            agentId: "a_echo",
            sessionId: "s_echo",
            agent: "other",
            presence: "online",
            node: "echo-fixture",
          },
        ],
      },
    });
    const ui = new NexusUi(ctx);
    return ui.store.refresh().then(() => {
      ui.openAgentSessionInRail("echo@echo-fixture", {
        agentId: "a_echo",
        sessionId: "s_echo",
        gatewayUrl: "http://127.0.0.1:4281",
        node: "echo-fixture",
      });
      expect(ctx.nav.openSurface).toHaveBeenNthCalledWith(
        1,
        "nexus-conversation",
        {
          mode: "dm",
          target: "echo@echo-fixture",
          agentId: "a_echo",
          sessionId: "s_echo",
          node: "echo-fixture",
          gatewayUrl: "http://127.0.0.1:4281",
        },
        expect.objectContaining({
          title: "✉ echo@echo-fixture",
          regionAffinity: "right",
          moveToRegion: true,
          chatBinding: expect.objectContaining({
            resolverId: "lens.nexus.conversation",
            target: expect.objectContaining({
              mode: "dm",
              target: "echo@echo-fixture",
              agentId: "a_echo",
              sessionId: "s_echo",
              node: "echo-fixture",
              gatewayUrl: "http://127.0.0.1:4281",
            }),
          }),
        }),
      );

      ui.openAgentSessionInRail("integrator", {
        agentId: "a_integrator",
        sessionId: "s_integrator",
        gatewayUrl: "http://127.0.0.1:4281",
      });
      expect(ctx.nav.openSurface).toHaveBeenNthCalledWith(
        2,
        "nexus-conversation",
        {
          mode: "session",
          target: "integrator",
          agentId: "a_integrator",
          sessionId: "s_integrator",
          gatewayUrl: "http://127.0.0.1:4281",
        },
        expect.objectContaining({
          title: "integrator",
          regionAffinity: "right",
          moveToRegion: true,
        }),
      );
    });
  });
});

import { routeComposerText, type NexusCommandCatalog } from "./runtime";

const CLAUDE_CATALOG: NexusCommandCatalog = {
  harness: "claude",
  catalogVersion: "v1",
  commands: [
    {
      name: "compact",
      class: "gateway",
      invocation: "structured",
      needsTurn: true,
      args: [],
    },
    {
      name: "model",
      class: "harness",
      invocation: "structured",
      needsTurn: false,
      args: [{ name: "model", type: "string", required: true, enum: null }],
    },
    {
      name: "clear",
      class: "harness",
      invocation: "structured",
      needsTurn: false,
      args: [],
    },
  ],
};

describe("composer command routing (SPEC-ws-full-command-access v1)", () => {
  it("routes catalog commands as ONE command envelope and nothing else", () => {
    expect(routeComposerText(CLAUDE_CATALOG, "/compact")).toEqual({
      kind: "command",
      name: "compact",
      args: {},
    });
    expect(routeComposerText(CLAUDE_CATALOG, "/model opus-4-8")).toEqual({
      kind: "command",
      name: "model",
      args: { model: "opus-4-8" },
    });
  });

  it("passes everything unroutable through as plain input", () => {
    // No catalog yet (§13.6 pre-catalog window).
    expect(routeComposerText(null, "/compact")).toEqual({ kind: "input" });
    // Not slash text.
    expect(routeComposerText(CLAUDE_CATALOG, "hello")).toEqual({
      kind: "input",
    });
    // Unknown command → the harness interprets it.
    expect(routeComposerText(CLAUDE_CATALOG, "/status")).toEqual({
      kind: "input",
    });
    // More tokens than params → unmappable, let the harness parse it.
    expect(
      routeComposerText(CLAUDE_CATALOG, "/compact focus on the api"),
    ).toEqual({
      kind: "input",
    });
    // Missing required arg → the harness gives its own UX (claude picker).
    expect(routeComposerText(CLAUDE_CATALOG, "/model")).toEqual({
      kind: "input",
    });
  });

  it("sends a structured slash command via nexus.command, never prompt", async () => {
    const { ctx, invoke } = fakeCtx({
      ...CONNECTED,
      commands: CLAUDE_CATALOG,
      command: { ok: true },
      prompt: (args: Record<string, unknown>) => ({
        commandId: "cmd",
        clientMessageId: args.clientMessageId,
        sessionId: "s_integrator",
        state: "queued",
        revision: 1,
        seq: 1,
      }),
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    ui.ensureCommandCatalog("integrator");
    await vi.waitFor(() => {
      expect(ui.commandCatalogFor("integrator")).not.toBeNull();
    });

    await ui.send("session", "integrator", "/model opus-4-8");

    expect(invoke).toHaveBeenCalledWith("command", {
      name: "integrator",
      agentId: "a_integrator",
      sessionId: "s_integrator",
      expectedGatewayUrl: "http://g",
      command: "model",
      args: { model: "opus-4-8" },
      clientCommandId: expect.stringMatching(/^lens:nexuscmd:integrator:/),
    });
    const promptCalls = invoke.mock.calls.filter(([verb]) => verb === "prompt");
    expect(promptCalls).toHaveLength(0);
  });

  it("falls back to passthrough prompt before the catalog has loaded", async () => {
    const { ctx, invoke } = fakeCtx({
      ...CONNECTED,
      commands: new Error("gateway predates the command surface"),
      prompt: (args: Record<string, unknown>) => ({
        commandId: "cmd",
        clientMessageId: args.clientMessageId,
        sessionId: "s_integrator",
        state: "queued",
        revision: 1,
        seq: 1,
      }),
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();

    await ui.send("session", "integrator", "/model opus-4-8");

    expect(invoke).toHaveBeenCalledWith(
      "prompt",
      expect.objectContaining({
        name: "integrator",
        message: "/model opus-4-8",
      }),
    );
    const commandCalls = invoke.mock.calls.filter(
      ([verb]) => verb === "command",
    );
    expect(commandCalls).toHaveLength(0);
    // Discovery WAS fired (fire-and-forget) even though routing stayed input.
    expect(invoke).toHaveBeenCalledWith("commands", {
      name: "integrator",
      agentId: "a_integrator",
      sessionId: "s_integrator",
    }, { read: true });
  });

  it("caches session_skills per gateway|harness|cwd, fences stale epochs, and fails open to []", async () => {
    let resolveLate!: (value: unknown) => void;
    const lateSkills = new Promise((resolve) => {
      resolveLate = resolve;
    });
    let callCount = 0;
    let gatewayUrl = CONNECTED.status.gatewayUrl;
    const { ctx, invoke } = fakeCtx({
      ...CONNECTED,
      status: () => ({ ...CONNECTED.status, gatewayUrl }),
      session_skills: (args: Record<string, unknown>) => {
        callCount += 1;
        if (callCount === 1) return lateSkills;
        return {
          harness: args.harness,
          skills: [{ name: "fresh-skill", description: "Fresh", source: "project" }],
        };
      },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();

    ui.ensureSessionSkills("integrator", undefined, { harness: "claude", cwd: "/repo-a" });
    // Gateway switches -> retires in-flight read from old epoch
    gatewayUrl = "http://127.0.0.1:8888";
    await ui.store.refresh();
    resolveLate({
      harness: "claude",
      skills: [{ name: "stale-skill", description: "Stale", source: "project" }],
    });
    await Promise.resolve();
    expect(
      ui.sessionSkillsFor("integrator", undefined, { harness: "claude", cwd: "/repo-a" }),
    ).toEqual([]);

    // Fetch on current epoch populates cache
    ui.ensureSessionSkills("integrator", undefined, { harness: "claude", cwd: "/repo-a" });
    await vi.waitFor(() => {
      expect(
        ui.sessionSkillsFor("integrator", undefined, { harness: "claude", cwd: "/repo-a" }),
      ).toEqual([{ name: "fresh-skill", description: "Fresh", source: "project" }]);
    });
    const callsBeforeRepeat = invoke.mock.calls.filter(([v]) => v === "session_skills").length;
    ui.ensureSessionSkills("integrator", undefined, { harness: "claude", cwd: "/repo-a" });
    expect(invoke.mock.calls.filter(([v]) => v === "session_skills")).toHaveLength(
      callsBeforeRepeat,
    );

    // Unsupported backend error fails open to []
    const failing = fakeCtx({
      ...CONNECTED,
      session_skills: new Error("unknown command session_skills"),
    });
    const failingUi = new NexusUi(failing.ctx);
    await failingUi.store.refresh();
    failingUi.ensureSessionSkills("integrator", undefined, { harness: "codex", cwd: "/repo-b" });
    await vi.waitFor(() => {
      expect(failing.invoke).toHaveBeenCalledWith("session_skills", {
        harness: "codex",
        cwd: "/repo-b",
        expectedGatewayUrl: "http://g",
      }, { read: true });
    });
    expect(
      failingUi.sessionSkillsFor("integrator", undefined, { harness: "codex", cwd: "/repo-b" }),
    ).toEqual([]);
  });
});

it.each(["addThreadMember", "removeThreadMember"] as const)("refuses a stale membership confirmation before %s dispatch", async (method) => {
  const responses = { ...CONNECTED, threads: { threads: [{ name: "shared", members: ["integrator"], lastAt: null }] },
    add_thread_member: {}, remove_thread_member: {} };
  const { ctx, invoke } = fakeCtx(responses);
  const ui = new NexusUi(ctx);
  try {
    await ui.store.refresh();
    const source = { gatewayUrl: CONNECTED.status.gatewayUrl, sourceEpoch: ui.store.getSnapshot().sourceEpoch! };
    expect(invoke).toHaveBeenCalledWith("threads", { expectedGatewayUrl: source.gatewayUrl }, { read: true });
    responses.status = { ...CONNECTED.status, gatewayUrl: "http://elsewhere" };
    await ui.store.refresh();
    responses.status = CONNECTED.status;
    await ui.store.refresh();
    await expect(ui[method]("shared", method === "addThreadMember" ? "lookout" : "integrator", source)).rejects.toThrow(/source/i);
    expect(invoke.mock.calls.some(([verb]) => ["add_thread_member", "remove_thread_member"].includes(verb))).toBe(false);
  } finally {
    ui.dispose();
  }
});

describe("exact native model configuration", () => {
  it("another client's legacy refusal must not admit a duplicate local write", async () => {
    const resolvers: ((v:unknown)=>void)[]=[];
    const {ctx,invoke}=fakeCtx({...CONNECTED,models:catalog,configure_model:()=>new Promise(r=>resolvers.push(r))});
    const ui=new NexusUi(ctx);
    try {
      await ui.store.refresh(); await ui.refreshSessionModelCatalog("integrator",lane);
      const choice=ui.sessionModelSnapshot("integrator",lane).acpCatalog!.choices[0]!;
      const first=ui.configureSessionModel("integrator",choice,undefined,lane).catch(()=>{});
      ui.sessionModels.replaceCatalog({gateway:"http://g",agentId:lane.agentId,sessionId:lane.sessionId},
        {...catalog,modelSwitch:{rejected:{modelId:choice.id,observedAt:500,reason:"foreign caller"}}});
      const second=ui.configureSessionModel("integrator",choice,undefined,lane).catch(()=>{});
      const count=invoke.mock.calls.filter(([v])=>v==="configure_model").length;
      resolvers.forEach(r=>r({status:"unknown",method:"_nexus/session/queue_model_switch"}));
      await Promise.all([first,second]); expect(count).toBe(1);
    } finally {ui.dispose();}
  });
  it("a matching confirmation already on screen reconciles when its direct receipt arrives",async()=>{
    let finish!:(v:unknown)=>void;
    const {ctx}=fakeCtx({...CONNECTED,models:catalog,configure_model:()=>new Promise(r=>{finish=r})});
    const ui=new NexusUi(ctx);
    try {
      await ui.store.refresh(); await ui.refreshSessionModelCatalog("integrator",lane);
      const choice=ui.sessionModelSnapshot("integrator",lane).acpCatalog!.choices[0]!;
      const action=ui.configureSessionModel("integrator",choice,undefined,lane);
      const receipt={bindingId:"A",requestId:5,modelId:choice.id};
      ui.sessionModels.replaceCatalog({gateway:"http://g",agentId:lane.agentId,sessionId:lane.sessionId},
        {...catalog,revision:9,modelSwitch:{bindingId:"A",confirmed:{...receipt,observedAt:110,source:"native"}}});
      expect(ui.sessionModelSnapshot("integrator",lane).nativeSwitch).toBeDefined();
      finish({method:"_nexus/session/queue_model_switch",status:"acknowledged",nativeRequest:receipt,catalog:null});
      await action;
      expect(ui.sessionModelSnapshot("integrator",lane).nativeSwitch).toBeUndefined();
    } finally {ui.dispose();}
  });
  const lane = { agentId: "a_integrator", sessionId: "s_integrator", gatewayUrl: "http://g" };
  const catalog = {
    version: 1, binding: { agentId: lane.agentId, sessionId: lane.sessionId, runtimeId: "runtime-native" },
    backend: "headed", revision: 7, availability: "available", reason: null,
    modelCatalog: { source: "native", options: [{ modelId: "opaque-native", name: "Native model", efforts: [] }] },
    configOptions: [], selectors: [], configured: [], reportedActive: null,
    methods: ["_nexus/session/queue_model_switch"],
  };

  const acpOptions = {
    ...catalog, backend: "acp", revision: 3, modelCatalog: undefined,
    configOptions: [{ id: "thought_level", name: "Thinking Level", category: "thought_level", type: "select",
      currentValue: "high", options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] }],
    methods: ["session/set_config_option", "session/cancel"],
  };

  it.each([
    ["acknowledged", "session/set_config_option", null],
    ["rejected", "session/set_config_option", /rejected/],
    ["unknown", "session/set_config_option", /unknown/],
  ] as const)("sets one session option once and reports %s", async (status, method, error) => {
    const { ctx, invoke } = fakeCtx({ ...CONNECTED, models: acpOptions,
      configure_option: { status, method, errorCode: status === "rejected" ? -32602 : null, catalog: null } });
    const ui = new NexusUi(ctx);
    try {
      await ui.store.refresh(); await ui.refreshSessionModelCatalog("integrator", lane);
      const offer = ui.sessionModelSnapshot("integrator", lane).acpCatalog!.options[0]!;
      const run = ui.configureSessionOption("integrator", offer, "low", lane);
      if (error) await expect(run).rejects.toThrow(error); else await run;
      const sent = invoke.mock.calls.filter(([verb]) => verb === "configure_option");
      expect(sent).toHaveLength(1);
      expect(sent[0][1]).toMatchObject({ agentId: "a_integrator", sessionId: "s_integrator", runtimeId: "runtime-native",
        revision: 3, configId: "thought_level", value: "low" });
    } finally { ui.dispose(); }
  });

  it.each(["needs_setup", "not_responding"] as const)("blocks configureSessionModel when exact roster presence is %s", async (presence) => {
    const responses: Record<string, unknown> = { ...CONNECTED, models: catalog, configure_model: { status: "acknowledged", method: "_nexus/session/queue_model_switch" } };
    const { ctx, invoke } = fakeCtx(responses);
    const ui = new NexusUi(ctx);
    try {
      await ui.store.refresh();
      await ui.refreshSessionModelCatalog("integrator", lane);
      const choice = ui.sessionModelSnapshot("integrator", lane).acpCatalog!.choices[0]!;
      responses.members = { members: [{ ...CONNECTED.members.members[0], presence }] };
      await ui.store.refresh();
      await expect(ui.configureSessionModel("integrator", choice, undefined, lane)).rejects.toThrow(/live|ready|unavailable/i);
      expect(invoke.mock.calls.filter(([verb]) => verb === "configure_model")).toEqual([]);
    } finally { ui.dispose(); }
  });

  it.each(["needs_setup", "not_responding"] as const)("blocks configureSessionModel and configureSessionOption when runtime snapshot is %s", async (presence) => {
    const responses: Record<string, unknown> = {
      ...CONNECTED,
      models: catalog,
      configure_model: { status: "acknowledged", method: "_nexus/session/queue_model_switch" },
      configure_option: { status: "acknowledged", method: "session/set_config_option" },
    };
    const { ctx, invoke } = fakeCtx(responses);
    const ui = new NexusUi(ctx);
    try {
      await ui.store.refresh();
      await ui.refreshSessionModelCatalog("integrator", lane);
      const choice = ui.sessionModelSnapshot("integrator", lane).acpCatalog!.choices[0]!;
      const unhealthy = {
        ...createRuntimeSnapshotState({ gatewayUrl: lane.gatewayUrl, agentId: lane.agentId, runtimeId: "runtime-native" }),
        phase: "ready" as const,
        runtime: { runtimeId: "runtime-native", agentId: lane.agentId, harness: "claude", presence, active: true, startedAt: 1 },
      };
      await expect(ui.configureSessionModel("integrator", choice, undefined, lane, unhealthy)).rejects.toThrow(/live/i);
      expect(invoke.mock.calls.filter(([verb]) => verb === "configure_model")).toEqual([]);

      responses.models = acpOptions;
      await ui.refreshSessionModelCatalog("integrator", lane);
      const offer = ui.sessionModelSnapshot("integrator", lane).acpCatalog!.options[0]!;
      await expect(ui.configureSessionOption("integrator", offer, "low", lane, unhealthy)).rejects.toThrow(/live/i);
      expect(invoke.mock.calls.filter(([verb]) => verb === "configure_option")).toEqual([]);
    } finally { ui.dispose(); }
  });

  it("review: cached model cannot dispatch while reconnect retains setup evidence", async () => {
    const { ctx, invoke } = fakeCtx({ ...CONNECTED, models: catalog,
      configure_model: { status: "acknowledged", method: "_nexus/session/queue_model_switch" } });
    const ui = new NexusUi(ctx);
    try {
      await ui.store.refresh(); await ui.refreshSessionModelCatalog("integrator", lane);
      const choice = ui.sessionModelSnapshot("integrator", lane).acpCatalog!.choices[0]!;
      const binding = { gatewayUrl: lane.gatewayUrl, agentId: lane.agentId, runtimeId: "runtime-native" };
      const common = { ...binding, subscriptionId: "one", connectionGeneration: 1 };
      const connected = reduceRuntimeSnapshotState(createRuntimeSnapshotState(binding), { ...common, kind: "connecting" });
      const unhealthy = reduceRuntimeSnapshotState(connected, { ...common, kind: "frame", frame: {
        t: "runtime.snapshot", subscriptionId: "one", agentId: lane.agentId, sequence: 1,
        runtimes: [{ ...binding, harness: "claude", presence: "needs_setup", active: true, startedAt: 1 }],
      } });
      expect(unhealthy.phase).toBe("ready");
      await expect(ui.configureSessionModel("integrator", choice, undefined, lane, unhealthy)).rejects.toThrow(/live/i);
      const pending = reduceRuntimeSnapshotState(unhealthy, { ...common, kind: "connecting", connectionGeneration: 2, subscriptionId: "two" });
      expect(pending.runtime?.presence).toBe("needs_setup");
      await expect(ui.configureSessionModel("integrator", choice, undefined, lane, pending)).rejects.toThrow(/live/i);
      expect(invoke.mock.calls.filter(([verb]) => verb === "configure_model")).toEqual([]);
    } finally { ui.dispose(); }
  });

  it.each(["needs_setup", "not_responding"] as const)("blocks configureSessionOption while reconnect retains %s evidence", async (presence) => {
    const { ctx, invoke } = fakeCtx({ ...CONNECTED, models: acpOptions,
      configure_option: { status: "acknowledged", method: "session/set_config_option" } });
    const ui = new NexusUi(ctx);
    try {
      await ui.store.refresh(); await ui.refreshSessionModelCatalog("integrator", lane);
      const offer = ui.sessionModelSnapshot("integrator", lane).acpCatalog!.options[0]!;
      const binding = { gatewayUrl: lane.gatewayUrl, agentId: lane.agentId, runtimeId: "runtime-native" };
      const common = { ...binding, subscriptionId: "one", connectionGeneration: 1 };
      const connected = reduceRuntimeSnapshotState(createRuntimeSnapshotState(binding), { ...common, kind: "connecting" });
      const unhealthy = reduceRuntimeSnapshotState(connected, { ...common, kind: "frame", frame: {
        t: "runtime.snapshot", subscriptionId: "one", agentId: lane.agentId, sequence: 1,
        runtimes: [{ ...binding, harness: "claude", presence, active: true, startedAt: 1 }],
      } });
      const pending = reduceRuntimeSnapshotState(unhealthy, { ...common, kind: "connecting", connectionGeneration: 2, subscriptionId: "two" });
      await expect(ui.configureSessionOption("integrator", offer, "low", lane, pending)).rejects.toThrow(/live/i);
      expect(invoke.mock.calls.filter(([verb]) => verb === "configure_option")).toEqual([]);
    } finally { ui.dispose(); }
  });

  it("refuses an option value the session does not offer without sending", async () => {
    const { ctx, invoke } = fakeCtx({ ...CONNECTED, models: acpOptions });
    const ui = new NexusUi(ctx);
    try {
      await ui.store.refresh(); await ui.refreshSessionModelCatalog("integrator", lane);
      const offer = ui.sessionModelSnapshot("integrator", lane).acpCatalog!.options[0]!;
      await expect(ui.configureSessionOption("integrator", offer, "max", lane)).rejects.toThrow(/no longer offered/);
      expect(invoke.mock.calls.filter(([verb]) => verb === "configure_option")).toHaveLength(0);
    } finally { ui.dispose(); }
  });

  it("never reauthorizes a rendered option after a Gateway A-B-A source change", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    const responses: Record<string, unknown> = { ...CONNECTED, models: acpOptions,
      configure_option: { status: "acknowledged", method: "session/set_config_option", errorCode: null, catalog: null } };
    const { ctx, invoke } = fakeCtx(responses);
    const ui = new NexusUi(ctx);
    const snapshot = () => ui.sessionModelSnapshot("integrator", lane);
    const control = () => createNexusSessionModelProfile({
      snapshot: snapshot(), readSnapshot: snapshot, refreshCatalog: async () => snapshot(), setDesired: () => false,
      configureOption: (offer, value) => ui.configureSessionOption("integrator", offer, value, lane),
    }).modelOptions!.controls[0]!;
    try {
      await ui.store.refresh();
      await ui.refreshSessionModelCatalog("integrator", lane);
      const old = control();
      const epoch = ui.store.getSnapshot().sourceEpoch!;
      responses.status = { ...CONNECTED.status, gatewayUrl: "http://other" };
      await ui.store.refresh();
      responses.status = CONNECTED.status;
      await ui.store.refresh();
      expect(ui.store.getSnapshot().sourceEpoch!).toBeGreaterThan(epoch);
      await ui.refreshSessionModelCatalog("integrator", lane);
      // Same wire tuple as before, but a later load: the old control is refused.
      await expect(Promise.resolve().then(() => old.select("low"))).rejects.toThrow(/Reopen the menu/);
      expect(invoke.mock.calls.filter(([verb]) => verb === "configure_option")).toEqual([]);
      await control().select("low");
      expect(invoke.mock.calls.filter(([verb]) => verb === "configure_option")).toHaveLength(1);
    } finally {
      ui.dispose();
      vi.useRealTimers();
    }
  });

  it("retires a same-Gateway operator A's option at the switch to B, before any catalog re-read", async () => {
    const operatorA = { ...CONNECTED.status, writeAuthenticated: true,
      localOperatorName: "Operator A", localOperatorProject: "default" };
    const responses: Record<string, unknown> = { ...CONNECTED, status: operatorA, models: acpOptions,
      configure_option: { status: "acknowledged", method: "session/set_config_option", errorCode: null, catalog: null } };
    const { ctx, invoke } = fakeCtx(responses);
    const ui = new NexusUi(ctx);
    const snapshot = () => ui.sessionModelSnapshot("integrator", lane);
    const pick = () => createNexusSessionModelProfile({
      snapshot: snapshot(), readSnapshot: snapshot, refreshCatalog: async () => snapshot(), setDesired: () => false,
      configureOption: (offer, value) => ui.configureSessionOption("integrator", offer, value, lane),
    }).modelOptions!.controls[0]!;
    try {
      await ui.store.refresh(); await ui.refreshSessionModelCatalog("integrator", lane);
      const old = pick();
      const before = ui.store.getSnapshot().sourceEpoch!;
      responses.status = { ...operatorA, localOperatorName: "Operator B" };
      await ui.store.refresh();
      expect(ui.store.getSnapshot().sourceEpoch!).toBeGreaterThan(before);
      // Only A's catalog read has happened; A's control must send nothing.
      expect(invoke.mock.calls.filter(([verb]) => verb === "models")).toHaveLength(1);
      await expect(Promise.resolve().then(() => old.select("low"))).rejects.toThrow(/Reopen the menu/);
      expect(invoke.mock.calls.filter(([verb]) => verb === "configure_option")).toEqual([]);
      // A fresh read under B gives a control that sends exactly once.
      await ui.refreshSessionModelCatalog("integrator", lane);
      await pick().select("low");
      expect(invoke.mock.calls.filter(([verb]) => verb === "configure_option")).toHaveLength(1);
    } finally { ui.dispose(); }
  });

  it("never publishes an option result after the viewer changed while it was sending", async () => {
    const operatorA = { ...CONNECTED.status, writeAuthenticated: true,
      localOperatorName: "Operator A", localOperatorProject: "default" };
    let finish!: (value: unknown) => void;
    const responses: Record<string, unknown> = { ...CONNECTED, status: operatorA, models: acpOptions,
      configure_option: () => new Promise((resolve) => { finish = resolve; }) };
    const { ctx } = fakeCtx(responses);
    const ui = new NexusUi(ctx);
    try {
      await ui.store.refresh(); await ui.refreshSessionModelCatalog("integrator", lane);
      const before = ui.sessionModelSnapshot("integrator", lane).acpCatalog!;
      const sending = ui.configureSessionOption("integrator", before.options[0]!, "low", lane);
      await Promise.resolve();
      responses.status = { ...operatorA, localOperatorName: "Operator B" };
      await ui.store.refresh();
      finish({ status: "acknowledged", method: "session/set_config_option", errorCode: null,
        catalog: { ...acpOptions, revision: 9 } });
      await expect(sending).rejects.toThrow(/unknown/);
      expect(ui.sessionModelSnapshot("integrator", lane).acpCatalog!.revision).toBe(3);
    } finally { ui.dispose(); }
  });

  it.each(["success", "failure"] as const)("a retired viewer's late catalog %s publishes nothing", async (ending) => {
    const operatorA = { ...CONNECTED.status, writeAuthenticated: true,
      localOperatorName: "Operator A", localOperatorProject: "default" };
    const responses: Record<string, unknown> = { ...CONNECTED, status: operatorA, models: acpOptions };
    const { ctx } = fakeCtx(responses);
    const ui = new NexusUi(ctx);
    try {
      await ui.store.refresh(); await ui.refreshSessionModelCatalog("integrator", lane);
      const before = ui.sessionModelSnapshot("integrator", lane);
      let resolve!: (value: unknown) => void;
      let reject!: (reason: Error) => void;
      responses.models = () => new Promise((yes, no) => { resolve = yes; reject = no; });
      const pending = ui.refreshSessionModelCatalog("integrator", lane).catch(() => {});
      responses.status = { ...operatorA, localOperatorName: "Operator B" };
      await ui.store.refresh();
      if (ending === "success") resolve({ ...acpOptions, revision: 9 });
      else reject(new Error("Operator A catalog read failed"));
      await pending;
      const after = ui.sessionModelSnapshot("integrator", lane);
      expect(after.catalogError).toBeUndefined();
      expect(after.acpCatalog).toBe(before.acpCatalog);
    } finally { ui.dispose(); }
  });

  it("a retired viewer's late model reply leaves B's fresh option catalog and offer intact", async () => {
    const operatorA = { ...CONNECTED.status, writeAuthenticated: true,
      localOperatorName: "Operator A", localOperatorProject: "default" };
    const model = { id: "model", name: "Model", category: "model", type: "select", currentValue: "m-a",
      options: [{ value: "m-a", name: "A" }, { value: "m-b", name: "B" }] };
    const mixed = { ...acpOptions, configOptions: [model, ...acpOptions.configOptions], selectors: [model],
      configured: [{ configId: "model", value: "m-a" }] };
    let finish!: (value: unknown) => void;
    const responses: Record<string, unknown> = { ...CONNECTED, status: operatorA, models: mixed,
      configure_model: () => new Promise((resolve) => { finish = resolve; }),
      configure_option: { status: "acknowledged", method: "session/set_config_option", errorCode: null, catalog: null } };
    const { ctx, invoke } = fakeCtx(responses);
    const ui = new NexusUi(ctx);
    try {
      await ui.store.refresh(); await ui.refreshSessionModelCatalog("integrator", lane);
      const choice = ui.sessionModelSnapshot("integrator", lane).acpCatalog!.choices.find((value) => value.id === "m-b")!;
      const switchA = ui.configureSessionModel("integrator", choice, undefined, lane);
      responses.status = { ...operatorA, localOperatorName: "Operator B" };
      responses.models = { ...mixed, revision: 8 };
      await ui.store.refresh(); await ui.refreshSessionModelCatalog("integrator", lane);
      const optionB = ui.sessionModelSnapshot("integrator", lane).acpCatalog!.options[0]!;
      expect(optionB.writable).toBe(true);
      finish({ status: "acknowledged", method: "session/set_config_option", errorCode: null,
        catalog: { ...mixed, revision: 9 }, configured: { configId: "model", value: "m-b" } });
      await expect(switchA).rejects.toThrow(/viewer changed/);
      const after = ui.sessionModelSnapshot("integrator", lane);
      expect(after.acpCatalog?.revision).toBe(8);
      expect(after.nativeSwitch).toBeUndefined();
      await ui.configureSessionOption("integrator", optionB, "low", lane);
      expect(invoke.mock.calls.filter(([verb]) => verb === "configure_option")).toHaveLength(1);
    } finally { ui.dispose(); }
  });

  it("a retired viewer's failed model reply also leaves B's state alone", async () => {
    const operatorA = { ...CONNECTED.status, writeAuthenticated: true,
      localOperatorName: "Operator A", localOperatorProject: "default" };
    let fail!: (reason: Error) => void;
    const responses: Record<string, unknown> = { ...CONNECTED, status: operatorA, models: catalog,
      configure_model: () => new Promise((_resolve, reject) => { fail = reject; }) };
    const { ctx } = fakeCtx(responses);
    const ui = new NexusUi(ctx);
    try {
      await ui.store.refresh(); await ui.refreshSessionModelCatalog("integrator", lane);
      const switchA = ui.configureSessionModel("integrator", ui.sessionModelSnapshot("integrator", lane).acpCatalog!.choices[0]!, undefined, lane);
      responses.status = { ...operatorA, localOperatorName: "Operator B" };
      responses.models = { ...catalog, revision: 8 };
      await ui.store.refresh(); await ui.refreshSessionModelCatalog("integrator", lane);
      fail(new Error("transport"));
      await expect(switchA).rejects.toThrow(/viewer changed/);
      const after = ui.sessionModelSnapshot("integrator", lane);
      expect(after.acpCatalog?.revision).toBe(8);
      expect(after.nativeSwitch).toBeUndefined();
    } finally { ui.dispose(); }
  });

  it("a fresh identical catalog read under B does not reauthorize a model choice rendered under A", async () => {
    const operatorA = { ...CONNECTED.status, writeAuthenticated: true,
      localOperatorName: "Operator A", localOperatorProject: "default" };
    const responses: Record<string, unknown> = { ...CONNECTED, status: operatorA, models: catalog,
      configure_model: { status: "rejected", method: "_nexus/session/queue_model_switch" } };
    const { ctx, invoke } = fakeCtx(responses);
    const ui = new NexusUi(ctx);
    try {
      await ui.store.refresh(); await ui.refreshSessionModelCatalog("integrator", lane);
      const old = ui.sessionModelSnapshot("integrator", lane).acpCatalog!.choices[0]!;
      responses.status = { ...operatorA, localOperatorName: "Operator B" };
      await ui.store.refresh(); await ui.refreshSessionModelCatalog("integrator", lane);
      const fresh = ui.sessionModelSnapshot("integrator", lane).acpCatalog!.choices[0]!;
      expect(fresh.offerKey).not.toBe(old.offerKey);
      await expect(ui.configureSessionModel("integrator", old, undefined, lane)).rejects.toThrow(/Reopen the menu/);
      expect(invoke.mock.calls.filter(([verb]) => verb === "configure_model")).toHaveLength(0);
      await ui.configureSessionModel("integrator", fresh, undefined, lane).catch(() => {});
      expect(invoke.mock.calls.filter(([verb]) => verb === "configure_model")).toHaveLength(1);
    } finally { ui.dispose(); }
  });

  it("an identical re-read under the same viewer also retires the earlier model choice", async () => {
    const { ctx, invoke } = fakeCtx({ ...CONNECTED, models: catalog,
      configure_model: { status: "rejected", method: "_nexus/session/queue_model_switch" } });
    const ui = new NexusUi(ctx);
    try {
      await ui.store.refresh(); await ui.refreshSessionModelCatalog("integrator", lane);
      const first = ui.sessionModelSnapshot("integrator", lane).acpCatalog!.choices[0]!;
      await ui.refreshSessionModelCatalog("integrator", lane);
      await expect(ui.configureSessionModel("integrator", first, undefined, lane)).rejects.toThrow(/Reopen the menu/);
      await expect(ui.configureSessionModel("integrator", { ...first, offerKey: undefined }, undefined, lane)).rejects.toThrow(/Reopen the menu/);
      expect(invoke.mock.calls.filter(([verb]) => verb === "configure_model")).toHaveLength(0);
    } finally { ui.dispose(); }
  });

  describe("one admission rule: positive, equal source proof", () => {
    it("null never matches null: a read across two pending authority changes publishes nothing", async () => {
      const responses: Record<string, unknown> = { ...CONNECTED, models: acpOptions };
      const { ctx } = fakeCtx(responses);
      const ui = new NexusUi(ctx);
      try {
        await ui.store.refresh(); await ui.refreshSessionModelCatalog("integrator", lane);
        const before = ui.sessionModelSnapshot("integrator", lane).acpCatalog;
        let finish!: (value: unknown) => void;
        responses.models = () => new Promise((resolve) => { finish = resolve; });
        ui.store.noteAuthorityChange();
        expect(ui.store.getSnapshot().rosterEpoch).toBeNull();
        const read = ui.refreshSessionModelCatalog("integrator", lane).catch(() => {});
        ui.store.noteAuthorityChange();
        finish({ ...acpOptions, revision: 9 });
        await read;
        expect(ui.sessionModelSnapshot("integrator", lane).acpCatalog).toBe(before);
      } finally { ui.dispose(); }
    });

    it("a read started while proof is pending is not published once proof returns", async () => {
      const responses: Record<string, unknown> = { ...CONNECTED, models: acpOptions };
      const { ctx } = fakeCtx(responses);
      const ui = new NexusUi(ctx);
      try {
        await ui.store.refresh(); await ui.refreshSessionModelCatalog("integrator", lane);
        const before = ui.sessionModelSnapshot("integrator", lane).acpCatalog;
        let finish!: (value: unknown) => void;
        responses.models = () => new Promise((resolve) => { finish = resolve; });
        ui.store.noteAuthorityChange();
        const read = ui.refreshSessionModelCatalog("integrator", lane).catch(() => {});
        await ui.store.refresh(); // proof is positive again, under a new epoch
        finish({ ...acpOptions, revision: 9 });
        await read;
        expect(ui.sessionModelSnapshot("integrator", lane).acpCatalog).toBe(before);
      } finally { ui.dispose(); }
    });

    it("nothing dispatches while proof is pending, not even a current offer", async () => {
      const { ctx, invoke } = fakeCtx({ ...CONNECTED, models: acpOptions,
        configure_option: { status: "acknowledged", method: "session/set_config_option", errorCode: null, catalog: null } });
      const ui = new NexusUi(ctx);
      try {
        await ui.store.refresh(); await ui.refreshSessionModelCatalog("integrator", lane);
        const option = ui.sessionModelSnapshot("integrator", lane).acpCatalog!.options[0]!;
        ui.store.noteAuthorityChange();
        await expect(ui.configureSessionOption("integrator", option, "low", lane)).rejects.toThrow(/Reopen the menu/);
        expect(invoke.mock.calls.filter(([verb]) => verb === "configure_option")).toHaveLength(0);
      } finally { ui.dispose(); }
    });

    it("an old-generation model offer from A never dispatches under B; B's fresh offer sends once", async () => {
      const operatorA = { ...CONNECTED.status, writeAuthenticated: true,
        localOperatorName: "Operator A", localOperatorProject: "default" };
      const responses: Record<string, unknown> = { ...CONNECTED, status: operatorA, models: catalog,
        configure_model: { status: "acknowledged", method: "_nexus/session/queue_model_switch" } };
      const { ctx, invoke } = fakeCtx(responses);
      const ui = new NexusUi(ctx);
      try {
        await ui.store.refresh(); await ui.refreshSessionModelCatalog("integrator", lane);
        const old = ui.sessionModelSnapshot("integrator", lane).acpCatalog!.choices[0]!;
        responses.status = { ...operatorA, localOperatorName: "Operator B" };
        await ui.store.refresh();
        await expect(ui.configureSessionModel("integrator", old, undefined, lane)).rejects.toThrow(/Reopen the menu/);
        expect(invoke.mock.calls.filter(([verb]) => verb === "configure_model")).toHaveLength(0);
        await ui.refreshSessionModelCatalog("integrator", lane);
        const fresh = ui.sessionModelSnapshot("integrator", lane).acpCatalog!.choices[0]!;
        await ui.configureSessionModel("integrator", fresh, undefined, lane).catch(() => {});
        expect(invoke.mock.calls.filter(([verb]) => verb === "configure_model")).toHaveLength(1);
      } finally { ui.dispose(); }
    });
  });

  it("refuses a control from an earlier load of an identical catalog", async () => {
    const { ctx, invoke } = fakeCtx({ ...CONNECTED, models: acpOptions,
      configure_option: { status: "acknowledged", method: "session/set_config_option", errorCode: null, catalog: null } });
    const ui = new NexusUi(ctx);
    try {
      await ui.store.refresh(); await ui.refreshSessionModelCatalog("integrator", lane);
      const first = ui.sessionModelSnapshot("integrator", lane).acpCatalog!.options[0]!;
      await ui.refreshSessionModelCatalog("integrator", lane);
      await expect(ui.configureSessionOption("integrator", first, "low", lane)).rejects.toThrow(/Reopen the menu/);
      expect(invoke.mock.calls.filter(([verb]) => verb === "configure_option")).toHaveLength(0);
    } finally { ui.dispose(); }
  });

  it("keeps advertised options writable when the Gateway gates only model switching", async () => {
    const { ctx, invoke } = fakeCtx({ ...CONNECTED,
      models: { ...acpOptions, availability: "unavailable", reason: "native_model_configuration_unverified" },
      configure_option: { status: "acknowledged", method: "session/set_config_option", errorCode: null, catalog: null } });
    const ui = new NexusUi(ctx);
    try {
      await ui.store.refresh(); await ui.refreshSessionModelCatalog("integrator", lane);
      const models = ui.sessionModelSnapshot("integrator", lane).acpCatalog!;
      expect(models.choices).toEqual([]);
      expect(models.options).toMatchObject([{ configId: "thought_level", writable: true }]);
      await ui.configureSessionOption("integrator", models.options[0]!, "low", lane);
      expect(invoke.mock.calls.filter(([verb]) => verb === "configure_option")).toHaveLength(1);
    } finally { ui.dispose(); }
  });

  it.each([
    [{ availability: "unavailable", reason: "native_session_offline" }],
    [{ availability: "unsupported", reason: null }],
    [{ methods: ["session/cancel"] }],
  ])("keeps options read-only for an unproven or offline session %#", async (change) => {
    const { ctx, invoke } = fakeCtx({ ...CONNECTED, models: { ...acpOptions, ...change } });
    const ui = new NexusUi(ctx);
    try {
      await ui.store.refresh(); await ui.refreshSessionModelCatalog("integrator", lane);
      const option = ui.sessionModelSnapshot("integrator", lane).acpCatalog!.options[0]!;
      expect(option.writable).toBe(false);
      await expect(ui.configureSessionOption("integrator", option, "low", lane)).rejects.toThrow(/no longer offered/);
      expect(invoke.mock.calls.filter(([verb]) => verb === "configure_option")).toHaveLength(0);
    } finally { ui.dispose(); }
  });

  it.each([
    ["a replacement runtime", { binding: { ...acpOptions.binding, runtimeId: "replacement-native" }, revision: 4 }],
    ["a newer revision of the same runtime", { revision: 4 }],
  ])("never sends an option control rendered earlier to %s", async (_name, change) => {
    const responses: Record<string, unknown> = { ...CONNECTED, models: acpOptions,
      configure_option: { status: "acknowledged", method: "session/set_config_option", errorCode: null, catalog: null } };
    const { ctx, invoke } = fakeCtx(responses);
    const ui = new NexusUi(ctx);
    try {
      await ui.store.refresh(); await ui.refreshSessionModelCatalog("integrator", lane);
      const snapshot = () => ui.sessionModelSnapshot("integrator", lane);
      const profile = createNexusSessionModelProfile({
        snapshot: snapshot(), readSnapshot: snapshot, refreshCatalog: async () => snapshot(), setDesired: () => false,
        configureOption: (offer, value) => ui.configureSessionOption("integrator", offer, value, lane),
      });
      const oldControl = profile.modelOptions!.controls[0]!;
      responses.models = { ...acpOptions, ...change };
      await ui.refreshSessionModelCatalog("integrator", lane);
      await expect(Promise.resolve().then(() => oldControl.select("low"))).rejects.toThrow(/Reopen the menu/);
      expect(invoke.mock.calls.filter(([verb]) => verb === "configure_option")).toEqual([]);
      // The control rendered for the current catalog still sends exactly once.
      const fresh = createNexusSessionModelProfile({
        snapshot: snapshot(), readSnapshot: snapshot, refreshCatalog: async () => snapshot(), setDesired: () => false,
        configureOption: (offer, value) => ui.configureSessionOption("integrator", offer, value, lane),
      });
      await fresh.modelOptions!.controls[0]!.select("low");
      const sent = invoke.mock.calls.filter(([verb]) => verb === "configure_option");
      expect(sent).toHaveLength(1);
      expect(sent[0][1]).toMatchObject({ runtimeId: snapshot().acpCatalog!.runtimeId, revision: 4 });
    } finally { ui.dispose(); }
  });

  it("does not run periodic polling timers across subscribers and remounts (push-driven model confirmation)", async () => {
    const { ctx, invoke } = fakeCtx({ ...CONNECTED, models: catalog,
      configure_model: { status: "acknowledged", method: "_nexus/session/queue_model_switch" } });
    const ui = new NexusUi(ctx);
    try {
      await ui.store.refresh(); await ui.refreshSessionModelCatalog("integrator", lane);
      await ui.configureSessionModel("integrator", ui.sessionModelSnapshot("integrator",lane).acpCatalog!.choices[0]!, undefined, lane);
      const id = ui.sessionModelSnapshot("integrator",lane).nativeSwitch!.id;
      const count = () => invoke.mock.calls.filter(([verb]) => verb === "models").length - 1;
      vi.useFakeTimers();
      const release = ui.watchNativeModelConfirmation("integrator",id,lane);
      await vi.advanceTimersByTimeAsync(7000); expect(count()).toBe(0);
      release(); release();
      await vi.advanceTimersByTimeAsync(5000); expect(count()).toBe(0);
      const main = ui.watchNativeModelConfirmation("integrator",id,lane);
      const side = ui.watchNativeModelConfirmation("integrator",id,lane);
      await vi.advanceTimersByTimeAsync(30000); expect(count()).toBe(0);
      main(); side();
      const remount = ui.watchNativeModelConfirmation("integrator",id,lane);
      await vi.advanceTimersByTimeAsync(30000); expect(count()).toBe(0);
      remount();
      expect(invoke.mock.calls.filter(([verb]) => verb === "configure_model")).toHaveLength(1);
    } finally { ui.dispose(); vi.useRealTimers(); }
  });

  it.each([
    ["waiting_for_turn", "waiting_for_turn"],
    ["waiting_for_native_proof", "waiting_for_native_proof"],
    ["waiting_for_idle", "waiting_for_native_proof"],
  ])("settles an owned queued switch (%s) on pushed session.model without periodic polling or resending", async (reason, wait) => {
    const requested = { bindingId: "native-owner", requestId: 1, modelId: "opaque-native", observedAt: 100 };
    const busyCatalog = {
      ...catalog, modelSwitch: { bindingId: "native-owner", requested, reason },
    };
    const responses: Record<string, unknown> = {
      ...CONNECTED, models: busyCatalog,
      configure_model: { status: "acknowledged", method: "_nexus/session/queue_model_switch", nativeRequest: requested },
    };
    const { ctx, invoke, emit } = fakeCtx(responses);
    const ui = new NexusUi(ctx);
    try {
      await ui.store.refresh();
      await ui.refreshSessionModelCatalog("integrator", lane);
      const snapshot = () => ui.sessionModelSnapshot("integrator", lane);
      await ui.configureSessionModel("integrator", snapshot().acpCatalog!.choices[0]!, undefined, lane);
      expect(snapshot().nativeSwitch?.wait).toBe(wait);
      vi.useFakeTimers();
      const release = ui.watchNativeModelConfirmation("integrator", snapshot().nativeSwitch!.id, lane);
      await vi.advanceTimersByTimeAsync(125_000);
      expect(snapshot().nativeSwitch?.wait).toBe(wait);
      expect(invoke.mock.calls.filter(([verb]) => verb === "models")).toHaveLength(1);
      const confirmed = { ...requested, source: "antigravity.native.model_footer", observedAt: 101 };
      emit("session-stream", {
        session: "integrator",
        gateway: "http://g",
        agentId: lane.agentId,
        runtimeSessionId: lane.sessionId,
        op: "session_model",
        runtimeId: "runtime-native",
        catalog: {
          ...busyCatalog,
          t: "session.model",
          agentId: lane.agentId,
          sessionId: lane.sessionId,
          runtimeId: "runtime-native",
          revision: 8,
          modelSwitch: { ...busyCatalog.modelSwitch, reason: null, confirmed },
          ts: "2026-12-08T14:00:00.000Z",
        },
      });
      await vi.advanceTimersByTimeAsync(32);
      expect(snapshot().nativeSwitch).toBeUndefined();
      expect(invoke.mock.calls.filter(([verb]) => verb === "configure_model")).toHaveLength(1);
      release();
    } finally { ui.dispose(); vi.useRealTimers(); }
  });

  it("explains that the catalog changed on a refused effort pick", async () => {
    const { ctx } = fakeCtx({ ...CONNECTED, models: acpOptions,
      configure_option: { method: null, status: "rejected", errorCode: -32602, refusalReason: "catalog_changed" } });
    const ui = new NexusUi(ctx);
    try {
      await ui.store.refresh();
      await ui.refreshSessionModelCatalog("integrator", lane);
      const option = ui.sessionModelSnapshot("integrator", lane).acpCatalog!.options[0]!;
      await expect(ui.configureSessionOption("integrator", option, "low", lane))
        .rejects.toMatchObject({ selectionFailure: "catalog_changed" });
      expect(ui.sessionModelSnapshot("integrator", lane).acpCatalog!.options[0]!.current?.id).toBe("high");
    } finally { ui.dispose(); }
  });

  it("explains that the catalog changed on an explicit pre-dispatch refusal", async () => {
    const { ctx } = fakeCtx({ ...CONNECTED, models: catalog,
      configure_model: { method: null, status: "rejected", errorCode: -32602, refusalReason: "catalog_changed" } });
    const ui = new NexusUi(ctx);
    try {
      await ui.store.refresh();
      await ui.refreshSessionModelCatalog("integrator", lane);
      const readSnapshot = () => ui.sessionModelSnapshot("integrator", lane);
      await expect(ui.configureSessionModel("integrator", readSnapshot().acpCatalog!.choices[0]!, undefined, lane))
        .rejects.toThrow(/not sent/);
      const profile = createNexusSessionModelProfile({ snapshot: readSnapshot(), readSnapshot,
        refreshCatalog: async () => readSnapshot(), setDesired: () => false, configureNative: async () => {} });
      expect(profile.presentation?.selectionError).toMatch(/catalog changed/i);
    } finally { ui.dispose(); }
  });

  it.each(["acknowledged", "unknown", "local-refusal", "untyped-refusal"])("sends one exact-bound native RPC and distinguishes %s", async status => {
    const { ctx, invoke } = fakeCtx({ ...CONNECTED, models: catalog,
      configure_model: { status: status.endsWith("refusal") ? "rejected" : status,
        method: status === "local-refusal" ? null : "_nexus/session/queue_model_switch",
        errorCode: status.endsWith("refusal") ? -32602 : null, catalog: null } });
    const ui = new NexusUi(ctx);
    try {
      await ui.store.refresh();
      await ui.refreshSessionModelCatalog("integrator", lane);
      const choice = ui.sessionModelSnapshot("integrator", lane).acpCatalog!.choices[0]!;
      const change = ui.configureSessionModel("integrator", choice, undefined, lane);
      if (status === "acknowledged") await change;
      else await expect(change).rejects.toThrow(status === "local-refusal" ? /not sent/ : /unknown/);
      expect(invoke.mock.calls.filter(([verb]) => verb === "configure_model")).toEqual([["configure_model", {
        name: "integrator", agentId: "a_integrator", sessionId: "s_integrator", expectedGatewayUrl: "http://g",
        runtimeId: "runtime-native", revision: 7, modelId: "opaque-native",
      }]]);
      expect(ui.sessionModelSnapshot("integrator", lane).nativeSwitch?.status)
        .toBe(status === "acknowledged" ? "pending" : status === "local-refusal" ? "not-sent" : "unknown");
      expect(ui.sessionModelSnapshot("integrator", lane).reportedActive).toBeNull();
      expect(invoke.mock.calls.filter(([verb]) => verb === "prompt")).toEqual([]);
      if (status !== "local-refusal") {
        await expect(ui.configureSessionModel("integrator", choice, undefined, lane)).rejects.toThrow(/awaiting/);
        expect(invoke.mock.calls.filter(([verb]) => verb === "configure_model")).toHaveLength(1);
      }
    } finally { ui.dispose(); }
  });

  it("an entry listed on one runtime cannot write its replacement when the offered id is reused", async () => {
    const { ctx, invoke } = fakeCtx({ ...CONNECTED, models: catalog,
      configure_model: { status:"acknowledged", method:"_nexus/session/queue_model_switch" } });
    const ui = new NexusUi(ctx);
    try {
      await ui.store.refresh(); await ui.refreshSessionModelCatalog("integrator", lane);
      const snap = () => ui.sessionModelSnapshot("integrator", lane);
      const profile = createNexusSessionModelProfile({snapshot:snap(), refreshCatalog:async()=>snap(),
        readSnapshot:snap, setDesired:()=>false, configureNative:(c,e)=>ui.configureSessionModel("integrator",c,e,lane)});
      const item = (await profile.listModelGroups!())[0]!.models[0]!;
      ui.sessionModels.replaceCatalog({gateway:"http://g",agentId:lane.agentId,sessionId:lane.sessionId},
        {...catalog, revision:8, binding:{...catalog.binding,runtimeId:"runtime-replacement"}});
      try { await profile.setModel({provider:item.id,reasoningEffort:"auto",catalogOffer:item.catalogOffer}); } catch {}
      expect(invoke.mock.calls.filter(([v])=>v==="configure_model")).toEqual([]);
    } finally { ui.dispose(); }
  });
  it("review: a queue acknowledgement cannot downgrade native rejection in the same reply", async () => {
    const receipt = {bindingId:"owner-a",requestId:7,modelId:"opaque-native"};
    const rejectedCatalog = {...catalog, modelSwitch:{bindingId:"owner-a",rejected:{
      ...receipt,observedAt:99,source:"codex.appserver.turn/start",reason:"turn_start_rejected",
    }}};
    const { ctx } = fakeCtx({ ...CONNECTED, models: catalog,
      configure_model: {status:"acknowledged",method:"_nexus/session/queue_model_switch",nativeRequest:receipt,catalog:rejectedCatalog}});
    const ui = new NexusUi(ctx);
    try {
      await ui.store.refresh(); await ui.refreshSessionModelCatalog("integrator", lane);
      try { await ui.configureSessionModel("integrator", ui.sessionModelSnapshot("integrator",lane).acpCatalog!.choices[0]!, undefined,lane); } catch {}
      expect(ui.sessionModelSnapshot("integrator",lane).nativeSwitch?.status).toBe("rejected");
    } finally { ui.dispose(); }
  });
  it("review: evidence for a different effort cannot confirm the requested effort", async () => {
    const withEfforts = {...catalog, modelCatalog:{source:"native",options:[{modelId:"opaque-native",name:"Native",efforts:["high","low"]}]}};
    const {ctx,invoke}=fakeCtx({...CONNECTED,models:withEfforts, configure_model:{status:"acknowledged",method:"_nexus/session/queue_model_switch"}});
    const ui=new NexusUi(ctx);
    try {
      await ui.store.refresh(); await ui.refreshSessionModelCatalog("integrator",lane);
      await ui.configureSessionModel("integrator",ui.sessionModelSnapshot("integrator",lane).acpCatalog!.choices[0]!,"high",lane);
      expect(invoke.mock.calls.find(([v])=>v==="configure_model")?.[1]).toMatchObject({effort:"high"});
      ui.sessionModels.replaceCatalog({gateway:"http://g",agentId:lane.agentId,sessionId:lane.sessionId},
        {...withEfforts,modelSwitch:{confirmed:{modelId:"opaque-native",effort:"low",requestId:22,observedAt:99,source:"codex.appserver.thread/settings"}}});
      expect(ui.sessionModelSnapshot("integrator",lane).nativeSwitch?.status).toBe("pending");
    } finally { ui.dispose(); }
  });
  it("settles an acknowledged headed switch only with its direct native receipt", async () => {
    const confirmed = { bindingId: "owner-a", requestId: 7, modelId: "opaque-native", observedAt: 99, source: "native" };
    const { ctx } = fakeCtx({ ...CONNECTED, models: catalog, configure_model: {
      status: "acknowledged", method: "_nexus/session/queue_model_switch",
      nativeRequest: { bindingId: "owner-a", requestId: 7, modelId: "opaque-native" },
      catalog: { ...catalog, modelSwitch: { bindingId: "owner-a", confirmed } },
    } });
    const ui = new NexusUi(ctx);
    try {
      await ui.store.refresh(); await ui.refreshSessionModelCatalog("integrator", lane);
      await ui.configureSessionModel("integrator", ui.sessionModelSnapshot("integrator", lane).acpCatalog!.choices[0]!, undefined, lane);
      expect(ui.sessionModelSnapshot("integrator", lane).nativeSwitch).toBeUndefined();
      expect(ui.sessionModelSnapshot("integrator", lane).reportedActive).toBeNull();
    } finally { ui.dispose(); }
  });

  it("review: another client's request on the shared catalog cannot swallow this call's refusal", async () => {
    let done!: (v: unknown) => void;
    const {ctx}=fakeCtx({...CONNECTED,models:catalog,configure_model:()=>new Promise(r=>{done=r})});
    const ui=new NexusUi(ctx);
    try {
      await ui.store.refresh(); await ui.refreshSessionModelCatalog("integrator",lane);
      const action=ui.configureSessionModel("integrator",ui.sessionModelSnapshot("integrator",lane).acpCatalog!.choices[0]!,undefined,lane);
      const foreign={modelId:"opaque-native",source:"codex.appserver.thread/settings/updated",requestId:8,observedAt:104};
      ui.sessionModels.replaceCatalog({gateway:"http://g",agentId:lane.agentId,sessionId:lane.sessionId},
        {...catalog,modelSwitch:{requested:foreign,confirmed:foreign}});
      done({method:null,status:"rejected",errorCode:-32602});
      await expect(action).rejects.toThrow(/not sent/);
      expect(ui.sessionModelSnapshot("integrator",lane).nativeSwitch?.status).toBe("not-sent");
    } finally {ui.dispose();}
  });
  it("review: transport failure cannot reverse an already established native rejection", async () => {
    let fail!: (e:Error) => void;
    const {ctx}=fakeCtx({...CONNECTED,models:catalog,configure_model:()=>new Promise((_,r)=>{fail=r})});
    const ui=new NexusUi(ctx);
    try {
      await ui.store.refresh(); await ui.refreshSessionModelCatalog("integrator",lane);
      const choice=ui.sessionModelSnapshot("integrator",lane).acpCatalog!.choices[0]!;
      const action=ui.configureSessionModel("integrator",choice,undefined,lane);
      const binding = {gateway:"http://g",agentId:lane.agentId,sessionId:lane.sessionId};
      const request = ui.sessionModelSnapshot("integrator",lane).nativeSwitch!;
      const receipt = {bindingId:"owner-a",requestId:7,modelId:choice.id};
      // Establish ownership explicitly; a legacy shared rejection cannot do so.
      ui.sessionModels.bindNativeMutationReceipt(binding,request.id,receipt);
      ui.sessionModels.replaceCatalog(binding,
        {...catalog,modelSwitch:{bindingId:"owner-a",rejected:{
          ...receipt,source:"codex.appserver.turn_error",reason:"model_not_found",observedAt:104,
        }}});
      expect(ui.sessionModelSnapshot("integrator",lane).nativeSwitch?.status).toBe("rejected");
      fail(new Error("late transport loss")); await action.catch(()=>{});
      expect(ui.sessionModelSnapshot("integrator",lane).nativeSwitch?.status).toBe("rejected");
    } finally {ui.dispose();}
  });
  it("does not apply a late mutation response to a replacement runtime", async () => {
    let finish!: (value: unknown) => void;
    const { ctx } = fakeCtx({ ...CONNECTED, models: catalog,
      configure_model: () => new Promise(resolve => { finish = resolve; }) });
    const ui = new NexusUi(ctx);
    try {
      await ui.store.refresh();
      await ui.refreshSessionModelCatalog("integrator", lane);
      const change = ui.configureSessionModel("integrator", ui.sessionModelSnapshot("integrator", lane).acpCatalog!.choices[0]!, undefined, lane);
      ui.sessionModels.replaceCatalog({ gateway: "http://g", agentId: lane.agentId, sessionId: lane.sessionId },
        { ...catalog, binding: { ...catalog.binding, runtimeId: "replacement" } });
      finish({ status: "acknowledged", method: "_nexus/session/queue_model_switch", catalog });
      await change;
      expect(ui.sessionModelSnapshot("integrator", lane).acpCatalog?.runtimeId).toBe("replacement");
      expect(ui.sessionModelSnapshot("integrator", lane).nativeSwitch).toBeUndefined();
    } finally { ui.dispose(); }
  });

  it("stops polling and isolates a pinned unretained session on 410 session_not_retained without marking Gateway offline or affecting live sessions", async () => {
    vi.useFakeTimers();
    try {
      const ghostLane = { agentId: "a_one", sessionId: "s_old", gatewayUrl: "http://g" };
      const liveLane = { agentId: "a_two", sessionId: "s_two", gatewayUrl: "http://g" };
      const freshSameNameLane = { agentId: "a_one", sessionId: "s_new", gatewayUrl: "http://g" };
      let serverMembers = [
        { name: "one", agentId: "a_one", sessionId: "s_old", agent: "claude", presence: "online" },
        { name: "two", agentId: "a_two", sessionId: "s_two", agent: "codex", presence: "online" },
      ];
      const { ctx, invoke, emit } = fakeCtx({
        ...CONNECTED,
        status: { ...CONNECTED.status, gatewayUrl: "http://g", recordingMode: "gateway", sourceGeneration: "gen-1" },
        members: () => ({ members: serverMembers }),
        queue_snapshot: (args: { sessionId?: string }) => {
          if (args.sessionId === "s_old") {
            return {
              target: "one",
              sessionId: "s_old",
              sourceGeneration: "gen-1",
              turnActive: false,
              steerCapability: "none",
              seq: 0,
              revision: 0,
              commands: [],
              sessionNotRetained: true,
              retiredReason: "session_not_retained",
            };
          }
          return { sessionId: args.sessionId, sourceGeneration: "gen-1", commands: [] };
        },
        observe_tail: { events: [], turnActive: false, sourceGeneration: "gen-1" },
        session_transcript: { events: [], recording_warning: null },
        observe_stop: { ok: true },
      });
      const ui = new NexusUi(ctx);
      try {
        await ui.store.refresh();
        const releaseGhost = ui.retainSessionObserver("one", "s_old", ghostLane);
        const releaseLive = ui.retainSessionObserver("two", "s_two", liveLane);

        await ui.bootstrapSession("one", "s_old", true, ghostLane);
        await ui.bootstrapSession("two", "s_two", true, liveLane);

        expect(ui.isSessionUnretained("one", ghostLane)).toBe(true);
        expect(ui.isSessionUnretained("two", liveLane)).toBe(false);
        expect(ui.store.getSnapshot().gatewayOffline).toBeFalsy();
        expect(ctx.fail).not.toHaveBeenCalled();

        const snapshotCountAfterRetire = invoke.mock.calls.filter(
          ([verb, args]) => verb === "queue_snapshot" && (args as { sessionId?: string })?.sessionId === "s_old",
        ).length;
        const transcriptCountAfterRetire = invoke.mock.calls.filter(
          ([verb, args]) => verb === "session_transcript" && (args as { sessionId?: string })?.sessionId === "s_old",
        ).length;
        const observeCountAfterRetire = invoke.mock.calls.filter(
          ([verb, args]) => verb === "observe_tail" && (args as { sessionId?: string })?.sessionId === "s_old",
        ).length;
        const liveBeforeAdvance = invoke.mock.calls.filter(
          ([verb, args]) => verb === "session_transcript" && (args as { sessionId?: string })?.sessionId === "s_two",
        ).length;

        emit("session-stream", {
          session: "one",
          gateway: "http://g",
          agentId: "a_one",
          runtimeSessionId: "s_old",
          op: "transcript_updated",
          latestSeq: 1,
        });
        emit("session-stream", {
          session: "two",
          gateway: "http://g",
          agentId: "a_two",
          runtimeSessionId: "s_two",
          op: "transcript_updated",
          latestSeq: 1,
        });
        await vi.advanceTimersByTimeAsync(10_000);

        // Zero further polls for the retired ghost session.
        expect(
          invoke.mock.calls.filter(
            ([verb, args]) => verb === "queue_snapshot" && (args as { sessionId?: string })?.sessionId === "s_old",
          ).length,
        ).toBe(snapshotCountAfterRetire);
        expect(
          invoke.mock.calls.filter(
            ([verb, args]) => verb === "session_transcript" && (args as { sessionId?: string })?.sessionId === "s_old",
          ).length,
        ).toBe(transcriptCountAfterRetire);
        expect(
          invoke.mock.calls.filter(
            ([verb, args]) => verb === "observe_tail" && (args as { sessionId?: string })?.sessionId === "s_old",
          ).length,
        ).toBe(observeCountAfterRetire);

        // Other live tabs continue polling normally and Gateway stays healthy.
        expect(
          invoke.mock.calls.filter(
            ([verb, args]) => verb === "session_transcript" && (args as { sessionId?: string })?.sessionId === "s_two",
          ).length,
        ).toBeGreaterThan(liveBeforeAdvance);
        expect(ui.store.getSnapshot().gatewayOffline).toBeFalsy();
        expect(ctx.fail).not.toHaveBeenCalled();
        expect(invoke).toHaveBeenCalledWith("observe_stop", expect.objectContaining({
          agentId: "a_one",
          sessionId: "s_old",
          gateway: "http://g",
        }), { cleanup: expect.anything() });

        // Opening a brand-new live session for the same display name does NOT inherit retired state.
        serverMembers = [
          { name: "one", agentId: "a_one", sessionId: "s_new", agent: "claude", presence: "online" },
          { name: "two", agentId: "a_two", sessionId: "s_two", agent: "codex", presence: "online" },
        ];
        await ui.store.refresh();
        expect(ui.isSessionUnretained("one", freshSameNameLane)).toBe(false);
        const releaseFresh = ui.retainSessionObserver("one", "s_new", freshSameNameLane);
        await ui.bootstrapSession("one", "s_new", true, freshSameNameLane);
        expect(
          invoke.mock.calls.some(
            ([verb, args]) => verb === "queue_snapshot" && (args as { sessionId?: string })?.sessionId === "s_new",
          ),
        ).toBe(true);
        releaseFresh();
        releaseLive();
        releaseGhost();
      } finally {
        ui.dispose();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([true, false])("captures clientClickedAtMs and emits truthful stop_diag on clear (interrupted=%s)", async (interrupted) => {
    const { ctx, invoke } = fakeCtx({
      ...CONNECTED,
      interrupt: { interrupted, sessionId: "s_integrator" },
      stop_diag: new Error("diag disk read-only"),
    });
    const ui = new NexusUi(ctx);
    try {
      await ui.store.refresh();
      ui.sessionStream.bindRuntimeSession("integrator", "s_integrator");
      ui.sessionStream.apply({
        session: "integrator",
        runtimeSessionId: "s_integrator",
        op: "queue_snapshot",
        turnActive: true,
        observation: {
          sessionId: "s_integrator",
          state: "nativeOpen",
          owner: "A",
          revision: 5,
          steerCapability: "interrupt_and_send",
        },
      } as any);
      expect(ui.sessionStream.getSnapshot("integrator").turnActive).toBe(true);

      const clickedAtMs = Date.now() - 25;
      await ui.interruptSession("integrator", "stop-ui-1", undefined, {
        clientClickedAtMs: clickedAtMs,
      });

      expect(invoke).toHaveBeenCalledWith(
        "interrupt",
        expect.objectContaining({
          name: "integrator",
          agentId: "a_integrator",
          sessionId: "s_integrator",
          clientMessageId: "stop-ui-1",
          clientClickedAtMs: clickedAtMs,
        }),
      );

      ui.sessionStream.apply({
        session: "integrator",
        runtimeSessionId: "s_integrator",
        op: "queue_snapshot",
        turnActive: false,
        observation: {
          sessionId: "s_integrator",
          state: "verifiedIdle",
          owner: "A",
          revision: 6,
          steerCapability: "none",
        },
      } as any);

      expect(ui.sessionStream.getSnapshot("integrator").turnActive).toBe(false);
      await Promise.resolve();
      const stopDiagCalls = invoke.mock.calls.filter(([verb]) => verb === "stop_diag");
      expect(stopDiagCalls).toHaveLength(1);
      expect(stopDiagCalls[0]?.[1]).toEqual(
        expect.objectContaining({
          clientMessageId: "stop-ui-1",
          sessionId: "s_integrator",
          isRemote: false,
          hasObservationOwner: true,
          observationRevision: interrupted ? 5 : 6,
          attribution: interrupted ? "effect" : "observation",
          interrupted,
        }),
      );
      expect(Object.keys(stopDiagCalls[0]?.[1] as object).sort()).toEqual([
        "attribution",
        "clearedAtMs",
        "clientMessageId",
        "elapsedMs",
        "hasObservationOwner",
        "interrupted",
        "isRemote",
        "observationRevision",
        "sessionId",
      ]);
      // Diagnostic failure is swallowed and never fails the UI.
      expect(ctx.fail).not.toHaveBeenCalled();
    } finally {
      ui.dispose();
    }
  });

  it("emits observation attribution without interrupted when interrupt RPC omits interrupted", async () => {
    const { ctx, invoke } = fakeCtx({
      ...CONNECTED,
      interrupt: { sessionId: "s_integrator" },
      stop_diag: { recorded: true },
    });
    const ui = new NexusUi(ctx);
    try {
      await ui.store.refresh();
      ui.sessionStream.bindRuntimeSession("integrator", "s_integrator");
      ui.sessionStream.apply({
        session: "integrator",
        runtimeSessionId: "s_integrator",
        op: "queue_snapshot",
        turnActive: true,
        observation: {
          sessionId: "s_integrator",
          state: "nativeOpen",
          owner: "A",
          revision: 5,
          steerCapability: "interrupt_and_send",
        },
      } as any);

      await ui.interruptSession("integrator", "stop-omit-ui");
      ui.sessionStream.apply({
        session: "integrator",
        runtimeSessionId: "s_integrator",
        op: "queue_snapshot",
        turnActive: false,
        observation: {
          sessionId: "s_integrator",
          state: "verifiedIdle",
          owner: "A",
          revision: 6,
          steerCapability: "none",
        },
      } as any);
      await Promise.resolve();
      const stopDiagCalls = invoke.mock.calls.filter(([verb]) => verb === "stop_diag");
      expect(stopDiagCalls).toHaveLength(1);
      expect(stopDiagCalls[0]?.[1]).toEqual(
        expect.objectContaining({
          clientMessageId: "stop-omit-ui",
          sessionId: "s_integrator",
          attribution: "observation",
        }),
      );
      expect(stopDiagCalls[0]?.[1]).not.toHaveProperty("interrupted");
    } finally {
      ui.dispose();
    }
  });

  it.each([true, false])("resolves buffered pendingClear attribution after interrupt RPC settles (interrupted=%s)", async (interrupted) => {
    let settleInterrupt!: (value: { interrupted: boolean; sessionId: string }) => void;
    const interruptPromise = new Promise<{ interrupted: boolean; sessionId: string }>((resolve) => {
      settleInterrupt = resolve;
    });
    const { ctx, invoke } = fakeCtx({
      ...CONNECTED,
      interrupt: () => interruptPromise,
      stop_diag: { recorded: true },
    });
    const ui = new NexusUi(ctx);
    try {
      await ui.store.refresh();
      ui.sessionStream.bindRuntimeSession("integrator", "s_integrator");
      ui.sessionStream.apply({
        session: "integrator",
        runtimeSessionId: "s_integrator",
        op: "queue_snapshot",
        turnActive: true,
        observation: {
          sessionId: "s_integrator",
          state: "nativeOpen",
          owner: "A",
          revision: 5,
          steerCapability: "interrupt_and_send",
        },
      } as any);

      const pendingRpc = ui.interruptSession("integrator", "stop-race-1");
      // turnActive clears to verifiedIdle BEFORE interrupt RPC returns.
      ui.sessionStream.apply({
        session: "integrator",
        runtimeSessionId: "s_integrator",
        op: "queue_snapshot",
        turnActive: false,
        observation: {
          sessionId: "s_integrator",
          state: "verifiedIdle",
          owner: "A",
          revision: 6,
          steerCapability: "none",
        },
      } as any);
      await Promise.resolve();
      expect(invoke.mock.calls.filter(([verb]) => verb === "stop_diag")).toHaveLength(0);

      settleInterrupt({ interrupted, sessionId: "s_integrator" });
      await pendingRpc;
      await Promise.resolve();

      const stopDiagCalls = invoke.mock.calls.filter(([verb]) => verb === "stop_diag");
      expect(stopDiagCalls).toHaveLength(1);
      expect(stopDiagCalls[0]?.[1]).toEqual(
        expect.objectContaining({
          clientMessageId: "stop-race-1",
          sessionId: "s_integrator",
          hasObservationOwner: true,
          observationRevision: 6,
          attribution: interrupted ? "effect" : "observation",
          interrupted,
        }),
      );
    } finally {
      ui.dispose();
    }
  });

  it("tracks working-to-idle on one captured lane key and ignores stream/cache loss", async () => {
    const { ctx, invoke } = fakeCtx({
      ...CONNECTED,
      interrupt: { interrupted: false, sessionId: "s_integrator" },
    });
    const ui = new NexusUi(ctx);
    try {
      await ui.store.refresh();
      ui.sessionStream.bindRuntimeSession("integrator", "s_integrator");
      ui.sessionStream.apply({
        session: "integrator",
        runtimeSessionId: "s_integrator",
        op: "queue_snapshot",
        turnActive: true,
        observation: {
          sessionId: "s_integrator",
          state: "nativeOpen",
          owner: "A",
          revision: 5,
          steerCapability: "interrupt_and_send",
        },
      } as any);

      await ui.interruptSession("integrator", "stop-alias-1");
      // Unrelated mutation triggers subscription while "integrator" is still active and
      // the exact-authority alias key is empty: must NOT false-fire stop_diag.
      ui.sessionStream.apply({
        session: "organizer",
        runtimeSessionId: "s_organizer",
        op: "turn_active",
        turnActive: false,
      } as any);
      await Promise.resolve();
      expect(invoke.mock.calls.filter(([verb]) => verb === "stop_diag")).toHaveLength(0);

      // Observation loss ("unavailable") or lane cache discard must NOT emit stop_diag.
      ui.sessionStream.apply({
        session: "integrator",
        runtimeSessionId: "s_integrator",
        op: "queue_snapshot",
        turnActive: false,
        observation: {
          sessionId: "s_integrator",
          state: "unavailable",
          owner: "A",
          revision: 6,
          steerCapability: "none",
        },
      } as any);
      ui.sessionStream.discard("integrator");
      await Promise.resolve();
      expect(invoke.mock.calls.filter(([verb]) => verb === "stop_diag")).toHaveLength(0);
    } finally {
      ui.dispose();
    }
  });

  it("clears stale turnActive immediately when interrupt RPC reports reason='idle'", async () => {
    const { ctx } = fakeCtx({
      ...CONNECTED,
      interrupt: { interrupted: false, held: true, reason: "idle", sessionId: "s_integrator" },
    });
    const ui = new NexusUi(ctx);
    try {
      await ui.store.refresh();
      ui.sessionStream.bindRuntimeSession("integrator", "s_integrator");
      ui.sessionStream.apply({
        session: "integrator",
        runtimeSessionId: "s_integrator",
        op: "turn_active",
        turnActive: true,
      } as any);
      expect(ui.sessionStream.getSnapshot("integrator").turnActive).toBe(true);

      const res = await ui.interruptSession("integrator", "stop-already-idle");
      expect(res).toEqual({ interrupted: false, held: true, reason: "idle" });
      expect(ui.sessionStream.getSnapshot("integrator").turnActive).toBe(false);
    } finally {
      ui.dispose();
    }
  });
});

describe("NexusUi.setAgentJobRole durable agentId targeting", () => {
  it("never retargets a durable agentId when an earlier member's mutable name equals that id", async () => {
    const { ctx, invoke } = fakeCtx({
      ...CONNECTED,
      members: {
        members: [
          { agentId: "a_alias_owner", name: "a_target", sessionId: "s1", agent: "codex", role: "build", presence: "online" },
          { agentId: "a_target", name: "mentor", sessionId: "s2", agent: "codex", role: "build", presence: "online" },
        ],
      },
      set_agent_job_role: () => ({ ok: true, agentRef: "a_target", jobRole: "builder-ui" }),
    });
    const ui = new NexusUi(ctx);
    try {
      await ui.store.refresh();
      await ui.setAgentJobRole("a_target", "builder-ui");
      const calls = invoke.mock.calls.filter(([cmd]) => cmd === "set_agent_job_role");
      expect(calls).toHaveLength(1);
      expect(calls[0]![1]).toEqual({
        agentRef: "a_target",
        jobRole: "builder-ui",
        expectedGatewayUrl: "http://g",
      });
    } finally {
      ui.dispose();
    }
  });

  it("preserves dm_agent idempotencyKey across post-dispatch unknown/thrown failures, uses honest uncertain fallback, and isolates by body/viewer/dispose", async () => {
    let outcome: unknown = { status: "unknown", messageId: null, reason: "" };
    let viewer: string | null = "viewer-a";
    const { ctx, invoke } = fakeCtx({
      ...CONNECTED,
      status: {
        ...CONNECTED.status,
        writeAuthenticated: true,
        localOperatorName: "Supervisor",
        localOperatorProject: "default",
      },
      dm_agent: () => {
        if (outcome instanceof Error) throw outcome;
        return outcome;
      },
    });
    const ui = new NexusUi(ctx);
    try {
      await ui.store.refresh();
      Object.defineProperty(ui.store, "cacheAuthority", { get: () => viewer });
      const recipient = { target: "integrator", agentId: "a_integrator", gatewayUrl: "http://g" };

      // Empty-reason unknown surfaces honest uncertain wording, never "Sending again is safe".
      await expect(ui.send("dm", "integrator", "hello retry", { dmRecipient: recipient })).rejects.toThrow(
        /Couldn't confirm delivery.*Check before resending\./,
      );
      const dmCalls = () =>
        invoke.mock.calls
          .filter(([verb]) => verb === "dm_agent")
          .map(([, args]) => args as { idempotencyKey: string; message: string });
      expect(dmCalls()).toHaveLength(1);
      const k1 = dmCalls()[0]!.idempotencyKey;

      // Post-dispatch throw also keeps the same idempotencyKey for the next retry.
      outcome = new Error("transport dropped");
      await expect(ui.send("dm", "integrator", "hello retry", { dmRecipient: recipient })).rejects.toThrow("transport dropped");
      expect(dmCalls()).toHaveLength(2);
      expect(dmCalls()[1]!.idempotencyKey).toBe(k1);

      // Viewer change isolates retry keys.
      viewer = "viewer-b";
      outcome = { status: "accepted", messageId: "m_viewer_b" };
      await ui.send("dm", "integrator", "hello retry", { dmRecipient: recipient });
      expect(dmCalls()).toHaveLength(3);
      expect(dmCalls()[2]!.idempotencyKey).not.toBe(k1);

      // Switching back to viewer-a still retries with k1; acceptance consumes k1.
      viewer = "viewer-a";
      await ui.send("dm", "integrator", "hello retry", { dmRecipient: recipient });
      expect(dmCalls()).toHaveLength(4);
      expect(dmCalls()[3]!.idempotencyKey).toBe(k1);

      // Subsequent send of same text mints a fresh key.
      await ui.send("dm", "integrator", "hello retry", { dmRecipient: recipient });
      expect(dmCalls()).toHaveLength(5);
      expect(dmCalls()[4]!.idempotencyKey).not.toBe(k1);

      // First-attempt definite refusal mints a fresh key, whereas a refusal after unknown keeps the uncertain key.
      outcome = { status: "refused", reason: "Gateway refused DM delivery" };
      await expect(ui.send("dm", "integrator", "sticky uncertain", { dmRecipient: recipient })).rejects.toThrow("Gateway refused DM delivery");
      const kRefusedFirst = dmCalls()[5]!.idempotencyKey;
      outcome = { status: "unknown", messageId: null, reason: "timeout" };
      await expect(ui.send("dm", "integrator", "sticky uncertain", { dmRecipient: recipient })).rejects.toThrow("timeout");
      const kUncertain = dmCalls()[6]!.idempotencyKey;
      expect(kUncertain).not.toBe(kRefusedFirst);
      outcome = { status: "refused", reason: "Nexus is not connected; nothing was sent" };
      await expect(ui.send("dm", "integrator", "sticky uncertain", { dmRecipient: recipient })).rejects.toThrow("Nexus is not connected");
      expect(dmCalls()[7]!.idempotencyKey).toBe(kUncertain);
      outcome = { status: "accepted", messageId: "m_sticky_ok" };
      await ui.send("dm", "integrator", "sticky uncertain", { dmRecipient: recipient });
      expect(dmCalls()[8]!.idempotencyKey).toBe(kUncertain);

      // dispose() clears any pending retry key.
      outcome = { status: "unknown", messageId: null, reason: "timeout" };
      await expect(ui.send("dm", "integrator", "after dispose", { dmRecipient: recipient })).rejects.toThrow("timeout");
      const kBeforeDispose = dmCalls()[9]!.idempotencyKey;
      ui.dispose();
      outcome = { status: "accepted", messageId: "m_after_dispose" };
      await ui.send("dm", "integrator", "after dispose", { dmRecipient: recipient });
      expect(dmCalls()).toHaveLength(11);
      expect(dmCalls()[10]!.idempotencyKey).not.toBe(kBeforeDispose);
    } finally {
      ui.dispose();
    }
  });

  it("Control (4): gates remount observation baseline on activityRevision until fresh observation settles", async () => {
    const lane = { agentId: "a_integrator", sessionId: "s_integrator", gatewayUrl: "http://g" };
    let nextQueueSnapshot: () => Promise<unknown> = async () => ({
      sessionId: "s_integrator",
      sourceGeneration: "gen-1",
      turnActive: true,
      observation: {
        sessionId: "s_integrator",
        state: "nativeOpen",
        owner: "boot-1",
        revision: 5,
        steerCapability: "interrupt_and_send",
      },
      commands: [],
    });
    let nextObserveTail: () => Promise<unknown> = async () => ({
      events: [{ id: "live-1", role: "agent", when: 100, text: "working", sourceSeq: "10" }],
      live: true,
      activityLive: true,
      turnActive: true,
      sourceGeneration: "gen-1",
    });
    let nextPactPage: () => Promise<unknown> = async () => ({ events: [], total: 0 });
    const { ctx } = fakeCtx({
      ...CONNECTED,
      status: { ...CONNECTED.status, sourceGeneration: "gen-1" },
      queue_snapshot: () => nextQueueSnapshot(),
      observe_tail: () => nextObserveTail(),
      session_transcript: () => nextPactPage(),
      observe_park: { ok: true },
      observe_stop: { ok: true },
    });
    const ui = new NexusUi(ctx);
    try {
      await ui.store.refresh();
      const laneKey = ui.sessionLaneKey("integrator", lane);
      expect(ui.sessionLaneObservationBaseline(laneKey)).toBeNull();

      // 1. Initial mount: open working lane (nativeOpen + turnActive).
      const release1 = ui.retainSessionObserver("integrator", "s_integrator", lane);
      const baseline1 = ui.sessionLaneObservationBaseline(laneKey);
      expect(baseline1).toBe(0);
      await ui.bootstrapSession("integrator", "s_integrator", true, lane);
      const activeSnap = ui.sessionStream.getSnapshot(laneKey);
      expect(activeSnap.observation?.state).toBe("nativeOpen");
      expect(activeSnap.turnActive).toBe(true);
      expect(activeSnap.activityRevision).toBeGreaterThan(baseline1!);

      // 2. Unobserve + evict transcript cache while retaining nativeOpen/turnActive.
      release1();
      await Promise.resolve();
      expect(ui.isSessionLaneObserved(laneKey)).toBe(false);
      expect(ui.sessionLaneObservationBaseline(laneKey)).toBeNull();
      const revBeforeEvict = ui.sessionStream.getSnapshot(laneKey).activityRevision;
      ui.sessionStream.evictTranscriptCache(laneKey);
      const evictedSnap = ui.sessionStream.getSnapshot(laneKey);
      expect(evictedSnap.observation?.state).toBe("nativeOpen");
      expect(evictedSnap.turnActive).toBe(true);
      expect(evictedSnap.activityRevision).toBe(revBeforeEvict);

      // 3. Reopen with first new read HELD, even while PACT rows seed and compaction fires.
      let resolveQueue!: (value: unknown) => void;
      let resolveObserve!: (value: unknown) => void;
      let resolvePact!: (value: unknown) => void;
      nextQueueSnapshot = () => new Promise((resolve) => { resolveQueue = resolve; });
      nextObserveTail = () => new Promise((resolve) => { resolveObserve = resolve; });
      nextPactPage = () => new Promise((resolve) => { resolvePact = resolve; });

      const release2 = ui.retainSessionObserver("integrator", "s_integrator", lane);
      const baseline2 = ui.sessionLaneObservationBaseline(laneKey);
      expect(baseline2).toBe(revBeforeEvict);

      const reopenBootstrap = ui.bootstrapSession("integrator", "s_integrator", true, lane);
      await Promise.resolve();
      await Promise.resolve();

      // PACT early seed & non-activity mutations bump revision, NOT activityRevision!
      resolvePact({
        events: [
          {
            id: "pact-1",
            role: "agent",
            when: 100,
            text: "saved row",
            evidence: {
              binding: { gateway: "http://g", agentId: "a_integrator", sessionId: "s_integrator" },
              nativeVersion: { fileIdentity: "f1", branchId: "main", generation: 1, revision: 1 },
              entry: { branch_id: "main", revision: 1, ordinal: 0, record: { schema: "nexus.recording.hook.v1", payload: {} } },
            },
          },
        ],
        head: { root_id: "f1", revision: 1 },
        has_before: false,
        has_after: false,
        cursors: { before: null, after: null },
      });
      await Promise.resolve();
      await Promise.resolve();
      ui.sessionStream.apply({
        session: "integrator",
        laneKey,
        op: "compaction_state",
        state: "active",
        compaction: { operationId: "cmp-1", phase: "started" },
      });

      const heldSnap = ui.sessionStream.getSnapshot(laneKey);
      expect(heldSnap.revision).toBeGreaterThan(evictedSnap.revision);
      expect(heldSnap.activityRevision).toBeLessThanOrEqual(baseline2!);
      expect(heldSnap.observation?.state).toBe("nativeOpen");

      // 4. Settle fresh observation -> activityRevision advances past baseline2.
      resolveQueue({
        sessionId: "s_integrator",
        sourceGeneration: "gen-1",
        turnActive: false,
        observation: {
          sessionId: "s_integrator",
          state: "verifiedIdle",
          owner: "boot-1",
          revision: 6,
          steerCapability: "none",
        },
        commands: [],
      });
      resolveObserve({ events: [], live: true, activityLive: true, turnActive: false, sourceGeneration: "gen-1" });
      await reopenBootstrap;

      const settledIdleSnap = ui.sessionStream.getSnapshot(laneKey);
      expect(settledIdleSnap.activityRevision).toBeGreaterThan(baseline2!);
      expect(settledIdleSnap.observation?.state).toBe("verifiedIdle");
      expect(settledIdleSnap.turnActive).toBe(false);

      // 5. Repeat reopen proving fresh nativeOpen also arms activityRevision > baseline.
      release2();
      await Promise.resolve();
      const baseline3Trigger = settledIdleSnap.activityRevision;
      // Set back to nativeOpen before close to verify stale nativeOpen stays unarmed until confirmed.
      ui.sessionStream.apply({
        session: "integrator",
        laneKey,
        op: "queue_snapshot",
        observationReadCurrent: true,
        observation: {
          sessionId: "s_integrator",
          state: "nativeOpen",
          owner: "boot-1",
          revision: 7,
          steerCapability: "interrupt_and_send",
        },
        commands: [],
      });
      const workingRevBeforeClose = ui.sessionStream.getSnapshot(laneKey).activityRevision;
      expect(workingRevBeforeClose).toBeGreaterThan(baseline3Trigger);

      nextQueueSnapshot = () => new Promise((resolve) => { resolveQueue = resolve; });
      nextObserveTail = () => new Promise((resolve) => { resolveObserve = resolve; });
      nextPactPage = async () => ({ events: [], total: 0 });
      const release3 = ui.retainSessionObserver("integrator", "s_integrator", lane);
      const baseline3 = ui.sessionLaneObservationBaseline(laneKey);
      expect(baseline3).toBe(workingRevBeforeClose);
      const reopenWorkingBootstrap = ui.bootstrapSession("integrator", "s_integrator", true, lane);
      await Promise.resolve();
      await Promise.resolve();
      expect(ui.sessionStream.getSnapshot(laneKey).activityRevision).toBeLessThanOrEqual(baseline3!);

      resolveQueue({
        sessionId: "s_integrator",
        sourceGeneration: "gen-1",
        turnActive: true,
        observation: {
          sessionId: "s_integrator",
          state: "nativeOpen",
          owner: "boot-1",
          revision: 7,
          steerCapability: "interrupt_and_send",
        },
        commands: [],
      });
      resolveObserve({ events: [], live: true, activityLive: true, turnActive: true, sourceGeneration: "gen-1" });
      await reopenWorkingBootstrap;
      expect(ui.sessionStream.getSnapshot(laneKey).activityRevision).toBeGreaterThan(baseline3!);
      expect(ui.sessionStream.getSnapshot(laneKey).observation?.state).toBe("nativeOpen");
      release3();
    } finally {
      ui.dispose();
    }
  });

  it("drops stale Mount 1 queue_snapshot and observe hydration after same-lane close/remount", async () => {
    const lane = { agentId: "a_integrator", sessionId: "s_integrator", gatewayUrl: "http://g" };
    const queueDeferreds: Array<(value: unknown) => void> = [];
    const observeDeferreds: Array<(value: unknown) => void> = [];
    const pactDeferreds: Array<(value: unknown) => void> = [];
    const { ctx } = fakeCtx({
      ...CONNECTED,
      status: { ...CONNECTED.status, sourceGeneration: "gen-1" },
      queue_snapshot: () =>
        new Promise((resolve) => {
          queueDeferreds.push(resolve);
        }),
      observe_tail: () =>
        new Promise((resolve) => {
          observeDeferreds.push(resolve);
        }),
      session_transcript: () =>
        new Promise((resolve) => {
          pactDeferreds.push(resolve);
        }),
      observe_park: { ok: true },
      observe_stop: { ok: true },
    });
    const ui = new NexusUi(ctx);
    try {
      await ui.store.refresh();
      const laneKey = ui.sessionLaneKey("integrator", lane);

      // 1. Mount 1 opens and starts bootstrap with Mount 1 reads held.
      const release1 = ui.retainSessionObserver("integrator", "s_integrator", lane);
      const mount1Bootstrap = ui.bootstrapSession("integrator", "s_integrator", true, lane);
      await vi.waitFor(() => {
        expect(queueDeferreds).toHaveLength(1);
        expect(observeDeferreds).toHaveLength(1);
        expect(pactDeferreds).toHaveLength(1);
      });

      // 2. Mount 1 closes and Mount 2 opens synchronously (before microtask runs!) with Mount 2 reads held.
      release1();
      const release2 = ui.retainSessionObserver("integrator", "s_integrator", lane);
      const baseline2 = ui.sessionLaneObservationBaseline(laneKey);
      expect(baseline2).not.toBeNull();

      const mount2Bootstrap = ui.bootstrapSession("integrator", "s_integrator", true, lane);
      await vi.waitFor(() => {
        expect(queueDeferreds).toHaveLength(2);
        expect(observeDeferreds).toHaveLength(2);
        expect(pactDeferreds).toHaveLength(2);
      });

      // 3. Mount 1's held nativeOpen queue_snapshot AND Mount 1's held live observe_tail resolve ->
      //    both MUST be ignored on Mount 2 (never arm activityRevision past baseline2).
      queueDeferreds[0]!({
        sessionId: "s_integrator",
        sourceGeneration: "gen-1",
        turnActive: true,
        observation: {
          sessionId: "s_integrator",
          state: "nativeOpen",
          owner: "boot-1",
          revision: 9,
          steerCapability: "interrupt_and_send",
        },
        commands: [],
      });
      observeDeferreds[0]!({
        events: [{ id: "stale-m1", role: "agent", when: 100, text: "from mount 1", sourceSeq: "10" }],
        live: true,
        turnActive: true,
        sourceGeneration: "gen-1",
      });
      pactDeferreds[0]!({ events: [], total: 0 });
      await mount1Bootstrap;

      const afterStaleSnap = ui.sessionStream.getSnapshot(laneKey);
      expect(afterStaleSnap.activityRevision).toBeLessThanOrEqual(baseline2!);
      expect(afterStaleSnap.observation?.state).not.toBe("nativeOpen");
      expect(afterStaleSnap.turnActive).toBe(false);

      // 4. Only Mount 2's fresh queue_snapshot + observe_tail advance activityRevision past baseline2.
      queueDeferreds[1]!({
        sessionId: "s_integrator",
        sourceGeneration: "gen-1",
        turnActive: true,
        observation: {
          sessionId: "s_integrator",
          state: "nativeOpen",
          owner: "boot-1",
          revision: 10,
          steerCapability: "interrupt_and_send",
        },
        commands: [],
      });
      observeDeferreds[1]!({ events: [], live: true, activityLive: true, turnActive: true, sourceGeneration: "gen-1" });
      pactDeferreds[1]!({ events: [], total: 0 });
      await mount2Bootstrap;

      const afterFreshSnap = ui.sessionStream.getSnapshot(laneKey);
      expect(afterFreshSnap.activityRevision).toBeGreaterThan(baseline2!);
      expect(afterFreshSnap.observation?.state).toBe("nativeOpen");
      release2();
    } finally {
      ui.dispose();
    }
  });

  it("fences disconnected observe_tail warm cache (live: false) from bumping activityRevision while preserving transcript rows", async () => {
    const lane = { agentId: "a_integrator", sessionId: "s_integrator", gatewayUrl: "http://g" };
    let resolveQueue!: (value: unknown) => void;
    let nextQueueSnapshot: () => Promise<unknown> = () =>
      new Promise((resolve) => {
        resolveQueue = resolve;
      });
    let nextObserveTail: () => Promise<unknown> = async () => ({
      events: [{ id: "warm-1", role: "agent", when: 100, text: "warm cached row", sourceSeq: "10" }],
      live: false,
      turnActive: true,
      queue: {
        sessionId: "s_integrator",
        turnActive: true,
        observation: {
          sessionId: "s_integrator",
          state: "nativeOpen",
          owner: "boot-1",
          revision: 99,
          steerCapability: "interrupt_and_send",
        },
        commands: [],
      },
      sourceGeneration: "gen-1",
    });
    const { ctx } = fakeCtx({
      ...CONNECTED,
      status: { ...CONNECTED.status, sourceGeneration: "gen-1" },
      queue_snapshot: () => nextQueueSnapshot(),
      observe_tail: () => nextObserveTail(),
      session_transcript: async () => ({ events: [], total: 0 }),
      observe_park: { ok: true },
      observe_stop: { ok: true },
    });
    const ui = new NexusUi(ctx);
    try {
      await ui.store.refresh();
      const laneKey = ui.sessionLaneKey("integrator", lane);
      const release = ui.retainSessionObserver("integrator", "s_integrator", lane);
      const baseline = ui.sessionLaneObservationBaseline(laneKey);
      expect(baseline).toBe(0);

      // Kick off bootstrap while native queue_snapshot is held; disconnected observe_tail (live: false, turnActive: true) resolves.
      const bootstrap = ui.bootstrapSession("integrator", "s_integrator", true, lane);
      await vi.waitFor(() => {
        expect(ui.sessionStream.getSnapshot(laneKey).rows.get("warm-1")?.text).toBe("warm cached row");
      });

      const afterWarmCache = ui.sessionStream.getSnapshot(laneKey);
      expect(afterWarmCache.activityRevision).toBeLessThanOrEqual(baseline!);
      expect(afterWarmCache.turnActive).toBe(false);
      expect(afterWarmCache.observation).toBeUndefined();

      // Re-reading with live: true and activityLive: true advances activityRevision past baseline.
      nextObserveTail = async () => ({
        events: [{ id: "warm-1", role: "agent", when: 100, text: "warm cached row", sourceSeq: "10" }],
        live: true,
        activityLive: true,
        turnActive: true,
        sourceGeneration: "gen-1",
      });
      await ui.refreshSessionDelta("integrator", lane);
      const afterLiveTail = ui.sessionStream.getSnapshot(laneKey);
      expect(afterLiveTail.activityRevision).toBeGreaterThan(baseline!);
      expect(afterLiveTail.turnActive).toBe(true);

      resolveQueue({
        sessionId: "s_integrator",
        sourceGeneration: "gen-1",
        turnActive: false,
        observation: {
          sessionId: "s_integrator",
          state: "verifiedIdle",
          owner: "boot-1",
          revision: 11,
          steerCapability: "none",
        },
        commands: [],
      });
      await bootstrap;
      release();
    } finally {
      ui.dispose();
    }
  });

  it("gates reconnected observe_tail (live: true, activityLive: false) with held native queue_snapshot until fresh activityLive: true arrives", async () => {
    const lane = { agentId: "a_integrator", sessionId: "s_integrator", gatewayUrl: "http://g" };
    let resolveQueue!: (value: unknown) => void;
    let nextQueueSnapshot: () => Promise<unknown> = () =>
      new Promise((resolve) => {
        resolveQueue = resolve;
      });
    let nextObserveTail: () => Promise<unknown> = async () => ({
      events: [{ id: "cached-row", role: "agent", when: 100, text: "cached transcript row", sourceSeq: "10" }],
      live: true,
      activityLive: false,
      turnActive: true,
      queue: {
        sessionId: "s_integrator",
        turnActive: true,
        observation: {
          sessionId: "s_integrator",
          state: "nativeOpen",
          owner: "boot-1",
          revision: 99,
          steerCapability: "interrupt_and_send",
        },
        commands: [],
      },
      sourceGeneration: "gen-1",
    });
    const { ctx } = fakeCtx({
      ...CONNECTED,
      status: { ...CONNECTED.status, sourceGeneration: "gen-1" },
      queue_snapshot: () => nextQueueSnapshot(),
      observe_tail: () => nextObserveTail(),
      session_transcript: async () => ({ events: [], total: 0 }),
      observe_park: { ok: true },
      observe_stop: { ok: true },
    });
    const ui = new NexusUi(ctx);
    try {
      await ui.store.refresh();
      const laneKey = ui.sessionLaneKey("integrator", lane);
      const release = ui.retainSessionObserver("integrator", "s_integrator", lane);
      const baseline = ui.sessionLaneObservationBaseline(laneKey);
      expect(baseline).toBe(0);

      // Socket reconnected (live: true) while binding/hydration witness is still held (activityLive: false)
      // and independent native queue_snapshot read is held on Mount 2.
      const bootstrap = ui.bootstrapSession("integrator", "s_integrator", true, lane);
      await vi.waitFor(() => {
        expect(ui.sessionStream.getSnapshot(laneKey).rows.get("cached-row")?.text).toBe("cached transcript row");
      });

      const whileHeld = ui.sessionStream.getSnapshot(laneKey);
      expect(whileHeld.activityRevision).toBeLessThanOrEqual(baseline!);
      expect(whileHeld.turnActive).toBe(false);
      expect(whileHeld.observation).toBeUndefined();

      // Fresh bound observation arrives (activityLive: true) -> rearms cleanly.
      nextObserveTail = async () => ({
        events: [{ id: "cached-row", role: "agent", when: 100, text: "cached transcript row", sourceSeq: "10" }],
        live: true,
        activityLive: true,
        turnActive: true,
        queue: {
          sessionId: "s_integrator",
          turnActive: true,
          observation: {
            sessionId: "s_integrator",
            state: "nativeOpen",
            owner: "boot-1",
            revision: 100,
            steerCapability: "interrupt_and_send",
          },
          commands: [],
        },
        sourceGeneration: "gen-1",
      });
      await ui.refreshSessionDelta("integrator", lane);
      const afterWitness = ui.sessionStream.getSnapshot(laneKey);
      expect(afterWitness.activityRevision).toBeGreaterThan(baseline!);
      expect(afterWitness.turnActive).toBe(true);
      expect(afterWitness.observation?.state).toBe("nativeOpen");

      resolveQueue({
        sessionId: "s_integrator",
        sourceGeneration: "gen-1",
        turnActive: true,
        observation: {
          sessionId: "s_integrator",
          state: "nativeOpen",
          owner: "boot-1",
          revision: 100,
          steerCapability: "interrupt_and_send",
        },
        commands: [],
      });
      await bootstrap;
      release();
    } finally {
      ui.dispose();
    }
  });

  it("Control (1): preserves reorder-confirmation minimumSequence validation and 410 retirement across remount without letting stale Mount 1 activity arm Mount 2", async () => {
    const lane = { agentId: "a_integrator", sessionId: "s_integrator", gatewayUrl: "http://g" };
    const queueDeferreds: Array<(value: unknown) => void> = [];
    const { ctx } = fakeCtx({
      ...CONNECTED,
      status: { ...CONNECTED.status, sourceGeneration: "gen-1" },
      queue_mutate: async () => ({
        sessionId: "s_integrator",
        state: "queued",
        steerCapability: "interrupt_and_send",
        revision: 50,
        seq: 50,
      }),
      queue_snapshot: () =>
        new Promise((resolve) => {
          queueDeferreds.push(resolve);
        }),
      observe_tail: async () => ({ events: [], live: true, activityLive: false, sourceGeneration: "gen-1" }),
      session_transcript: async () => ({ events: [], total: 0 }),
      observe_park: { ok: true },
      observe_stop: { ok: true },
    });
    const ui = new NexusUi(ctx);
    try {
      await ui.store.refresh();
      const laneKey = ui.sessionLaneKey("integrator", lane);

      // 1. Mount 1 triggers reorder (expects minimumSequence = 50), and remounts to Mount 2 while queue_snapshot is in flight.
      const release1 = ui.retainSessionObserver("integrator", "s_integrator", lane);
      const reorderPromise = ui.mutateQueue("integrator", "reorder", { commandIds: ["c2", "c1"] }, lane);
      await vi.waitFor(() => expect(queueDeferreds).toHaveLength(1));

      release1();
      const release2 = ui.retainSessionObserver("integrator", "s_integrator", lane);
      const baseline2 = ui.sessionLaneObservationBaseline(laneKey);
      expect(baseline2).not.toBeNull();

      // A stale snapshot (< minimumSequence 50) after remount must NOT silently resolve as success!
      queueDeferreds[0]!({
        sessionId: "s_integrator",
        sourceGeneration: "gen-1",
        turnActive: true,
        seq: 49,
        revision: 49,
        observation: {
          sessionId: "s_integrator",
          state: "nativeOpen",
          owner: "boot-1",
          revision: 99,
          steerCapability: "interrupt_and_send",
        },
        commands: [],
      });
      await expect(reorderPromise).rejects.toThrow(/Reorder accepted, but queue projection refresh failed: queue snapshot is older than the accepted reorder receipt/);
      expect(ui.sessionStream.getSnapshot(laneKey).activityRevision).toBeLessThanOrEqual(baseline2!);
      expect(ui.sessionStream.getSnapshot(laneKey).turnActive).toBe(false);

      // 2. Now Mount 2 triggers a reorder; remounts to Mount 3 while queue_snapshot is in flight;
      //    snapshot satisfies minimumSequence=50 AND carries stale nativeOpen + turnActive=true.
      //    It must apply the accepted queue commands/seq while NOT arming Mount 3's activityRevision or turnActive!
      const reorder2Promise = ui.mutateQueue("integrator", "reorder", { commandIds: ["c2", "c1"] }, lane);
      await vi.waitFor(() => expect(queueDeferreds).toHaveLength(2));

      release2();
      const release3 = ui.retainSessionObserver("integrator", "s_integrator", lane);
      const baseline3 = ui.sessionLaneObservationBaseline(laneKey);
      expect(baseline3).not.toBeNull();

      queueDeferreds[1]!({
        sessionId: "s_integrator",
        sourceGeneration: "gen-1",
        turnActive: true,
        seq: 50,
        revision: 50,
        observation: {
          sessionId: "s_integrator",
          state: "nativeOpen",
          owner: "boot-1",
          revision: 100,
          steerCapability: "interrupt_and_send",
        },
        commands: [
          { commandId: "c2", sessionId: "s_integrator", text: "second", state: "queued", seq: 50, revision: 50, createdAt: 1 },
          { commandId: "c1", sessionId: "s_integrator", text: "first", state: "queued", seq: 50, revision: 50, createdAt: 2 },
        ],
      });
      await expect(reorder2Promise).resolves.toBeUndefined();

      const afterAcceptedReorder = ui.sessionStream.getSnapshot(laneKey);
      expect(afterAcceptedReorder.queueSequence).toBe(50);
      expect([...afterAcceptedReorder.queueCommands.keys()]).toEqual(["c2", "c1"]);
      expect(afterAcceptedReorder.activityRevision).toBeLessThanOrEqual(baseline3!);
      expect(afterAcceptedReorder.turnActive).toBe(false);
      expect(afterAcceptedReorder.observation).toBeUndefined();

      // 3. A 410 sessionNotRetained queue_snapshot across remount still retires the unretained session!
      const refresh410Promise = ui.refreshQueueProjection("integrator", lane);
      await vi.waitFor(() => expect(queueDeferreds).toHaveLength(3));
      release3();
      const release4 = ui.retainSessionObserver("integrator", "s_integrator", lane);
      queueDeferreds[2]!({
        sessionId: "s_integrator",
        sourceGeneration: "gen-1",
        sessionNotRetained: true,
        retiredReason: "session_not_retained",
        commands: [],
      });
      await refresh410Promise;
      expect(ui.isSessionUnretained("integrator", lane)).toBe(true);
      release4();
    } finally {
      ui.dispose();
    }
  });

  it("keeps memberForAgent strictly exact while liveSuccessorMemberForAgent and intentional opens rebind unambiguous live successors", async () => {
    const remoteOld = {
      agentId: "a_visitor",
      sessionId: "s_visitor_acp",
      name: "Visitor@other-computer",
      agent: "claude",
      role: null,
      presence: "offline",
      currentWork: null,
      remote: true,
      node: "other-computer",
      remoteName: "Visitor",
    };
    const remoteLive = {
      ...remoteOld,
      sessionId: "s_visitor_pty",
      presence: "online",
    };
    const localSameAgentId = {
      agentId: "a_visitor",
      sessionId: "s_visitor_local",
      name: "visitor",
      agent: "claude",
      role: null,
      presence: "online",
      currentWork: null,
    };
    const otherNodeSameAgentId = {
      ...remoteLive,
      name: "Visitor@studio",
      node: "studio",
      sessionId: "s_visitor_studio",
    };
    const differentAgentSameNode = {
      ...remoteLive,
      agentId: "a_other",
      name: "Other@other-computer",
      sessionId: "s_other_pty",
    };

    let members: unknown[] = [remoteLive, localSameAgentId, otherNodeSameAgentId, differentAgentSameNode];
    let runtimes: unknown[] = [];
    const { ctx } = fakeCtx({
      ...CONNECTED,
      members: () => ({ members }),
      runtimes: () => ({ runtimes }),
    });
    const ui = new NexusUi(ctx);
    const openSurface = ctx.nav.openSurface as ReturnType<typeof vi.fn>;
    try {
      await ui.store.refresh();

      // Strict memberForAgent NEVER returns successor B when authority pins absent session A.
      expect(
        ui.memberForAgent("Visitor@other-computer", {
          agentId: "a_visitor",
          sessionId: "s_visitor_acp",
          node: "other-computer",
          gatewayUrl: "http://g",
        }),
      ).toBeNull();

      // liveSuccessorMemberForAgent resolves the unambiguous live successor on the same (agentId, node).
      expect(
        ui.liveSuccessorMemberForAgent("Visitor@other-computer", {
          agentId: "a_visitor",
          sessionId: "s_visitor_acp",
          node: "other-computer",
          gatewayUrl: "http://g",
        }),
      ).toEqual(expect.objectContaining({ sessionId: "s_visitor_pty", node: "other-computer", presence: "online" }));

      // Intentional open surfaces (openAgentSession / openAgentSessionInRail) open the live successor B.
      openSurface.mockClear();
      ui.openAgentSession("Visitor@other-computer", {
        agentId: "a_visitor",
        sessionId: "s_visitor_acp",
        node: "other-computer",
        gatewayUrl: "http://g",
      });
      expect(openSurface).toHaveBeenCalledWith(
        "nexus-conversation",
        expect.objectContaining({
          mode: "dm",
          target: "Visitor@other-computer",
          agentId: "a_visitor",
          sessionId: "s_visitor_pty",
          node: "other-computer",
        }),
        expect.anything(),
        expect.anything(),
      );

      // Stale offline/stopped old sessionId on the roster: memberForAgent returns exact A only, while liveSuccessorMemberForAgent returns B.
      members = [remoteOld, remoteLive, localSameAgentId, otherNodeSameAgentId, differentAgentSameNode];
      await ui.store.refresh();
      expect(
        ui.memberForAgent("Visitor@other-computer", {
          agentId: "a_visitor",
          sessionId: "s_visitor_acp",
          node: "other-computer",
        }),
      ).toEqual(expect.objectContaining({ sessionId: "s_visitor_acp", presence: "offline" }));
      expect(
        ui.liveSuccessorMemberForAgent("Visitor@other-computer", {
          agentId: "a_visitor",
          sessionId: "s_visitor_acp",
          node: "other-computer",
        }),
      ).toEqual(expect.objectContaining({ sessionId: "s_visitor_pty", presence: "online" }));

      // Stopped runtime for exact old sessionId (even if member.presence still says online) keeps memberForAgent exact on A while liveSuccessorMemberForAgent returns B.
      members = [{ ...remoteOld, presence: "online" }, remoteLive];
      runtimes = [
        { agentId: "a_visitor", runtimeId: "s_visitor_acp", active: false, stoppedAt: 100, presence: "offline", harness: "claude", remote: true, node: "other-computer" },
        { agentId: "a_visitor", runtimeId: "s_visitor_pty", active: true, presence: "online", harness: "claude", remote: true, node: "other-computer" },
      ];
      await ui.store.refresh();
      expect(
        ui.memberForAgent("Visitor@other-computer", {
          agentId: "a_visitor",
          sessionId: "s_visitor_acp",
          node: "other-computer",
        }),
      ).toEqual(expect.objectContaining({ sessionId: "s_visitor_acp" }));
      expect(
        ui.liveSuccessorMemberForAgent("Visitor@other-computer", {
          agentId: "a_visitor",
          sessionId: "s_visitor_acp",
          node: "other-computer",
        }),
      ).toEqual(expect.objectContaining({ sessionId: "s_visitor_pty" }));

      // Local agent relaunch: memberForAgent stays strict null, liveSuccessorMemberForAgent & openAgentSessionInRail resolve local B without crossing to remote.
      members = [remoteLive, localSameAgentId];
      runtimes = [];
      await ui.store.refresh();
      expect(
        ui.memberForAgent("visitor", {
          agentId: "a_visitor",
          sessionId: "s_visitor_local_old",
        }),
      ).toBeNull();
      const localRebound = ui.liveSuccessorMemberForAgent("visitor", {
        agentId: "a_visitor",
        sessionId: "s_visitor_local_old",
      });
      expect(localRebound).toEqual(expect.objectContaining({ sessionId: "s_visitor_local" }));
      expect(localRebound?.remote).toBeUndefined();
      openSurface.mockClear();
      ui.openAgentSessionInRail("visitor", {
        agentId: "a_visitor",
        sessionId: "s_visitor_local_old",
      });
      expect(openSurface).toHaveBeenCalledWith(
        "nexus-conversation",
        expect.objectContaining({
          mode: "session",
          target: "visitor",
          agentId: "a_visitor",
          sessionId: "s_visitor_local",
        }),
        expect.anything(),
      );

      // Negative: different node never cross-binds.
      members = [otherNodeSameAgentId, localSameAgentId];
      await ui.store.refresh();
      expect(
        ui.liveSuccessorMemberForAgent("Visitor@other-computer", {
          agentId: "a_visitor",
          sessionId: "s_visitor_acp",
          node: "other-computer",
        }),
      ).toBeNull();

      // Negative: different agentId never cross-binds.
      members = [differentAgentSameNode];
      await ui.store.refresh();
      expect(
        ui.liveSuccessorMemberForAgent("Visitor@other-computer", {
          agentId: "a_visitor",
          sessionId: "s_visitor_acp",
          node: "other-computer",
        }),
      ).toBeNull();

      // Negative: ambiguous multiple live sessions for the same (agentId, node) fail closed.
      members = [remoteLive, { ...remoteLive, sessionId: "s_visitor_pty_2" }];
      await ui.store.refresh();
      expect(
        ui.liveSuccessorMemberForAgent("Visitor@other-computer", {
          agentId: "a_visitor",
          sessionId: "s_visitor_acp",
          node: "other-computer",
        }),
      ).toBeNull();

      // Negative: different gatewayUrl never cross-binds.
      members = [remoteLive];
      await ui.store.refresh();
      expect(
        ui.liveSuccessorMemberForAgent("Visitor@other-computer", {
          agentId: "a_visitor",
          sessionId: "s_visitor_acp",
          node: "other-computer",
          gatewayUrl: "http://other-gateway",
        }),
      ).toBeNull();
    } finally {
      ui.dispose();
    }
  });

  it("keeps pinned old session A isolated from successor B across fast and retry local queue bootstrap and preserves kept/retired A state", async () => {
    const authorityA = {
      agentId: "a_visitor",
      sessionId: "s_visitor_old",
      gatewayUrl: "http://g",
    };
    const memberAOffline = {
      agentId: "a_visitor",
      sessionId: "s_visitor_old",
      name: "visitor",
      agent: "claude",
      role: null,
      presence: "offline",
      currentWork: null,
    };
    const memberBLive = {
      agentId: "a_visitor",
      sessionId: "s_visitor_new",
      name: "visitor",
      agent: "claude",
      role: null,
      presence: "online",
      currentWork: null,
    };

    let members: unknown[] = [memberAOffline, memberBLive];
    let recordingMode: string | undefined = "gateway";
    let notRetainedA = false;
    const { ctx, invoke } = fakeCtx({
      status: () => ({
        configured: true,
        connected: true,
        writeAuthenticated: true,
        localOperatorName: "Supervisor",
        localOperatorProject: "default",
        gatewayUrl: "http://g",
        ...(recordingMode ? { recordingMode } : {}),
      }),
      threads: { threads: [] },
      members: () => ({ members }),
      runtimes: { runtimes: [] },
      session_transcript_cached: (args: { sessionId?: string }) => ({
        viewer: { gatewayUrl: "http://g", localOperatorName: "Supervisor", localOperatorProject: "default" },
        events: [],
        liveEvents: [
          {
            id: `kept-${args.sessionId}`,
            occurrenceId: `kept-${args.sessionId}`,
            role: "agent",
            when: 1,
            text: `Kept reply from ${args.sessionId}`,
          },
        ],
        tailRevision: "rev-a",
      }),
      queue_snapshot: (args: { sessionId?: string }) => {
        if (args.sessionId === "s_visitor_new") {
          throw new Error("must never read successor B queue for pinned A");
        }
        return notRetainedA
          ? { sessionId: args.sessionId, sessionNotRetained: true, commands: [] }
          : { sessionId: args.sessionId, commands: [] };
      },
      session_transcript: (args: { sessionId?: string }) => ({
        events: [
          {
            id: `kept-${args.sessionId}`,
            occurrenceId: `kept-${args.sessionId}`,
            role: "agent",
            when: 1,
            text: `Kept reply from ${args.sessionId}`,
          },
        ],
        head: { root_id: `file-${args.sessionId}`, revision: 1 },
        cursors: { before: null, after: { row_id: `after-${args.sessionId}` } },
        mode: "replace",
      }),
      observe_tail: () => ({ events: [], live: true, turnActive: false }),
    });
    const ui = new NexusUi(ctx);
    try {
      await ui.store.refresh();

      // 1. Offline A in roster + live B in roster: memberForAgent returns A only, never B.
      expect(ui.memberForAgent("visitor", authorityA)).toEqual(
        expect.objectContaining({ sessionId: "s_visitor_old" }),
      );

      // Fast local queue bootstrap path: reads queue_snapshot with A's sessionId, never B's.
      invoke.mockClear();
      await ui.bootstrapSession("visitor", "s_visitor_old", true, authorityA);
      const fastQueueCalls = invoke.mock.calls
        .filter(([verb]) => verb === "queue_snapshot")
        .map(([, args]) => args as { sessionId?: string });
      expect(fastQueueCalls).toEqual([expect.objectContaining({ sessionId: "s_visitor_old" })]);
      expect(fastQueueCalls.some((args) => args.sessionId === "s_visitor_new")).toBe(false);
      expect(ui.sessionConversationRows("visitor", "me", authorityA).map((r) => r.body)).toEqual([
        "Kept reply from s_visitor_old",
      ]);

      // Retry local queue bootstrap path (forced via !alreadyVerified when recordingMode starts unset):
      recordingMode = undefined;
      await ui.store.refresh();
      recordingMode = "gateway";
      invoke.mockClear();
      await ui.bootstrapSession("visitor", "s_visitor_old", true, authorityA);
      const retryQueueCalls = invoke.mock.calls
        .filter(([verb]) => verb === "queue_snapshot")
        .map(([, args]) => args as { sessionId?: string });
      expect(retryQueueCalls).toEqual([expect.objectContaining({ sessionId: "s_visitor_old" })]);
      expect(retryQueueCalls.some((args) => args.sessionId === "s_visitor_new")).toBe(false);

      // 2. A absent from roster, only live B in roster: memberForAgent returns null;
      //    A restores kept history and retires on exact A probe without ever reading B's queue.
      members = [memberBLive];
      notRetainedA = true;
      await ui.store.refresh();
      expect(ui.memberForAgent("visitor", authorityA)).toBeNull();
      invoke.mockClear();
      await ui.bootstrapSession("visitor", "s_visitor_old", true, authorityA);
      const absentQueueCalls = invoke.mock.calls
        .filter(([verb]) => verb === "queue_snapshot")
        .map(([, args]) => args as { sessionId?: string });
      expect(absentQueueCalls).toEqual([expect.objectContaining({ sessionId: "s_visitor_old" })]);
      expect(absentQueueCalls.some((args) => args.sessionId === "s_visitor_new")).toBe(false);
      expect(ui.isSessionUnretained("visitor", authorityA)).toBe(true);
      expect(ui.sessionConversationRows("visitor", "me", authorityA).map((r) => r.body)).toEqual([
        "Kept reply from s_visitor_old",
      ]);
    } finally {
      ui.dispose();
    }
  });

  it("preserves exact-lane uncertain compact reservation across same-viewer reconnect and unrelated manual episodes until correlated terminal", async () => {
    let connected = true;
    let sourceGeneration = "gen-1";
    let allocatedCid = "";
    const { ctx, invoke } = fakeCtx({
      status: () => ({
        configured: true,
        connected,
        gatewayUrl: "http://g",
        writeAuthenticated: true,
        localOperatorName: "Supervisor",
        localOperatorProject: "default",
        sourceGeneration,
      }),
      members: () => ({ members: [{ name: "integrator", agentId: "a_integrator", sessionId: "s_integrator", agent: "claude", presence: "online" }] }),
      runtimes: () => ({ runtimes: [{ agentId: "a_integrator", runtimeId: "s_integrator", active: true, harness: "claude", transport: "pty", presence: "online" }] }),
      compact: (args: Record<string, unknown>) => {
        allocatedCid = String(args.clientCommandId ?? "");
        return { ok: true, status: "pending", clientCommandId: allocatedCid, timeoutMs: 125000 };
      },
      compact_status: (args: Record<string, unknown>) => ({
        ok: false,
        status: "uncertain",
        clientCommandId: String(args.clientCommandId ?? ""),
        error: "command intent timed out after 120000ms",
      }),
    });
    const ui = new NexusUi(ctx);
    try {
      await ui.store.refresh();
      const authority = { agentId: "a_integrator", sessionId: "s_integrator", gatewayUrl: "http://g" };
      const laneKey = ui.sessionLaneKey("integrator", authority);

      const pendingOutcome = ui.runComposerCompact("integrator", authority, {}, "full", {
        text: "/compact",
        draftKey: 1,
        draftRevision: 1,
      });
      expect(pendingOutcome).not.toBeNull();
      const outcome = await pendingOutcome!;
      expect(outcome).toEqual({
        kind: "uncertain",
        clientCommandId: allocatedCid,
        reason: "command intent timed out after 120000ms",
      });
      expect(ui.unresolvedCompactReservation(authority)?.clientCommandId).toBe(allocatedCid);

      // Unrelated manual compaction episode without matching clientCommandId must NOT release reservation.
      ui.sessionStream.apply({
        session: laneKey,
        runtimeSessionId: "s_integrator",
        op: "compaction_state",
        state: "active",
        compaction: { operationId: "unrelated-op", phase: "started", source: "claude", trigger: "manual" },
      });
      ui.sessionStream.apply({
        session: laneKey,
        runtimeSessionId: "s_integrator",
        op: "compaction_state",
        state: "completed",
        compaction: { operationId: "unrelated-op", phase: "ended", source: "claude", trigger: "manual" },
      });
      expect(ui.unresolvedCompactReservation(authority)?.clientCommandId).toBe(allocatedCid);
      expect(ui.composerCompactRequest(laneKey)?.outcome.kind).toBe("uncertain");

      // Same-viewer disconnect + reconnect clears composerCompactRequests yet preserves unresolved reservation!
      connected = false;
      await ui.store.refresh();
      connected = true;
      sourceGeneration = "gen-2";
      await ui.store.refresh();

      expect(ui.unresolvedCompactReservation(authority)?.clientCommandId).toBe(allocatedCid);
      expect(ui.composerCompactRequest(laneKey)?.outcome).toEqual({
        kind: "uncertain",
        clientCommandId: allocatedCid,
        reason: "command intent timed out after 120000ms",
      });
      // Subsequent compact attempt on the exact lane stays fenced (no fresh ID!).
      expect(
        ui.runComposerCompact("integrator", authority, {}, "full", {
          text: "/compact",
          draftKey: 1,
          draftRevision: 2,
        }),
      ).toBeNull();
      expect(invoke.mock.calls.filter(([verb]) => verb === "compact")).toHaveLength(1);

      // Seed runtimeSessionId on the exact lane stream just like observe.py does on connect.
      ui.sessionStream.apply({
        session: laneKey,
        runtimeSessionId: "s_integrator",
        op: "queue_snapshot",
        seq: 0,
        revision: 0,
        commands: [],
      });

      // Foreign clientId receipt must NOT release the reservation.
      ui.sessionStream.apply({
        session: laneKey,
        runtimeSessionId: "s_integrator",
        op: "command_receipt",
        sessionId: "s_integrator",
        commandId: "cmd_other",
        clientId: "foreign-cid",
        commandKind: "harness.compact",
        callerId: "s_human",
        callerKind: "human",
        callerName: "Operator",
        callerSessionId: "s_human",
        state: "completed",
        revision: 1,
        seq: 1,
      });
      expect(ui.unresolvedCompactReservation(authority)?.clientCommandId).toBe(allocatedCid);

      // Correlated terminal receipt for the original clientCommandId releases the reservation.
      ui.sessionStream.apply({
        session: laneKey,
        runtimeSessionId: "s_integrator",
        op: "command_receipt",
        sessionId: "s_integrator",
        commandId: "cmd_own",
        clientId: allocatedCid,
        commandKind: "harness.compact",
        callerId: "s_human",
        callerKind: "human",
        callerName: "Operator",
        callerSessionId: "s_human",
        state: "completed",
        revision: 2,
        seq: 2,
      });
      expect(ui.unresolvedCompactReservation(authority)).toBeNull();
      expect(ui.composerCompactRequest(laneKey)).toBeNull();
    } finally {
      ui.dispose();
    }
  });

  it("reserves exact lane before invoke so held submit/poll across reconnect and Brief/Composer overlap never dispatch a fresh ID, caches reservation snapshots, and allows clean pre-write refusal retry", async () => {
    let connected = true;
    let sourceGeneration = "gen-1";
    const holdCompact: { resolve: ((value: unknown) => void) | null } = { resolve: null };
    const holdStatus: { resolve: ((value: unknown) => void) | null } = { resolve: null };
    let statusBehavior: "hold" | "refused" | "done" = "hold";
    let compactBehavior: "hold" | "pending" | "done" = "hold";
    const compactCids: string[] = [];

    const { ctx } = fakeCtx({
      status: () => ({
        configured: true,
        connected,
        gatewayUrl: "http://g",
        writeAuthenticated: true,
        localOperatorName: "Supervisor",
        localOperatorProject: "default",
        sourceGeneration,
      }),
      members: () => ({ members: [{ name: "integrator", agentId: "a_integrator", sessionId: "s_integrator", agent: "claude", presence: "online" }] }),
      runtimes: () => ({ runtimes: [{ agentId: "a_integrator", runtimeId: "s_integrator", active: true, harness: "claude", transport: "pty", presence: "online" }] }),
      compact: (args: Record<string, unknown>) => {
        const cid = String(args.clientCommandId ?? "");
        compactCids.push(cid);
        if (compactBehavior === "hold") {
          return new Promise((resolve) => {
            holdCompact.resolve = resolve;
          });
        }
        if (compactBehavior === "pending") {
          return { ok: true, status: "pending", clientCommandId: cid, timeoutMs: 125000 };
        }
        return { ok: true, status: "done", clientCommandId: cid, timeoutMs: 125000 };
      },
      compact_status: (args: Record<string, unknown>) => {
        const cid = String(args.clientCommandId ?? "");
        if (statusBehavior === "hold") {
          return new Promise((resolve) => {
            holdStatus.resolve = resolve;
          });
        }
        if (statusBehavior === "refused") {
          return {
            ok: false,
            status: "refused",
            clientCommandId: cid,
            error: "nexus command /compact: observe websocket disconnected for integrator",
          };
        }
        return { ok: true, status: "done", clientCommandId: cid, timeoutMs: 125000 };
      },
    });
    const ui = new NexusUi(ctx);
    try {
      await ui.store.refresh();
      const authority = { agentId: "a_integrator", sessionId: "s_integrator", gatewayUrl: "http://g" };
      const laneKey = ui.sessionLaneKey("integrator", authority);
      const member = { agentId: "a_integrator", sessionId: "s_integrator" };

      // 1. Held initial invoke("compact") from Composer: reservation exists immediately BEFORE
      //    invoke resolves, blocking Brief from overlapping on the same lane.
      const heldSubmitPromise = ui.runComposerCompact("integrator", authority, {}, "full", {
        text: "/compact",
        draftKey: 1,
        draftRevision: 1,
      });
      expect(heldSubmitPromise).not.toBeNull();
      await Promise.resolve();
      await Promise.resolve();
      expect(compactCids).toHaveLength(1);
      const cidHeldSubmit = compactCids[0]!;
      expect(ui.unresolvedCompactReservation(authority)?.clientCommandId).toBe(cidHeldSubmit);
      expect(ui.unresolvedCompactReservation(authority)?.status).toBe("pending");

      // Overlapping Brief call while initial invoke is still held MUST fail closed with zero 2nd invoke.
      await expect(
        compactLane(ui, "integrator", member, "http://g"),
      ).rejects.toBeInstanceOf(CompactUncertainError);
      expect(compactCids).toHaveLength(1);

      // Same-viewer disconnect + reconnect while initial invoke is held promotes reservation to
      // uncertain (preserving cidHeldSubmit) so neither Composer nor Brief can send a fresh ID.
      connected = false;
      await ui.store.refresh();
      connected = true;
      sourceGeneration = "gen-2";
      await ui.store.refresh();
      holdCompact.resolve?.({ ok: true, status: "pending", clientCommandId: cidHeldSubmit });
      await heldSubmitPromise;

      expect(ui.unresolvedCompactReservation(authority)?.clientCommandId).toBe(cidHeldSubmit);
      expect(ui.unresolvedCompactReservation(authority)?.status).toBe("uncertain");
      // Reservation-only snapshot must be referentially cached for useSyncExternalStore.
      const snap1 = ui.composerCompactRequest(laneKey);
      const snap2 = ui.composerCompactRequest(laneKey);
      expect(snap1).not.toBeNull();
      expect(Object.is(snap1, snap2)).toBe(true);
      expect(snap1?.outcome.kind).toBe("uncertain");

      // Neither Composer nor Brief can dispatch a fresh ID after reconnect.
      expect(
        ui.runComposerCompact("integrator", authority, {}, "full", {
          text: "/compact",
          draftKey: 1,
          draftRevision: 2,
        }),
      ).toBeNull();
      await expect(
        compactLane(ui, "integrator", member, "http://g"),
      ).rejects.toBeInstanceOf(CompactUncertainError);
      expect(compactCids).toHaveLength(1);

      // Correlated terminal receipt releases the reservation cleanly.
      ui.sessionStream.apply({
        session: laneKey,
        runtimeSessionId: "s_integrator",
        op: "queue_snapshot",
        seq: 0,
        revision: 0,
        commands: [],
      });
      ui.sessionStream.apply({
        session: laneKey,
        runtimeSessionId: "s_integrator",
        op: "command_receipt",
        sessionId: "s_integrator",
        commandId: "cmd_r5_1",
        clientId: cidHeldSubmit,
        commandKind: "harness.compact",
        callerId: "s_human",
        callerKind: "human",
        callerName: "Operator",
        callerSessionId: "s_human",
        state: "completed",
        revision: 1,
        seq: 1,
      });
      expect(ui.unresolvedCompactReservation(authority)).toBeNull();
      expect(ui.composerCompactRequest(laneKey)).toBeNull();

      // 2. Held compact_status poll + same-viewer reconnect (started from Brief):
      //    blocks overlapping Composer AND retains reservation across reconnect for both seats.
      compactBehavior = "pending";
      statusBehavior = "hold";
      const briefHeldPoll = compactLane(ui, "integrator", member, "http://g", undefined, {
        pollIntervalMs: 1,
      });
      await new Promise((resolve) => setTimeout(resolve, 15));
      expect(compactCids).toHaveLength(2);
      const cidHeldPoll = compactCids[1]!;
      expect(ui.unresolvedCompactReservation(authority)?.clientCommandId).toBe(cidHeldPoll);
      // Overlapping Composer call while Brief's status poll is held is blocked immediately.
      expect(
        ui.runComposerCompact("integrator", authority, {}, "full", {
          text: "/compact",
          draftKey: 1,
          draftRevision: 3,
        }),
      ).toBeNull();

      // Reconnect while compact_status is held -> reservation promoted to uncertain, blocks both seats.
      connected = false;
      await ui.store.refresh();
      holdStatus.resolve?.({ ok: true, status: "pending", clientCommandId: cidHeldPoll });
      await expect(briefHeldPoll).rejects.toThrow();
      connected = true;
      sourceGeneration = "gen-3";
      await ui.store.refresh();

      expect(ui.unresolvedCompactReservation(authority)?.clientCommandId).toBe(cidHeldPoll);
      expect(ui.unresolvedCompactReservation(authority)?.status).toBe("uncertain");
      const snapAfterPollDrop1 = ui.composerCompactRequest(laneKey);
      const snapAfterPollDrop2 = ui.composerCompactRequest(laneKey);
      expect(Object.is(snapAfterPollDrop1, snapAfterPollDrop2)).toBe(true);
      expect(
        ui.runComposerCompact("integrator", authority, {}, "full", {
          text: "/compact",
          draftKey: 1,
          draftRevision: 4,
        }),
      ).toBeNull();
      await expect(
        compactLane(ui, "integrator", member, "http://g"),
      ).rejects.toBeInstanceOf(CompactUncertainError);
      expect(compactCids).toHaveLength(2);

      // Release via correlated terminal receipt.
      ui.sessionStream.apply({
        session: laneKey,
        runtimeSessionId: "s_integrator",
        op: "command_receipt",
        sessionId: "s_integrator",
        commandId: "cmd_r5_2",
        clientId: cidHeldPoll,
        commandKind: "harness.compact",
        callerId: "s_human",
        callerKind: "human",
        callerName: "Operator",
        callerSessionId: "s_human",
        state: "completed",
        revision: 2,
        seq: 2,
      });
      expect(ui.unresolvedCompactReservation(authority)).toBeNull();

      // 3. Clean pre-write refusal positive: compact_status returns typed status="refused" ->
      //    releases reservation cleanly so Retry dispatches a fresh ID and succeeds.
      compactBehavior = "pending";
      statusBehavior = "refused";
      await expect(
        compactLane(ui, "integrator", member, "http://g", undefined, { pollIntervalMs: 1 }),
      ).rejects.toThrow("observe websocket disconnected for integrator");
      expect(compactCids).toHaveLength(3);
      expect(ui.unresolvedCompactReservation(authority)).toBeNull();
      expect(ui.composerCompactRequest(laneKey)).toBeNull();

      compactBehavior = "done";
      await compactLane(ui, "integrator", member, "http://g", undefined, { pollIntervalMs: 1 });
      expect(compactCids).toHaveLength(4);
      expect(compactCids[3]).not.toBe(compactCids[2]);
      expect(ui.unresolvedCompactReservation(authority)).toBeNull();
    } finally {
      ui.dispose();
    }
  });

  it("reserves shared exact lane for noted /compact <note> so Brief Compact cannot issue a second write while held or across reconnect", async () => {
    let connected = true;
    let sourceGeneration = "gen-1";
    const holdPrompt: { resolve: ((value: unknown) => void) | null } = { resolve: null };
    const compactCalls: string[] = [];
    const promptCalls: string[] = [];

    const { ctx } = fakeCtx({
      status: () => ({
        configured: true,
        connected,
        gatewayUrl: "http://g",
        writeAuthenticated: true,
        localOperatorName: "Supervisor",
        localOperatorProject: "default",
        sourceGeneration,
      }),
      members: () => ({ members: [{ name: "integrator", agentId: "a_integrator", sessionId: "s_integrator", agent: "claude", presence: "online" }] }),
      runtimes: () => ({ runtimes: [{ agentId: "a_integrator", runtimeId: "s_integrator", active: true, harness: "claude", transport: "pty", presence: "online" }] }),
      prompt: (args: Record<string, unknown>) => {
        promptCalls.push(String(args.clientMessageId ?? ""));
        return new Promise((resolve) => {
          holdPrompt.resolve = resolve;
        });
      },
      compact: (args: Record<string, unknown>) => {
        compactCalls.push(String(args.clientCommandId ?? ""));
        return { ok: true, status: "done", clientCommandId: String(args.clientCommandId ?? "") };
      },
    });
    const ui = new NexusUi(ctx);
    try {
      await ui.store.refresh();
      const authority = { agentId: "a_integrator", sessionId: "s_integrator", gatewayUrl: "http://g" };
      const laneKey = ui.sessionLaneKey("integrator", authority);
      const member = { agentId: "a_integrator", sessionId: "s_integrator" };

      // Hold a noted `/compact keep plan` prompt in flight.
      const notedPromise = ui.runComposerCompact("integrator", authority, { note: "keep plan" }, "full", {
        text: "/compact keep plan",
        draftKey: 1,
        draftRevision: 1,
      });
      expect(notedPromise).not.toBeNull();
      await Promise.resolve();
      await Promise.resolve();
      expect(promptCalls).toHaveLength(1);
      expect(ui.unresolvedCompactReservation(authority)?.status).toBe("pending");

      // Clicking Brief Compact while noted prompt is held MUST be fenced (zero compact invoke!).
      await expect(
        compactLane(ui, "integrator", member, "http://g"),
      ).rejects.toBeInstanceOf(CompactUncertainError);
      expect(compactCalls).toHaveLength(0);

      // Disconnect + reconnect while noted prompt is held promotes reservation to uncertain,
      // keeping both Brief and Composer fenced across reconnect.
      connected = false;
      await ui.store.refresh();
      connected = true;
      sourceGeneration = "gen-2";
      await ui.store.refresh();
      holdPrompt.resolve?.({ ok: true });
      await notedPromise;

      const resAfterDrop = ui.unresolvedCompactReservation(authority);
      expect(resAfterDrop?.status).toBe("uncertain");
      expect(resAfterDrop?.clientCommandId).toBe(promptCalls[0]);
      await expect(
        compactLane(ui, "integrator", member, "http://g"),
      ).rejects.toBeInstanceOf(CompactUncertainError);
      expect(compactCalls).toHaveLength(0);

      // Unrelated manual compaction BEFORE caller-owned prompt admission MUST NOT bind or release.
      ui.sessionStream.apply({
        session: laneKey,
        runtimeSessionId: "s_integrator",
        op: "compaction_state",
        state: "active",
        compaction: {
          operationId: "cmp_before_admission",
          phase: "started",
          source: "claude",
          trigger: "manual",
        },
      });
      ui.sessionStream.apply({
        session: laneKey,
        runtimeSessionId: "s_integrator",
        op: "compaction_state",
        state: "completed",
        compaction: {
          operationId: "cmp_before_admission",
          phase: "ended",
          source: "claude",
          trigger: "manual",
        },
      });
      expect(ui.unresolvedCompactReservation(authority)?.status).toBe("uncertain");

      // After reconnect, real Gateway->observe.py events deliver `queue_snapshot` and
      // `command_receipt` (`harness.prompt`, `completed`). That proves prompt delivery,
      // NOT that native compaction ended. Both seats MUST remain fenced!
      ui.sessionStream.apply({
        session: laneKey,
        runtimeSessionId: "s_integrator",
        op: "queue_snapshot",
        correlationCurrent: true,
        queueSequence: 1,
        queueRevision: 1,
        commands: [
          {
            commandId: "cmd_noted_1",
            clientMessageId: promptCalls[0]!,
            sessionId: "s_integrator",
            text: "/compact keep plan",
            state: "queued",
            createdAt: 1000,
            correlationOwned: true,
            sequence: 1,
            revision: 1,
          },
        ],
      });
      ui.sessionStream.apply({
        session: laneKey,
        runtimeSessionId: "s_integrator",
        op: "command_receipt",
        sessionId: "s_integrator",
        commandId: "cmd_noted_1",
        clientId: promptCalls[0]!,
        commandKind: "harness.prompt",
        callerId: "s_human",
        callerKind: "human",
        callerName: "Operator",
        callerSessionId: "s_human",
        state: "completed",
        result: { delivered: true },
        revision: 2,
        seq: 2,
      });
      // A subsequent empty queue_snapshot (normal once the prompt leaves the active queue)
      // still preserves fence AND remembers caller-owned prompt admission.
      ui.sessionStream.apply({
        session: laneKey,
        runtimeSessionId: "s_integrator",
        op: "queue_snapshot",
        correlationCurrent: true,
        queueSequence: 3,
        queueRevision: 3,
        commands: [],
      });
      expect(ui.unresolvedCompactReservation(authority)?.status).toBe("uncertain");
      await expect(
        compactLane(ui, "integrator", member, "http://g"),
      ).rejects.toBeInstanceOf(CompactUncertainError);
      expect(compactCalls).toHaveLength(0);

      // Unbound ended, recovered snapshot (`compactionStartObserved: false`), and auto compaction
      // episodes (real observe.py shape — NO clientCommandId) MUST NOT bind or release.
      ui.sessionStream.apply({
        session: laneKey,
        runtimeSessionId: "s_integrator",
        op: "compaction_state",
        state: "completed",
        compaction: {
          operationId: "cmp_unrelated_ended",
          phase: "ended",
          source: "claude",
          trigger: "manual",
        },
      });
      ui.sessionStream.apply({
        session: laneKey,
        runtimeSessionId: "s_integrator",
        op: "compaction_state",
        state: "active",
        compactionStartObserved: false,
        compaction: {
          operationId: "cmp_recovered_snapshot",
          phase: "started",
          source: "claude",
          trigger: "manual",
        },
      });
      ui.sessionStream.apply({
        session: laneKey,
        runtimeSessionId: "s_integrator",
        op: "compaction_state",
        state: "completed",
        compaction: {
          operationId: "cmp_recovered_snapshot",
          phase: "ended",
          source: "claude",
          trigger: "manual",
        },
      });
      ui.sessionStream.apply({
        session: laneKey,
        runtimeSessionId: "s_integrator",
        op: "compaction_state",
        state: "active",
        compaction: {
          operationId: "cmp_auto",
          phase: "started",
          source: "claude",
          trigger: "auto",
        },
      });
      ui.sessionStream.apply({
        session: laneKey,
        runtimeSessionId: "s_integrator",
        op: "compaction_state",
        state: "completed",
        compaction: {
          operationId: "cmp_auto",
          phase: "ended",
          source: "claude",
          trigger: "auto",
        },
      });
      expect(ui.unresolvedCompactReservation(authority)?.status).toBe("uncertain");

      // Reviewer R8 HOLD control: delivery is NOT command-to-episode ownership.
      // An unbound noted-compact reservation after reconnect MUST NOT guess/adopt
      // an arbitrary manual compaction episode without explicit command-to-episode proof,
      // even after caller-owned prompt admission/delivery.
      ui.sessionStream.apply({
        session: laneKey,
        runtimeSessionId: "s_integrator",
        op: "compaction_state",
        state: "active",
        compaction: {
          operationId: "cmp_unrelated_native_b",
          phase: "started",
          source: "claude",
          trigger: "manual",
        },
      });
      expect(ui.unresolvedCompactReservation(authority)?.status).toBe("uncertain");
      expect(ui.unresolvedCompactReservation(authority)?.episode).toBeUndefined();
      ui.sessionStream.apply({
        session: laneKey,
        runtimeSessionId: "s_integrator",
        op: "compaction_state",
        state: "completed",
        compaction: {
          operationId: "cmp_unrelated_native_b",
          phase: "ended",
          source: "claude",
          trigger: "manual",
        },
      });
      // Unrelated native B ending MUST leave A fenced on BOTH Composer and Brief!
      expect(ui.unresolvedCompactReservation(authority)?.status).toBe("uncertain");
      await expect(
        compactLane(ui, "integrator", member, "http://g"),
      ).rejects.toBeInstanceOf(CompactUncertainError);
      expect(
        ui.runComposerCompact("integrator", authority, { note: "second" }, "full", {
          text: "/compact second",
          draftKey: 2,
          draftRevision: 1,
        }),
      ).toBeNull();
    } finally {
      ui.dispose();
    }
  });

  it("queued noted prompt A stays fenced when unrelated native manual B starts and ends across reconnect", async () => {
    let connected = true;
    let sourceGeneration = "gen-1";
    const promptCalls: string[] = [];
    const { ctx } = fakeCtx({
      status: () => ({
        connected,
        gatewayUrl: "http://g",
        writeAuthenticated: true,
        localOperatorName: "Supervisor",
        localOperatorProject: "default",
        sourceGeneration,
      }),
      members: () => ({ members: [{ name: "integrator", agentId: "a_integrator", sessionId: "s_integrator", agent: "claude", presence: "online" }] }),
      runtimes: () => ({ runtimes: [{ agentId: "a_integrator", runtimeId: "s_integrator", active: true, harness: "claude", transport: "pty", presence: "online" }] }),
      prompt: (args: Record<string, unknown>) => {
        promptCalls.push(String(args.clientMessageId ?? ""));
        return { ok: true };
      },
    });
    const ui = new NexusUi(ctx);
    try {
      await ui.store.refresh();
      const authority = { agentId: "a_integrator", sessionId: "s_integrator", gatewayUrl: "http://g" };
      const laneKey = ui.sessionLaneKey("integrator", authority);
      const member = { agentId: "a_integrator", sessionId: "s_integrator" };

      const noted = ui.runComposerCompact("integrator", authority, { note: "keep summary" }, "full", {
        text: "/compact keep summary",
        draftKey: 1,
        draftRevision: 1,
      });
      expect(noted).not.toBeNull();
      await noted;
      expect(promptCalls).toHaveLength(1);

      // Disconnect + reconnect while noted prompt A is ONLY queued (never bound to an episode).
      connected = false;
      await ui.store.refresh();
      connected = true;
      sourceGeneration = "gen-2";
      await ui.store.refresh();

      ui.sessionStream.apply({
        session: laneKey,
        runtimeSessionId: "s_integrator",
        op: "queue_snapshot",
        correlationCurrent: true,
        queueSequence: 1,
        queueRevision: 1,
        commands: [
          {
            commandId: "cmd_queued_a",
            clientMessageId: promptCalls[0]!,
            sessionId: "s_integrator",
            text: "/compact keep summary",
            state: "queued",
            createdAt: 1000,
            correlationOwned: true,
            sequence: 1,
            revision: 1,
          },
        ],
      });

      // Separate native /compact B starts and finishes while A is still queued.
      ui.sessionStream.apply({
        session: laneKey,
        runtimeSessionId: "s_integrator",
        op: "compaction_state",
        state: "active",
        compaction: {
          operationId: "cmp_native_b",
          phase: "started",
          source: "claude",
          trigger: "manual",
        },
      });
      ui.sessionStream.apply({
        session: laneKey,
        runtimeSessionId: "s_integrator",
        op: "compaction_state",
        state: "completed",
        compaction: {
          operationId: "cmp_native_b",
          phase: "ended",
          source: "claude",
          trigger: "manual",
        },
      });

      // A MUST remain fenced on both seats and unbound.
      expect(ui.unresolvedCompactReservation(authority)?.status).toBe("uncertain");
      expect(ui.unresolvedCompactReservation(authority)?.episode).toBeUndefined();
      await expect(
        compactLane(ui, "integrator", member, "http://g"),
      ).rejects.toBeInstanceOf(CompactUncertainError);
    } finally {
      ui.dispose();
    }
  });

  it("preserves bound noted-compact episode and refusal guards across reconnect without clientCommandId", async () => {
    let connected = true;
    let sourceGeneration = "gen-1";
    const promptCalls: string[] = [];
    const { ctx } = fakeCtx({
      status: () => ({
        connected,
        gatewayUrl: "http://g",
        writeAuthenticated: true,
        localOperatorName: "Supervisor",
        localOperatorProject: "default",
        sourceGeneration,
      }),
      members: () => ({ members: [{ name: "integrator", agentId: "a_integrator", sessionId: "s_integrator", agent: "claude", presence: "online" }] }),
      runtimes: () => ({ runtimes: [{ agentId: "a_integrator", runtimeId: "s_integrator", active: true, harness: "claude", transport: "pty", presence: "online" }] }),
      prompt: (args: Record<string, unknown>) => {
        promptCalls.push(String(args.clientMessageId ?? ""));
        return { ok: true };
      },
    });
    const ui = new NexusUi(ctx);
    try {
      await ui.store.refresh();
      const authority = { agentId: "a_integrator", sessionId: "s_integrator", gatewayUrl: "http://g" };
      const laneKey = ui.sessionLaneKey("integrator", authority);

      // 1. Episode bound BEFORE disconnect survives reconnect and releases on keyed refusal (not uncertain clear or unrelated).
      const firstNoted = ui.runComposerCompact("integrator", authority, { note: "keep types" }, "full", {
        text: "/compact keep types",
        draftKey: 1,
        draftRevision: 1,
      });
      expect(firstNoted).not.toBeNull();
      await firstNoted;
      expect(promptCalls).toHaveLength(1);
      ui.sessionStream.apply({
        session: laneKey,
        runtimeSessionId: "s_integrator",
        op: "queue_transition",
        correlationCurrent: true,
        command: {
          commandId: "cmd_bound_1",
          clientMessageId: promptCalls[0]!,
          sessionId: "s_integrator",
          text: "/compact keep types",
          state: "queued",
          createdAt: 1000,
          correlationOwned: true,
          sequence: 1,
          revision: 1,
        },
      });
      ui.sessionStream.apply({
        session: laneKey,
        runtimeSessionId: "s_integrator",
        op: "compaction_state",
        state: "active",
        compaction: {
          operationId: "cmp_bound_1",
          phase: "started",
          source: "claude",
          trigger: "manual",
        },
      });
      expect(ui.unresolvedCompactReservation(authority)?.episode).toEqual({
        operationId: "cmp_bound_1",
        source: "claude",
      });

      // Disconnect + reconnect preserves the bound episode on the uncertain reservation.
      connected = false;
      await ui.store.refresh();
      connected = true;
      sourceGeneration = "gen-2";
      await ui.store.refresh();
      expect(ui.unresolvedCompactReservation(authority)?.status).toBe("uncertain");
      expect(ui.unresolvedCompactReservation(authority)?.episode).toEqual({
        operationId: "cmp_bound_1",
        source: "claude",
      });

      // Unrelated episode clear and uncertain clear on bound episode both keep fence intact.
      ui.sessionStream.apply({
        session: laneKey,
        runtimeSessionId: "s_integrator",
        op: "compaction_state",
        state: "cleared",
        reason: "cleared",
        detail: "Other refusal",
        compaction: { operationId: "cmp_other", phase: "cleared", source: "claude" },
      });
      ui.sessionStream.apply({
        session: laneKey,
        runtimeSessionId: "s_integrator",
        op: "compaction_state",
        state: "cleared",
        reason: "cleared",
        detail: "disconnect while compacting",
        compaction: { operationId: "cmp_bound_1", phase: "cleared", source: "claude" },
      });
      expect(ui.unresolvedCompactReservation(authority)?.status).toBe("uncertain");

      // Non-uncertain keyed refusal for the bound episode (NO clientCommandId) releases!
      ui.sessionStream.apply({
        session: laneKey,
        runtimeSessionId: "s_integrator",
        op: "compaction_state",
        state: "cleared",
        reason: "cleared",
        detail: "Not enough messages to compact",
        compaction: { operationId: "cmp_bound_1", phase: "cleared", source: "claude" },
      });
      expect(ui.unresolvedCompactReservation(authority)).toBeNull();

      // 2. Disconnect BEFORE compaction starts:
      //    (a) non-uncertain harness.prompt refusal releases cleanly;
      //    (b) uncertain (-32011) harness.prompt failure stays fenced.
      const secondNoted = ui.runComposerCompact("integrator", authority, { note: "keep diff" }, "full", {
        text: "/compact keep diff",
        draftKey: 1,
        draftRevision: 2,
      });
      expect(secondNoted).not.toBeNull();
      await secondNoted;
      expect(promptCalls).toHaveLength(2);
      connected = false;
      await ui.store.refresh();
      connected = true;
      sourceGeneration = "gen-3";
      await ui.store.refresh();
      expect(ui.unresolvedCompactReservation(authority)?.status).toBe("uncertain");

      ui.sessionStream.apply({
        session: laneKey,
        runtimeSessionId: "s_integrator",
        op: "queue_snapshot",
        correlationCurrent: true,
        queueSequence: 2,
        queueRevision: 2,
        commands: [
          {
            commandId: "cmd_refused_2",
            clientMessageId: promptCalls[1]!,
            sessionId: "s_integrator",
            text: "/compact keep diff",
            state: "queued",
            createdAt: 2000,
            correlationOwned: true,
            sequence: 2,
            revision: 2,
          },
        ],
      });
      ui.sessionStream.apply({
        session: laneKey,
        runtimeSessionId: "s_integrator",
        op: "command_receipt",
        sessionId: "s_integrator",
        commandId: "cmd_refused_2",
        clientId: promptCalls[1]!,
        commandKind: "harness.prompt",
        callerId: "s_human",
        callerKind: "human",
        callerName: "Operator",
        callerSessionId: "s_human",
        state: "failed",
        error: { code: 400, message: "Prompt refused by harness" },
        revision: 3,
        seq: 3,
      });
      expect(ui.unresolvedCompactReservation(authority)).toBeNull();

      const thirdNoted = ui.runComposerCompact("integrator", authority, { note: "keep tests" }, "full", {
        text: "/compact keep tests",
        draftKey: 1,
        draftRevision: 3,
      });
      expect(thirdNoted).not.toBeNull();
      await thirdNoted;
      expect(promptCalls).toHaveLength(3);
      connected = false;
      await ui.store.refresh();
      connected = true;
      sourceGeneration = "gen-4";
      await ui.store.refresh();
      expect(ui.unresolvedCompactReservation(authority)?.status).toBe("uncertain");

      ui.sessionStream.apply({
        session: laneKey,
        runtimeSessionId: "s_integrator",
        op: "queue_snapshot",
        correlationCurrent: true,
        queueSequence: 3,
        queueRevision: 3,
        commands: [
          {
            commandId: "cmd_uncertain_3",
            clientMessageId: promptCalls[2]!,
            sessionId: "s_integrator",
            text: "/compact keep tests",
            state: "queued",
            createdAt: 3000,
            correlationOwned: true,
            sequence: 3,
            revision: 3,
          },
        ],
      });
      ui.sessionStream.apply({
        session: laneKey,
        runtimeSessionId: "s_integrator",
        op: "command_receipt",
        sessionId: "s_integrator",
        commandId: "cmd_uncertain_3",
        clientId: promptCalls[2]!,
        commandKind: "harness.prompt",
        callerId: "s_human",
        callerKind: "human",
        callerName: "Operator",
        callerSessionId: "s_human",
        state: "failed",
        error: { code: -32011, message: "delivery outcome unknown" },
        revision: 4,
        seq: 4,
      });
      expect(ui.unresolvedCompactReservation(authority)?.status).toBe("uncertain");
    } finally {
      ui.dispose();
    }
  });
});
