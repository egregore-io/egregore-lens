// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { LOCAL_BRIDGE_AUTHORITY, writePersistedLocalNodeAddress } from "./bridgeAgents";
import { setBridgeFeatureEnabled } from "./bridgeSwitches";
import type { PluginContext } from "./plugin-api";
import { NexusUi } from "./runtime";
import { useRuntimeSnapshot } from "./useRuntimeSnapshot";

function localCtx(invoke: ReturnType<typeof vi.fn>) {
  const kv = new Map<string, unknown>();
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
      on: () => Object.assign(() => undefined, { ready: Promise.resolve() }),
    },
    fail: vi.fn(),
    nexus: {
      connect: async () => ({
        daemonBootId: "boot_local",
        nodeId: "node_local",
        capabilities: [],
        signal: new AbortController().signal,
        current: () => true,
        observe: () => () => {},
        transport: { write: async () => new Uint8Array() },
      }),
      retire: () => {},
    },
  } as unknown as PluginContext;
  return ctx;
}

describe("read-only startup reads wait for the local source decision", () => {
  it("makes no Gateway call while pending, then uses local paths once settled", async () => {
    setBridgeFeatureEnabled("agents", true);
    const invoke = vi.fn(async (verb: string) => {
      if (verb === "set_local_bridge_mode") return { ok: true };
      if (verb === "status") {
        return {
          configured: true,
          connected: false,
          recordingMode: "bridge",
          gatewayUrl: LOCAL_BRIDGE_AUTHORITY,
          localGatewayUrl: null,
        };
      }
      if (verb === "agent_runtimes") return { runtimes: [] };
      throw new Error(`unexpected Gateway call: ${verb}`);
    });
    const ctx = localCtx(invoke);
    const ui = new NexusUi(ctx);
    try {
      expect(ui.localAgentSourceState(LOCAL_BRIDGE_AUTHORITY, "a1")).toBe("pending");

      ui.ensureCommandCatalog("worker", {
        agentId: "a1",
        sessionId: "s1",
        gatewayUrl: LOCAL_BRIDGE_AUTHORITY,
      });
      const dm = ui.readDmRecency({
        expectedGatewayUrl: LOCAL_BRIDGE_AUTHORITY,
        names: ["worker"],
      });
      const runtimes = ui.readAgentRuntimes({
        agentId: "a1",
        name: "worker",
        expectedGatewayUrl: LOCAL_BRIDGE_AUTHORITY,
      });

      await Promise.resolve();
      const readVerbs = new Set([
        "runtime_watch",
        "agent_runtimes",
        "commands",
        "accounts_list",
        "inbox_marks",
        "inbox_times",
        "dm_recency",
      ]);
      expect(invoke.mock.calls.filter(([verb]) => readVerbs.has(verb))).toEqual([]);

      ui.store.applyBridgeRoster({
        bootId: "boot_local",
        liveSeq: 1,
        viewer: {
          localOperatorName: "operator",
          localOperatorProject: "default",
          nodeId: "node_local",
        },
        members: [
          {
            agentId: "a1",
            sessionId: "s1",
            name: "worker",
            agent: "claude",
            role: null,
            presence: "online",
            currentWork: null,
          },
        ],
        runtimes: [
          {
            agentId: "a1",
            runtimeId: "s1",
            active: true,
            presence: "online",
            harness: "claude",
          },
        ],
        openQuestionsByAgent: {},
      });
      expect(ui.localAgentSourceState(LOCAL_BRIDGE_AUTHORITY, "a1")).toBe("local");

      await expect(dm).resolves.toEqual({ times: {} });
      await expect(runtimes).resolves.toEqual({ runtimes: [] });
      await Promise.resolve();
      await Promise.resolve();

      expect(invoke).toHaveBeenCalledWith(
        "agent_runtimes",
        { agentId: "a1", expectedGatewayUrl: LOCAL_BRIDGE_AUTHORITY },
        { read: true },
      );
      expect(invoke.mock.calls.filter(([verb]) => verb === "commands")).toEqual([]);
      expect(invoke.mock.calls.filter(([verb]) => verb === "dm_recency")).toEqual([]);
      expect(invoke.mock.calls.filter(([verb]) => verb === "runtime_watch")).toEqual([]);
      expect(ctx.fail).not.toHaveBeenCalled();
    } finally {
      ui.dispose();
    }
  });

  it("serves a retained local HTTP watch target through the local SDK watch while bridge://local is selected", async () => {
    setBridgeFeatureEnabled("agents", true);
    const invoke = vi.fn(async (verb: string) => {
      if (verb === "set_local_bridge_mode") return { ok: true };
      if (verb === "status") {
        return {
          configured: true,
          connected: false,
          recordingMode: "bridge",
          gatewayUrl: LOCAL_BRIDGE_AUTHORITY,
          localGatewayUrl: null,
        };
      }
      if (verb === "agent_runtimes") return { runtimes: [] };
      throw new Error(`unexpected Gateway call: ${verb}`);
    });
    const ctx = localCtx(invoke);
    const ui = new NexusUi(ctx);
    const retained = "http://127.0.0.1:4551";
    window.localStorage.clear();
    writePersistedLocalNodeAddress("node_local", retained);
    const internal = ui as unknown as {
      bridgeAgents: { nodeId(): string | null; isActive(): boolean };
    };
    vi.spyOn(internal.bridgeAgents, "nodeId").mockReturnValue("node_local");
    vi.spyOn(internal.bridgeAgents, "isActive").mockReturnValue(true);
    try {
      ui.store.applyBridgeRoster({
        bootId: "boot_local",
        liveSeq: 1,
        viewer: {
          localOperatorName: "operator",
          localOperatorProject: "default",
          nodeId: "node_local",
        },
        members: [
          {
            agentId: "a1",
            sessionId: "s1",
            name: "worker",
            agent: "claude",
            role: null,
            presence: "online",
            currentWork: null,
          },
        ],
        runtimes: [
          {
            agentId: "a1",
            runtimeId: "s1",
            active: true,
            presence: "online",
            harness: "claude",
          },
        ],
        openQuestionsByAgent: {},
      });
      expect(ui.localAgentSourceState(retained, "a1")).toBe("local");
      await expect(ui.readDmRecency({ expectedGatewayUrl: retained, names: ["worker"] })).resolves.toEqual({ times: {} });

      const hook = renderHook(() =>
        useRuntimeSnapshot(ui.ctx, { gatewayUrl: retained, agentId: "a1", runtimeId: "s1" }),
      );
      await act(async () => { await Promise.resolve(); });
      await waitFor(() => expect(hook.result.current?.runtime?.agentId).toBe("a1"));
      expect(hook.result.current?.runtime?.runtimeId).toBe("s1");
      expect(hook.result.current?.phase).toBe("ready");
      expect(invoke.mock.calls.filter(([verb]) => verb === "runtime_watch")).toEqual([]);
      expect(invoke.mock.calls.filter(([verb]) => verb === "dm_recency")).toEqual([]);
      expect(invoke).not.toHaveBeenCalledWith("runtime_watch", expect.anything(), expect.anything());
      hook.unmount();
    } finally {
      ui.dispose();
      vi.restoreAllMocks();
      window.localStorage.clear();
    }
  });
});
