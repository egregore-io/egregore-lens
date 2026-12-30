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

function makeBridgeTransport(opts?: { historyTurns?: readonly Record<string, unknown>[] }) {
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
  it("runs /compact over chat.compact after real holdOfflineForTransport (connected:false), and keeps negative guards", async () => {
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
      await waitFor(() => {
        expect(bridge.requests.some((r) => r.method === "session.compact")).toBe(true);
      });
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
