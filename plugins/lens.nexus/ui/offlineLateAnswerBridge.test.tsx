// @vitest-environment jsdom
import { rosterFixture } from "./rosterFixture";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import type { BridgeLiveTransport } from "./bridgeChatReader";
import { makeConversation } from "./components/Conversation";
import type { PluginContext } from "./plugin-api";
import { NexusUi } from "./runtime";

vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({ listProviders: async () => ({ groups: [] }) }),
}));

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

type BridgeRequestRecord = { method: string; params: Record<string, unknown> };

function makeBridgeTransport(opts?: { nodeId?: string }) {
  const requests: BridgeRequestRecord[] = [];
  let listener: Parameters<BridgeLiveTransport["onEvent"]>[0] | null = null;
  const nodeId = opts?.nodeId ?? "node_local_1";
  let currentStatus: {
    available: boolean;
    reason?: string;
    daemonBootId?: string;
    capabilities?: readonly string[];
  } = {
    available: false,
    capabilities: [],
  };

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
      if (method === "core.query") {
        if (recParams.method === "whoami") {
          return { ok: true as const, result: { name: "operator", project: "main", nodeId } };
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
                  harness: "codex",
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
              turns: [],
              lastRecordedStep: 0,
              hasMore: false,
            },
          };
        }
        if (recParams.method === "questions.pending") {
          return { ok: true as const, result: { items: [] } };
        }
        if (recParams.method === "local.sessionQueue.read") {
          return { ok: true as const, result: { commands: [], seq: 0, revision: 0 } };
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
    connect() {
      currentStatus = {
        available: true,
        daemonBootId: "boot_1",
        capabilities: ["agents", "history", "live_wal", "send", "operator_proof"],
      };
      listener?.({
        type: "status",
        status: currentStatus,
      });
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

function seedExpiredCodexQuestion(ui: NexusUi, gatewayUrl: string, node?: string) {
  const rawItem: Record<string, unknown> = {
    requestId: "codex-q:s_1:7:1",
    sessionId: "s_1",
    runtimeId: "s_1",
    agentId: "a_1",
    harness: "codex",
    method: "elicitation/create",
    createdAtMs: 1,
    deadlineMs: 300_000,
    deadlineAtMs: 300_001,
    params: {
      sessionId: "s_1",
      mode: "form",
      message: "Deploy target",
      requestedSchema: {
        type: "object",
        properties: {
          question_0: {
            type: "string",
            title: "Target",
            oneOf: [
              { const: "staging", title: "staging" },
              { const: "production", title: "production" },
            ],
          },
        },
      },
    },
    ...(node ? { node } : {}),
  };
  ui.hookRequests.receiveBridgeOpen(gatewayUrl, rawItem);
  ui.hookRequests.receiveBridgeSettled(gatewayUrl, "s_1", "a_1", "codex-q:s_1:7:1", {
    requestId: "codex-q:s_1:7:1",
    state: "expired",
    resolvedBy: "timeout",
    settledAtMs: 5,
  });
}

function seedOpenPermissionQuestion(ui: NexusUi, gatewayUrl: string) {
  ui.hookRequests.receiveBridgeOpen(gatewayUrl, {
    requestId: "perm-open:s_1:9:1",
    sessionId: "s_1",
    runtimeId: "s_1",
    agentId: "a_1",
    harness: "codex",
    method: "session/request_permission",
    createdAtMs: 2,
    deadlineMs: 300_000,
    deadlineAtMs: 300_002,
    params: {
      sessionId: "s_1",
      toolCall: {
        toolCallId: "tc_1",
        title: "Run echo hi",
        kind: "execute",
        rawInput: { command: "echo hi" },
      },
      options: [
        { optionId: "allow_1", name: "Allow", kind: "allow_once" },
        { optionId: "deny_1", name: "Deny", kind: "reject_once" },
      ],
    },
  });
}

function commitGatewayViewer(
  ui: NexusUi,
  patch: Partial<{
    gatewayUrl: string;
    recordingMode: "gateway" | "bridge";
    writeAuthenticated: boolean;
    node?: string;
    includeMember?: boolean;
    replacingPublishedAuthority?: boolean;
  }> = {},
) {
  const gatewayUrl = patch.gatewayUrl ?? "http://127.0.0.1:4100";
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
      gatewayOffline: false,
      status: {
        configured: true,
        connected: true,
        gatewayUrl,
        recordingMode: patch.recordingMode ?? "gateway",
        writeAuthenticated: patch.writeAuthenticated ?? true,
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

describe("offline local-bridge late answer through mounted Conversation", () => {
  it("submits a late answer after real holdOfflineForTransport while keeping ordinary permission answers disabled", async () => {
    localStorage.setItem("lens.bridge.agents", "1");
    localStorage.setItem("lens.bridge.history", "1");
    localStorage.setItem("lens.bridge.send", "1");
    const bridge = makeBridgeTransport();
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
        commitGatewayViewer(ui, {
          gatewayUrl: "http://127.0.0.1:4100",
          recordingMode: "gateway",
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

      act(() => {
        seedExpiredCodexQuestion(ui, "http://127.0.0.1:4100");
      });

      await screen.findByText("Codex gave up waiting");
      fireEvent.click(screen.getByLabelText("production"));
      fireEvent.click(screen.getByRole("button", { name: "Send late answer" }));

      await waitFor(() => {
        const promptCalls = bridge.requests.filter(
          (r) => r.method === "live.command" && r.params.method === "chat.prompt",
        );
        expect(promptCalls).toHaveLength(1);
        expect(promptCalls[0]?.params.params).toMatchObject({
          agentId: "a_1",
          expectedSessionId: "s_1",
          name: "worker",
          text: 'Your question "Deploy target" timed out before I answered. My answer: Target: production',
        });
      });
      expect(invoke.mock.calls.some(([verb]) => verb === "prompt")).toBe(false);
    } finally {
      ui.dispose();
    }
  });

  it("keeps ordinary permission answers disabled after holdOfflineForTransport even when bridge send is enabled", async () => {
    localStorage.setItem("lens.bridge.agents", "1");
    localStorage.setItem("lens.bridge.history", "1");
    localStorage.setItem("lens.bridge.send", "1");
    const bridge = makeBridgeTransport();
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
        commitGatewayViewer(ui, {
          gatewayUrl: "http://127.0.0.1:4100",
          recordingMode: "gateway",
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

      act(() => {
        seedOpenPermissionQuestion(ui, "http://127.0.0.1:4100");
      });

      await screen.findByText(/execute: Run echo hi/);
      const permButtons = screen.getAllByRole("button").filter((btn) =>
        /^(allow|approve|always allow|deny|decline)$/i.test(btn.textContent?.trim() ?? ""),
      );
      expect(permButtons.length).toBeGreaterThan(0);
      for (const btn of permButtons) {
        expect((btn as HTMLButtonElement).disabled).toBe(true);
      }
      expect(invoke.mock.calls.some(([verb]) => verb === "hook_request_reply")).toBe(false);
    } finally {
      ui.dispose();
    }
  });

  it("excludes bridge viewers from holdOfflineForTransport and still sends late answers without writeAuth", async () => {
    localStorage.setItem("lens.bridge.agents", "1");
    localStorage.setItem("lens.bridge.history", "1");
    localStorage.setItem("lens.bridge.send", "1");
    const bridge = makeBridgeTransport();
    Object.defineProperty(window, "lensElectron", {
      configurable: true,
      value: { bridgeLive: bridge.transport },
    });
    const invoke = vi.fn(async () => ({ ok: true }));
    const ui = new NexusUi(makeCtx(invoke));
    try {
      bridge.connect();
      await vi.waitFor(() => expect(ui.bridgeCommands.isAvailable()).toBe(true));
      await vi.waitFor(() => expect(ui.store.getSnapshot().status?.gatewayUrl).toBe("bridge://local"));
      vi.spyOn(ui.store, "refresh").mockResolvedValue(undefined);
      vi.spyOn(ui.store, "refreshForMount").mockResolvedValue(undefined);

      act(() => {
        commitGatewayViewer(ui, {
          gatewayUrl: "bridge://local",
          recordingMode: "bridge",
          writeAuthenticated: false,
        });
      });

      const held = ui.store.holdOfflineForTransport("network down");
      expect(held).toBe(false);
      expect(ui.store.getSnapshot().gatewayOffline).toBe(false);
      expect(ui.store.getSnapshot().status?.connected).toBe(true);
      expect(ui.store.getSnapshot().status?.writeAuthenticated).toBe(false);

      const Conversation = makeConversation(ui);
      render(
        <Conversation
          params={{
            mode: "session",
            target: "worker",
            agentId: "a_1",
            sessionId: "s_1",
            gatewayUrl: "bridge://local",
          }}
          active
          updateParams={() => {}}
        />,
      );

      act(() => {
        seedExpiredCodexQuestion(ui, "bridge://local");
      });

      await screen.findByText("Codex gave up waiting");
      fireEvent.click(screen.getByLabelText("production"));
      fireEvent.click(screen.getByRole("button", { name: "Send late answer" }));

      await waitFor(() => {
        expect(
          bridge.requests.filter((r) => r.method === "live.command" && r.params.method === "chat.prompt"),
        ).toHaveLength(1);
      });
    } finally {
      ui.dispose();
    }
  });

  it("rejects late answer when sourceEpoch advances before submit", async () => {
    localStorage.setItem("lens.bridge.agents", "1");
    localStorage.setItem("lens.bridge.history", "1");
    localStorage.setItem("lens.bridge.send", "1");
    const bridge = makeBridgeTransport();
    Object.defineProperty(window, "lensElectron", {
      configurable: true,
      value: { bridgeLive: bridge.transport },
    });
    const invoke = vi.fn(async () => ({ ok: true }));
    const ui = new NexusUi(makeCtx(invoke));
    try {
      bridge.connect();
      await vi.waitFor(() => expect(ui.bridgeCommands.isAvailable()).toBe(true));
      await vi.waitFor(() => expect(ui.store.getSnapshot().status?.gatewayUrl).toBe("bridge://local"));
      vi.spyOn(ui.store, "refresh").mockResolvedValue(undefined);
      vi.spyOn(ui.store, "refreshForMount").mockResolvedValue(undefined);
      act(() => {
        commitGatewayViewer(ui, {
          gatewayUrl: "http://127.0.0.1:4100",
          recordingMode: "gateway",
          writeAuthenticated: true,
        });
      });
      act(() => {
        expect(ui.store.holdOfflineForTransport("network down")).toBe(true);
      });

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

      act(() => {
        seedExpiredCodexQuestion(ui, "http://127.0.0.1:4100");
      });

      await screen.findByText("Codex gave up waiting");
      fireEvent.click(screen.getByLabelText("production"));

      const storeInternal = ui.store as unknown as {
        snapshot: { sourceEpoch: number };
      };
      storeInternal.snapshot = {
        ...storeInternal.snapshot,
        sourceEpoch: storeInternal.snapshot.sourceEpoch + 1,
      };

      fireEvent.click(screen.getByRole("button", { name: "Send late answer" }));
      await new Promise((r) => setTimeout(r, 30));
      expect(
        bridge.requests.filter((r) => r.method === "live.command" && r.params.method === "chat.prompt"),
      ).toHaveLength(0);
    } finally {
      ui.dispose();
    }
  });

  it("blocks late answer when bridge send is disabled, lane is remote, authority is replacing, or member is missing", async () => {
    const cases: Array<{
      name: string;
      enableBridgeSend: boolean;
      node?: string;
      includeMember?: boolean;
      replacingPublishedAuthority?: boolean;
    }> = [
      { name: "bridge send disabled", enableBridgeSend: false },
      { name: "remote peer lane", enableBridgeSend: true, node: "peer-node" },
      { name: "replacing published authority", enableBridgeSend: true, replacingPublishedAuthority: true },
      { name: "missing member", enableBridgeSend: true, includeMember: false },
    ];

    for (const tc of cases) {
      cleanup();
      localStorage.clear();
      localStorage.setItem("lens.bridge.agents", "1");
      localStorage.setItem("lens.bridge.history", "1");
      localStorage.setItem("lens.bridge.send", tc.enableBridgeSend ? "1" : "0");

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
          commitGatewayViewer(ui, {
            gatewayUrl: "http://127.0.0.1:4100",
            recordingMode: "gateway",
            writeAuthenticated: true,
            node: tc.node,
            includeMember: tc.includeMember,
          });
        });
        act(() => {
          expect(ui.store.holdOfflineForTransport("network down")).toBe(true);
        });
        if (tc.replacingPublishedAuthority) {
          Object.defineProperty(ui.store, "replacingPublishedAuthority", {
            configurable: true,
            get: () => true,
          });
        }

        const Conversation = makeConversation(ui);
        render(
          <Conversation
            params={{
              mode: "session",
              target: "worker",
              agentId: "a_1",
              sessionId: "s_1",
              gatewayUrl: "http://127.0.0.1:4100",
              ...(tc.node ? { node: tc.node } : {}),
            }}
            active
            updateParams={() => {}}
          />,
        );

        act(() => {
          seedExpiredCodexQuestion(ui, "http://127.0.0.1:4100", tc.node);
        });

        await new Promise((r) => setTimeout(r, 25));
        expect(ui.store.getSnapshot().gatewayOffline, tc.name).toBe(true);
        expect(ui.store.getSnapshot().status?.connected, tc.name).toBe(false);
        expect(ui.store.getSnapshot().status?.writeAuthenticated, tc.name).toBe(false);
        expect(screen.queryByRole("button", { name: "Send late answer" }), tc.name).toBeNull();
        expect(
          bridge.requests.filter((r) => r.method === "live.command" && r.params.method === "chat.prompt"),
          tc.name,
        ).toHaveLength(0);
      } finally {
        ui.dispose();
      }
    }
  });
});
