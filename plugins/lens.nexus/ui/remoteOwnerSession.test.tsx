// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { createAgentHealthSource } from "./agentHealth";
import { AgentContextMenuContent } from "./components/AgentContextMenu";
import { AgentsGrid } from "./components/AgentsGrid";
import { makeConversation } from "./components/Conversation";
import { makeNexusContextPane } from "./components/NexusContextPane";
import { PeerLinksView } from "./components/PeerLinksView";
import { makeRailSection } from "./components/RailSection";
import { clearPeerLinksCache, type PeerLink } from "./linksApi";
import type { NexusMember, NexusRuntime } from "./model";
import type { PluginContext } from "./plugin-api";
import { NexusUi } from "./runtime";
import { resolveSessionRuntimeMode } from "./sessionRuntimeMode";
import { ContextMenu, ContextMenuTrigger } from "@/ui/design/primitives/overlays";

vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({ listProviders: async () => ({ groups: [] }) }),
}));

(globalThis as Record<string, unknown>).ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};

const GATEWAY_URL = "http://127.0.0.1:8795";

const OWNER_LINK: PeerLink = {
  node: "laptop",
  direction: "outbound",
  mode: "owner",
  generation: 1,
  status: "connected",
  rosterSynced: true,
  rosterRevision: 1,
  remoteAgentCount: 1,
  createdAt: 1000,
  updatedAt: 2000,
};

const TALK_LINK: PeerLink = {
  node: "milan",
  direction: "outbound",
  mode: "talk",
  generation: 1,
  status: "connected",
  rosterSynced: true,
  rosterRevision: 1,
  remoteAgentCount: 1,
  createdAt: 1000,
  updatedAt: 2000,
};

const LOCAL_MEMBER: NexusMember = {
  agentId: "a_shared",
  name: "bravo",
  sessionId: "s_shared",
  agent: "claude",
  role: null,
  presence: "online",
  currentWork: null,
};

const OWNER_REMOTE_MEMBER: NexusMember = {
  agentId: "a_shared",
  name: "bravo@laptop",
  sessionId: "s_shared",
  agent: "claude",
  role: null,
  presence: "online",
  currentWork: "Running checks",
  remote: true,
  node: "laptop",
  remoteName: "bravo",
};

const TALK_REMOTE_ALICE: NexusMember = {
  agentId: "a_milan",
  name: "alice@milan",
  sessionId: "s_milan",
  agent: "codex",
  role: null,
  presence: "online",
  currentWork: "Reviewing",
  remote: true,
  node: "milan",
  remoteName: "alice",
};

const OWNER_REMOTE_RUNTIME: NexusRuntime = {
  agentId: "a_shared",
  runtimeId: "s_shared",
  harness: "claude",
  transport: "pty",
  presence: "online",
  active: true,
  remote: true,
  node: "laptop",
};

const TALK_REMOTE_RUNTIME: NexusRuntime = {
  agentId: "a_milan",
  runtimeId: "s_milan",
  harness: "codex",
  transport: "acp",
  presence: "online",
  active: true,
  remote: true,
  node: "milan",
};

function makeHarness(options?: {
  members?: NexusMember[];
  runtimes?: NexusRuntime[];
  links?: PeerLink[];
  extraInvoke?: (verb: string, args?: Record<string, unknown>) => Promise<unknown> | unknown;
  withEvents?: boolean;
}) {
  const members = options?.members ?? [LOCAL_MEMBER, OWNER_REMOTE_MEMBER, TALK_REMOTE_ALICE];
  const runtimes = options?.runtimes ?? [OWNER_REMOTE_RUNTIME, TALK_REMOTE_RUNTIME];
  const links = options?.links ?? [OWNER_LINK, TALK_LINK];
  const openSurface = vi.fn();
  const invoke = vi.fn(async (verb: string, args?: Record<string, unknown>) => {
    if (options?.extraInvoke) {
      const handled = await options.extraInvoke(verb, args);
      if (handled !== undefined) return handled;
    }
    if (verb === "status") {
      return {
        configured: true,
        connected: true,
        writeAuthenticated: true,
        gatewayUrl: GATEWAY_URL,
        localOperatorName: "operator",
        localOperatorProject: "default",
        recordingMode: "gateway",
        sourceGeneration: "gen-1",
      };
    }
    if (verb === "members") return { members };
    if (verb === "threads") return { threads: [] };
    if (verb === "runtimes") return { runtimes };
    if (verb === "links_list") return { node: "desktop", links };
    if (verb === "link_invites_list") return { node: "desktop", invites: [] };
    if (verb === "link_threads_list") return { node: String(args?.node ?? ""), threads: [] };
    if (verb === "gateway_recording") return { entries: [] };
    if (verb === "dm_history") return { entries: [] };
    if (verb === "session_hitl_status") return { state: "idle" };
    if (verb === "agent_skills" || verb === "command_catalog") return { skills: [], commands: [] };
    return {};
  });
  const ctx = {
    backend: { invoke },
    events: {
      on: vi.fn((_name: string, _cb: (event: unknown) => void) => {
        const unsub = Object.assign(vi.fn(), { ready: Promise.resolve() });
        return unsub;
      }),
    },
    nav: { openSurface },
    storage: { get: (_key: string, fallback: unknown) => fallback, set: async () => {} },
    fail: vi.fn(),
    chatPlane: createChatPlaneContract(),
  } as unknown as PluginContext;
  const ui = new NexusUi(ctx);
  return { ui, invoke, openSurface, ctx };
}

beforeEach(() => {
  clearPeerLinksCache();
});

afterEach(() => {
  cleanup();
  clearPeerLinksCache();
});

describe("Lens remote session unlock for Owner peer links", () => {
  it("opens Owner-linked remote agents in session mode (with node + brief) and keeps Talk-linked agents in dm mode (no brief)", async () => {
    const h = makeHarness();
    try {
      await h.ui.store.refresh();
      await waitFor(() =>
        expect(h.ui.isOwnerRemoteNode("laptop")).toBe(true),
      );

      // 1. Owner-linked remote agent -> session mode in main + opens brief
      h.ui.openAgentSession("bravo@laptop", {
        agentId: "a_shared",
        sessionId: "s_shared",
        node: "laptop",
      });
      expect(h.openSurface).toHaveBeenCalledWith(
        "nexus-conversation",
        expect.objectContaining({
          mode: "session",
          target: "bravo@laptop",
          agentId: "a_shared",
          sessionId: "s_shared",
          node: "laptop",
          gatewayUrl: GATEWAY_URL,
        }),
        expect.objectContaining({
          title: "bravo@laptop",
          moveToRegion: true,
        }),
        expect.any(Object),
      );
      expect(h.openSurface).toHaveBeenCalledWith(
        "nexus-agent-brief",
        expect.objectContaining({
          target: "bravo@laptop",
          agentId: "a_shared",
          sessionId: "s_shared",
          node: "laptop",
        }),
        expect.objectContaining({ title: "bravo@laptop" }),
      );

      // 2. Owner-linked remote agent -> session mode in right rail
      h.openSurface.mockClear();
      h.ui.openAgentSessionInRail("bravo@laptop", {
        agentId: "a_shared",
        sessionId: "s_shared",
        node: "laptop",
      });
      expect(h.openSurface).toHaveBeenCalledExactlyOnceWith(
        "nexus-conversation",
        expect.objectContaining({
          mode: "session",
          target: "bravo@laptop",
          agentId: "a_shared",
          sessionId: "s_shared",
          node: "laptop",
        }),
        expect.objectContaining({
          title: "bravo@laptop",
          regionAffinity: "right",
          moveToRegion: true,
        }),
      );

      // 3. Talk-linked remote agent -> stays dm mode, no brief
      h.openSurface.mockClear();
      h.ui.openAgentSession("alice@milan", {
        agentId: "a_milan",
        sessionId: "s_milan",
        node: "milan",
      });
      expect(h.openSurface).toHaveBeenCalledExactlyOnceWith(
        "nexus-conversation",
        expect.objectContaining({
          mode: "dm",
          target: "alice@milan",
          agentId: "a_milan",
          sessionId: "s_milan",
          node: "milan",
        }),
        expect.objectContaining({
          title: "\u2709 alice@milan",
          moveToRegion: true,
        }),
        expect.any(Object),
      );

      h.openSurface.mockClear();
      h.ui.openAgentBrief("alice@milan", {
        agentId: "a_milan",
        sessionId: "s_milan",
        node: "milan",
      });
      expect(h.openSurface).not.toHaveBeenCalled();
    } finally {
      h.ui.dispose();
    }
  });

  it("updates RailSection, AgentsGrid, NexusContextPane, AgentContextMenu, PeerLinksView, and agentHealth to open Owner remote agents as session and Talk remote agents as dm", async () => {
    const h = makeHarness();
    try {
      await h.ui.store.refresh();
      await waitFor(() =>
        expect(h.ui.isOwnerRemoteNode("laptop")).toBe(true),
      );

      // 1. RailSection context menu labels & fallback openSideChat
      const openSideChat = vi.fn();
      const railUi = Object.assign(Object.create(Object.getPrototypeOf(h.ui)), h.ui, {
        openAgentSessionInRail: undefined,
        openSideChat,
      }) as NexusUi;
      const Rail = makeRailSection(railUi);
      render(<Rail />);
      fireEvent.click(screen.getByRole("button", { name: "Remote · laptop" }));
      const ownerRow = await screen.findByRole("button", { name: /bob@laptop/i });
      fireEvent.contextMenu(ownerRow, { clientX: 40, clientY: 80 });
      expect(await screen.findByRole("menuitem", { name: "Open agent session in main" })).toBeTruthy();
      const openSessionRail = screen.getByRole("menuitem", { name: "Open agent session in rail" });
      expect(screen.queryByRole("menuitem", { name: "Rename agent" })).toBeNull();
      fireEvent.click(openSessionRail);
      expect(openSideChat).toHaveBeenCalledWith(
        "session",
        "bravo@laptop",
        undefined,
        undefined,
        expect.objectContaining({
          authority: expect.objectContaining({ agentId: "a_shared", sessionId: "s_shared", node: "laptop" }),
          moveToRegion: true,
        }),
      );

      fireEvent.click(screen.getByRole("button", { name: "Remote · milan" }));
      const talkRow = await screen.findByRole("button", { name: /alice@milan/i });
      fireEvent.contextMenu(talkRow, { clientX: 40, clientY: 120 });
      expect(await screen.findByRole("menuitem", { name: "Open DM in main" })).toBeTruthy();
      expect(screen.getByRole("menuitem", { name: "Open DM in rail" })).toBeTruthy();
      cleanup();

      // 2. AgentsGrid (v5): each card opens the exact profile, remote node included.
      render(<AgentsGrid ui={h.ui} />);
      h.openSurface.mockClear();
      fireEvent.click(await screen.findByRole("button", { name: "View profile for alice@milan" }));
      expect(h.openSurface).toHaveBeenLastCalledWith(
        "nexus",
        expect.objectContaining({ view: "profile", node: "milan" }),
        { title: "Nexus" },
      );
      cleanup();

      // 3. NexusContextPane: Owner remote opens session with node; Talk remote opens dm
      const updateParams = vi.fn();
      const Pane = makeNexusContextPane(h.ui);
      render(
        <Pane
          params={{}}
          active={true}
          updateParams={updateParams}
        />,
      );
      fireEvent.click(await screen.findByRole("button", { name: "Open agent bravo@laptop" }));
      expect(updateParams).toHaveBeenLastCalledWith(
        expect.objectContaining({
          mode: "session",
          target: "bravo@laptop",
          agentId: "a_shared",
          sessionId: "s_shared",
          node: "laptop",
        }),
        { title: "bravo@laptop" },
      );
      fireEvent.click(screen.getByRole("button", { name: "Open agent alice@milan" }));
      expect(updateParams).toHaveBeenLastCalledWith(
        expect.objectContaining({
          mode: "dm",
          target: "alice@milan",
          agentId: "a_milan",
          sessionId: "s_milan",
          node: "milan",
        }),
        { title: "\u2709 alice@milan" },
      );
      cleanup();

      // 4. PeerLinksView: Owner link Open -> session; Talk link Open -> dm
      const spyOpenConv = vi.spyOn(h.ui, "openConversation");
      render(<PeerLinksView ui={h.ui} onBack={vi.fn()} />);
      await waitFor(() => expect(screen.getByTestId("nexus-link-card-laptop")).toBeTruthy());
      fireEvent.click(screen.getByTestId("nexus-link-card-laptop"));
      await waitFor(() => expect(screen.getByTestId("nexus-machine-detail-laptop")).toBeTruthy());
      fireEvent.click(screen.getByRole("button", { name: "Open" }));
      expect(spyOpenConv).toHaveBeenLastCalledWith(
        "session",
        "bravo@laptop",
        expect.objectContaining({ agentId: "a_shared", sessionId: "s_shared", node: "laptop" }),
      );
      fireEvent.click(screen.getByRole("button", { name: "Machines" }));
      await waitFor(() => expect(screen.getByTestId("nexus-link-card-milan")).toBeTruthy());
      fireEvent.click(screen.getByTestId("nexus-link-card-milan"));
      await waitFor(() => expect(screen.getByTestId("nexus-machine-detail-milan")).toBeTruthy());
      fireEvent.click(screen.getByRole("button", { name: "Open" }));
      expect(spyOpenConv).toHaveBeenLastCalledWith(
        "dm",
        "alice@milan",
        expect.objectContaining({ agentId: "a_milan", sessionId: "s_milan", node: "milan" }),
      );
      cleanup();

      // 5. AgentContextMenuContent explicit openMode override keeps remote gating for local actions
      render(
        <ContextMenu>
          <ContextMenuTrigger asChild>
            <button type="button">Owner remote trigger</button>
          </ContextMenuTrigger>
          <AgentContextMenuContent
            remote
            openMode="session"
            onOpenInMain={vi.fn()}
            onOpenInRail={vi.fn()}
            onRename={vi.fn()}
          />
        </ContextMenu>,
      );
      fireEvent.contextMenu(screen.getByRole("button", { name: "Owner remote trigger" }), {
        clientX: 20,
        clientY: 20,
      });
      expect(await screen.findByRole("menuitem", { name: "Open agent session in main" })).toBeTruthy();
      expect(screen.getByRole("menuitem", { name: "Open agent session in rail" })).toBeTruthy();
      expect(screen.queryByRole("menuitem", { name: "Rename agent" })).toBeNull();
      cleanup();

      // 6. agentHealth opens Owner remote alert as session, Talk remote alert as dm
      const unhealthyOwner: NexusMember = { ...OWNER_REMOTE_MEMBER, presence: "not_responding" };
      const unhealthyTalk: NexusMember = { ...TALK_REMOTE_ALICE, presence: "not_responding" };
      const h2 = makeHarness({ members: [unhealthyOwner, unhealthyTalk] });
      try {
        await h2.ui.store.refresh();
        await waitFor(() =>
          expect(h2.ui.isOwnerRemoteNode("laptop")).toBe(true),
        );
        const spyHealthOpen = vi.spyOn(h2.ui, "openConversation");
        const health = createAgentHealthSource(h2.ui);
        const alerts = health.getSnapshot();
        const ownerAlert = alerts.find((a) => a.agent.name === "bravo@laptop")!;
        const talkAlert = alerts.find((a) => a.agent.name === "alice@milan")!;
        ownerAlert.open?.();
        expect(spyHealthOpen).toHaveBeenLastCalledWith("session", "bravo@laptop", {
          agentId: "a_shared",
          sessionId: "s_shared",
          node: "laptop",
        });
        talkAlert.open?.();
        expect(spyHealthOpen).toHaveBeenLastCalledWith("dm", "alice@milan", {
          agentId: "a_milan",
          sessionId: "s_milan",
          node: "milan",
        });
        health.dispose();
      } finally {
        h2.ui.dispose();
      }
    } finally {
      h.ui.dispose();
    }
  });

  it("passes node to backend.invoke for configure_model and configure_option on remote sessions", async () => {
    const lane = { agentId: "a_shared", sessionId: "s_shared", gatewayUrl: GATEWAY_URL, node: "laptop" };
    const catalogPayload = {
      version: 1,
      binding: { agentId: lane.agentId, sessionId: lane.sessionId, runtimeId: "runtime-remote" },
      backend: "acp",
      revision: 5,
      availability: "available",
      reason: null,
      configOptions: [
        {
          id: "thought_level",
          name: "Thinking Level",
          category: "thought_level",
          type: "select",
          currentValue: "high",
          options: [
            { value: "low", name: "Low" },
            { value: "high", name: "High" },
          ],
        },
      ],
      selectors: [
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          options: [{ value: "claude-sonnet", name: "Sonnet" }],
        },
      ],
      configured: [],
      reportedActive: null,
      methods: ["session/set_config_option"],
    };
    const h = makeHarness({
      extraInvoke: (verb) => {
        if (verb === "models") return catalogPayload;
        if (verb === "configure_model") {
          return {
            status: "acknowledged",
            method: "session/set_config_option",
            nativeRequest: { bindingId: "b1", requestId: 1, modelId: "claude-sonnet" },
          };
        }
        if (verb === "configure_option") {
          return { status: "acknowledged", method: "session/set_config_option", catalog: null };
        }
        return undefined;
      },
    });
    try {
      await h.ui.store.refresh();
      await h.ui.refreshSessionModelCatalog("bravo@laptop", lane);
      const snap = h.ui.sessionModelSnapshot("bravo@laptop", lane);
      const choice = snap.acpCatalog!.choices[0]!;
      const option = snap.acpCatalog!.options[0]!;

      await h.ui.configureSessionOption("bravo@laptop", option, "low", lane);
      expect(h.invoke).toHaveBeenCalledWith(
        "configure_option",
        expect.objectContaining({
          agentId: "a_shared",
          sessionId: "s_shared",
          node: "laptop",
          configId: "thought_level",
          value: "low",
        }),
      );

      await h.ui.configureSessionModel("bravo@laptop", choice, undefined, lane);
      expect(h.invoke).toHaveBeenCalledWith(
        "configure_model",
        expect.objectContaining({
          agentId: "a_shared",
          sessionId: "s_shared",
          node: "laptop",
          modelId: "claude-sonnet",
        }),
      );
    } finally {
      h.ui.dispose();
    }
  });

  it("resolves headed/headless runtime mode for Owner remote sessions in sessionRuntimeMode and Conversation while keeping Talk gated", async () => {
    // 1. Pure sessionRuntimeMode unit check for remote node matching
    expect(
      resolveSessionRuntimeMode({
        connected: true,
        binding: {
          gatewayUrl: GATEWAY_URL,
          agentId: "a_shared",
          sessionId: "s_shared",
          node: "laptop",
        },
        fleetRuntimes: [OWNER_REMOTE_RUNTIME],
        fleetProvenanceValid: true,
      }),
    ).toBe("headed");

    expect(
      resolveSessionRuntimeMode({
        connected: true,
        binding: {
          gatewayUrl: GATEWAY_URL,
          agentId: "a_shared",
          sessionId: "s_shared",
        },
        fleetRuntimes: [OWNER_REMOTE_RUNTIME],
        fleetProvenanceValid: true,
      }),
    ).toBeUndefined();

    expect(
      resolveSessionRuntimeMode({
        connected: true,
        binding: {
          gatewayUrl: GATEWAY_URL,
          agentId: "a_shared",
          sessionId: "s_shared",
          node: "other-node",
        },
        fleetRuntimes: [OWNER_REMOTE_RUNTIME],
        fleetProvenanceValid: true,
      }),
    ).toBeUndefined();

    // 2. Conversation un-gates runtime_watch & composerRuntimeMode badge for Owner remote session
    const h = makeHarness();
    try {
      await h.ui.store.refresh();
      const Conversation = makeConversation(h.ui);
      const view = render(
        <Conversation
          params={{
            mode: "session",
            target: "bravo@laptop",
            gatewayUrl: GATEWAY_URL,
            agentId: "a_shared",
            sessionId: "s_shared",
            node: "laptop",
          }}
          active={true}
          updateParams={vi.fn()}
        />,
      );
      await waitFor(() => {
        expect(screen.getByRole("img", { name: "Headed" })).toBeTruthy();
      });
      expect(h.invoke).toHaveBeenCalledWith(
        "runtime_watch",
        expect.objectContaining({
          gatewayUrl: GATEWAY_URL,
          agentId: "a_shared",
        }), { read: true },
      );
      view.unmount();

      // 3. Talk remote session stays gated (no runtime_watch, no Headless badge)
      h.invoke.mockClear();
      const talkView = render(
        <Conversation
          params={{
            mode: "session",
            target: "alice@milan",
            gatewayUrl: GATEWAY_URL,
            agentId: "a_milan",
            sessionId: "s_milan",
            node: "milan",
          }}
          active={true}
          updateParams={vi.fn()}
        />,
      );
      await act(async () => {});
      expect(screen.queryByRole("img", { name: "Headless" })).toBeNull();
      expect(h.invoke.mock.calls.filter(([verb]) => verb === "runtime_watch")).toHaveLength(0);
      talkView.unmount();
    } finally {
      h.ui.dispose();
    }
  });
});
