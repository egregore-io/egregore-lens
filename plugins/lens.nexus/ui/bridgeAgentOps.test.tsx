// @vitest-environment jsdom
import { act, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  forkSessionOverBridge,
  invokeSessionCommandOverBridge,
  killAgentOverBridge,
  readAgentAccessOverBridge,
  readAgentActivityOverBridge,
  readCommandCatalogOverBridge,
  readSessionSkillsOverBridge,
  renameAgentOverBridge,
  rewindSessionOverBridge,
  setAgentAvatarOverBridge,
  setAgentJobRoleOverBridge,
  switchSessionModeOverBridge,
} from "./bridgeAgentOps";
import { parseBridgeAgentsRoster } from "./bridgeAgents";
import type { BridgeLiveHub, BridgeLiveHubEvent } from "./bridgeChatReader";
import { BridgeCommandsClient } from "./bridgeCommands";
import { setBridgeFeatureEnabled } from "./bridgeSwitches";
import { ActivityBars, useAgentActivity } from "./components/AgentActivityBars";
import { NexusStore } from "./store";
import type { NexusUi } from "./runtime";

type MockBridge = {
  hub: BridgeLiveHub;
  requests: Array<{ method: string; params: Record<string, unknown> }>;
  setAvailable: (caps: string[] | null) => void;
  setHandler: (fn: (method: string, params: Record<string, unknown>) => Promise<unknown>) => void;
};

function createMockBridgeHub(): MockBridge {
  const listeners = new Set<(event: BridgeLiveHubEvent) => void>();
  let available = false;
  let caps: string[] = [];
  const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
  let handler: (method: string, params: Record<string, unknown>) => Promise<unknown> = async () => ({
    ok: true,
    status: "done",
    result: {},
  });

  const hub = {
    isAvailable: () => available,
    hasCapability: (cap: string) => caps.includes(cap),
    onBridgeEvent: (listener: (event: BridgeLiveHubEvent) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    request: async (method: string, params: Record<string, unknown> = {}) => {
      requests.push({ method, params });
      return handler(method, params);
    },
  } as unknown as BridgeLiveHub;

  return {
    hub,
    requests,
    setAvailable(nextCaps: string[] | null) {
      available = nextCaps !== null;
      caps = nextCaps ?? [];
      const status = available
        ? ({ available: true, daemonBootId: "boot-1", capabilities: caps, liveStatus: "connected" } as const)
        : ({ available: false, reason: "offline" } as const);
      for (const l of listeners) l({ type: "status", status });
    },
    setHandler(fn) {
      handler = fn;
    },
  };
}

function ActivityBarsScreenHarness({ ui, agentId }: { ui: NexusUi; agentId: string }) {
  const points = useAgentActivity(ui, agentId);
  if (!points) return <div data-testid="activity-loading">loading</div>;
  return <ActivityBars points={points} testId="activity-bars-screen" />;
}

afterEach(() => {
  setBridgeFeatureEnabled("agents", false);
  setBridgeFeatureEnabled("send", false);
  setBridgeFeatureEnabled("history", false);
});

describe("bridgeAgentOps SDK, roster avatar parsing, and screen check", () => {
  it("gates all 11 agent/session operations behind agent_ops capability and fails safely when absent", async () => {
    const mock = createMockBridgeHub();
    const client = new BridgeCommandsClient(mock.hub);

    mock.setAvailable(["agents", "send", "operator_proof", "agent_lifecycle"]);
    expect(client.isAgentOpsAvailable()).toBe(false);
    expect(client.isAgentOpsReadAvailable()).toBe(false);

    await expect(
      renameAgentOverBridge(client, { source: "a_1", newName: "beta" }),
    ).rejects.toThrow(/does not support agent operations/i);
    await expect(
      readAgentActivityOverBridge(client, { agentId: "a_1" }),
    ).rejects.toThrow(/does not support agent operations/i);
    expect(mock.requests).toHaveLength(0);

    mock.setAvailable(["agents", "send", "operator_proof", "agent_ops"]);
    expect(client.isAgentOpsAvailable()).toBe(true);
    expect(client.isAgentOpsReadAvailable()).toBe(true);
    client.dispose();
  });

  it("executes all 11 agent & session operations through core.query and signed live.command", async () => {
    const mock = createMockBridgeHub();
    mock.setAvailable(["agents", "send", "operator_proof", "agent_ops"]);
    mock.setHandler(async (outerMethod, params) => {
      if (outerMethod === "core.query") {
        const q = params.method;
        if (q === "session.commands") {
          return {
            harness: "claude",
            catalogVersion: "v2",
            commands: [
              { name: "compact", class: "gateway", invocation: "structured", needsTurn: false, args: [] },
              { name: "model", class: "harness", invocation: "input-passthrough", needsTurn: false, args: [{ name: "model", type: "string", required: true }] },
            ],
          };
        }
        if (q === "session.skills") {
          return {
            harness: "claude",
            skills: [{ name: "deploy-check", description: "Check deploy", source: "project" }],
          };
        }
        if (q === "agent.access") {
          return {
            agentId: "a_1",
            harness: "claude",
            readOnly: true,
            enforcedNotice: "Read-only",
            folders: [{ path: "/work/app", label: "Workspace", mode: "rw", kind: "workspace", source: "runtime", locked: true }],
            permissions: { mode: "bypassPermissions", modeLabel: "Bypass", sandboxMode: null, approvalPolicy: null, network: "unrestricted", autoApprove: true, source: "nexus_harness" },
            bridgeHooks: [{ name: "SessionStart", source: "nexus", locked: true }],
            capabilities: { readOnlyFolders: false, customFolders: false, networkRules: false, permissionModeEdit: false, autoApproveToggle: true },
          };
        }
        if (q === "agent.activity") {
          return {
            available: true,
            agentId: "a_1",
            bucket: "1h",
            end: "2026-12-26T08:00:00.000Z",
            points: [
              { start: "2026-12-26T06:00:00.000Z", count: 1 },
              { start: "2026-12-26T07:00:00.000Z", count: 3 },
            ],
          };
        }
      }
      if (outerMethod === "live.command") {
        const inner = params.method;
        if (inner === "agent.rename") {
          return { ok: true, status: "done", result: { agentId: "a_1", sessionId: "s_1", name: "beta", previous: "alpha" } };
        }
        if (inner === "agent.kill") {
          return { ok: true, status: "done", result: { ok: true } };
        }
        if (inner === "agent.switch_mode") {
          return { ok: true, status: "done", result: { ok: true, sessionId: "s_1", agentId: "a_1", mode: "headless", transportMode: "acp", runtimeId: "s_1" } };
        }
        if (inner === "session.fork") {
          return { ok: true, status: "done", result: { sessionId: "s_fork_1", agentId: "a_fork_1", agentName: "alpha-fork", parentSessionId: "s_1", forkKind: "native", harness: "claude" } };
        }
        if (inner === "session.rewind") {
          return { ok: true, status: "done", result: { sessionId: "s_1", agentId: "a_1", agentName: "alpha", parentSessionId: "s_1", forkKind: "in_place", harness: "agy", inPlace: true } };
        }
        if (inner === "session.command") {
          return { ok: true, status: "done", result: { executed: true } };
        }
        if (inner === "agent.avatar.set") {
          return { ok: true, status: "done", result: { ok: true, agentRef: "a_1", avatar: { kind: "identicon", seed: "seed-1" } } };
        }
        if (inner === "agent.job_role.set") {
          return { ok: true, status: "done", result: { ok: true, agentRef: "a_1", jobRole: "Reviewer" } };
        }
      }
      throw new Error(`unexpected request ${outerMethod}/${String(params.method)}`);
    });

    const client = new BridgeCommandsClient(mock.hub);

    const renamed = await renameAgentOverBridge(client, { source: "a_1", newName: "beta" });
    expect(renamed.name).toBe("beta");

    await killAgentOverBridge(client, { agentId: "a_1", name: "beta" });

    const switched = await switchSessionModeOverBridge(client, { sessionId: "s_1", agentId: "a_1", mode: "headless" });
    expect(switched.mode).toBe("headless");
    expect(switched.transportMode).toBe("acp");

    const forked = await forkSessionOverBridge(client, { agentId: "a_1", sessionId: "s_1", messageOrdinal: 2 });
    expect(forked.sessionId).toBe("s_fork_1");

    const rewound = await rewindSessionOverBridge(client, { agentId: "a_1", sessionId: "s_1", contextOnly: true });
    expect(rewound.inPlace).toBe(true);

    const catalog = await readCommandCatalogOverBridge(client, { agentId: "a_1", sessionId: "s_1" });
    expect(catalog?.commands.map((c) => c.name)).toContain("model");

    await invokeSessionCommandOverBridge(client, {
      agentId: "a_1",
      sessionId: "s_1",
      command: "model",
      args: { model: "haiku" },
    });

    const skills = await readSessionSkillsOverBridge(client, { harness: "claude", cwd: "/work/app" });
    expect(skills.skills[0]?.name).toBe("deploy-check");

    const avatar = await setAgentAvatarOverBridge(client, {
      agentRef: "a_1",
      avatar: { kind: "identicon", seed: "seed-1" },
    });
    expect(avatar.avatar).toEqual({ kind: "identicon", seed: "seed-1" });

    const role = await setAgentJobRoleOverBridge(client, { agentRef: "a_1", jobRole: "Reviewer" });
    expect(role.jobRole).toBe("Reviewer");

    const access = await readAgentAccessOverBridge(client, { agentId: "a_1" });
    expect(access.permissions.mode).toBe("bypassPermissions");

    const activity = await readAgentActivityOverBridge(client, { agentId: "a_1", buckets: 2, bucket: "1h" });
    expect(activity.available).toBe(true);
    if (activity.available) {
      expect(activity.points).toHaveLength(2);
    }

    const seenMethods = mock.requests.map((r) => `${r.method}:${String(r.params.method)}`);
    expect(seenMethods).toEqual([
      "live.command:agent.rename",
      "live.command:agent.kill",
      "live.command:agent.switch_mode",
      "live.command:session.fork",
      "live.command:session.rewind",
      "core.query:session.commands",
      "live.command:session.command",
      "core.query:session.skills",
      "live.command:agent.avatar.set",
      "live.command:agent.job_role.set",
      "core.query:agent.access",
      "core.query:agent.activity",
    ]);
    client.dispose();
  });

  it("preserves structured avatar objects in parseBridgeAgentsRoster and sets agentAvatarAvailable on bridge-owned NexusStore", () => {
    const roster = parseBridgeAgentsRoster({
      livePosition: { bootId: "boot-1", liveSeq: 5 },
      agents: [
        {
          agentId: "a_1",
          sessionId: "s_1",
          name: "alpha",
          project: "default",
          presence: "live",
          avatar: { kind: "identicon", seed: "seed-alpha", palette: "warm" },
          metadata: { role: "Reviewer" },
        },
      ],
    });
    expect(roster?.agents[0]?.avatar).toEqual({
      kind: "identicon",
      seed: "seed-alpha",
      palette: "warm",
    });
    expect(roster?.agents[0]?.jobRole).toBe("Reviewer");

    const invoke = vi.fn(async () => ({}));
    const store = new NexusStore({
      backend: { invoke },
      fail: () => {},
    } as never);
    store.attachBridgeAgents({
      isActive: () => true,
      nodeId: () => "node-local-1",
      refresh: async () => {},
      isSendReady: () => true,
      isLifecycleReady: () => true,
      isAgentOpsReady: () => true,
    });
    store.applyBridgeRoster({
      bootId: "boot-1",
      liveSeq: 1,
      viewer: { localOperatorName: "operator", localOperatorProject: "default", nodeId: "node-local-1" },
      members: [],
      runtimes: [],
      openQuestionsByAgent: {},
    });
    expect(store.getSnapshot().status?.agentAvatarAvailable).toBe(true);
    expect(invoke).not.toHaveBeenCalled();
    store.dispose();
  });

  it("screen check: renders ActivityBars over bridge with Gateway OFF (zero Gateway backend invokes)", async () => {
    const mock = createMockBridgeHub();
    mock.setAvailable(["agents", "send", "operator_proof", "agent_ops"]);
    mock.setHandler(async (method, params) => {
      if (method === "core.query" && params.method === "agent.activity") {
        return {
          available: true,
          agentId: "a_screen_1",
          bucket: "1h",
          end: "2026-12-26T08:00:00.000Z",
          points: [
            { start: "2026-12-26T06:00:00.000Z", count: 2 },
            { start: "2026-12-26T07:00:00.000Z", count: 5 },
          ],
        };
      }
      return {};
    });
    const client = new BridgeCommandsClient(mock.hub);
    const gatewayInvoke = vi.fn(async () => {
      throw new Error("Gateway must not be called when bridge agent_ops is ready");
    });

    const fakeUi = {
      ctx: { backend: { invoke: gatewayInvoke } },
      readAgentActivityHistory: (args: { agentId: string; buckets?: number; bucket?: "5m" | "1h" | "4h" }) =>
        readAgentActivityOverBridge(client, args),
    } as unknown as NexusUi;

    await act(async () => {
      render(<ActivityBarsScreenHarness ui={fakeUi} agentId="a_screen_1" />);
    });

    await waitFor(() => {
      expect(screen.getByTestId("activity-bars-screen")).toBeTruthy();
    });
    expect(gatewayInvoke).not.toHaveBeenCalled();
    expect(mock.requests.some((r) => r.method === "core.query" && r.params.method === "agent.activity")).toBe(true);
    client.dispose();
  });
});
