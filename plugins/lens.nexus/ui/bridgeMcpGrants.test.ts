// @vitest-environment jsdom
import {
  Agent,
  ToolRight,
  type ObjectBinding,
} from "@egregore/nexus-sdk/objects";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BridgeLiveHub, BridgeLiveHubEvent } from "./bridgeChatReader";
import {
  BridgeMcpGrantsClient,
  type BridgeMcpGrantsGatewayStatus,
  type BridgeMcpGrantsTargetScope,
  registerMcpGrantsBridgeUi,
} from "./bridgeMcpGrants";
import { BRIDGE_SWITCH_KEYS } from "./bridgeSwitches";
import { createMcpGrantsClient, type McpGrantsBackend } from "./mcpGrantsApi";
import type { NexusUi } from "./runtime";

afterEach(() => {
  window.localStorage.clear();
});

function createFakeHub() {
  const listeners = new Set<(ev: BridgeLiveHubEvent) => void>();
  const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
  const hub: BridgeLiveHub = {
    isAvailable: () => true,
    hasCapability: () => true,
    request: vi.fn(async (method: string, params: Record<string, unknown>) => {
      requests.push({ method, params });
      throw new Error(`unexpected legacy bridgeLive request ${method}`);
    }),
    onBridgeEvent: (listener: (ev: BridgeLiveHubEvent) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as BridgeLiveHub;
  return {
    hub,
    requests,
    emit(ev: BridgeLiveHubEvent) {
      for (const listener of [...listeners]) listener(ev);
    },
  };
}

async function createPortHarness(options?: {
  onBeforeCommandReply?: (kind: string) => void | Promise<void>;
}) {
  const sdk = await import("@egregore/nexus-sdk/objects");
  const { createRequire } = await import("node:module");
  const { nexusWindows } = createRequire(import.meta.url)("../../../electron/nexusPort.cjs") as {
    nexusWindows: (connect: () => Promise<unknown>, objects: () => unknown) => {
      grant: (
        ev: { sender: unknown; senderFrame: unknown },
        boot: string,
        current: () => boolean,
      ) => Promise<{
        generation: string;
        daemonBootId: string;
        nodeId: string | null;
        capabilities: readonly string[];
      }>;
      dispatch: (
        ev: { sender: unknown; senderFrame: unknown },
        generation: string,
        bytes: Uint8Array,
      ) => Promise<Uint8Array | string | { reason: string }>;
      reset: () => void;
    };
  };
  const { EventEmitter } = await import("node:events");
  const sender = new EventEmitter() as InstanceType<typeof EventEmitter> & {
    mainFrame: Record<string, unknown>;
    isDestroyed: () => boolean;
  };
  sender.mainFrame = {};
  sender.isDestroyed = () => false;
  const winEvent = { sender, senderFrame: sender.mainFrame };

  const queries: string[] = [];
  const commands: Array<{ kind: string; commandId: string; params: Record<string, unknown> }> = [];
  let failNextRoster = false;
  let failNextGlobal = false;

  const windows = nexusWindows(async () => ({
    daemonBootId: "boot_tool_right_ui",
    nodeId: "node_local_tr",
    capabilities: [],
    transport: {
      async write(
        bytes: Uint8Array,
        writeOptions: { operator?: boolean; authorize: (c: unknown) => boolean; current: () => boolean },
      ) {
        const call = JSON.parse(Buffer.from(bytes).toString("utf8")) as Record<string, unknown>;
        if (!writeOptions.current() || !writeOptions.authorize(call)) {
          throw Object.assign(new Error("not_reached"), { state: "not_reached" });
        }
        if (call.mode === "query") {
          const method = String(call.method);
          queries.push(method);
          if (method === "agents.roster") {
            if (failNextRoster) {
              failNextRoster = false;
              throw Object.assign(new Error("roster failed"), { state: "refused" });
            }
            return Buffer.from(
              JSON.stringify({
                nodeId: "node_local_tr",
                daemonBootId: "boot_tool_right_ui",
                livePosition: { bootId: "boot_tool_right_ui", liveSeq: 1 },
                agents: [{ agentId: "a_1", name: "worker", sessionId: "s_1" }],
              }),
            );
          }
          if (method === "mcp_hub.list") {
            return Buffer.from(
              JSON.stringify({ revision: 1, defaultPolicy: "allow_local", grants: [] }),
            );
          }
          if (method === "mcp_hub.effective") {
            return Buffer.from(
              JSON.stringify({
                revision: 1,
                agentId: "a_1",
                agentName: "worker",
                origin: "local",
                defaultPolicy: "allow_local",
                overrides: [],
                providers: [],
              }),
            );
          }
          if (method === "mcp_hub.audit") {
            return Buffer.from(JSON.stringify({ revision: 1, entries: [] }));
          }
          if (method === "mcp_hub.global") {
            if (failNextGlobal) {
              failNextGlobal = false;
              throw Object.assign(new Error("global failed"), { state: "refused" });
            }
            return Buffer.from(
              JSON.stringify({
                revision: 1,
                defaultPolicy: "allow_local",
                providers: [
                  {
                    providerId: "playwright",
                    displayName: "Playwright",
                    online: true,
                    enabled: true,
                    tools: [
                      { toolId: "browser_click", wireName: "playwright__browser_click", enabled: true },
                    ],
                  },
                  {
                    providerId: "chrome",
                    displayName: "Chrome",
                    online: true,
                    enabled: true,
                    tools: [],
                  },
                ],
              }),
            );
          }
          throw new Error(`unexpected query ${method}`);
        }
        if (call.mode === "command") {
          const kind = String(call.kind);
          const commandId = String(call.commandId);
          const params = (call.params ?? {}) as Record<string, unknown>;
          commands.push({ kind, commandId, params });
          await options?.onBeforeCommandReply?.(kind);
          if (kind === "mcp_hub.grant" || kind === "mcp_hub.revoke") {
            return Buffer.from(
              JSON.stringify({
                revision: 2,
                changed: true,
                entry: {
                  agentId: params.agent,
                  agentName: "worker",
                  target: String(params.target).replace("__", "/"),
                  effect: kind === "mcp_hub.grant" ? "allow" : "deny",
                  updatedAt: 1_797_000_000_000,
                  updatedBy: "lens",
                },
              }),
            );
          }
          if (kind === "mcp_hub.reset") {
            return Buffer.from(
              JSON.stringify({
                revision: 2,
                agentId: params.agent,
                agentName: "worker",
                removedCount: 1,
              }),
            );
          }
          if (kind === "mcp_hub.set_global") {
            return Buffer.from(
              JSON.stringify({
                revision: 2,
                target: String(params.target).replace("__", "/"),
                enabled: params.enabled,
                changed: true,
                notifiedSessions: 1,
              }),
            );
          }
          throw new Error(`unexpected command ${kind}`);
        }
        throw new Error(`unexpected call mode ${String(call.mode)}`);
      },
    },
  }), () => sdk);

  const grant = await windows.grant(winEvent, "boot_tool_right_ui", () => true);
  const binding: ObjectBinding & { nodeId: string | null } = {
    daemonBootId: grant.daemonBootId,
    nodeId: grant.nodeId,
    capabilities: grant.capabilities,
    signal: new AbortController().signal,
    current: () => true,
    observe: () => () => {},
    transport: {
      async write(bytes) {
        const res = await windows.dispatch(winEvent, grant.generation, new Uint8Array(bytes));
        if (res === "not_reached" || res === "unknown") {
          throw Object.assign(new Error(res), { state: res });
        }
        if (res && typeof res === "object" && !ArrayBuffer.isView(res) && "reason" in res) {
          throw Object.assign(new Error(res.reason), { state: "refused" });
        }
        return res as Uint8Array;
      },
    },
  };
  return {
    binding,
    queries,
    commands,
    setFailNextRoster: () => {
      failNextRoster = true;
    },
    setFailNextGlobal: () => {
      failNextGlobal = true;
    },
    reset: () => windows.reset(),
  };
}

function makeUi(client: BridgeMcpGrantsClient): NexusUi {
  return {
    bridgeMcpGrants: client,
    isLocalBridgeMcpGrantsReadReady: (scope?: BridgeMcpGrantsTargetScope) =>
      client.isReadAvailable(scope),
    isLocalBridgeMcpGrantsWriteReady: (scope?: BridgeMcpGrantsTargetScope) =>
      client.isWriteAvailable(scope),
    shouldBlockGatewayMcpGrantsFallback: (scope?: BridgeMcpGrantsTargetScope) =>
      client.shouldBlockGatewayFallback(scope),
  } as unknown as NexusUi;
}

describe("bridgeMcpGrants", () => {
  it("routes all 4 reads and all 4 durable writes through SDK ToolRight and real nexusPort with zero bridgeLive or Gateway calls", async () => {
    window.localStorage.setItem(BRIDGE_SWITCH_KEYS.send, "1");
    const { hub, requests } = createFakeHub();
    const port = await createPortHarness();
    try {
      const bridgeClient = new BridgeMcpGrantsClient(
        hub,
        () => ({ connected: false, recordingMode: "bridge", gatewayUrl: "bridge://local" }),
        () => "node_local_tr",
        { connectNexus: async () => port.binding },
      );
      const backend: McpGrantsBackend = {
        invoke: vi.fn(async () => {
          throw new Error("should not call Gateway when local SDK ToolRight is active");
        }) as unknown as McpGrantsBackend["invoke"],
      };
      registerMcpGrantsBridgeUi(backend, makeUi(bridgeClient));

      const api = createMcpGrantsClient(backend, { expectedGatewayUrl: "bridge://local" });
      await expect(api.list({ agent: "a_1" })).resolves.toMatchObject({ grants: [], revision: 1 });
      await expect(api.effective("a_1")).resolves.toMatchObject({ agentId: "a_1", providers: [] });
      await expect(api.audit(25)).resolves.toMatchObject({ entries: [] });
      await expect(api.global()).resolves.toMatchObject({ revision: 1 });
      await expect(api.grant({ agent: "a_1", target: "playwright", expectedRevision: 1 })).resolves.toMatchObject({ revision: 2 });
      await expect(api.revoke({ agent: "a_1", target: "playwright" })).resolves.toMatchObject({ revision: 2 });
      await expect(api.reset({ agent: "a_1", target: "playwright" })).resolves.toMatchObject({ revision: 2 });
      await expect(api.setGlobal({ target: "playwright", enabled: false })).resolves.toMatchObject({ revision: 2 });
      await expect(api.setGlobal({ target: "*", enabled: false })).rejects.toThrow(/never '\*'/);

      expect(requests).toHaveLength(0);
      expect(backend.invoke).not.toHaveBeenCalled();
      expect(port.queries).toEqual([
        "mcp_hub.list",
        "mcp_hub.effective",
        "mcp_hub.audit",
        "mcp_hub.global",
        "agents.roster",
        "agents.roster",
        "agents.roster",
        "mcp_hub.global",
      ]);
      expect(port.commands.map((c) => c.kind)).toEqual([
        "mcp_hub.grant",
        "mcp_hub.revoke",
        "mcp_hub.reset",
        "mcp_hub.set_global",
      ]);
    } finally {
      port.reset();
    }
  });

  it("never treats disconnected remote Gateway or unverified loopback tunnel as local, and routes remote expectedGatewayUrl to Gateway", async () => {
    window.localStorage.setItem(BRIDGE_SWITCH_KEYS.send, "1");
    const { hub } = createFakeHub();
    const connectNexus = vi.fn(async () => {
      throw new Error("must not connect local SDK for remote or unverified tunnel");
    });

    let status: BridgeMcpGrantsGatewayStatus | null = null;
    const client = new BridgeMcpGrantsClient(hub, () => status, () => "node_local_tr", {
      connectNexus,
    });
    const backend: McpGrantsBackend = {
      invoke: vi.fn(async () => ({ grants: [], revision: 9 })) as unknown as McpGrantsBackend["invoke"],
    };
    registerMcpGrantsBridgeUi(backend, makeUi(client));

    // Absent status, disconnected remote, and unverified loopback tunnel must all stay off local SDK.
    expect(client.isReadAvailable()).toBe(false);
    status = { connected: false, gatewayUrl: "https://remote-node.example.com:4100", nodeId: null };
    expect(client.isReadAvailable()).toBe(false);
    status = { connected: false, gatewayUrl: "http://127.0.0.1:9999", localGatewayUrl: null, nodeId: null };
    expect(client.isReadAvailable()).toBe(false);

    // Even when active status IS local, an explicit remote or mismatched tunnel expectedGatewayUrl falls through to Gateway.
    status = {
      connected: true,
      gatewayUrl: "http://127.0.0.1:4100",
      localGatewayUrl: "http://127.0.0.1:4100",
      nodeId: "node_local_tr",
    };
    const remoteApi = createMcpGrantsClient(backend, {
      expectedGatewayUrl: "https://remote-node.example.com:4100",
    });
    await expect(remoteApi.list()).resolves.toMatchObject({ revision: 9 });
    expect(connectNexus).not.toHaveBeenCalled();
    expect(backend.invoke).toHaveBeenCalledWith("mcp_grants_list", expect.any(Object));
  });

  it("gates mutations on Send switch (including after held connect) with zero HTTP fallback, and blocks HTTP during replacingPublishedAuthority even without connectNexus", async () => {
    const { hub } = createFakeHub();
    const port = await createPortHarness();
    try {
      let replacing = false;
      let releaseConnect: (() => void) | null = null;
      const connectNexus = vi.fn(async () => {
        if (releaseConnect !== null) {
          await new Promise<void>((resolve) => {
            releaseConnect = resolve;
          });
        }
        return port.binding;
      });
      const status: BridgeMcpGrantsGatewayStatus = {
        connected: true,
        gatewayUrl: "http://127.0.0.1:4100",
        localGatewayUrl: "http://127.0.0.1:4100",
        nodeId: "node_local_tr",
      };
      const client = new BridgeMcpGrantsClient(hub, () => status, () => "node_local_tr", {
        connectNexus,
        isReplacingAuthority: () => replacing,
      });
      const backend: McpGrantsBackend = {
        invoke: vi.fn(async () => {
          throw new Error("HTTP fallback must not run");
        }) as unknown as McpGrantsBackend["invoke"],
      };
      registerMcpGrantsBridgeUi(backend, makeUi(client));
      const api = createMcpGrantsClient(backend, { expectedGatewayUrl: "http://127.0.0.1:4100" });

      // Confirmed local Gateway + Send OFF: reads work over SDK, writes fail with zero HTTP fallback.
      window.localStorage.setItem(BRIDGE_SWITCH_KEYS.send, "0");
      await expect(api.list()).resolves.toMatchObject({ revision: 1 });
      await expect(api.grant({ agent: "a_1", target: "playwright" })).rejects.toThrow(
        /Enable bridge sending/,
      );
      await expect(api.setGlobal({ target: "playwright", enabled: false })).rejects.toThrow(
        /Enable bridge sending/,
      );
      expect(port.commands).toHaveLength(0);
      expect(backend.invoke).not.toHaveBeenCalled();

      // Send ON at call time, then switched OFF while connectNexus() is held -> zero writes, zero HTTP.
      window.localStorage.setItem(BRIDGE_SWITCH_KEYS.send, "1");
      releaseConnect = () => {};
      const pendingGrant = api.grant({ agent: "a_1", target: "playwright" });
      await Promise.resolve();
      window.localStorage.setItem(BRIDGE_SWITCH_KEYS.send, "0");
      releaseConnect();
      await expect(pendingGrant).rejects.toThrow(/Enable bridge sending/);
      expect(port.commands).toHaveLength(0);
      expect(backend.invoke).not.toHaveBeenCalled();

      // Even without connectNexus, replacingPublishedAuthority blocks HTTP fallback for both reads and writes.
      const noConnectClient = new BridgeMcpGrantsClient(
        hub,
        () => status,
        () => "node_local_tr",
        { isReplacingAuthority: () => replacing },
      );
      registerMcpGrantsBridgeUi(backend, makeUi(noConnectClient));
      replacing = true;
      await expect(api.list()).rejects.toMatchObject({ kind: "not_sent" });
      await expect(api.grant({ agent: "a_1", target: "playwright" })).rejects.toMatchObject({
        kind: "not_sent",
      });
      expect(backend.invoke).not.toHaveBeenCalled();
    } finally {
      port.reset();
    }
  });

  it("unwraps nested CoreEventFrame envelopes, coalesces bursts, and resyncs on gap", async () => {
    const { hub, emit } = createFakeHub();
    const bridgeClient = new BridgeMcpGrantsClient(hub);
    const onChanged = vi.fn();
    const unsub = bridgeClient.subscribeChanged(onChanged);

    emit({
      type: "event",
      event: "live.mcp_grants",
      data: {
        event: "live.mcp_grants",
        bootId: "boot-1",
        liveSeq: 10,
        occurredAt: 1735200000000,
        data: { scope: "agent", revision: 3, agentId: "a_1", op: "grant" },
      },
    });
    emit({
      type: "event",
      event: "live.mcp_grants",
      data: {
        event: "live.mcp_grants",
        bootId: "boot-1",
        liveSeq: 11,
        occurredAt: 1735200000001,
        data: { scope: "agent", revision: 4, agentId: "a_1", op: "revoke" },
      },
    });
    await Promise.resolve();

    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(onChanged).toHaveBeenCalledWith({
      scope: "agent",
      revision: 4,
      agentId: "a_1",
      op: "revoke",
    });

    emit({ type: "gap", reason: "resync" });
    await Promise.resolve();
    expect(onChanged).toHaveBeenCalledTimes(2);
    expect(onChanged).toHaveBeenLastCalledWith({ scope: "grants", resync: true });

    unsub();
  });

  it("generates distinct commandIds for rapid same-millisecond grant mutations", async () => {
    window.localStorage.setItem(BRIDGE_SWITCH_KEYS.send, "1");
    const { hub } = createFakeHub();
    const port = await createPortHarness();
    try {
      const bridgeClient = new BridgeMcpGrantsClient(
        hub,
        () => ({ connected: false, recordingMode: "bridge", gatewayUrl: "bridge://local" }),
        () => "node_local_tr",
        { connectNexus: async () => port.binding },
      );
      const backend: McpGrantsBackend = {
        invoke: vi.fn() as unknown as McpGrantsBackend["invoke"],
      };
      registerMcpGrantsBridgeUi(backend, makeUi(bridgeClient));

      const api = createMcpGrantsClient(backend);
      await Promise.all([
        api.grant({ agent: "a_1", target: "playwright" }),
        api.grant({ agent: "a_1", target: "chrome" }),
        api.revoke({ agent: "a_1", target: "playwright" }),
      ]);
      expect(new Set(port.commands.map((c) => c.commandId)).size).toBe(3);
    } finally {
      port.reset();
    }
  });

  it("enforces pinned expectedSourceGeneration and binding nodeId, reports post-dispatch switches as unknown, and recovers after external port row loss", async () => {
    window.localStorage.setItem(BRIDGE_SWITCH_KEYS.send, "1");
    const { hub } = createFakeHub();
    let status: BridgeMcpGrantsGatewayStatus = {
      connected: false,
      recordingMode: "bridge",
      gatewayUrl: "bridge://local",
      nodeId: "node_local_tr",
      sourceGeneration: "gen-A",
    };
    let switchOnNextCommand = false;
    const port = await createPortHarness({
      onBeforeCommandReply: () => {
        if (switchOnNextCommand) {
          switchOnNextCommand = false;
          status = { ...status, sourceGeneration: "gen-C" };
        }
      },
    });
    try {
      const bridgeClient = new BridgeMcpGrantsClient(
        hub,
        () => status,
        () => "node_local_tr",
        { connectNexus: async () => port.binding },
      );
      const backend: McpGrantsBackend = {
        invoke: vi.fn(async () => {
          throw new Error("HTTP fallback must never run for stale local generation");
        }) as unknown as McpGrantsBackend["invoke"],
      };
      registerMcpGrantsBridgeUi(backend, makeUi(bridgeClient));

      // 1. Same bridge://local client pinned to gen-A is rejected once live generation advances to gen-B (zero writes, zero HTTP).
      const apiA = createMcpGrantsClient(backend, {
        expectedGatewayUrl: "bridge://local",
        expectedSourceGeneration: "gen-A",
      });
      await expect(apiA.grant({ agent: "a_1", target: "playwright" })).resolves.toMatchObject({ revision: 2 });
      expect(port.commands).toHaveLength(1);

      status = { ...status, sourceGeneration: "gen-B" };
      await expect(apiA.list()).rejects.toMatchObject({ kind: "not_sent" });
      await expect(apiA.grant({ agent: "a_1", target: "playwright" })).rejects.toMatchObject({
        kind: "not_sent",
      });
      // Missing live sourceGeneration must also fail a pinned client with zero writes and zero HTTP.
      status = { ...status, sourceGeneration: "" };
      await expect(apiA.grant({ agent: "a_1", target: "playwright" })).rejects.toMatchObject({
        kind: "not_sent",
      });
      expect(port.commands).toHaveLength(1);
      expect(backend.invoke).not.toHaveBeenCalled();

      // 2. Selected local node mismatch vs binding nodeId is rejected before dispatch.
      status = { ...status, nodeId: "node_other", sourceGeneration: "gen-B" };
      const apiB = createMcpGrantsClient(backend, {
        expectedGatewayUrl: "bridge://local",
        expectedSourceGeneration: "gen-B",
      });
      await expect(apiB.grant({ agent: "a_1", target: "playwright" })).rejects.toMatchObject({
        kind: "not_sent",
      });
      expect(port.commands).toHaveLength(1);

      // 3. Post-dispatch source switch (gen-B -> gen-C while grant is returning done) discards stale data
      //    and classifies outcome as kind="unknown" (never "not_sent") with zero automatic replay.
      status = { ...status, nodeId: "node_local_tr", sourceGeneration: "gen-B" };
      switchOnNextCommand = true;
      await expect(apiB.grant({ agent: "a_1", target: "playwright" })).rejects.toMatchObject({
        kind: "unknown",
      });
      expect(port.commands).toHaveLength(2);

      // 4. External consumer fails Agent.list and ToolRight.global on the same window port, dropping
      //    main-process Agent and ToolRightGlobal rows; next explicit grant and setGlobal rebind and succeed.
      const apiC = createMcpGrantsClient(backend, {
        expectedGatewayUrl: "bridge://local",
        expectedSourceGeneration: "gen-C",
      });
      port.setFailNextRoster();
      expect((await Agent.list(port.binding)).state).toBe("refused");
      await expect(apiC.grant({ agent: "a_1", target: "playwright" })).resolves.toMatchObject({
        revision: 2,
      });
      expect(port.commands).toHaveLength(3);

      port.setFailNextGlobal();
      expect((await ToolRight.global(port.binding)).state).toBe("refused");
      await expect(apiC.setGlobal({ target: "playwright", enabled: false })).resolves.toMatchObject({
        revision: 2,
      });
      expect(port.commands).toHaveLength(4);
      expect(backend.invoke).not.toHaveBeenCalled();
    } finally {
      port.reset();
    }
  });
});
