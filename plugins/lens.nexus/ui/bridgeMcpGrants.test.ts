import { describe, expect, it, vi } from "vitest";
import type { BridgeLiveHub, BridgeLiveHubEvent } from "./bridgeChatReader";
import {
  BridgeMcpGrantsClient,
  isLocalOrBridgeGatewayUrl,
  registerMcpGrantsBridgeUi,
} from "./bridgeMcpGrants";
import { createMcpGrantsClient, type McpGrantsBackend } from "./mcpGrantsApi";
import type { NexusUi } from "./runtime";

function createFakeHub(options?: {
  capabilities?: readonly string[];
  onRequest?: (method: string, params: Record<string, unknown>) => Promise<unknown>;
}) {
  const caps = new Set(options?.capabilities ?? ["mcp_grants", "send", "operator_proof"]);
  const listeners = new Set<(ev: BridgeLiveHubEvent) => void>();
  const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
  const hub: BridgeLiveHub = {
    isAvailable: () => true,
    hasCapability: (cap: string) => caps.has(cap),
    request: vi.fn(async (method: string, params: Record<string, unknown>) => {
      requests.push({ method, params });
      if (options?.onRequest) return options.onRequest(method, params);
      return {};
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

describe("bridgeMcpGrants", () => {
  it("routes all 4 reads over core.query and all 4 mutations over signed live.command", async () => {
    const { hub, requests } = createFakeHub({
      onRequest: async (method, params) => {
        if (method === "core.query") {
          switch (params.method) {
            case "mcp_hub.list":
              return { grants: [], revision: 1 };
            case "mcp_hub.effective":
              return { agentId: "a_1", providers: [], revision: 1 };
            case "mcp_hub.audit":
              return { entries: [] };
            case "mcp_hub.global":
              return { providers: [], revision: 1 };
          }
        }
        if (method === "live.command") {
          return {
            status: "done",
            callId: params.callId,
            result: { ok: true, revision: 2 },
          };
        }
        return {};
      },
    });
    const bridgeClient = new BridgeMcpGrantsClient(hub);
    const backend: McpGrantsBackend = {
      invoke: vi.fn(async () => {
        throw new Error("should not call Gateway when bridge is active");
      }) as unknown as McpGrantsBackend["invoke"],
    };
    const ui = {
      bridgeMcpGrants: bridgeClient,
      isLocalBridgeMcpGrantsReadReady: (url?: string | null) => isLocalOrBridgeGatewayUrl(url),
      isLocalBridgeMcpGrantsWriteReady: (url?: string | null) => isLocalOrBridgeGatewayUrl(url),
    } as unknown as NexusUi;
    registerMcpGrantsBridgeUi(backend, ui);

    const api = createMcpGrantsClient(backend, { expectedGatewayUrl: "bridge://local" });
    await expect(api.list({ agent: "a_1" })).resolves.toMatchObject({ grants: [], revision: 1 });
    await expect(api.effective("a_1")).resolves.toMatchObject({ agentId: "a_1", providers: [] });
    await expect(api.audit(25)).resolves.toMatchObject({ entries: [] });
    await expect(api.global()).resolves.toMatchObject({ providers: [] });
    await expect(api.grant({ agent: "a_1", target: "playwright", expectedRevision: 1 })).resolves.toMatchObject({ revision: 2 });
    await expect(api.revoke({ agent: "a_1", target: "playwright" })).resolves.toMatchObject({ revision: 2 });
    await expect(api.reset({ agent: "a_1", target: "playwright" })).resolves.toMatchObject({ revision: 2 });
    await expect(api.setGlobal({ target: "playwright", enabled: false })).resolves.toMatchObject({ revision: 2 });

    await expect(api.setGlobal({ target: "*", enabled: false })).rejects.toThrow(/never '\*'/);

    expect(requests.filter((r) => r.method === "core.query").map((r) => r.params.method)).toEqual([
      "mcp_hub.list",
      "mcp_hub.effective",
      "mcp_hub.audit",
      "mcp_hub.global",
    ]);
    expect(requests.filter((r) => r.method === "live.command").map((r) => r.params.method)).toEqual([
      "mcp_hub.grant",
      "mcp_hub.revoke",
      "mcp_hub.reset",
      "mcp_hub.set_global",
    ]);
  });

  it("falls back to Gateway for remote expectedGatewayUrl", async () => {
    const { hub, requests } = createFakeHub();
    const bridgeClient = new BridgeMcpGrantsClient(hub);
    const backend: McpGrantsBackend = {
      invoke: vi.fn(async () => ({ grants: [], revision: 9 })) as unknown as McpGrantsBackend["invoke"],
    };
    const ui = {
      bridgeMcpGrants: bridgeClient,
      isLocalBridgeMcpGrantsReadReady: (url?: string | null) => isLocalOrBridgeGatewayUrl(url),
      isLocalBridgeMcpGrantsWriteReady: (url?: string | null) => isLocalOrBridgeGatewayUrl(url),
    } as unknown as NexusUi;
    registerMcpGrantsBridgeUi(backend, ui);

    const api = createMcpGrantsClient(backend, {
      expectedGatewayUrl: "https://remote-node.example.com:4100",
    });
    await expect(api.list()).resolves.toMatchObject({ revision: 9 });
    expect(requests).toHaveLength(0);
    expect(backend.invoke).toHaveBeenCalledWith("mcp_grants_list", expect.any(Object));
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

  it("generates distinct callIds for rapid same-millisecond grant mutations", async () => {
    const callIds: string[] = [];
    const { hub } = createFakeHub({
      onRequest: async (method, params) => {
        if (method === "live.command") {
          callIds.push(String(params.callId));
          return { status: "done", callId: params.callId, result: { ok: true, revision: 2 } };
        }
        return {};
      },
    });
    const bridgeClient = new BridgeMcpGrantsClient(hub);
    const backend: McpGrantsBackend = {
      invoke: vi.fn() as unknown as McpGrantsBackend["invoke"],
    };
    const ui = {
      bridgeMcpGrants: bridgeClient,
      isLocalBridgeMcpGrantsReadReady: () => true,
      isLocalBridgeMcpGrantsWriteReady: () => true,
    } as unknown as NexusUi;
    registerMcpGrantsBridgeUi(backend, ui);

    const api = createMcpGrantsClient(backend);
    await Promise.all([
      api.grant({ agent: "a_1", target: "playwright" }),
      api.grant({ agent: "a_1", target: "chrome" }),
      api.revoke({ agent: "a_1", target: "playwright" }),
    ]);
    expect(new Set(callIds).size).toBe(3);
  });
});
