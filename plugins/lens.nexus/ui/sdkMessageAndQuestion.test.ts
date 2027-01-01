// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ObjectBinding } from "@egregore/nexus-sdk/objects";
import type { PluginContext } from "./plugin-api";
import { hasProvenLocalBridgeAuthority, NexusUi } from "./runtime";
import type { NexusStatus } from "./model";

type SdkHandler = (call: Record<string, unknown>) => Promise<Record<string, unknown>> | Record<string, unknown>;

function makeBinding(handler: SdkHandler, nodeId: string | null = "node-local"): ObjectBinding {
  return {
    daemonBootId: "boot-local-1",
    ...(nodeId !== undefined ? { nodeId } : {}),
    capabilities: ["send", "operator_proof"],
    signal: new AbortController().signal,
    current: () => true,
    observe: () => () => {},
    transport: {
      async write(bytes: Uint8Array) {
        const call = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
        const response = await handler(call);
        return new TextEncoder().encode(JSON.stringify(response));
      },
    },
  } as ObjectBinding;
}

function makeUiHarness(options: {
  status: NexusStatus;
  sourceEpoch?: number;
  bridgeNodeId?: string | null;
  channelsActive?: boolean;
  commandsAvailable?: boolean;
  sdkHandler?: SdkHandler;
  connectLocal?: () => Promise<ObjectBinding>;
}) {
  const invoke = vi.fn(async (verb: string, args?: Record<string, unknown>): Promise<unknown> => {
    if (verb === "set_local_bridge_mode") return { ok: true };
    if (verb === "dm_history") return { entries: [{ id: "remote-1", from: "keeper", body: "from-gateway", ts: 1 }] };
    if (verb === "dm_recency") return { times: { keeper: 99 } };
    if (verb === "read_message") return { from: "keeper", body: "from-gateway", createdAt: 1, args };
    return {};
  });
  const sdkCalls: Array<Record<string, unknown>> = [];
  const defaultHandler: SdkHandler = (call) => {
    sdkCalls.push(call);
    if (options.sdkHandler) return options.sdkHandler(call);
    return { ok: true };
  };
  const connect = vi.fn(async () => {
    if (options.connectLocal) return options.connectLocal();
    return makeBinding(defaultHandler);
  });
  const ctx = {
    backend: { invoke },
    storage: { get: (_: string, fallback: unknown) => fallback, set: () => {} },
    events: { on: () => () => {} },
    fail: vi.fn(),
    nexus: { connect, retire: vi.fn() },
  } as unknown as PluginContext;

  const ui = new NexusUi(ctx);
  let snapshot = {
    ...ui.store.getSnapshot(),
    status: options.status,
    sourceEpoch: options.sourceEpoch ?? 1,
    gatewayOffline: false,
  };
  vi.spyOn(ui.store, "getSnapshot").mockImplementation(() => snapshot);
  const internal = ui as unknown as {
    bridgeAgents: { nodeId: () => string | null };
    bridgeChannels: { isActive: () => boolean };
    bridgeCommands: { isAvailable: () => boolean };
  };
  vi.spyOn(internal.bridgeAgents, "nodeId").mockImplementation(() =>
    options.bridgeNodeId === undefined ? "node-local" : options.bridgeNodeId,
  );
  vi.spyOn(internal.bridgeChannels, "isActive").mockImplementation(() => options.channelsActive ?? true);
  vi.spyOn(internal.bridgeCommands, "isAvailable").mockImplementation(() => options.commandsAvailable ?? true);

  return {
    ui,
    invoke,
    connect,
    sdkCalls,
    setMembers(members: typeof snapshot.members) {
      snapshot = { ...snapshot, members, rosterEpoch: snapshot.sourceEpoch, hydratedFromCache: false };
    },
    setStatus(next: NexusStatus, nextEpoch?: number) {
      snapshot = {
        ...snapshot,
        status: next,
        ...(nextEpoch !== undefined ? { sourceEpoch: nextEpoch } : {}),
      };
    },
  };
}

beforeEach(() => {
  window.localStorage.clear();
  window.localStorage.setItem("lens.bridge.agents", "1");
  window.localStorage.setItem("lens.bridge.history", "1");
  window.localStorage.setItem("lens.bridge.send", "1");
});

afterEach(() => {
  vi.restoreAllMocks();
});

it.each(["bridge://local", "http://127.0.0.1:4100"])("waits for the original answer or comment receipt on %s", async gatewayUrl => {
  vi.useFakeTimers();
  try {
    const { ui, invoke, setStatus } = makeUiHarness({ status: {
      configured: true, connected: true, gatewayUrl, nodeId: "node-local",
      recordingMode: gatewayUrl === "bridge://local" ? "bridge" : "gateway",
    } });
    let reads = 0;
    let result = "done";
    const wire = vi.spyOn(ui.bridgeLive, "request").mockImplementation(async (method, params) => {
      const callId = params?.callId;
      if (method === "live.command") return { ok: true, callId, status: "checking" };
      if (method !== "live.command.status") throw new Error("unexpected request");
      const status = ++reads === 1 ? "running" : result;
      return { ok: true, found: true, callId, outcome: {
        ok: status !== "rejected", status, callId, result: { messageId: "m_receipt" },
      } };
    });
    const send = (idempotencyKey: string) => ui.sendAgentDm({
      agentId: "a_1", name: "keeper", message: "The north one", idempotencyKey, gatewayUrl,
    });
    const settled = vi.fn();
    const pending = send("answer").then(settled);
    await vi.advanceTimersByTimeAsync(150);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(400);
    await pending;
    expect(settled).toHaveBeenCalledWith({ status: "accepted", messageId: "m_receipt" });
    expect(wire.mock.calls.map(([method, params]) => [method, params?.callId])).toEqual([
      ["live.command", "answer"], ["live.command.status", "answer"], ["live.command.status", "answer"],
    ]);
    result = "rejected";
    const refused = send("comment");
    await vi.advanceTimersByTimeAsync(150);
    expect(await refused).toMatchObject({ status: "refused" });
    const changed = send("elsewhere");
    setStatus({ configured: true, connected: false, gatewayUrl }, 2);
    await vi.advanceTimersByTimeAsync(150);
    expect(await changed).toMatchObject({ status: "unknown" });
    expect(wire.mock.calls.filter(([method]) => method === "live.command")).toHaveLength(3);
    expect(invoke.mock.calls.some(([method]) => method === "dm_agent")).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

it("delivers replies once after reload with a retained local address and no Gateway", async () => {
  const gatewayUrl = "http://127.0.0.1:4100";
  const status = { configured: true, connected: true, gatewayUrl, nodeId: "node-local",
    recordingMode: "bridge" as const, localGatewayUrl: null };
  const { ui, invoke, setMembers, setStatus } = makeUiHarness({ status });
  const member = { kind: "agent", agentId: "a_1", name: "keeper", sessionId: "s_1",
    agent: "codex", presence: "online", currentWork: null, role: null };
  vi.spyOn(ui.bridgeAgents, "isActive").mockReturnValue(true);
  setMembers([member]);
  const wire = vi.spyOn(ui.bridgeLive, "request").mockImplementation(async (_, params) => ({
    ok: true, callId: params?.callId, status: "done", result: { messageId: params?.callId },
  }));
  const reply = (idempotencyKey: string) => ui.sendAgentDm({
    gatewayUrl, agentId: member.agentId, name: member.name, message: "North", idempotencyKey,
  });
  for (const key of ["answer", "comment"]) {
    expect(await reply(key)).toEqual({ status: "accepted", messageId: key });
  }
  wire.mockImplementationOnce(async (_, params) => {
    setMembers([]);
    return { ok: true, callId: params?.callId, status: "checking" };
  });
  expect(await reply("pending")).toMatchObject({ status: "unknown" });
  setMembers([member, { ...member, node: "peer" }]);
  expect(await reply("ambiguous")).toMatchObject({ status: "refused" });
  setMembers([member]);
  setStatus({ ...status, nodeId: "other" });
  expect(await reply("different")).toMatchObject({ status: "refused" });
  setStatus({ ...status, localGatewayUrl: gatewayUrl });
  expect(await reply("restored")).toMatchObject({ status: "accepted" });
  expect(wire.mock.calls.map(([method, params]) => [method, params?.callId])).toEqual([
    ["live.command", "answer"], ["live.command", "comment"],
    ["live.command", "pending"], ["live.command", "restored"],
  ]);
  expect(invoke.mock.calls.some(([method]) => method === "dm_agent")).toBe(false);
});

describe("proven local bridge authority fencing", () => {
  it("rejects remote Gateways with absent selector, loopback tunnels, and missing bridge node IDs", () => {
    expect(
      hasProvenLocalBridgeAuthority(
        { configured: true, connected: true, gatewayUrl: "https://remote.example.com", nodeId: "node-remote", recordingMode: "gateway" },
        "node-local",
        undefined,
      ),
    ).toBe(false);

    // Loopback SSH tunnel to a foreign daemon must fail even when expectedGatewayUrl matches the tunnel URL.
    expect(
      hasProvenLocalBridgeAuthority(
        { configured: true, connected: true, gatewayUrl: "http://127.0.0.1:19999", nodeId: "node-remote", recordingMode: "gateway" },
        "node-local",
        "http://127.0.0.1:19999",
      ),
    ).toBe(false);

    // Missing bridgeAgents.nodeId() while Gateway-connected must NEVER substitute status.nodeId.
    expect(
      hasProvenLocalBridgeAuthority(
        { configured: true, connected: true, gatewayUrl: "http://127.0.0.1:4100", nodeId: "node-local", recordingMode: "gateway" },
        null,
        "http://127.0.0.1:4100",
      ),
    ).toBe(false);

    // Matching nodeId proves the local Gateway.
    expect(
      hasProvenLocalBridgeAuthority(
        { configured: true, connected: true, gatewayUrl: "http://127.0.0.1:4100", nodeId: "node-local", recordingMode: "gateway" },
        "node-local",
        "http://127.0.0.1:4100",
      ),
    ).toBe(true);
  });

  it("routes message reads to backend invoke (never local SDK) for remote Gateways, loopback tunnels, and missing bridge IDs", async () => {
    const cases: Array<{ label: string; status: NexusStatus; bridgeNodeId: string | null }> = [
      {
        label: "remote with absent selector",
        status: {
          configured: true,
          connected: true,
          gatewayUrl: "https://remote.example.com",
          nodeId: "node-remote",
          sourceGeneration: "gen-remote",
          recordingMode: "gateway",
        },
        bridgeNodeId: "node-local",
      },
      {
        label: "loopback SSH tunnel",
        status: {
          configured: true,
          connected: true,
          gatewayUrl: "http://127.0.0.1:19999",
          nodeId: "node-remote",
          sourceGeneration: "gen-tunnel",
          recordingMode: "gateway",
        },
        bridgeNodeId: "node-local",
      },
      {
        label: "missing bridge node ID",
        status: {
          configured: true,
          connected: true,
          gatewayUrl: "http://127.0.0.1:4100",
          nodeId: "node-local",
          sourceGeneration: "gen-missing-id",
          recordingMode: "gateway",
        },
        bridgeNodeId: null,
      },
    ];

    for (const c of cases) {
      const h = makeUiHarness({ status: c.status, bridgeNodeId: c.bridgeNodeId });
      try {
        const hist = await h.ui.readDmHistoryPreview({ name: "keeper", limit: 10 });
        expect(hist.entries[0]?.body, c.label).toBe("from-gateway");
        const rec = await h.ui.readDmRecency({ names: ["keeper"] });
        expect(rec.times.keeper, c.label).toBe(99);
        const msg = await h.ui.readMessageById("m_1");
        expect(msg?.body, c.label).toBe("from-gateway");
        expect(h.connect, c.label).not.toHaveBeenCalled();

        // resolvedMessage must forward captured gatewayUrl and sourceGeneration (never bare { id }).
        h.invoke.mockClear();
        expect(h.ui.resolvedMessage("m_2")).toBeNull();
        await vi.waitFor(() => {
          expect(h.invoke).toHaveBeenCalledWith(
            "read_message",
            {
              id: "m_2",
              expectedGatewayUrl: c.status.gatewayUrl,
              expectedSourceGeneration: c.status.sourceGeneration,
            },
          );
        });
        expect(h.connect, c.label).not.toHaveBeenCalled();
      } finally {
        h.ui.dispose();
      }
    }
  });

  it("aborts and discards local SDK message reads when the active source switches mid-await", async () => {
    let releaseRead!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    const h = makeUiHarness({
      status: {
        configured: true,
        connected: true,
        gatewayUrl: "http://127.0.0.1:4100",
        nodeId: "node-local",
        sourceGeneration: "gen-1",
        recordingMode: "gateway",
      },
      sourceEpoch: 1,
      bridgeNodeId: "node-local",
      sdkHandler: async (call) => {
        await gate;
        if (call.method === "dm.history") {
          return {
            ok: true,
            daemonBootId: "boot-local-1",
            livePosition: { bootId: "boot-local-1", liveSeq: 1 },
            peer: "keeper",
            items: [{ messageId: "m_local", from: "keeper", when: 100, body: "local-only" }],
            hasMore: false,
          };
        }
        return {
          ok: true,
          messageId: "m_local",
          from: "keeper",
          scope: "dm",
          when: 100,
          body: "local-only",
        };
      },
    });
    try {
      const histPromise = h.ui.readDmHistoryPreview({ name: "keeper", limit: 10 });
      const msgPromise = h.ui.readMessageById("m_local", "http://127.0.0.1:4100", "gen-1");
      await vi.waitFor(() => expect(h.sdkCalls.length).toBe(2));

      // Switch to a remote loopback tunnel while both SDK reads are in flight.
      h.setStatus(
        {
          configured: true,
          connected: true,
          gatewayUrl: "http://127.0.0.1:19999",
          nodeId: "node-remote",
          sourceGeneration: "gen-2",
          recordingMode: "gateway",
        },
        2,
      );
      releaseRead();

      await expect(histPromise).rejects.toThrow(/source changed/i);
      await expect(msgPromise).resolves.toBeNull();
    } finally {
      h.ui.dispose();
    }
  });

  it("blocks both local SDK dispatch and remote fallback while store.replacingPublishedAuthority is true", async () => {
    const h = makeUiHarness({
      status: {
        configured: true,
        connected: true,
        gatewayUrl: "http://127.0.0.1:4100",
        nodeId: "node-local",
        sourceGeneration: "gen-retired",
        recordingMode: "gateway",
      },
      sourceEpoch: 2,
      bridgeNodeId: "node-local",
    });
    try {
      h.invoke.mockClear();
      Object.defineProperty(h.ui.store, "replacingPublishedAuthority", {
        configurable: true,
        get: () => true,
      });
      await expect(h.ui.readDmHistoryPreview({ name: "keeper", limit: 10 })).rejects.toThrow(
        /source is changing/i,
      );
      await expect(h.ui.readDmRecency({ names: ["keeper"] })).rejects.toThrow(/source is changing/i);
      await expect(h.ui.readMessageById("m_1")).resolves.toBeNull();
      expect(h.ui.resolvedMessage("m_1")).toBeNull();
      expect(h.connect).not.toHaveBeenCalled();
      expect(h.invoke.mock.calls.filter(([verb]) => verb !== "set_local_bridge_mode")).toEqual([]);
    } finally {
      h.ui.dispose();
    }
  });

  it("scopes resolvedMessage success, failure, and in-flight caches to authority/epoch across switches", async () => {
    const h = makeUiHarness({
      status: {
        configured: true,
        connected: true,
        gatewayUrl: "http://127.0.0.1:4100",
        nodeId: "node-local",
        sourceGeneration: "gen-A",
        recordingMode: "gateway",
      },
      sourceEpoch: 1,
      bridgeNodeId: "node-local",
      sdkHandler: async (call) => {
        const params = (call.params ?? {}) as Record<string, unknown>;
        if (params.id === "m_shared") {
          return {
            ok: true,
            messageId: "m_shared",
            from: "keeper",
            scope: "dm",
            when: 100,
            body: "body-from-source-A",
          };
        }
        return { ok: false, error: { code: "not_found", message: "not found on A" } };
      },
    });
    try {
      // 1. Resolve m_shared (success) and m_only_on_B (failure) on source A.
      expect(h.ui.resolvedMessage("m_shared")).toBeNull();
      expect(h.ui.resolvedMessage("m_only_on_B")).toBeNull();
      await vi.waitFor(() => {
        expect(h.ui.resolvedMessage("m_shared")?.body).toBe("body-from-source-A");
      });

      // 2. Switch to remote source B with the SAME message IDs!
      h.invoke.mockImplementation(async (verb: string, args?: Record<string, unknown>) => {
        if (verb === "read_message") {
          return {
            from: "remote-keeper",
            scope: "dm",
            body: `body-from-source-B:${String(args?.id)}`,
            createdAt: 200,
          };
        }
        return {};
      });
      h.setStatus(
        {
          configured: true,
          connected: true,
          gatewayUrl: "https://remote.example.com",
          nodeId: "node-remote",
          sourceGeneration: "gen-B",
          recordingMode: "gateway",
        },
        2,
      );

      // Must NOT return source A's cached m_shared, and must NOT inherit A's failure for m_only_on_B!
      expect(h.ui.resolvedMessage("m_shared")).toBeNull();
      expect(h.ui.resolvedMessage("m_only_on_B")).toBeNull();
      await vi.waitFor(() => {
        expect(h.ui.resolvedMessage("m_shared")?.body).toBe("body-from-source-B:m_shared");
        expect(h.ui.resolvedMessage("m_only_on_B")?.body).toBe("body-from-source-B:m_only_on_B");
      });
    } finally {
      h.ui.dispose();
    }
  });

  it("rejects SDK Message reads and Question pending/answer when binding nodeId is missing or differs from status/bridge node", async () => {
    for (const badBindingNodeId of [null, "node-B"] as const) {
      let bindingForTest: ObjectBinding | null = null;
      const sdkCalls: Array<Record<string, unknown>> = [];
      const h = makeUiHarness({
        status: {
          configured: true,
          connected: true,
          writeAuthenticated: true,
          gatewayUrl: "http://127.0.0.1:4100",
          nodeId: "node-A",
          sourceGeneration: "gen-A",
          recordingMode: "gateway",
        },
        sourceEpoch: 1,
        bridgeNodeId: "node-A",
        connectLocal: async () => bindingForTest!,
      });
      try {
        // Hydrate an open permission while binding legitimately matches node-A.
        bindingForTest = makeBinding(async (call) => {
          sdkCalls.push(call);
          if (call.method === "questions.pending") {
            return {
              ok: true,
              items: [
                {
                  requestId: "req_pin_1",
                  method: "session/request_permission",
                  agentId: "a_1",
                  sessionId: "s_1",
                  runtimeId: "rt_1",
                  harness: "claude",
                  createdAtMs: 1_700_000_000_000,
                  params: {
                    sessionId: "s_1",
                    toolCall: { toolCallId: "tc_1", title: "Run check" },
                    options: [{ optionId: "allow_once", name: "Allow once", kind: "allow_once" }],
                  },
                },
              ],
            };
          }
          return { ok: true };
        }, "node-A");

        h.ui.hookRequests.reconcile({
          status: h.ui.store.getSnapshot().status,
          sourceEpoch: 1,
          rosterEpoch: 1,
          gatewayOffline: false,
          hydratedFromCache: false,
          members: [],
          runtimes: [],
        } as never);
        await h.ui.hookRequests.refreshPermissions();
        const lane = { gatewayUrl: "http://127.0.0.1:4100", agentId: "a_1", sessionId: "s_1" };
        const row = h.ui.hookRequests.forLane(lane)[0]!;
        expect(row.requestId).toBe("req_pin_1");

        // Now status + bridge still say node-A (same epoch!), but SDK connect returns missing/foreign nodeId.
        const callsBefore = sdkCalls.length;
        bindingForTest = makeBinding(async (call) => {
          sdkCalls.push(call);
          throw new Error(`SDK transport.write must not run on mismatched binding: ${JSON.stringify(call)}`);
        }, badBindingNodeId);

        await expect(h.ui.readDmHistoryPreview({ name: "keeper", limit: 10 })).rejects.toThrow(/nodeId/i);
        await expect(h.ui.readDmRecency({ names: ["keeper"] })).rejects.toThrow(/nodeId/i);
        await expect(h.ui.readMessageById("m_1", "http://127.0.0.1:4100", "gen-A")).resolves.toBeNull();
        await expect(
          h.ui.hookRequests.reply(row, { outcome: { outcome: "selected", optionId: "allow_once" } }),
        ).rejects.toThrow();

        // Zero SDK RPCs may have touched the wrong/unpinned binding.
        expect(sdkCalls.length).toBe(callsBefore);
      } finally {
        h.ui.dispose();
      }
    }
  });
});

describe("local SDK Question reply verification", () => {
  const PENDING_ITEM = {
    requestId: "req_perm_1",
    method: "session/request_permission",
    agentId: "a_1",
    sessionId: "s_1",
    runtimeId: "rt_1",
    harness: "claude",
    createdAtMs: 1_700_000_000_000,
    params: {
      sessionId: "s_1",
      toolCall: { toolCallId: "tc_1", title: "Run tests" },
      options: [
        { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
        { optionId: "reject_once", name: "Deny", kind: "reject_once" },
      ],
    },
  };

  it("refuses to dispatch question.answer when Question.pending refresh fails despite an earlier grant", async () => {
    let failPending = false;
    const h = makeUiHarness({
      status: {
        configured: true,
        connected: true,
        writeAuthenticated: true,
        gatewayUrl: "bridge://local",
        nodeId: "node-local",
        recordingMode: "bridge",
      },
      bridgeNodeId: "node-local",
      sdkHandler: async (call) => {
        if (call.method === "questions.pending") {
          if (failPending) {
            return { ok: false, error: { code: "unavailable", message: "daemon busy" } };
          }
          return { ok: true, items: [PENDING_ITEM] };
        }
        throw new Error(`question.answer must not run after failed pending refresh: ${JSON.stringify(call)}`);
      },
    });
    try {
      h.ui.hookRequests.reconcile({
        status: h.ui.store.getSnapshot().status,
        sourceEpoch: 1,
        rosterEpoch: 1,
        gatewayOffline: false,
        hydratedFromCache: false,
        members: [],
        runtimes: [],
      } as never);
      await h.ui.hookRequests.refreshPermissions();
      const row = h.ui.hookRequests.forLane({
        gatewayUrl: "bridge://local",
        agentId: "a_1",
        sessionId: "s_1",
      })[0]!;
      expect(row.requestId).toBe("req_perm_1");

      failPending = true;
      await expect(
        h.ui.hookRequests.reply(row, { outcome: { outcome: "selected", optionId: "allow_once" } }),
      ).rejects.toThrow();
      expect(h.sdkCalls.filter((c) => c.method === "live.command")).toHaveLength(0);
    } finally {
      h.ui.dispose();
    }
  });

  it("never fabricates resolvedBy, selectedOptionId, or settledAtMs when settled elsewhere (already_settled or absent from pending)", async () => {
    let pendingItems: Array<Record<string, unknown>> = [PENDING_ITEM];
    const h = makeUiHarness({
      status: {
        configured: true,
        connected: true,
        writeAuthenticated: true,
        gatewayUrl: "bridge://local",
        nodeId: "node-local",
        recordingMode: "bridge",
      },
      bridgeNodeId: "node-local",
      sdkHandler: async (call) => {
        if (call.method === "questions.pending") {
          return { ok: true, items: pendingItems };
        }
        if (call.method === "live.command") {
          const p = call.params as Record<string, unknown>;
          return {
            ok: false,
            callId: p.callId,
            status: "already_settled",
            message: "settled in terminal",
          };
        }
        return { ok: true };
      },
    });
    try {
      const refreshSpy = vi.spyOn(h.ui.hookRequests, "refreshPermissions");
      h.ui.hookRequests.reconcile({
        status: h.ui.store.getSnapshot().status,
        sourceEpoch: 1,
        rosterEpoch: 1,
        gatewayOffline: false,
        hydratedFromCache: false,
        members: [],
        runtimes: [],
      } as never);
      await h.ui.hookRequests.refreshPermissions();
      const lane = { gatewayUrl: "bridge://local", agentId: "a_1", sessionId: "s_1" };
      const row = h.ui.hookRequests.forLane(lane)[0]!;
      expect(row.requestId).toBe("req_perm_1");

      // Case A: daemon answers already_settled -> must reject (NOT return fabricated receipt) and refresh authoritative state.
      refreshSpy.mockClear();
      await expect(
        h.ui.hookRequests.reply(row, { outcome: { outcome: "selected", optionId: "allow_once" } }),
      ).rejects.toThrow();
      expect(refreshSpy).toHaveBeenCalled();
      const afterAlreadySettled = h.ui.hookRequests.forLane(lane).find((r) => r.requestId === "req_perm_1");
      expect(afterAlreadySettled?.state).not.toBe("settled");
      expect(afterAlreadySettled?.resolvedBy).toBeUndefined();
      expect(afterAlreadySettled?.settledAtMs).toBeUndefined();
      expect(afterAlreadySettled?.selectedOptionId).toBeUndefined();

      // Case B: settled elsewhere before dispatch (missing from Question.pending) -> never dispatches live.command and triggers refresh.
      pendingItems = [PENDING_ITEM];
      await h.ui.hookRequests.refreshPermissions();
      const row2 = h.ui.hookRequests.forLane(lane)[0]!;
      pendingItems = [];
      const commandsBefore = h.sdkCalls.filter((c) => c.method === "live.command").length;
      refreshSpy.mockClear();
      await expect(
        h.ui.hookRequests.reply(row2, { outcome: { outcome: "selected", optionId: "allow_once" } }),
      ).rejects.toThrow();
      expect(h.sdkCalls.filter((c) => c.method === "live.command")).toHaveLength(commandsBefore);
      expect(refreshSpy).toHaveBeenCalled();
    } finally {
      h.ui.dispose();
    }
  });
});
