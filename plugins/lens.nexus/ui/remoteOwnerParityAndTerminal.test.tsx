// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { AgentBrief } from "./agentBrief";
import { makeConversation } from "./components/Conversation";
import { makeRailSection } from "./components/RailSection";
import { makeFramedConversation } from "./laneHeader";
import { clearPeerLinksCache, type PeerLink } from "./linksApi";
import type { NexusMember, NexusRuntime } from "./model";
import type { PluginContext } from "./plugin-api";
import { NexusUi } from "./runtime";
import { agentTerminalEndpoint } from "./terminalEndpoint";
import { createNexusTerminalProvider } from "./terminalProvider";

vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({ listProviders: async () => ({ groups: [] }) }),
}));

vi.mock("@/ui/terminal/TerminalPane", () => ({
  TerminalPane: ({
    pane,
  }: {
    pane: { terminalBinding?: { endpoint?: { endpointId?: string } } };
  }) => (
    <div data-testid="terminal-pane-stub">
      {pane.terminalBinding?.endpoint?.endpointId}
    </div>
  ),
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
  kind: "agent",
  agent: "claude",
  role: null,
  presence: "online",
  currentWork: null,
};

const OWNER_REMOTE_MEMBER: NexusMember = {
  agentId: "a_shared",
  name: "checker@laptop",
  sessionId: "s_shared",
  kind: "agent",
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
  kind: "agent",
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
  capabilities: ["prompt", "observe", "attach"],
};

const TALK_REMOTE_RUNTIME: NexusRuntime = {
  agentId: "a_outpost",
  runtimeId: "s_outpost",
  harness: "codex",
  transport: "pty",
  presence: "online",
  active: true,
  remote: true,
  node: "outpost",
  capabilities: ["prompt", "observe", "attach"],
};

function makeHarness(options?: {
  members?: NexusMember[];
  runtimes?: NexusRuntime[];
  links?: PeerLink[];
  agentLifecycleAuthorized?: boolean;
  extraInvoke?: (verb: string, args?: Record<string, unknown>) => Promise<unknown> | unknown;
}) {
  const members = options?.members ?? [LOCAL_MEMBER, OWNER_REMOTE_MEMBER, TALK_REMOTE_APPROVER];
  const runtimes = options?.runtimes ?? [OWNER_REMOTE_RUNTIME, TALK_REMOTE_RUNTIME];
  const links = options?.links ?? [OWNER_LINK, TALK_LINK];
  const openSurface = vi.fn();
  const openTerminal = vi.fn();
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
        agentLifecycleAuthorized: options?.agentLifecycleAuthorized ?? true,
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
    if (verb === "gateway_recording" || verb === "dm_history") {
      return { entries: [] };
    }
    if (verb === "session_messages" || verb === "session_messages_page") {
      return { rows: [], entries: [] };
    }
    if (verb === "session_hitl_status") return { state: "idle" };
    if (verb === "agent_skills" || verb === "command_catalog" || verb === "commands") {
      return { skills: [], commands: [], catalogVersion: "1" };
    }
    if (verb === "queue_snapshot") {
      return {
        target: String(args?.name ?? ""),
        sessionId: String(args?.sessionId ?? ""),
        turnActive: false,
        steerCapability: "native_steer",
        seq: 1,
        revision: 1,
        commands: [],
      };
    }
    if (verb === "switch_mode") {
      return {
        ok: true,
        sessionId: String(args?.sessionId ?? "s_shared"),
        agentId: String(args?.agentId ?? "a_shared"),
        mode: args?.mode ?? "headless",
        transportMode: args?.mode === "headed" ? "pty" : "acp",
        runtimeId: "rt_new",
      };
    }
    if (verb === "agent_lifecycle_submit") {
      return {
        commandId: "cmd_lc_1",
        status: "pending",
        createdAt: 1700000000000,
        revision: 1,
        seq: 1,
        sessionId: String(args?.sessionId ?? "s_shared"),
      };
    }
    if (verb === "agent_lifecycle_status") {
      return {
        commandId: String(args?.commandId ?? "cmd_lc_1"),
        agentId: String(args?.agentId ?? "a_shared"),
        sessionId: String(args?.sessionId ?? "s_shared"),
        action: String(args?.action ?? "stop"),
        phase: "stopped",
        revision: 2,
      };
    }
    if (verb === "delete_agent" || verb === "kill_agent" || verb === "compact") {
      return { ok: true };
    }
    if (verb === "steer") {
      return {
        sessionId: String(args?.sessionId ?? "s_shared"),
        accepted: true,
        delivery: "native",
        turnId: "turn_1",
      };
    }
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
    terminal: { open: openTerminal },
    storage: { get: (_key: string, fallback: unknown) => fallback, set: async () => {} },
    fail: vi.fn(),
    chatPlane: createChatPlaneContract(),
  } as unknown as PluginContext;
  const ui = new NexusUi(ctx);
  return { ui, invoke, openSurface, openTerminal, ctx };
}

beforeEach(() => {
  window.localStorage.removeItem("lens.terminalDoor.skipConfirm");
  clearPeerLinksCache();
});

afterEach(() => {
  cleanup();
  window.localStorage.removeItem("lens.terminalDoor.skipConfirm");
  clearPeerLinksCache();
});

describe("Owner remote parity & terminal attach", () => {
  it.each([
    { scenario: "same-ID peer disconnect", peerSessionId: "s_shared", localLost: false },
    { scenario: "distinct-ID peer disconnect", peerSessionId: "s_peer", localLost: false },
    { scenario: "local binding loss", peerSessionId: "s_peer", localLost: true },
  ])("keeps the native tray scoped to the local runtime after $scenario", async ({ peerSessionId, localLost }) => {
    let disconnected = false;
    const local = {
      agentId: "a_shared",
      sessionId: "s_shared",
      gatewayUrl: GATEWAY_URL,
    };
    const localRuntime: NexusRuntime = {
      agentId: local.agentId,
      runtimeId: local.sessionId,
      harness: "claude",
      transport: "pty",
      presence: "online",
      active: true,
    };
    const h = makeHarness({
      extraInvoke: (verb) => {
        const localOffline = disconnected && localLost;
        const peerUnreachable = disconnected && !localLost;
        if (verb === "members") {
          return { members: [
            { ...LOCAL_MEMBER, presence: localOffline ? "offline" : "online" },
            { ...OWNER_REMOTE_MEMBER, sessionId: peerSessionId, presence: peerUnreachable ? "unreachable" : "online" },
          ] };
        }
        if (verb === "runtimes") {
          // Fleet excludes stopped locals but retains unreachable peer rows with active=false.
          return { runtimes: [
            ...(localOffline ? [] : [localRuntime]),
            { ...OWNER_REMOTE_RUNTIME, runtimeId: peerSessionId,
              presence: peerUnreachable ? "unreachable" : "online", active: !peerUnreachable },
          ] };
        }
        if (verb === "queue_snapshot") {
          return {
            target: LOCAL_MEMBER.name,
            sessionId: local.sessionId,
            sourceGeneration: "gen-1",
            seq: 1,
            revision: 1,
            commands: [],
            nativeQueue: {
              sessionId: local.sessionId,
              revision: 1,
              trayObservable: true,
              trayCount: 1,
              trayMessageCount: 1,
              trayCapacity: 16,
              autoSendNowThreshold: 10,
              sendNowAvailable: true,
              sending: false,
              tray: [{ index: 0, preview: "local queued input", truncated: false,
                sendNow: false, origin: "terminal", messageCount: 1 }],
              overflowCount: 0,
              overflow: [],
            },
          };
        }
        return undefined;
      },
    });
    try {
      await h.ui.store.refresh();
      const key = h.ui.sessionLaneKey(LOCAL_MEMBER.name, local);
      await h.ui.refreshQueueProjection(LOCAL_MEMBER.name, local, 1);
      const queued = h.ui.sessionStream.getSnapshot(key).nativeQueue;
      expect(queued?.tray[0]?.preview).toBe("local queued input");

      disconnected = true;
      await h.ui.store.refresh();
      const observed = h.ui.store.getSnapshot();
      if (localLost) {
        expect(observed.members.find((m) => m.name === LOCAL_MEMBER.name)?.presence).toBe("offline");
        expect(h.ui.sessionStream.getSnapshot(key).nativeQueue).toBeNull();
      } else {
        expect(observed.runtimes.find((row) => row.node === "laptop")).toMatchObject({
          presence: "unreachable", active: false, runtimeId: peerSessionId,
        });
        expect(observed.members.find((m) => m.name === LOCAL_MEMBER.name)?.presence).toBe("online");
        expect(h.ui.sessionStream.getSnapshot(key).nativeQueue).toEqual(queued);
      }
    } finally {
      h.ui.dispose();
    }
  });

  it("unlocks compact and steer for Owner remote sessions with node, while strictly blocking Talk links", async () => {
    const h = makeHarness();
    try {
      await h.ui.store.refresh();
      await waitFor(() => expect(h.ui.isOwnerRemoteNode("laptop")).toBe(true));

      // Owner remote runComposerCompact forwards node to backend compact
      const outcome = await h.ui.runComposerCompact(
        "checker@laptop",
        {
          agentId: "a_shared",
          sessionId: "s_shared",
          gatewayUrl: GATEWAY_URL,
          node: "laptop",
        },
        {},
        "full",
        { text: "/compact", draftKey: 1, draftRevision: 1 },
      );
      expect(outcome).toEqual({ kind: "requested" });
      expect(h.invoke).toHaveBeenCalledWith(
        "compact",
        expect.objectContaining({
          name: "checker@laptop",
          agentId: "a_shared",
          sessionId: "s_shared",
          expectedGatewayUrl: GATEWAY_URL,
          node: "laptop",
        }),
      );

      // Owner remote steerSession forwards node to backend steer
      await h.ui.steerSession("checker@laptop", "adjust course", "steer-owner-1", {
        agentId: "a_shared",
        sessionId: "s_shared",
        gatewayUrl: GATEWAY_URL,
        node: "laptop",
      });
      expect(h.invoke).toHaveBeenCalledWith(
        "steer",
        expect.objectContaining({
          name: "checker@laptop",
          agentId: "a_shared",
          sessionId: "s_shared",
          expectedGatewayUrl: GATEWAY_URL,
          node: "laptop",
          message: "adjust course",
          clientMessageId: "steer-owner-1",
        }),
      );

      // Talk remote session compact is strictly blocked before any backend RPC
      h.invoke.mockClear();
      expect(() =>
        h.ui.runComposerCompact(
          "approver@outpost",
          {
            agentId: "a_outpost",
            sessionId: "s_outpost",
            gatewayUrl: GATEWAY_URL,
            node: "outpost",
          },
          {},
          "no-note",
          { text: "/compact", draftKey: 2, draftRevision: 1 },
        ),
      ).toThrow(/remote/i);
      expect(h.invoke.mock.calls.filter(([verb]) => verb === "compact")).toHaveLength(0);

      // Conversation un-gates compactAction for Owner remote, keeps Talk gated
      const hConv = makeHarness();
      try {
        await hConv.ui.store.refresh();
        await waitFor(() => expect(hConv.ui.isOwnerRemoteNode("laptop")).toBe(true));
        const Conversation = makeConversation(hConv.ui);
        const ownerView = render(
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
        await waitFor(() =>
          expect(screen.getByRole("button", { name: /^Context remaining/i })).toBeTruthy(),
        );
        fireEvent.click(screen.getByRole("button", { name: /^Context remaining/i }));
        const compactBtn = await screen.findByTestId("composer-context-compact-btn");
        expect((compactBtn as HTMLButtonElement).disabled).toBe(false);
        fireEvent.click(compactBtn);
        await waitFor(() =>
          expect(hConv.invoke).toHaveBeenCalledWith(
            "compact",
            expect.objectContaining({
              name: "checker@laptop",
              agentId: "a_shared",
              sessionId: "s_shared",
              node: "laptop",
            }),
          ),
        );
        ownerView.unmount();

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
        const talkContextBtn = await screen.findByRole("button", { name: /^Context remaining/i });
        fireEvent.click(talkContextBtn);
        await act(async () => {});
        expect(screen.queryByTestId("composer-context-compact-btn")).toBeNull();
        expect(screen.queryByRole("button", { name: "Compact" })).toBeNull();
        talkView.unmount();
      } finally {
        hConv.ui.dispose();
      }
    } finally {
      h.ui.dispose();
    }
  });

  it("wires switchSessionMode for Owner remote sessions and blocks Talk links", async () => {
    const h = makeHarness();
    try {
      await h.ui.store.refresh();
      await waitFor(() => expect(h.ui.isOwnerRemoteNode("laptop")).toBe(true));

      const switchFn = (
        h.ui as unknown as {
          switchSessionMode: (
            target: string,
            mode: "headed" | "headless",
            authority?: {
              agentId: string;
              sessionId: string;
              gatewayUrl?: string;
              node?: string;
            },
          ) => Promise<unknown>;
        }
      ).switchSessionMode;

      const res = await switchFn.call(h.ui, "checker@laptop", "headless", {
        agentId: "a_shared",
        sessionId: "s_shared",
        gatewayUrl: GATEWAY_URL,
        node: "laptop",
      });
      expect(res).toMatchObject({
        ok: true,
        sessionId: "s_shared",
        agentId: "a_shared",
        mode: "headless",
        transportMode: "acp",
      });
      expect(h.invoke).toHaveBeenCalledWith(
        "switch_mode",
        expect.objectContaining({
          name: "checker@laptop",
          agentId: "a_shared",
          sessionId: "s_shared",
          expectedGatewayUrl: GATEWAY_URL,
          node: "laptop",
          mode: "headless",
        }),
      );

      // Talk link MUST be blocked with zero backend calls
      h.invoke.mockClear();
      await expect(
        switchFn.call(h.ui, "approver@outpost", "headless", {
          agentId: "a_outpost",
          sessionId: "s_outpost",
          gatewayUrl: GATEWAY_URL,
          node: "outpost",
        }),
      ).rejects.toThrow(/owner/i);
      expect(h.invoke.mock.calls.filter(([verb]) => verb === "switch_mode")).toHaveLength(0);
    } finally {
      h.ui.dispose();
    }
  });

  it("enables lifecycle (Restart/Stop/Resume, Kill, Delete, Switch mode) for Owner remote agents, isolates local tombstones, and denies Talk links", async () => {
    const h = makeHarness();
    try {
      await h.ui.store.refresh();
      await waitFor(() => expect(h.ui.isOwnerRemoteNode("laptop")).toBe(true));

      // 1. runAgentLifecycleAction passes node on Owner remote member
      const op = await h.ui.runAgentLifecycleAction(OWNER_REMOTE_MEMBER, "stop");
      expect(op).not.toBeNull();
      expect(h.invoke).toHaveBeenCalledWith(
        "agent_lifecycle_submit",
        expect.objectContaining({
          agentId: "a_shared",
          sessionId: "s_shared",
          action: "stop",
          node: "laptop",
        }),
      );
      await waitFor(() =>
        expect(h.invoke).toHaveBeenCalledWith(
          "agent_lifecycle_status",
          expect.objectContaining({
            agentId: "a_shared",
            sessionId: "s_shared",
            node: "laptop",
          }),
        ),
      );

      // 2. Talk remote member is strictly blocked for runAgentLifecycleAction, killAgent, deleteAgent
      h.invoke.mockClear();
      await expect(h.ui.runAgentLifecycleAction(TALK_REMOTE_APPROVER, "stop")).rejects.toThrow(/owner/i);
      await expect(
        h.ui.killAgent(TALK_REMOTE_APPROVER.agentId!, { node: "outpost" }),
      ).rejects.toThrow(/remote/i);
      await expect(
        h.ui.deleteAgentConfirmed(TALK_REMOTE_APPROVER.agentId!, TALK_REMOTE_APPROVER.name, {
          gatewayUrl: GATEWAY_URL,
          agentId: TALK_REMOTE_APPROVER.agentId!,
          sessionId: TALK_REMOTE_APPROVER.sessionId,
          node: "outpost",
        }),
      ).rejects.toThrow(/remote/i);
      expect(
        h.invoke.mock.calls.filter(([verb]) =>
          ["agent_lifecycle_submit", "kill_agent", "delete_agent"].includes(verb),
        ),
      ).toHaveLength(0);

      // 3. killAgent and deleteAgentConfirmed pass node for Owner remote and DO NOT tombstone local same-ID checker
      await h.ui.killAgent(OWNER_REMOTE_MEMBER.agentId!, { node: "laptop" });
      expect(h.invoke).toHaveBeenCalledWith(
        "kill_agent",
        expect.objectContaining({ name: "a_shared", node: "laptop" }),
      );

      await h.ui.deleteAgentConfirmed(OWNER_REMOTE_MEMBER.agentId!, OWNER_REMOTE_MEMBER.name, {
        gatewayUrl: GATEWAY_URL,
        agentId: OWNER_REMOTE_MEMBER.agentId!,
        sessionId: OWNER_REMOTE_MEMBER.sessionId,
        node: "laptop",
      });
      expect(h.invoke).toHaveBeenCalledWith(
        "delete_agent",
        expect.objectContaining({
          name: "a_shared",
          expectedGatewayUrl: GATEWAY_URL,
          node: "laptop",
        }),
      );
      const afterMembers = h.ui.store.getSnapshot().members;
      expect(afterMembers.some((m) => m.name === "checker" && !m.remote)).toBe(true);
      expect(afterMembers.some((m) => m.name === "checker@laptop")).toBe(false);

      // 4. RailSection AgentContextMenu shows lifecycle & switch mode for Owner remote, hides for Talk remote
      const h2 = makeHarness();
      try {
        await h2.ui.store.refresh();
        await waitFor(() => expect(h2.ui.isOwnerRemoteNode("laptop")).toBe(true));
        const Rail = makeRailSection(h2.ui);
        render(<Rail />);

        fireEvent.click(screen.getByRole("button", { name: "Remote · laptop" }));
        const ownerRow = await screen.findByRole("button", { name: /checker@laptop/i });
        fireEvent.contextMenu(ownerRow, { clientX: 40, clientY: 80 });
        expect(await screen.findByRole("menuitem", { name: "Restart agent" })).toBeTruthy();
        expect(screen.getByRole("menuitem", { name: "Stop agent" })).toBeTruthy();
        expect(screen.getByRole("menuitem", { name: "Switch to headless" })).toBeTruthy();
        expect(screen.getByRole("menuitem", { name: "Kill runtime" })).toBeTruthy();
        expect(screen.getByRole("menuitem", { name: "Delete agent…" })).toBeTruthy();
        // Rename stays local-only
        expect(screen.queryByRole("menuitem", { name: "Rename agent" })).toBeNull();

        fireEvent.click(screen.getByRole("menuitem", { name: "Switch to headless" }));
        await waitFor(() =>
          expect(h2.invoke).toHaveBeenCalledWith(
            "switch_mode",
            expect.objectContaining({
              agentId: "a_shared",
              sessionId: "s_shared",
              mode: "headless",
              node: "laptop",
            }),
          ),
        );
        if (screen.queryByRole("menu")) {
          fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
        }

        fireEvent.click(await screen.findByRole("button", { name: "Remote · outpost" }));
        const talkRow = await screen.findByRole("button", { name: /approver@outpost/i });
        fireEvent.contextMenu(talkRow, { clientX: 40, clientY: 120 });
        expect(await screen.findByRole("menuitem", { name: "Open DM in main" })).toBeTruthy();
        expect(screen.queryByRole("menuitem", { name: "Restart agent" })).toBeNull();
        expect(screen.queryByRole("menuitem", { name: "Stop agent" })).toBeNull();
        expect(screen.queryByRole("menuitem", { name: "Switch to headless" })).toBeNull();
        expect(screen.queryByRole("menuitem", { name: "Kill runtime" })).toBeNull();
        expect(screen.queryByRole("menuitem", { name: "Delete agent…" })).toBeNull();
      } finally {
        h2.ui.dispose();
      }
    } finally {
      h.ui.dispose();
    }
  });

  it("waits for the killed Owner peer to go offline when the first refresh is stale", async () => {
    let killAccepted = false;
    let postKillReads = 0;
    const h = makeHarness({
      members: [OWNER_REMOTE_MEMBER],
      links: [OWNER_LINK],
      runtimes: [],
      extraInvoke(verb) {
        if (verb === "kill_agent") {
          killAccepted = true;
          return { ok: true };
        }
        if (verb === "members" && killAccepted) {
          return {
            members: [{
              ...OWNER_REMOTE_MEMBER,
              presence: ++postKillReads === 1 ? "online" : "offline",
            }],
          };
        }
      },
    });
    try {
      await h.ui.store.refresh();
      await waitFor(() => expect(h.ui.isOwnerRemoteNode("laptop")).toBe(true));

      await h.ui.killAgent(OWNER_REMOTE_MEMBER.agentId!, { node: "laptop" });

      expect(h.invoke).toHaveBeenCalledWith("kill_agent", {
        name: OWNER_REMOTE_MEMBER.agentId,
        node: "laptop",
      });
      expect(h.ui.store.getSnapshot().members).toEqual([
        expect.objectContaining({ ...OWNER_REMOTE_MEMBER, presence: "offline" }),
      ]);
      expect(postKillReads).toBe(2);
    } finally {
      h.ui.dispose();
    }
  });

  it("cleans up only the deleted Owner peer lane when local agent and session IDs match", async () => {
    let deleted = false;
    const h = makeHarness({
      extraInvoke(verb, args) {
        if (verb === "models" && args?.name === LOCAL_MEMBER.name) {
          return {
            agentId: LOCAL_MEMBER.agentId,
            sessionId: LOCAL_MEMBER.sessionId,
            runtimeId: "runtime-local-checker",
            adapterGeneration: "adapter-local-checker",
            catalogRevision: "catalog-local-checker",
            availability: "selectable",
            models: [{ id: "local-model", displayName: "Local model" }],
          };
        }
        if (verb === "delete_agent") {
          deleted = true;
          return { ok: true };
        }
        if (verb === "members" && deleted) return { members: [LOCAL_MEMBER, TALK_REMOTE_APPROVER] };
      },
    });
    const local = { gatewayUrl: GATEWAY_URL, agentId: "a_shared", sessionId: "s_shared" };
    const peer = { ...local, node: "laptop" };
    const localKey = h.ui.sessionLaneKey(LOCAL_MEMBER.name, local);
    const peerKey = h.ui.sessionLaneKey(OWNER_REMOTE_MEMBER.name, peer);
    const release: Array<() => void> = [];
    try {
      await h.ui.store.refresh();
      await waitFor(() => expect(h.ui.isOwnerRemoteNode(peer.node)).toBe(true));
      h.ui.openAgentSession(LOCAL_MEMBER.name, local);
      const activeBefore = h.ui.activeLane();
      expect(activeBefore).toMatchObject({ mode: "session", target: LOCAL_MEMBER.name, ...local });
      const { catalog: localCatalog } = await h.ui.refreshSessionModelCatalog(LOCAL_MEMBER.name, local);
      expect(localCatalog?.catalogRevision).toBe("catalog-local-checker");
      // Reading model state registers the peer binding just as mounting its pane does.
      expect.soft(h.ui.sessionModelSnapshot(OWNER_REMOTE_MEMBER.name, peer).catalog).toBeNull();
      h.openSurface.mockClear();
      release.push(
        h.ui.retainSessionObserver(LOCAL_MEMBER.name, local.sessionId, local),
        h.ui.retainSessionObserver(OWNER_REMOTE_MEMBER.name, peer.sessionId, peer),
      );
      h.ui.sessionStream.seed(localKey, [{ id: "local-row", role: "agent", when: 1, text: "Local chat" }], true);
      h.ui.sessionStream.seed(peerKey, [{ id: "peer-row", role: "agent", when: 2, text: "Peer chat" }], true);
      expect(h.ui.isSessionLaneObserved(localKey)).toBe(true);
      expect(h.ui.isSessionLaneObserved(peerKey)).toBe(true);

      const before = h.ui.store.getSnapshot();
      await h.ui.deleteAgentConfirmed(peer.agentId, OWNER_REMOTE_MEMBER.name, {
        ...peer,
        sourceEpoch: before.sourceEpoch ?? 0,
        rosterEpoch: before.rosterEpoch ?? null,
        sourceGeneration: before.status?.sourceGeneration ?? null,
      });

      expect(h.invoke.mock.calls.filter(([verb]) => verb === "observe_stop")).toEqual([
        [
          "observe_stop",
          {
            name: OWNER_REMOTE_MEMBER.name,
            gateway: peer.gatewayUrl,
            agentId: peer.agentId,
            sessionId: peer.sessionId,
            node: peer.node,
          },
          expect.objectContaining({ cleanup: expect.any(String) }),
        ],
      ]);
      expect(h.ui.isSessionLaneObserved(peerKey)).toBe(false);
      expect(h.ui.sessionStream.getSnapshot(peerKey).rows.size).toBe(0);
      expect.soft(h.ui.activeLane()).toEqual(activeBefore);
      expect.soft(h.openSurface).not.toHaveBeenCalled();
      expect.soft(h.ui.isSessionLaneObserved(localKey)).toBe(true);
      expect.soft(h.ui.sessionStream.getSnapshot(localKey).rows.get("local-row")?.text).toBe("Local chat");
      expect.soft(h.ui.sessionModelSnapshot(LOCAL_MEMBER.name, local).catalog).toEqual(localCatalog);
    } finally {
      for (const dispose of release) dispose();
      h.ui.dispose();
    }
  });

  it("carries node in agentTerminalEndpoint + terminalProvider and un-gates terminalDoor/Brief terminal for Owner remote headed agents only", async () => {
    // 1. Pure endpoint + provider forwarding of node
    const remoteEndpoint = agentTerminalEndpoint("checker@laptop", {
      gatewayUrl: GATEWAY_URL,
      agentId: "a_shared",
      sessionId: "s_shared",
      node: "Laptop",
    });
    const invokeProvider = vi.fn(async (verb: string) =>
      verb === "terminal_attach" ? { attachId: "remote-attach-1" } : { ok: true },
    );
    const provider = createNexusTerminalProvider({
      backend: { invoke: invokeProvider as PluginContext["backend"]["invoke"] },
      events: { on: () => () => {} },
    });
    const conn = await provider.connect(remoteEndpoint);
    expect(invokeProvider).toHaveBeenCalledWith("terminal_attach", {
      expectedGatewayUrl: GATEWAY_URL,
      agentId: "a_shared",
      sessionId: "s_shared",
      node: "laptop",
    });
    conn.close();

    // 2. Framed Conversation exposes terminalDoor for Owner remote headed agent & opens remote terminal
    const h = makeHarness();
    try {
      await h.ui.store.refresh();
      await waitFor(() => expect(h.ui.isOwnerRemoteNode("laptop")).toBe(true));

      const FramedConversation = makeFramedConversation(h.ui, makeConversation(h.ui));
      const ownerView = render(
        <FramedConversation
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
      const door = await screen.findByTestId("composer-terminal-door");
      fireEvent.click(door);
      const dialog = await screen.findByRole("dialog", { name: "Open checker@laptop's terminal?" });
      fireEvent.click(within(dialog).getByRole("button", { name: "Open terminal" }));
      expect((await screen.findByTestId("terminal-pane-stub")).textContent).toBe(
        `session:${JSON.stringify([GATEWAY_URL, "a_shared", "s_shared", "laptop"])}`,
      );
      ownerView.unmount();

      // 3. Talk remote agent (even with pty runtime) MUST NOT expose terminalDoor
      const talkView = render(
        <FramedConversation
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
      expect(screen.queryByTestId("composer-terminal-door")).toBeNull();
      talkView.unmount();

      // 4. AgentBrief exposes Open terminal with node for Owner remote headed agent, omits for Talk
      const ownerBrief = render(
        <AgentBrief
          ui={h.ui}
          name="checker@laptop"
          gatewayUrl={GATEWAY_URL}
          authority={{
            agentId: "a_shared",
            sessionId: "s_shared",
            gatewayUrl: GATEWAY_URL,
            node: "laptop",
          }}
        />,
      );
      expect(await screen.findByTestId("nexus-agent-brief")).toBeTruthy();
      fireEvent.click(within(screen.getByTestId("nexus-agent-brief-tabs")).getByRole("button", { name: /^Session/ }));
      const openTermBtn = await screen.findByRole("button", { name: "Open terminal" });
      fireEvent.click(openTermBtn);
      expect(h.openTerminal).toHaveBeenCalledWith(
        expect.objectContaining({
          endpoint: expect.objectContaining({
            endpointId: `session:${JSON.stringify([GATEWAY_URL, "a_shared", "s_shared", "laptop"])}`,
          }),
        }),
        expect.any(Object),
      );
      ownerBrief.unmount();

      h.openTerminal.mockClear();
      const talkBrief = render(
        <AgentBrief
          ui={h.ui}
          name="approver@outpost"
          gatewayUrl={GATEWAY_URL}
          authority={{
            agentId: "a_outpost",
            sessionId: "s_outpost",
            gatewayUrl: GATEWAY_URL,
            node: "outpost",
          }}
        />,
      );
      expect(await screen.findByTestId("nexus-agent-brief")).toBeTruthy();
      fireEvent.click(within(screen.getByTestId("nexus-agent-brief-tabs")).getByRole("button", { name: /^Session/ }));
      expect(screen.queryByRole("button", { name: "Open terminal" })).toBeNull();
      talkBrief.unmount();
    } finally {
      h.ui.dispose();
    }
  });
});
