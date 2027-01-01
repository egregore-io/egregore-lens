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
import { ContextMenu, ContextMenuTrigger } from "@lens/plugin";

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
  node: "outpost",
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
  name: "checker",
  sessionId: "s_shared",
  agent: "claude",
  role: null,
  presence: "online",
  currentWork: null,
};

const OWNER_REMOTE_MEMBER: NexusMember = {
  agentId: "a_shared",
  name: "checker@laptop",
  sessionId: "s_shared",
  agent: "claude",
  role: null,
  presence: "online",
  currentWork: "Running checks",
  remote: true,
  node: "laptop",
  remoteName: "checker",
};

const TALK_REMOTE_APPROVER: NexusMember = {
  agentId: "a_outpost",
  name: "approver@outpost",
  sessionId: "s_outpost",
  agent: "codex",
  role: null,
  presence: "online",
  currentWork: "Reviewing",
  remote: true,
  node: "outpost",
  remoteName: "approver",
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
  agentId: "a_outpost",
  runtimeId: "s_outpost",
  harness: "codex",
  transport: "acp",
  presence: "online",
  active: true,
  remote: true,
  node: "outpost",
};

function makeHarness(options?: {
  members?: NexusMember[];
  runtimes?: NexusRuntime[];
  links?: PeerLink[];
  extraInvoke?: (verb: string, args?: Record<string, unknown>) => Promise<unknown> | unknown;
  withEvents?: boolean;
}) {
  const members = options?.members ?? [LOCAL_MEMBER, OWNER_REMOTE_MEMBER, TALK_REMOTE_APPROVER];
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
        localOperatorName: "supervisorlogin",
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
  it("leads from any name to the one session of the person's own agents, and to the DM of people and of agents of others", async () => {
    const person: NexusMember = { ...LOCAL_MEMBER, agentId: "a_person", name: "principal", sessionId: "s_person", kind: "human", agent: "human" };
    const h = makeHarness({ members: [LOCAL_MEMBER, OWNER_REMOTE_MEMBER, TALK_REMOTE_APPROVER, person] });
    try {
      await h.ui.store.refresh();
      await waitFor(() => expect(h.ui.isOwnerRemoteNode("laptop")).toBe(true));
      const opened = (open: () => void) => {
        h.openSurface.mockClear();
        open();
        expect(h.openSurface).toHaveBeenCalledTimes(1);
        const { mode, target } = h.openSurface.mock.calls[0]![1] as { mode: string; target: string };
        return [mode, target];
      };
      for (const [name, mode] of [[LOCAL_MEMBER.name, "session"], ["checker@laptop", "session"], ["approver@outpost", "dm"], ["principal", "dm"]] as const) {
        expect(opened(() => h.ui.openAgentSession(name))).toEqual([mode, name]);
        expect(opened(() => h.ui.openSenderInRail(name, "reader"))).toEqual([mode, name]);
      }
      // Nobody of that name is here: what it wrote stands in its DM.
      expect(opened(() => h.ui.openSenderInRail("somebody"))).toEqual(["dm", "somebody"]);
    } finally {
      h.ui.dispose();
    }
  });

  it("opens Owner-linked remote agents in session mode (with node, Brief on request) and keeps Talk-linked agents in dm mode (no brief)", async () => {
    const h = makeHarness();
    try {
      await h.ui.store.refresh();
      await waitFor(() =>
        expect(h.ui.isOwnerRemoteNode("laptop")).toBe(true),
      );

      // 1. Owner-linked remote agent -> session mode in main, then explicit Brief
      h.ui.openAgentSession("checker@laptop", {
        agentId: "a_shared",
        sessionId: "s_shared",
        node: "laptop",
      });
      expect(h.openSurface).toHaveBeenCalledWith(
        "nexus-conversation",
        expect.objectContaining({
          mode: "session",
          target: "checker@laptop",
          agentId: "a_shared",
          sessionId: "s_shared",
          node: "laptop",
          gatewayUrl: GATEWAY_URL,
        }),
        expect.objectContaining({
          title: "checker@laptop",
          moveToRegion: true,
        }),
        expect.any(Object),
      );
      expect(h.openSurface).toHaveBeenCalledTimes(1);
      h.ui.openAgentBrief("checker@laptop", {
        agentId: "a_shared", sessionId: "s_shared", node: "laptop",
      });
      expect(h.openSurface).toHaveBeenCalledWith(
        "nexus-agent-brief",
        expect.objectContaining({
          target: "checker@laptop",
          agentId: "a_shared",
          sessionId: "s_shared",
          node: "laptop",
        }),
        expect.objectContaining({ title: "checker@laptop" }),
      );

      // 2. Owner-linked remote agent -> session mode in right rail
      h.openSurface.mockClear();
      h.ui.openAgentSessionInRail("checker@laptop", {
        agentId: "a_shared",
        sessionId: "s_shared",
        node: "laptop",
      });
      expect(h.openSurface).toHaveBeenCalledExactlyOnceWith(
        "nexus-conversation",
        expect.objectContaining({
          mode: "session",
          target: "checker@laptop",
          agentId: "a_shared",
          sessionId: "s_shared",
          node: "laptop",
        }),
        expect.objectContaining({
          title: "checker@laptop",
          regionAffinity: "right",
          moveToRegion: true,
        }),
      );

      // 3. Talk-linked remote agent -> stays dm mode, no brief
      h.openSurface.mockClear();
      h.ui.openAgentSession("approver@outpost", {
        agentId: "a_outpost",
        sessionId: "s_outpost",
        node: "outpost",
      });
      expect(h.openSurface).toHaveBeenCalledExactlyOnceWith(
        "nexus-conversation",
        expect.objectContaining({
          mode: "dm",
          target: "approver@outpost",
          agentId: "a_outpost",
          sessionId: "s_outpost",
          node: "outpost",
        }),
        expect.objectContaining({
          title: "\u2709 approver@outpost",
          moveToRegion: true,
        }),
        expect.any(Object),
      );

      h.openSurface.mockClear();
      h.ui.openAgentBrief("approver@outpost", {
        agentId: "a_outpost",
        sessionId: "s_outpost",
        node: "outpost",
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
      const ownerRow = await screen.findByRole("button", { name: /checker@laptop/i });
      fireEvent.contextMenu(ownerRow, { clientX: 40, clientY: 80 });
      expect(await screen.findByRole("menuitem", { name: "Open" })).toBeTruthy();
      const openSessionRail = screen.getByRole("menuitem", { name: "Open in rail" });
      expect(screen.queryByRole("menuitem", { name: "Rename agent" })).toBeNull();
      fireEvent.click(openSessionRail);
      expect(openSideChat).toHaveBeenCalledWith(
        "session",
        "checker@laptop",
        undefined,
        undefined,
        expect.objectContaining({
          authority: expect.objectContaining({ agentId: "a_shared", sessionId: "s_shared", node: "laptop" }),
          moveToRegion: true,
        }),
      );

      fireEvent.click(screen.getByRole("button", { name: "Remote · outpost" }));
      const talkRow = await screen.findByRole("button", { name: /approver@outpost/i });
      fireEvent.contextMenu(talkRow, { clientX: 40, clientY: 120 });
      expect(await screen.findByRole("menuitem", { name: "Open" })).toBeTruthy();
      expect(screen.getByRole("menuitem", { name: "Open in rail" })).toBeTruthy();
      cleanup();

      // 2. AgentsGrid: each card opens the exact profile, remote node included.
      render(<AgentsGrid ui={h.ui} />);
      h.openSurface.mockClear();
      fireEvent.click(await screen.findByRole("button", { name: "View profile for approver@outpost" }));
      expect(h.openSurface).toHaveBeenLastCalledWith(
        "nexus",
        expect.objectContaining({ view: "profile", node: "outpost" }),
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
      fireEvent.click(await screen.findByRole("button", { name: "Open agent checker@laptop" }));
      expect(updateParams).toHaveBeenLastCalledWith(
        expect.objectContaining({
          mode: "session",
          target: "checker@laptop",
          agentId: "a_shared",
          sessionId: "s_shared",
          node: "laptop",
        }),
        { title: "checker@laptop" },
      );
      fireEvent.click(screen.getByRole("button", { name: "Open agent approver@outpost" }));
      expect(updateParams).toHaveBeenLastCalledWith(
        expect.objectContaining({
          mode: "dm",
          target: "approver@outpost",
          agentId: "a_outpost",
          sessionId: "s_outpost",
          node: "outpost",
        }),
        { title: "\u2709 approver@outpost" },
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
        "checker@laptop",
        expect.objectContaining({ agentId: "a_shared", sessionId: "s_shared", node: "laptop" }),
      );
      fireEvent.click(screen.getByRole("button", { name: "Machines" }));
      await waitFor(() => expect(screen.getByTestId("nexus-link-card-outpost")).toBeTruthy());
      fireEvent.click(screen.getByTestId("nexus-link-card-outpost"));
      await waitFor(() => expect(screen.getByTestId("nexus-machine-detail-outpost")).toBeTruthy());
      fireEvent.click(screen.getByRole("button", { name: "Open" }));
      expect(spyOpenConv).toHaveBeenLastCalledWith(
        "dm",
        "approver@outpost",
        expect.objectContaining({ agentId: "a_outpost", sessionId: "s_outpost", node: "outpost" }),
      );
      cleanup();

      // 5. AgentContextMenuContent keeps remote gating for local actions
      render(
        <ContextMenu>
          <ContextMenuTrigger asChild>
            <button type="button">Owner remote trigger</button>
          </ContextMenuTrigger>
          <AgentContextMenuContent
            remote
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
      expect(await screen.findByRole("menuitem", { name: "Open" })).toBeTruthy();
      expect(screen.getByRole("menuitem", { name: "Open in rail" })).toBeTruthy();
      expect(screen.queryByRole("menuitem", { name: "Rename agent" })).toBeNull();
      cleanup();

      // 6. agentHealth opens Owner remote sign-in alert as session, Talk remote sign-in alert as dm
      const unhealthyOwner: NexusMember = { ...OWNER_REMOTE_MEMBER, presence: "needs_setup" };
      const unhealthyTalk: NexusMember = { ...TALK_REMOTE_APPROVER, presence: "needs_setup" };
      const h2 = makeHarness({ members: [unhealthyOwner, unhealthyTalk] });
      try {
        await h2.ui.store.refresh();
        await waitFor(() =>
          expect(h2.ui.isOwnerRemoteNode("laptop")).toBe(true),
        );
        const spyHealthOpen = vi.spyOn(h2.ui, "openConversation");
        const health = createAgentHealthSource(h2.ui);
        const alerts = health.getSnapshot();
        const ownerAlert = alerts.find((a) => a.agent.name === "checker@laptop")!;
        const talkAlert = alerts.find((a) => a.agent.name === "approver@outpost")!;
        ownerAlert.open?.();
        expect(spyHealthOpen).toHaveBeenLastCalledWith("session", "checker@laptop", {
          agentId: "a_shared",
          sessionId: "s_shared",
          node: "laptop",
        });
        talkAlert.open?.();
        expect(spyHealthOpen).toHaveBeenLastCalledWith("dm", "approver@outpost", {
          agentId: "a_outpost",
          sessionId: "s_outpost",
          node: "outpost",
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
      await h.ui.refreshSessionModelCatalog("checker@laptop", lane);
      const snap = h.ui.sessionModelSnapshot("checker@laptop", lane);
      const choice = snap.acpCatalog!.choices[0]!;
      const option = snap.acpCatalog!.options[0]!;

      await h.ui.configureSessionOption("checker@laptop", option, "low", lane);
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

      await h.ui.configureSessionModel("checker@laptop", choice, undefined, lane);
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
            target: "checker@laptop",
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
            target: "approver@outpost",
            gatewayUrl: GATEWAY_URL,
            agentId: "a_outpost",
            sessionId: "s_outpost",
            node: "outpost",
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
