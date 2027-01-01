// @vitest-environment jsdom
import { rosterFixture } from "./rosterFixture";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { parseAskUserMarker } from "@/ui/features/chat/askUser/askUserModel";
import { ASK_USER_ELEMENT_TYPE, askUserElementType } from "@/ui/features/chat/askUser/AskUserElement";
import { registerInteractiveElementType } from "@/ui/features/chat/interactive/interactiveElementRegistry";
import type { BridgeLiveTransport } from "./bridgeChatReader";
import { makeConversation } from "./components/Conversation";
import type { PluginContext } from "./plugin-api";
import { NexusUi } from "./runtime";

vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({ listProviders: async () => ({ groups: [] }) }),
}));

let unregisterAskUser: (() => void) | null = null;

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  localStorage.clear();
  unregisterAskUser = registerInteractiveElementType(ASK_USER_ELEMENT_TYPE, askUserElementType);
});

afterEach(() => {
  cleanup();
  unregisterAskUser?.();
  unregisterAskUser = null;
  vi.unstubAllGlobals();
  localStorage.clear();
});

function makeBridgeTransport(opts?: { slowCompact?: boolean; headedClaude?: boolean; mutate?: (request: Record<string, unknown>) => unknown; queue?: () => Record<string, unknown>; historyTurns?: readonly Record<string, unknown>[] }) {
  let listener: Parameters<BridgeLiveTransport["onEvent"]>[0] | null = null;
  let currentStatus: {
    available: boolean;
    reason?: string;
    daemonBootId?: string;
    capabilities?: readonly string[];
  } = {
    available: false,
    capabilities: [],
  };
  const requests: Array<{ method: string; params: Record<string, unknown> }> = [];

  const transport: BridgeLiveTransport = {
    async status() {
      return currentStatus;
    },
    onEvent(cb) {
      listener = cb;
      return () => {
        if (listener === cb) listener = null;
      };
    },
    async request(method, params = {}) {
      const recParams = params as Record<string, unknown>;
      requests.push({ method, params: recParams });
      if (opts?.slowCompact && method === "session.compact") {
        return { ok: false as const, kind: "unknown", error: "Local Nexus did not answer" };
      }
      if (opts?.slowCompact && method === "live.command.status") {
        const running = requests.filter(r => r.method === method).length < 2;
        return { ok: true as const, result: { ok: true, callId: recParams.callId, found: true, outcome: {
          callId: recParams.callId, ok: true, status: running ? "running" : "done",
          ...(!running ? { result: { started: true } } : {}),
        } } };
      }
      if (method === "core.query") {
        if (recParams.method === "whoami") {
          return { ok: true as const, result: { name: "operator", project: "main", nodeId: "node_local_1" } };
        }
        if (recParams.method === "agents.roster") {
          return {
            ok: true as const,
            result: {
              livePosition: { bootId: "boot_1", liveSeq: 1 },
              agents: [
                {
                  agentId: "a_1",
                  name: "worker",
                  sessionId: "s_1",
                  ...(opts?.headedClaude ? { harness: "claude", mode: "headed" } : { harness: "codex" }),
                  kind: "agent",
                  presence: "online",
                },
              ],
            },
          };
        }
        if (recParams.method === "session.history") {
          return {
            ok: true as const,
            result: {
              sessionId: "s_1",
              agentId: "a_1",
              recordingSource: "pact",
              livePosition: { bootId: "boot_1", liveSeq: 1 },
              turns: opts?.historyTurns ?? [],
              lastRecordedStep: opts?.historyTurns?.length ?? 0,
              hasMore: false,
            },
          };
        }
        if (recParams.method === "questions.pending") {
          return { ok: true as const, result: { items: [] } };
        }
        if (recParams.method === "local.sessionQueue.mutate") {
          const { request } = recParams.params as { request: Record<string, unknown> };
          return { ok: true as const, result: opts?.mutate?.(request) };
        }
        if (recParams.method === "local.sessionQueue.read") {
          return { ok: true as const, result: opts?.queue?.() ?? { commands: [], seq: 0, revision: 0 } };
        }
        if (recParams.method === "local.daemon.sendNowCapability") {
          return { ok: true as const, result: { available: true } };
        }
        if (recParams.method === "send_now") {
          return { ok: true as const, result: { sessionId: "s_1", sent: true } };
        }
        return { ok: true as const, result: {} };
      }
      if (method === "live.command") {
        return { ok: true as const, result: { ok: true, status: "done", result: { accepted: true } } };
      }
      if (method === "live.subscribe") {
        return {
          ok: true as const,
          result: { ok: true, subscriptionId: "sub_1", livePosition: { bootId: "boot_1", liveSeq: 1 } },
        };
      }
      return { ok: true as const, result: { ok: true } };
    },
  };

  return {
    transport,
    requests,
    emit(event: Parameters<Parameters<BridgeLiveTransport["onEvent"]>[0]>[0]) {
      listener?.(event);
    },
    piece(liveSeq: number, pieceKind: string, payload: Record<string, unknown>, sessionId = "s_1", bootId = "boot_1", snapshotBackfill = false) {
      listener?.({ type: "event", event: "live.piece", data: {
        bootId, liveSeq, agentId: "a_1", sessionId, step: 1, snapshotBackfill,
        data: { pieceKind, turnId: liveSeq <= 10 ? "first" : "next", payload },
      } });
    },
    input(clientMessageId: string) {
      listener?.({ type: "event", event: "live.piece", data: {
        bootId: "boot_1", liveSeq: 3, agentId: "a_1", sessionId: "s_1", step: 1,
        data: { pieceKind: "user_input", turnId: "turn", clientMessageId, payload: { text: "Question" } },
      } });
    },
    connect() {
      currentStatus = {
        available: true,
        daemonBootId: "boot_1",
        capabilities: ["agents", "history", "live_wal", "send", "operator_proof"],
      };
      listener?.({ type: "status", status: currentStatus });
    },
  };
}

function makeCtx(invoke: ReturnType<typeof vi.fn>): PluginContext {
  return {
    manifest: { id: "lens.nexus", version: "0.0.1" },
    nexus: rosterFixture(),
    backend: { invoke },
    surfaces: { bind: vi.fn() },
    commands: { bind: vi.fn() },
    rail: { bind: vi.fn() },
    projectIntegrations: { bind: vi.fn() },
    plugins: { bind: vi.fn() },
    nav: { openSurface: vi.fn() },
    events: { on: () => () => {} },
    storage: { get: (_key: string, fallback: unknown) => fallback, set: vi.fn() },
    chatPlane: createChatPlaneContract(),
    fail: vi.fn(),
  } as unknown as PluginContext;
}

function forceStoreState(
  ui: NexusUi,
  patch: Partial<{
    gatewayUrl: string;
    recordingMode: "gateway" | "bridge";
    connected: boolean;
    gatewayOffline: boolean;
    writeAuthenticated: boolean;
    node?: string;
    includeMember?: boolean;
    replacingPublishedAuthority?: boolean;
  }>,
) {
  const members =
    patch.includeMember === false
      ? []
      : [
          {
            name: "worker",
            agentId: "a_1",
            sessionId: "s_1",
            agent: "codex",
            kind: "agent",
            presence: "online",
            ...(patch.node ? { node: patch.node, remote: true } : {}),
          },
        ];
  const storeInternal = ui.store as unknown as {
    commitChanged: (next: Record<string, unknown>, options?: { rosterRead?: boolean }) => void;
  };
  if (patch.replacingPublishedAuthority !== undefined) {
    Object.defineProperty(ui.store, "replacingPublishedAuthority", {
      configurable: true,
      get: () => patch.replacingPublishedAuthority === true,
    });
  }
  storeInternal.commitChanged(
    {
      loading: false,
      gatewayOffline: patch.gatewayOffline ?? false,
      status: {
        configured: true,
        connected: patch.connected ?? true,
        gatewayUrl: patch.gatewayUrl ?? "bridge://local",
        recordingMode: patch.recordingMode ?? "bridge",
        writeAuthenticated: patch.writeAuthenticated ?? false,
        localOperatorName: "operator",
        localOperatorProject: "main",
        nodeId: "node_local_1",
      },
      members,
      runtimes: [],
      threads: [],
      errors: {},
    },
    { rosterRead: true },
  );
}

describe("local bridge compact, ask-user, and signed-out banner without Gateway auth", () => {
  it("edits, reorders, redirects and cancels on the captured local queue and rejects a different receipt", async () => {
    for (const feature of ["agents", "history", "send"]) localStorage.setItem("lens.bridge." + feature, "1");
    let seq = 1;
    let mismatch = false;
    const commands = ["first", "second", "third"].map(commandId => ({
      commandId, text: commandId, sessionId: "s_1", state: "queued", revision: 1, seq: 1, createdAt: 1,
    }));
    const bridge = makeBridgeTransport({
      queue: () => ({ sessionId: "s_1", seq, revision: seq, commands: [...commands] }),
      mutate: request => {
        expect(request).toMatchObject({ agentId: "a_1", expectedSessionId: "s_1" });
        const row = commands.find(c => c.commandId === request.commandId);
        if (row) {
          expect(request.expectedRevision).toBe(row.revision);
          if (request.action === "edit") row.text = String(request.text);
          row.revision++;
        } else {
          expect(request.commandIds).toEqual(["third", "second", "first"]);
          commands.reverse();
          commands.forEach(command => command.revision++);
        }
        return { status: 200, body: {
          clientMutationId: mismatch ? "other" : request.clientMutationId,
          commandId: request.commandId, sessionId: "s_1", revision: row?.revision, seq: ++seq,
          state: request.action === "cancel" ? "cancelled" : "queued", steerCapability: "native_steer",
        } };
      },
    });
    Object.defineProperty(window, "lensElectron", { configurable: true, value: { bridgeLive: bridge.transport } });
    const invoke = vi.fn(async () => ({ ok: true }));
    const ui = new NexusUi(makeCtx(invoke));
    const lane = { agentId: "a_1", sessionId: "s_1", gatewayUrl: "bridge://local" };
    try {
      bridge.connect();
      await vi.waitFor(() => expect(ui.usesBridgeQueue(lane)).toBe(true));
      await ui.refreshQueueProjection("worker", lane);
      const messages = () => ui.queueProjection("worker", lane).messages;
      await ui.mutateQueue("worker", "edit", { commandId: "first", expectedRevision: 1, text: "changed" }, lane);
      expect(messages()[0].content).toBe("changed");
      await ui.mutateQueue("worker", "reorder", { commandIds: ["third", "second", "first"],
        expectedRevisions: commands.map(({ commandId, revision }) => ({ commandId, revision })) }, lane);
      expect(messages().map(m => m.content)).toEqual(["third", "second", "changed"]);
      await ui.mutateQueue("worker", "redirect_now", { commandId: "third", expectedRevision: 2 }, lane);
      expect(messages()[0].mode).toBe("redirect");
      await ui.mutateQueue("worker", "cancel", { commandId: "second", expectedRevision: 2 }, lane);
      expect(messages().map(m => m.content)).toEqual(["third", "changed"]);
      mismatch = true;
      await expect(ui.mutateQueue("worker", "cancel", { commandId: "first", expectedRevision: 3 }, lane))
        .rejects.toThrow(/did not confirm/);
      expect(messages()).toHaveLength(2);
      expect(invoke).not.toHaveBeenCalledWith("queue_mutate", expect.anything());
    } finally {
      ui.dispose();
    }
  });

  it("refreshes the captured queue once after a stale reorder and keeps the refusal without replay", async () => {
    for (const feature of ["agents", "history", "send"]) localStorage.setItem("lens.bridge." + feature, "1");
    const error = "one or more command revisions changed";
    const bridge = makeBridgeTransport({
      mutate: request => ({ status: 409, body: { clientMutationId: request.clientMutationId, error } }),
      queue: () => ({
        sessionId: "s_1", seq: 3, revision: 3,
        commands: ["first", "second"].map(commandId => ({
          commandId, sessionId: "s_1", text: commandId, state: "queued", seq: 3, revision: 2, createdAt: 1,
        })),
      }),
    });
    Object.defineProperty(window, "lensElectron", { configurable: true, value: { bridgeLive: bridge.transport } });
    const invoke = vi.fn(async () => ({ ok: true }));
    const ui = new NexusUi(makeCtx(invoke));
    const lane = { agentId: "a_1", sessionId: "s_1", gatewayUrl: "bridge://local" };
    try {
      bridge.connect();
      await vi.waitFor(() => expect(ui.usesBridgeQueue(lane)).toBe(true));
      const before = bridge.requests.length;
      await expect(ui.mutateQueue("worker", "reorder", {
        commandIds: ["second", "first"],
        expectedRevisions: ["second", "first"].map(commandId => ({ commandId, revision: 1 })),
      }, lane)).rejects.toThrow(error);
      const calls = bridge.requests.slice(before).filter(r =>
        r.params.method === "local.sessionQueue.mutate" || r.params.method === "local.sessionQueue.read");
      expect(calls.map(r => r.params.method)).toEqual(["local.sessionQueue.mutate", "local.sessionQueue.read"]);
      expect(calls[1].params.params).toMatchObject({ agentId: "a_1", expectedSessionId: "s_1" });
      expect(ui.queueProjection("worker", lane).messages.map(m => m.content)).toEqual(["first", "second"]);
      expect(invoke).not.toHaveBeenCalledWith("queue_mutate", expect.anything());
    } finally {
      ui.dispose();
    }
  });

  it("keeps an answered prompt clear across unowned and owned completed snapshots and reload", async () => {
    for (const feature of ["agents", "history", "send"]) localStorage.setItem("lens.bridge." + feature, "1");
    const lane = { agentId: "a_1", sessionId: "s_1", gatewayUrl: "bridge://local" };
    let owned = false;
    for (const reload of [false, true]) {
      const bridge = makeBridgeTransport({
        headedClaude: true,
        queue: () => ({ sessionId: "s_1", seq: 7, revision: 7, commands: [{
          commandId: "durable", clientMessageId: "client", sessionId: "s_1", seq: 7, revision: 3,
          state: "completed", text: "Question", nativeQueued: false, correlationOwned: owned, createdAt: 1,
        }] }),
        historyTurns: [{
          turnId: "turn", status: "finalized", firstStep: 1, lastStep: 2, startedAt: 1, finalizedAt: 3,
          messages: ["Question", "Answer"].map((text, ordinal) => ({
            id: "message" + ordinal, ordinal, role: ordinal ? "assistant" : "user", createdAt: ordinal + 1,
            blocks: [{ blockId: "block" + ordinal, type: "text", text, stepNumber: ordinal + 1, finished: true, createdAt: ordinal + 1 }],
          })),
        }],
      });
      Object.defineProperty(window, "lensElectron", { configurable: true, value: { bridgeLive: bridge.transport } });
      const ui = new NexusUi(makeCtx(vi.fn(async () => ({ ok: true }))));
      try {
        bridge.connect();
        await vi.waitFor(() => expect(ui.usesBridgeQueue(lane)).toBe(true));
        const close = ui.subscribeBridgeLiveSession(lane.agentId, lane.sessionId, () => {});
        const pending = () => ui.queueProjection("worker", lane).messages;
        if (!reload) {
          ui.markQueueSaving("worker", "Question", "client", lane);
          expect(pending()).toHaveLength(1);
        }
        await ui.bootstrapSession("worker", lane.sessionId, true, lane);
        expect(ui.sessionConversationRows("worker", "operator", lane).map(row => row.body)).toContain("Answer");
        if (!reload) {
          expect(pending()).toEqual([]);
          owned = true;
          const refreshed = vi.fn();
          const stop = ui.watchBridgeQueue("worker", lane, refreshed);
          try {
            await vi.waitFor(() => expect(refreshed).toHaveBeenCalled());
          } finally {
            stop();
          }
        }
        expect(bridge.requests.filter(request => request.params.method === "local.sessionQueue.read").length)
          .toBeGreaterThanOrEqual(reload ? 1 : 2);
        expect(pending()).toEqual([]);
        expect(bridge.requests.some(request => request.method === "live.command")).toBe(false);
        close();
      } finally {
        ui.dispose();
      }
    }
  });

  it("retires a provider warning on fresh answer text in the same live chat and ignores replay", async () => {
    for (const feature of ["agents", "history", "send"]) localStorage.setItem("lens.bridge." + feature, "1");
    const lane = { agentId: "a_1", sessionId: "s_1", gatewayUrl: "bridge://local" };
    const bridge = makeBridgeTransport({ headedClaude: true });
    Object.defineProperty(window, "lensElectron", { configurable: true, value: { bridgeLive: bridge.transport } });
    const ui = new NexusUi(makeCtx(vi.fn(async () => ({ ok: true }))));
    try {
      bridge.connect();
      await vi.waitFor(() => expect(ui.usesBridgeQueue(lane)).toBe(true));
      const release = ui.retainSessionObserver("worker", lane.sessionId, lane);
      const warning = () => ui.sessionStream.getSnapshot(ui.sessionLaneKey("worker", lane)).providerTurnFailure;
      const failure = { kind: "proxy_error", stage: "failed", midStream: true, clientMessageId: "original" };
      bridge.piece(10, "delivery_status", failure);
      expect(warning()?.clientMessageId).toBe("original");
      bridge.piece(9, "text", { text: "Old answer" });
      bridge.piece(50, "text", { text: "Backfill" }, lane.sessionId, "boot_1", true);
      bridge.piece(11, "turn_start", {});
      bridge.piece(12, "tool_use", { text: "Work" });
      bridge.piece(13, "assistant_text", { delta: " " });
      bridge.piece(14, "text", { text: "Other chat" }, "other");
      bridge.piece(15, "text", { text: "Old boot" }, lane.sessionId, "old");
      expect(warning()?.clientMessageId).toBe("original");
      bridge.piece(16, "assistant_text", { delta: "New answer" });
      expect(warning()).toBeNull();
      bridge.piece(10, "delivery_status", failure);
      expect(warning()).toBeNull();
      release();
      await Promise.resolve();
      const releaseAgain = ui.retainSessionObserver("worker", lane.sessionId, lane);
      bridge.piece(10, "delivery_status", failure);
      expect(warning()).toBeNull();
      bridge.piece(51, "delivery_status", failure, lane.sessionId, "boot_1", true);
      expect(warning()).toBeNull();
      bridge.piece(17, "delivery_status", { ...failure, clientMessageId: "next" });
      expect(warning()?.clientMessageId).toBe("next");
      releaseAgain();
    } finally {
      ui.dispose();
    }
  });

  it("retires only the exact native queued input on a live or recorded turn or an observed tray departure", async () => {
    for (const feature of ["agents", "history", "send"]) localStorage.setItem("lens.bridge." + feature, "1");
    const lane = { agentId: "a_1", sessionId: "s_1", gatewayUrl: "bridge://local" };
    // local.sessionQueue.read projects this stored harness.prompt result as nativeQueued.
    const result = { accepted: true, delivered: false, receipt: "native_queued" };
    for (const source of ["live", "recorded", "tray"]) {
      let revision = 1;
      const item = { commandId: "first", clientMessageId: "client-first", origin: "operator", messageCount: 1, preview: "Question" };
      const bridge = makeBridgeTransport({
        headedClaude: source !== "tray",
        queue: () => {
          const tray = revision === 1 ? [item] : [];
          return { sessionId: lane.sessionId, revision: 7, seq: 7,
            commands: ["first", "second"].map((commandId, index) => ({
              commandId, clientMessageId: "client-" + commandId, sessionId: lane.sessionId,
              text: "Question", state: "completed", nativeQueued: result.accepted && !result.delivered && result.receipt === "native_queued",
              correlationOwned: true, createdAt: index + 1, seq: index + 5, revision: 3,
            })),
            ...(source === "tray" && { nativeQueue: { owner: "owner", revision, sessionId: lane.sessionId,
              trayObservable: true, tray, trayCount: tray.length, trayMessageCount: tray.length, sending: false } }),
          };
        },
        historyTurns: source !== "recorded" ? [] : [{
          turnId: "turn", status: "finalized", firstStep: 1, lastStep: 2, startedAt: 4, finalizedAt: 6,
          messages: ["Question", "Answer"].map((text, ordinal) => ({
            id: "message" + ordinal, ordinal, role: ordinal ? "assistant" : "user", createdAt: ordinal + 4,
            ...(!ordinal && { clientMessageId: "client-first" }),
            blocks: [{ blockId: "block" + ordinal, type: "text", text, stepNumber: ordinal + 1, finished: true, createdAt: ordinal + 4 }],
          })),
        }],
      });
      Object.defineProperty(window, "lensElectron", { configurable: true, value: { bridgeLive: bridge.transport } });
      const ui = new NexusUi(makeCtx(vi.fn(async () => ({ ok: true }))));
      try {
        bridge.connect();
        await vi.waitFor(() => expect(ui.usesBridgeQueue(lane)).toBe(true));
        const close = ui.subscribeBridgeLiveSession(lane.agentId, lane.sessionId, () => {});
        await ui.bootstrapSession("worker", lane.sessionId, true, lane);
        const pending = () => ui.queueProjection("worker", lane).messages.map(row => row.commandId);
        if (source !== "recorded") expect(pending()).toEqual(["first", "second"]);
        if (source === "live") {
          bridge.input("claude_user:other:123");
          expect(pending()).toEqual(["first", "second"]);
          bridge.input("client-first");
        }
        if (source === "tray") revision++;
        const refreshed = vi.fn();
        const stop = ui.watchBridgeQueue("worker", lane, refreshed);
        try {
          await vi.waitFor(() => expect(refreshed).toHaveBeenCalled());
          expect(pending(), source).toEqual(["second"]);
        } finally {
          stop();
          close();
        }
      } finally {
        ui.dispose();
      }
    }
  });

  it("shows a late owned native prompt without a live.queue event and sends once on its exact session", async () => {
    for (const feature of ["agents", "history", "send"]) localStorage.setItem("lens.bridge." + feature, "1");
    let reads = 0;
    const bridge = makeBridgeTransport({ queue: () => ({
      sessionId: "s_1", seq: ++reads, revision: reads,
      commands: reads >= 2 ? [{
        commandId: "cmd", clientMessageId: "client", sessionId: "s_1", seq: reads, revision: reads,
        state: "completed", text: "waiting", nativeQueued: reads === 2, correlationOwned: true, createdAt: 1,
      }] : [],
    }) });
    Object.defineProperty(window, "lensElectron", { configurable: true, value: { bridgeLive: bridge.transport } });
    const invoke = vi.fn(async () => ({ ok: true }));
    const ui = new NexusUi(makeCtx(invoke));
    const lane = { agentId: "a_1", sessionId: "s_1", gatewayUrl: "bridge://local" };
    const available = vi.fn();
    let stop: (() => void) | undefined;
    try {
      bridge.connect();
      await vi.waitFor(() => expect(ui.usesBridgeQueue(lane)).toBe(true));
      stop = ui.watchBridgeQueue("worker", lane, available);
      await vi.waitFor(() => expect(available).toHaveBeenCalledWith(true), { timeout: 3500 });
      expect(ui.queueProjection("worker", lane).messages).toMatchObject([
        { content: "waiting", deliveryEvidence: "native_queued" },
      ]);
      await Promise.all([ui.sendQueuedNow("worker", lane), ui.sendQueuedNow("worker", lane)]);
      expect(bridge.requests.filter(r => r.params.method === "send_now")).toEqual([{
        method: "core.query", params: { method: "send_now", params: {
          name: "worker", agentId: "a_1", expectedSessionId: "s_1",
        } },
      }]);
      expect(invoke).not.toHaveBeenCalledWith("send_now", expect.anything());
      await vi.waitFor(() => expect(ui.queueProjection("worker", lane).messages).toHaveLength(0));
    } finally {
      stop?.();
      ui.dispose();
    }
  });

  it("runs /compact over chat.compact after real holdOfflineForTransport (connected:false), and keeps negative guards", async () => {
    localStorage.setItem("lens.bridge.agents", "1");
    localStorage.setItem("lens.bridge.history", "1");
    localStorage.setItem("lens.bridge.send", "1");
    const bridge = makeBridgeTransport({ slowCompact: true });
    Object.defineProperty(window, "lensElectron", {
      configurable: true,
      value: { bridgeLive: bridge.transport },
    });
    const invoke = vi.fn(async (verb: string) => {
      if (verb === "set_local_bridge_mode") return { ok: true };
      throw new Error(`Unexpected Gateway invoke: ${verb}`);
    });
    const ui = new NexusUi(makeCtx(invoke));
    try {
      bridge.connect();
      await vi.waitFor(() => expect(ui.bridgeCommands.isAvailable()).toBe(true));
      await vi.waitFor(() => expect(ui.store.getSnapshot().status?.gatewayUrl).toBe("bridge://local"));
      vi.spyOn(ui.store, "refresh").mockResolvedValue(undefined);
      vi.spyOn(ui.store, "refreshForMount").mockResolvedValue(undefined);
      act(() => {
        forceStoreState(ui, {
          gatewayUrl: "http://127.0.0.1:4100",
          recordingMode: "gateway",
          connected: true,
          gatewayOffline: false,
          writeAuthenticated: true,
        });
      });
      let held = false;
      act(() => {
        held = ui.store.holdOfflineForTransport("network down");
      });
      expect(held).toBe(true);
      expect(ui.store.getSnapshot().gatewayOffline).toBe(true);
      expect(ui.store.getSnapshot().status?.connected).toBe(false);
      expect(ui.store.getSnapshot().status?.writeAuthenticated).toBe(false);

      const lane = { agentId: "a_1", sessionId: "s_1", gatewayUrl: "http://127.0.0.1:4100" };
      const outcome = await ui.runComposerCompact(
        "worker",
        lane,
        { note: "" },
        "no-note",
        { text: "/compact", draftKey: 1, draftRevision: 1 },
      );
      expect(outcome).toEqual({ kind: "requested" });
      const sends = bridge.requests.filter(r => r.method === "session.compact");
      expect(sends).toHaveLength(1);
      const id = sends[0]!.params.callId;
      expect(id).toBeTruthy();
      expect(bridge.requests.filter(r => r.method === "live.command.status").map(r => r.params.callId))
        .toEqual([id, id]);
      expect(invoke.mock.calls.some(([verb]) => verb === "compact")).toBe(false);

      // Remote peer lane still refuses without auth.
      expect(() =>
        ui.runComposerCompact(
          "worker",
          { ...lane, node: "peer-node" },
          { note: "" },
          "no-note",
          { text: "/compact", draftKey: 2, draftRevision: 2 },
        ),
      ).toThrow(/Sign in to compact/);

      // Disabled bridge send still refuses without auth.
      localStorage.setItem("lens.bridge.send", "0");
      expect(() =>
        ui.runComposerCompact(
          "worker",
          lane,
          { note: "" },
          "no-note",
          { text: "/compact", draftKey: 3, draftRevision: 3 },
        ),
      ).toThrow(/Sign in to compact/);
    } finally {
      ui.dispose();
    }
  });

  it("sends AskUser answers over bridge chat.prompt after real holdOfflineForTransport (connected:false)", async () => {
    localStorage.setItem("lens.bridge.agents", "1");
    localStorage.setItem("lens.bridge.history", "1");
    localStorage.setItem("lens.bridge.send", "1");
    const ask = {
      set_id: "ask_offline",
      questions: [
        {
          id: "widgets",
          header: "Widgets",
          question: "Which widgets?",
          options: [{ label: "Core four" }, { label: "All widgets" }],
        },
      ],
    };
    const bridge = makeBridgeTransport({
      historyTurns: [
        {
          turnId: "t_1",
          status: "finalized",
          firstStep: 1,
          lastStep: 1,
          startedAt: 1000,
          finalizedAt: 1001,
          messages: [
            {
              id: "m_ask",
              ordinal: 0,
              role: "assistant",
              createdAt: 1000,
              blocks: [
                {
                  blockId: "b_1",
                  type: "text",
                  stepNumber: 1,
                  finished: true,
                  text: JSON.stringify(ask),
                  createdAt: 1000,
                },
              ],
            },
          ],
        },
      ],
    });
    Object.defineProperty(window, "lensElectron", {
      configurable: true,
      value: { bridgeLive: bridge.transport },
    });
    const invoke = vi.fn(async (verb: string) => {
      if (verb === "set_local_bridge_mode") return { ok: true };
      return {};
    });
    const ui = new NexusUi(makeCtx(invoke));
    try {
      bridge.connect();
      await vi.waitFor(() => expect(ui.bridgeCommands.isAvailable()).toBe(true));
      await vi.waitFor(() => expect(ui.store.getSnapshot().status?.gatewayUrl).toBe("bridge://local"));
      vi.spyOn(ui.store, "refresh").mockResolvedValue(undefined);
      vi.spyOn(ui.store, "refreshForMount").mockResolvedValue(undefined);
      act(() => {
        forceStoreState(ui, {
          gatewayUrl: "http://127.0.0.1:4100",
          recordingMode: "gateway",
          connected: true,
          gatewayOffline: false,
          writeAuthenticated: true,
        });
      });
      let held = false;
      act(() => {
        held = ui.store.holdOfflineForTransport("network down");
      });
      expect(held).toBe(true);
      expect(ui.store.getSnapshot().gatewayOffline).toBe(true);
      expect(ui.store.getSnapshot().status?.connected).toBe(false);
      expect(ui.store.getSnapshot().status?.writeAuthenticated).toBe(false);

      const Conversation = makeConversation(ui);
      render(
        <Conversation
          params={{
            mode: "session",
            target: "worker",
            agentId: "a_1",
            sessionId: "s_1",
            gatewayUrl: "http://127.0.0.1:4100",
          }}
          active
          updateParams={() => {}}
        />,
      );

      const dock = within(await screen.findByRole("region", { name: "Pinned interactive elements" }));
      fireEvent.click(dock.getByRole("radio", { name: /Core four/ }));
      fireEvent.click(dock.getByRole("button", { name: "Send answers" }));

      await waitFor(() => {
        const promptCalls = bridge.requests.filter(
          (r) => r.method === "live.command" && r.params.method === "chat.prompt",
        );
        expect(promptCalls).toHaveLength(1);
        const sentText = String((promptCalls[0]?.params.params as Record<string, unknown>)?.text ?? "");
        expect(parseAskUserMarker(sentText)).toMatchObject({
          kind: "answers",
          setId: "ask_offline",
          answers: { widgets: "Core four" },
        });
      });
      expect(invoke.mock.calls.some(([verb]) => verb === "prompt")).toBe(false);
    } finally {
      ui.dispose();
    }
  });

  it("stops once on the exact local session after its linked Gateway disappears", async () => {
    const bridge = makeBridgeTransport();
    Object.defineProperty(window, "lensElectron", { configurable: true, value: { bridgeLive: bridge.transport } });
    const invoke = vi.fn(async (_verb: string) => ({ ok: true }));
    const ui = new NexusUi(makeCtx(invoke));
    const lane = { agentId: "a_1", sessionId: "s_1", gatewayUrl: "http://127.0.0.1:4100" };
    try {
      bridge.connect();
      await vi.waitFor(() => expect(ui.store.getSnapshot().status?.gatewayUrl).toBe("bridge://local"));
      forceStoreState(ui, { gatewayUrl: lane.gatewayUrl, recordingMode: "bridge", writeAuthenticated: true });
      expect(ui.canUseBridgeSend("a_1", "other", { ...lane, sessionId: "other" })).toBe(false);
      expect(ui.canUseBridgeSend("a_1", "s_1", { ...lane, node: "peer" })).toBe(false);
      await expect(ui.interruptSession("worker", "stop-once", lane)).resolves.toMatchObject({ interrupted: true });
      expect(bridge.requests.filter(r => r.params.method === "chat.stop")).toMatchObject([{
        params: { callId: "stop-once", params: { agentId: "a_1", expectedSessionId: "s_1" } },
      }]);
      expect(invoke.mock.calls.some(([verb]) => verb === "interrupt")).toBe(false);
    } finally {
      ui.dispose();
    }
  });

  it.each(["bridge://local", "http://127.0.0.1:4100"])("shows one recording interruption until the matching recovery on %s", async gatewayUrl => {
    const bridge = makeBridgeTransport();
    Object.defineProperty(window, "lensElectron", { configurable: true, value: { bridgeLive: bridge.transport } });
    const ui = new NexusUi(makeCtx(vi.fn(async () => ({ ok: true }))));
    const notice = {
      action: "recording_fallback_notice", sessionId: "s_1", agentId: null, createdAt: 100, startedAt: 100,
      reason: "proxy_backup_write_failed", severity: "error", message: "private diagnostic s_1",
    };
    const push = (data: Record<string, unknown>) => bridge.emit({
      type: "event", event: "live.unread", data: { bootId: "live-stream", data },
    });
    const resumed = { ...notice, severity: "info", reason: "proxy_backup_write_resumed", createdAt: 120 };
    const warning = () => screen.queryByTestId("recording-warning-banner");
    try {
      bridge.connect();
      await vi.waitFor(() => expect(ui.bridgeAgents.isActive()).toBe(true));
      await vi.waitFor(() => expect(ui.store.getSnapshot().status?.gatewayUrl).toBe("bridge://local"));
      vi.spyOn(ui.store, "refresh").mockResolvedValue(undefined);
      vi.spyOn(ui.store, "refreshForMount").mockResolvedValue(undefined);
      forceStoreState(ui, { gatewayUrl, recordingMode: gatewayUrl.startsWith("http") ? "gateway" : "bridge" });
      const Conversation = makeConversation(ui);
      render(<Conversation params={{ mode: "session", target: "worker", agentId: "a_1", sessionId: "s_1", gatewayUrl }}
        active updateParams={() => {}} />);
      act(() => push({ ...notice, sessionId: "another" }));
      expect(warning()).toBeNull();
      act(() => bridge.emit({ type: "subscribed", daemonBootId: "boot_1", replay: [],
        snapshot: { bootId: "live-stream", data: { channelHeads: [notice] } } }));
      expect(await screen.findByTestId("recording-warning-banner")).toBeTruthy();
      act(() => {
        bridge.emit({ type: "event", event: "live.unread", data: { bootId: "foreign", data: resumed } });
        push(notice);
        push({ ...resumed, startedAt: 90 });
        push({ ...resumed, sessionId: "another" });
      });
      expect(screen.getAllByTestId("recording-warning-banner")).toHaveLength(1);
      expect(warning()?.textContent).not.toMatch(/private diagnostic|s_1/);
      const nativeFailure = { ...notice, reason: "native_recording_write_failed" };
      const nativeRecovery = { ...resumed, reason: "native_recording_write_resumed" };
      act(() => push(nativeFailure));
      expect(screen.getAllByTestId("recording-warning-banner")).toHaveLength(1);
      act(() => { push(resumed); push(notice); });
      expect(warning()).toBeTruthy();
      act(() => { push(nativeRecovery); push(nativeFailure); });
      expect(warning()).toBeNull();
      act(() => push({ ...notice, agentId: "a_1", startedAt: 150, createdAt: 150 }));
      expect(warning()).toBeTruthy();
      act(() => bridge.emit({ type: "status", status: { available: true, daemonBootId: "boot_2" } }));
      expect(warning()).toBeNull();
    } finally {
      ui.dispose();
    }
  });

  it("hides the signed-out banner for a local bridge-send-ready session, keeps it for disabled or remote lanes", async () => {
    const cases = [
      { name: "ready local bridge", sendEnabled: true, expectBanner: false },
      { name: "bridge send disabled", sendEnabled: false, expectBanner: true },
      { name: "remote peer lane", sendEnabled: true, node: "peer-node", expectBanner: true },
    ];

    for (const tc of cases) {
      cleanup();
      localStorage.clear();
      localStorage.setItem("lens.bridge.agents", "1");
      localStorage.setItem("lens.bridge.history", "1");
      localStorage.setItem("lens.bridge.send", tc.sendEnabled ? "1" : "0");

      const bridge = makeBridgeTransport();
      Object.defineProperty(window, "lensElectron", {
        configurable: true,
        value: { bridgeLive: bridge.transport },
      });
      const invoke = vi.fn(async () => ({ ok: true }));
      const ui = new NexusUi(makeCtx(invoke));
      try {
        bridge.connect();
        await vi.waitFor(() => expect(ui.bridgeAgents.isActive()).toBe(true));
        await vi.waitFor(() => expect(ui.store.getSnapshot().status?.gatewayUrl).toBe("bridge://local"));
        vi.spyOn(ui.store, "refresh").mockResolvedValue(undefined);
        vi.spyOn(ui.store, "refreshForMount").mockResolvedValue(undefined);
        act(() => {
          forceStoreState(ui, {
            gatewayOffline: false,
            writeAuthenticated: false,
            node: tc.node,
          });
        });

        const Conversation = makeConversation(ui);
        render(
          <Conversation
            params={{
              mode: "session",
              target: "worker",
              agentId: "a_1",
              sessionId: "s_1",
              gatewayUrl: "bridge://local",
              ...(tc.node ? { node: tc.node } : {}),
            }}
            active
            updateParams={() => {}}
          />,
        );

        await waitFor(() => {
          const found =
            screen.queryByText("Signed out — sending needs a Nexus sign-in for this gateway.") !== null;
          expect(found, tc.name).toBe(tc.expectBanner);
        });
      } finally {
        ui.dispose();
      }
    }
  });
});
