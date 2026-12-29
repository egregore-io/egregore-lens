// @vitest-environment jsdom
import { fleetLanesFrom } from "./nexusLanes.testShim";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import {
  DEFAULT_AGENT_RAIL_FILTER,
  agentActivityLine,
  filterAndSortMembers,
  isHumanKind,
  isHumanMember,
  isRemoteMember,
  isUnreachablePresence,
  memberShortName,
  remoteNodeOf,
  runtimeForMember,
  type NexusMember,
  type NexusRuntime,
} from "./model";
import {
  classifyAcceptError,
  clearPeerLinksCache,
  decodePeerInviteCode,
  publishPeerLinksCache,
} from "./linksApi";
import { buildLaneHeader, laneState } from "./laneHeader";
import { readHookRequest, type LaneHookRequest } from "./hookRequestTypes";
import { buildPermissionControl, permissionRuleConfirmation } from "./permissionControls";
import { createWaitingRequestSource } from "./waitingRequests";
import { AgentContextMenuContent, resolveCurrentAgentOpenAuthority } from "./components/AgentContextMenu";
import { ContextMenu, ContextMenuTrigger } from "@lens/plugin";
import { SurfaceFrameContext } from "@/ui/workbench/frame/surfaceHeader";
import { AgentsGrid } from "./components/AgentsGrid";
import { makeConversation } from "./components/Conversation";
import { NewChannelModal } from "./components/NewChannelModal";
import { PeerLinksView } from "./components/PeerLinksView";
import { makeRailSection } from "./components/RailSection";
import { makeConversationHeader } from "./conversationHeader";
import {
  classifySideChatBinding,
  exactAgentParamsAgree,
  exactAgentSideChatBinding,
} from "./exactAgentSideChat";
import { createNexusAgentPeekSession, type NexusAgentPeekRuntime } from "./nexusAgentPeek";
import { createPaletteItemSource } from "./paletteItems";
import { buildNexusChatContract } from "./chatContract";
import type { PluginContext } from "./plugin-api";
import { NexusUi } from "./runtime";
import type { NexusSnapshot } from "./store";

vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({ listProviders: async () => ({ groups: [] }) }),
}));

(globalThis as Record<string, unknown>).ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};

afterEach(cleanup);

const REMOTE_ONLINE: NexusMember = {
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

const REMOTE_UNREACHABLE: NexusMember = {
  agentId: "a_unreach",
  name: "evaluator@studio",
  sessionId: "s_unreach",
  agent: "codex",
  role: null,
  presence: "unreachable",
  currentWork: null,
  remote: true,
  node: "studio",
  remoteName: "evaluator",
};

const LOCAL_SAME_IDS: NexusMember = {
  agentId: "a_shared",
  name: "checker",
  sessionId: "s_shared",
  agent: "claude",
  role: null,
  presence: "online",
  currentWork: null,
};

const LOCAL_WARDEN: NexusMember = {
  agentId: "a_warden",
  name: "warden",
  sessionId: "s_warden",
  agent: "claude",
  role: null,
  presence: "online",
  currentWork: null,
};

function encodeInvite(payload: Record<string, unknown>): string {
  const bytes = new TextEncoder().encode(JSON.stringify(payload));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return `nxinvite_${btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`;
}

describe("remote agent model, rail ordering, and invite preview", () => {
  it("does not replace an exact local lane with a same-ID remote row when the local member disappears", () => {
    const onlyRemote = { store: { getSnapshot: () => ({ members: [REMOTE_ONLINE] }) } } as unknown as NexusUi;
    const target = { agentId: "a_shared", sessionId: "s_shared" };
    expect(NexusUi.prototype.memberForAgent.call(onlyRemote, "checker", target)).toBeNull();
    expect(
      NexusUi.prototype.memberForAgent.call(onlyRemote, "checker@laptop", { ...target, node: "laptop" }),
    ).toBe(REMOTE_ONLINE);
    expect(
      NexusUi.prototype.memberForAgent.call(onlyRemote, "checker@studio", { ...target, node: "studio" }),
    ).toBeNull();
  });

  it("uses separate renderer lane keys and immutable chatBindings for local and peer sessions with the same IDs", () => {
    const gatewayUrl = "http://127.0.0.1:8795";
    const ui = { store: { getSnapshot: () => ({ status: { gatewayUrl } }) } } as unknown as NexusUi;
    const target = { agentId: "a_shared", sessionId: "s_shared", gatewayUrl };
    const local = NexusUi.prototype.sessionLaneKey.call(ui, "checker", target);
    const remote = NexusUi.prototype.sessionLaneKey.call(ui, "checker@laptop", {
      ...target,
      node: "laptop",
    });
    expect(local).not.toBe(remote);

    const localBinding = exactAgentSideChatBinding(target, "checker");
    const remoteBinding = exactAgentSideChatBinding({ ...target, node: "laptop" }, "checker@laptop");
    expect(localBinding.target).not.toEqual(remoteBinding.target);
    const classifiedLocal = classifySideChatBinding(localBinding);
    const classifiedRemote = classifySideChatBinding(remoteBinding);
    expect(classifiedLocal.kind).toBe("exact");
    expect(classifiedRemote.kind).toBe("exact");
    if (classifiedLocal.kind === "exact" && classifiedRemote.kind === "exact") {
      expect(classifiedLocal.identity.node).toBeUndefined();
      expect(classifiedRemote.identity.node).toBe("laptop");
      expect(
        exactAgentParamsAgree(classifiedLocal.identity, {
          mode: "session",
          gatewayUrl,
          agentId: "a_shared",
          sessionId: "s_shared",
          node: "laptop",
        }),
      ).toBe(false);
      expect(
        exactAgentParamsAgree(classifiedRemote.identity, {
          mode: "session",
          gatewayUrl,
          agentId: "a_shared",
          sessionId: "s_shared",
          node: "laptop",
        }),
      ).toBe(true);
    }
  });

  it("recognizes remote metadata, short names, unreachable copy, and local-before-remote ordering", () => {
    expect(isRemoteMember(REMOTE_ONLINE)).toBe(true);
    expect(isRemoteMember(LOCAL_SAME_IDS)).toBe(false);
    expect(remoteNodeOf(REMOTE_ONLINE)).toBe("laptop");
    expect(remoteNodeOf(LOCAL_SAME_IDS)).toBeNull();
    expect(memberShortName(REMOTE_ONLINE)).toBe("checker");
    expect(isUnreachablePresence(REMOTE_UNREACHABLE.presence)).toBe(true);
    expect(agentActivityLine(REMOTE_UNREACHABLE)).toBe("studio can't be reached");

    const ordered = filterAndSortMembers(
      [REMOTE_ONLINE, LOCAL_WARDEN, REMOTE_UNREACHABLE, LOCAL_SAME_IDS],
      DEFAULT_AGENT_RAIL_FILTER,
    );
    expect(ordered.map((m) => m.name)).toEqual([
      "checker",
      "warden",
      "checker@laptop",
      "evaluator@studio",
    ]);
  });

  it("isolates local and remote runtimes even when agentId and sessionId collide", () => {
    const localRuntime: NexusRuntime = {
      agentId: "a_shared",
      runtimeId: "s_shared",
      active: true,
      presence: "online",
      harness: "claude",
      model: "local-model",
    };
    const remoteRuntime: NexusRuntime = {
      agentId: "a_shared",
      runtimeId: "s_shared",
      active: true,
      presence: "online",
      harness: "claude",
      model: "remote-model",
      remote: true,
      node: "laptop",
    };
    expect(runtimeForMember(LOCAL_SAME_IDS, [remoteRuntime, localRuntime])?.model).toBe(
      "local-model",
    );
    expect(runtimeForMember(REMOTE_ONLINE, [localRuntime, remoteRuntime])?.model).toBe(
      "remote-model",
    );
    expect(runtimeForMember(REMOTE_UNREACHABLE, [localRuntime, remoteRuntime])).toBeNull();
  });

  it("decodes portable invite codes for client-side preview (valid, expired, malformed)", () => {
    expect(decodePeerInviteCode("")).toEqual({ status: "empty" });
    expect(decodePeerInviteCode("nxinvite_broken").status).toBe("malformed");

    const validCode = encodeInvite({
      v: 1,
      node: "supervisor-desktop",
      url: "http://192.0.2.10:8795",
      token: "nxinv_1234567890abcdef",
      mode: "talk",
      expiresAt: 2000,
    });
    const valid = decodePeerInviteCode(validCode, 1000);
    expect(valid.status).toBe("valid");
    if (valid.status === "valid") {
      expect(valid.preview.node).toBe("supervisor-desktop");
      expect(valid.preview.mode).toBe("talk");
    }

    const expired = decodePeerInviteCode(validCode, 3000);
    expect(expired.status).toBe("expired");
    expect(classifyAcceptError(new Error("invite was already used")).kind).toBe("used");
    expect(classifyAcceptError(new Error("peer refused the link")).kind).toBe("refused");
  });

  it("reports unreachable lane state and includes node badge without local PTY attach", () => {
    expect(laneState(REMOTE_UNREACHABLE, false)).toEqual({
      id: "unreachable",
      label: "unreachable",
      tone: "warning",
    });
    const decl = buildLaneHeader({
      member: REMOTE_ONLINE,
      runtime: {
        agentId: "a_shared",
        runtimeId: "s_shared",
        active: true,
        presence: "online",
        harness: "claude",
        transport: "pty",
        remote: true,
        node: "laptop",
      },
      turnActive: false,
      workingSince: null,
      now: 0,
      face: "chat",
      setFace: vi.fn(),
      onInterrupt: vi.fn(),
      avatarSeed: "checker@laptop",
    });
    const nodeItem = decl.items.find((item) => item.id === "remote-node");
    const harnessItem = decl.items.find((item) => item.id === "harness");
    expect(nodeItem?.label).toBe("Remote node laptop");
    expect(harnessItem?.label).toBe("Claude Code");
  });

  it("propagates remote node through rail open authority without colliding with local IDs", () => {
    const snapshot: NexusSnapshot = {
      status: {
        configured: true,
        connected: true,
        gatewayUrl: "http://127.0.0.1:8795",
        writeAuthenticated: true,
      },
      members: [LOCAL_SAME_IDS, REMOTE_ONLINE],
      threads: [],
      runtimes: [],
      avatars: new Map(),
      conversationRevisions: {},
      errors: {},
      loading: false,
      sourceEpoch: 2,
      rosterEpoch: 2,
    };
    const remoteOpen = resolveCurrentAgentOpenAuthority({
      snapshot,
      capturedGatewayUrl: "http://127.0.0.1:8795",
      capturedSourceEpoch: 2,
      member: REMOTE_ONLINE,
    });
    expect(remoteOpen).toEqual({
      name: "checker@laptop",
      authority: {
        agentId: "a_shared",
        sessionId: "s_shared",
        gatewayUrl: "http://127.0.0.1:8795",
        node: "laptop",
      },
    });
    const localOpen = resolveCurrentAgentOpenAuthority({
      snapshot,
      capturedGatewayUrl: "http://127.0.0.1:8795",
      capturedSourceEpoch: 2,
      member: LOCAL_SAME_IDS,
    });
    expect(localOpen?.authority.node).toBeUndefined();
  });

  it("disables remote native queue/retention probes and suppresses auto-opening local Brief for remote sessions", async () => {
    const readSessionSource = vi.fn();
    const fakeProbeUi = {
      isSessionUnretained: () => false,
      readSessionSource,
    } as unknown as NexusUi;
    const probeResult = await (
      NexusUi.prototype as unknown as {
        probeUnretainedExactSession: (
          target: string,
          exact: { agentId: string; sessionId: string; node?: string },
        ) => Promise<boolean>;
      }
    ).probeUnretainedExactSession.call(fakeProbeUi, "checker@laptop", {
      agentId: "a_shared",
      sessionId: "s_shared",
      node: "laptop",
    });
    expect(probeResult).toBe(false);
    expect(readSessionSource).not.toHaveBeenCalled();

    const openConversation = vi.fn();
    const openAgentBrief = vi.fn();
    const markDraftTransferForSession = vi.fn();
    const fakeOpenUi = {
      memberForAgent: () => REMOTE_ONLINE,
      markDraftTransferForSession,
      openConversation,
      openAgentBrief,
      store: { getSnapshot: () => ({ gatewayOffline: false }) },
    } as unknown as NexusUi;
    NexusUi.prototype.openAgentSession.call(fakeOpenUi, "checker@laptop", {
      agentId: "a_shared",
      sessionId: "s_shared",
      node: "laptop",
    });
    expect(openConversation).toHaveBeenCalledWith(
      "dm",
      "checker@laptop",
      { agentId: "a_shared", sessionId: "s_shared", node: "laptop" },
      { moveToRegion: true },
    );
    expect(openAgentBrief).not.toHaveBeenCalled();

    // Local agents open their session lane without requesting a Brief.
    openConversation.mockClear();
    const fakeLocalOpenUi = {
      memberForAgent: () => LOCAL_SAME_IDS,
      markDraftTransferForSession,
      openConversation,
      openAgentBrief,
      store: { getSnapshot: () => ({ gatewayOffline: false }) },
    } as unknown as NexusUi;
    NexusUi.prototype.openAgentSession.call(fakeLocalOpenUi, "checker", {
      agentId: "a_shared",
      sessionId: "s_shared",
    });
    expect(openConversation).toHaveBeenCalledWith(
      "session",
      "checker",
      { agentId: "a_shared", sessionId: "s_shared" },
      { moveToRegion: true },
    );
    expect(openAgentBrief).not.toHaveBeenCalled();

    // Remote lanes never call saved-recording session_transcript during pagination
    const readSessionHistory = vi.fn();
    await NexusUi.prototype.loadEarlierSessionPage.call(
      { readSessionHistory } as unknown as NexusUi,
      "checker@laptop",
      { agentId: "a_shared", sessionId: "s_shared", node: "laptop" },
    );
    expect(readSessionHistory).not.toHaveBeenCalled();
  });
});

describe("adding remote agents to threads", () => {
  it("shows @machine badges, warns that adding shares the channel, submits name@node, and blocks adding unreachable remote agents", async () => {
    const addThreadMember = vi.fn(async () => {});
    const removeThreadMember = vi.fn(async () => {});
    const ui = {
      addThreadMember,
      removeThreadMember,
      createThread: vi.fn(async () => {}),
    } as unknown as Pick<NexusUi, "createThread" | "addThreadMember" | "removeThreadMember">;

    render(
      <NewChannelModal
        open
        mode="add-members"
        threadName="release"
        ui={ui}
        members={[LOCAL_SAME_IDS, REMOTE_ONLINE, REMOTE_UNREACHABLE]}
        onClose={vi.fn()}
      />,
    );

    const badges = screen.getAllByTestId("nexus-node-badge");
    expect(badges.map((node) => node.textContent)).toEqual(["@laptop", "@studio"]);

    const unreachableBtn = screen.getByRole("option", { name: /evaluator/i });
    expect((unreachableBtn as HTMLButtonElement).disabled).toBe(true);

    const reachableBtn = screen.getByRole("option", { name: /checker@laptop/i });
    fireEvent.click(reachableBtn);

    expect(screen.getByTestId("nexus-channel-share-notice").textContent).toContain(
      "shares #release with laptop",
    );

    fireEvent.click(screen.getByRole("button", { name: "Add members" }));

    await waitFor(() => {
      expect(addThreadMember).toHaveBeenCalledWith("release", "checker@laptop", undefined);
    });
  });
});

describe("PeerLinksView (Owner-only Machines, Invite Modal, and Machine page)", () => {
  function makeMockUi(invoke: ReturnType<typeof vi.fn>) {
    const snapshot: NexusSnapshot = {
      status: {
        configured: true,
        connected: true,
        gatewayUrl: "http://127.0.0.1:8795",
        writeAuthenticated: true,
      },
      members: [LOCAL_SAME_IDS, REMOTE_ONLINE],
      threads: [{ name: "core-leads", members: ["checker"], lastAt: 1000 }],
      runtimes: [],
      avatars: new Map(),
      conversationRevisions: {},
      errors: {},
      loading: false,
      sourceEpoch: 1,
      rosterEpoch: 1,
    };
    return {
      store: {
        getSnapshot: () => snapshot,
        subscribe: () => () => {},
        refresh: vi.fn(async () => {}),
      },
      openConversation: vi.fn(),
      ctx: {
        backend: { invoke },
      },
    } as unknown as NexusUi;
  }

  it("renders owner-only Machines, creates/accepts owner invites with client-side preview, and saves staged sharing + removes link without hitting Talk-only routes", async () => {
    const invoke = vi.fn(async (verb: string, args?: Record<string, unknown>) => {
      if (verb === "links_list") {
        return {
          node: "supervisor-desktop",
          ownerName: "Supervisor",
          fingerprint: "nxk_112233445566",
          links: [
            {
              node: "laptop",
              url: "http://192.0.2.2:8795",
              direction: "outbound",
              mode: "owner",
              ownerName: "Supervisor",
              generation: 1,
              status: "connected",
              rosterSynced: true,
              rosterRevision: 2,
              remoteNodeId: "7f3ac21e9988",
              remoteAgentCount: 1,
              createdAt: 1000,
              updatedAt: Date.now(),
              inUse: [
                {
                  peerNode: "laptop",
                  callerName: "Copyist",
                  callerQualified: "Copyist@laptop",
                  agentId: "a_shared",
                  sessionId: "s_shared",
                  since: Date.now() - 120_000,
                },
              ],
            },
          ],
        };
      }
      if (verb === "link_invites_list") {
        return {
          node: "supervisor-desktop",
          invites: [
            {
              inviteId: "inv_active",
              node: "studio",
              mode: "owner",
              expiresAt: Date.now() + 60_000,
              grants: [],
              createdAt: 1000,
            },
          ],
        };
      }
      if (verb === "link_threads_list") {
        return {
          node: "laptop",
          threads: [{ threadName: "core-leads", node: "laptop", createdAt: 1000 }],
        };
      }
      if (verb === "link_invite_create") {
        return {
          localNode: "supervisor-desktop",
          token: "nxinv_one_time_secret_1234",
          inviteCode: "nxinvite_portable_code",
          invite: {
            inviteId: "inv_new",
            node: args?.node ?? "studio",
            mode: "owner",
            expiresAt: Date.now() + 3600_000,
            grants: [],
            createdAt: Date.now(),
          },
        };
      }
      if (verb === "link_accept") {
        return {
          localNode: "supervisor-desktop",
          link: {
            node: "studio",
            direction: "outbound",
            mode: "owner",
            generation: 1,
            status: "connecting",
            rosterSynced: false,
            rosterRevision: 0,
            remoteAgentCount: 0,
            createdAt: Date.now(),
            updatedAt: Date.now(),
          },
        };
      }
      return { ok: true };
    });

    const ui = makeMockUi(invoke);
    render(<PeerLinksView ui={ui} onBack={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByTestId("nexus-link-card-laptop")).toBeTruthy();
    });
    expect(screen.getByTestId("nexus-links-local-node").textContent).toContain("supervisor-desktop");
    expect(screen.getByTestId("nexus-links-local-node").textContent).toContain("This machine");
    expect(screen.getByTestId("nexus-links-local-node").textContent).toContain("Local");
    expect(screen.getByTestId("nexus-link-status-laptop").textContent).toBe("Connected");
    expect(screen.getByTestId("nexus-links-lead").textContent).toContain("supervisor-desktop ↔ laptop");
    // Talk-only occupancy strip and approval controls stay absent on owner-only pin
    expect(screen.queryByTestId("nexus-link-in-use-laptop")).toBeNull();
    expect(screen.queryByTestId("nexus-link-approve-laptop")).toBeNull();
    expect(screen.queryByTestId("nexus-link-refuse-laptop")).toBeNull();

    // Pending invitations open the invite page, where an unused invite is cancelled
    fireEvent.click(screen.getByTestId("nexus-links-pending-row"));
    fireEvent.click(await screen.findByTestId("nexus-link-revoke-invite-inv_active"));
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("link_invite_revoke", {
        expectedGatewayUrl: "http://127.0.0.1:8795",
        inviteId: "inv_active",
      });
    });

    // Invite a machine -> choose My machine (Talk is the default) -> Create owner invite
    fireEvent.change(screen.getByTestId("nexus-links-invite-mode"), { target: { value: "owner" } });
    fireEvent.change(screen.getByPlaceholderText("e.g. laptop"), {
      target: { value: "studio" },
    });
    fireEvent.click(screen.getByTestId("nexus-links-create-submit"));
    await waitFor(() => {
      expect(screen.getByTestId("nexus-links-invite-code").textContent).toBe(
        "nxinvite_portable_code",
      );
    });
    expect(invoke).toHaveBeenCalledWith(
      "link_invite_create",
      expect.objectContaining({
        expectedGatewayUrl: "http://127.0.0.1:8795",
        node: "studio",
        mode: "owner",
      }),
    );

    // Done -> I have an invite -> verify live client-side preview before Link machine (no server preview call)
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    fireEvent.click(await screen.findByTestId("nexus-links-open-accept"));
    const validInvite = encodeInvite({
      v: 1,
      node: "studio",
      url: "http://192.0.2.20:8795",
      token: "nxinv_1234567890abcdef",
      mode: "owner",
      owner: "Supervisor",
      fingerprint: "nxk_aabbccddeeff",
      expiresAt: Date.now() + 3600_000,
    });
    fireEvent.change(screen.getByTestId("nexus-links-accept-code-input"), {
      target: { value: validInvite },
    });
    expect(screen.getByTestId("nexus-links-accept-preview").textContent).toContain("studio");
    expect(screen.getByTestId("nexus-links-accept-preview").textContent).toContain("Supervisor");
    expect(screen.getByTestId("nexus-links-accept-preview").textContent).toContain("nxk_aabbccddeeff");
    fireEvent.click(screen.getByTestId("nexus-links-accept-submit"));
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("link_accept", {
        expectedGatewayUrl: "http://127.0.0.1:8795",
        inviteCode: validInvite,
      });
    });

    // Navigate into laptop's Machine page -> stage an unshare -> Save sharing -> remove link
    fireEvent.click(await screen.findByTestId("nexus-link-card-laptop"));
    await waitFor(() => {
      expect(screen.getByTestId("nexus-machine-detail-laptop")).toBeTruthy();
    });
    expect(screen.queryByTestId("nexus-machine-in-use")).toBeNull();
    expect(screen.queryByTestId("nexus-link-revoke-all")).toBeNull();

    const threadBox = screen
      .getByTestId("nexus-link-thread-core-leads")
      .querySelector('input[type="checkbox"]') as HTMLInputElement;
    await waitFor(() => expect(threadBox.checked).toBe(true));
    fireEvent.click(threadBox);
    expect(invoke.mock.calls.some(([verb]) => verb === "link_thread_unshare")).toBe(false);
    fireEvent.click(screen.getByTestId("nexus-link-save-sharing"));
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("link_thread_unshare", {
        expectedGatewayUrl: "http://127.0.0.1:8795",
        node: "laptop",
        thread: "core-leads",
      });
    });

    // Remove link: inline confirm, then the Remove machine link page, before deleting
    fireEvent.click(screen.getByTestId("nexus-link-remove-laptop"));
    expect(screen.getByTestId("nexus-link-unlink-laptop").textContent).toContain("Stop sharing with laptop?");
    fireEvent.click(screen.getByTestId("nexus-link-open-remove-laptop"));
    expect(screen.getByRole("heading", { name: "Remove machine link" })).toBeTruthy();
    expect(screen.getByText("Disconnect supervisor-desktop from laptop?")).toBeTruthy();
    expect(screen.getByText("Agents on laptop will disappear from this rail. To reconnect later, send a new invitation.")).toBeTruthy();
    expect(invoke.mock.calls.some(([verb]) => verb === "link_remove")).toBe(false);
    fireEvent.click(screen.getByTestId("nexus-link-confirm-remove-laptop"));
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("link_remove", {
        expectedGatewayUrl: "http://127.0.0.1:8795",
        node: "laptop",
      });
    });

    // Never hit Talk-only routes on owner-only pin
    const calledVerbs = invoke.mock.calls.map((call) => call[0]);
    expect(calledVerbs).not.toContain("link_accept_preview");
    expect(calledVerbs).not.toContain("link_approve");
    expect(calledVerbs).not.toContain("link_refuse");
    expect(calledVerbs).not.toContain("link_grants_list");
  });
});

describe("Talk-only chat chips, owner attribution, and owner-only permission must-hold", () => {
  it("renders Talk only · Copyist on remote chat headers and Copyist is here on local chat headers", () => {
    const remoteDecl = buildLaneHeader({
      member: REMOTE_ONLINE,
      runtime: null,
      turnActive: false,
      workingSince: null,
      now: 0,
      face: "chat",
      setFace: vi.fn(),
      onInterrupt: vi.fn(),
      avatarSeed: "checker@laptop",
      remoteLink: { mode: "talk", ownerName: "Copyist" },
    });
    expect(remoteDecl.items.find((i) => i.id === "remote-mode")?.label).toBe("Talk only · Copyist");

    const localDecl = buildLaneHeader({
      member: LOCAL_SAME_IDS,
      runtime: null,
      turnActive: false,
      workingSince: null,
      now: 0,
      face: "chat",
      setFace: vi.fn(),
      onInterrupt: vi.fn(),
      avatarSeed: "checker",
      sessionPresence: [
        {
          peerNode: "copyist-desktop",
          callerName: "Copyist",
          callerQualified: "Copyist@copyist-desktop",
          agentId: "a_shared",
          sessionId: "s_shared",
          since: 1000,
        },
      ],
    });
    expect(localDecl.items.find((i) => i.id === "session-presence")?.label).toBe("Copyist is here");
  });

  it("MUST-HOLD: never draws Allow or Deny buttons for a permission request in a remote session the viewer does not own, while preserving owner attribution for owned sessions", async () => {
    clearPeerLinksCache();
    const gatewayUrl = "http://127.0.0.1:8795";
    const remotePermission = readHookRequest(
      {
        agentId: "a_janitor",
        sessionId: "s_janitor",
        runtimeId: "rt_janitor",
        requestId: "req_remote_1",
        harness: "claude",
        method: "session/request_permission",
        createdAtMs: 1000,
        params: {
          sessionId: "s_janitor",
          toolCall: { toolCallId: "tc_1", title: "Run rm -rf /tmp/build" },
          options: [
            { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
            { optionId: "reject_once", name: "Deny", kind: "reject_once" },
          ],
        },
        lensRuleContext: {
          projectId: "proj_1",
          toolId: "bash",
          actionDigest: "a".repeat(64),
          commandLabel: "rm -rf /tmp/build",
        },
        promptedBy: {
          peerNode: "copyist-desktop",
          callerName: "Copyist",
          callerQualified: "Copyist@copyist-desktop",
          at: 950,
        },
      },
      { gatewayUrl, agentId: "a_janitor", sessionId: "s_janitor", node: "copyist-desktop" },
      "rt_janitor",
      { streamIncarnation: "inc_1", offerSeq: 1 },
    );
    expect(remotePermission).not.toBeNull();

    const reply = vi.fn(async () => ({
      requestId: "req_remote_1",
      state: "settled" as const,
      resolvedBy: "lens",
      settledAtMs: 2000,
      firstWinner: true,
    }));
    const alwaysAllow = vi.fn();

    // 1. Non-owned remote session (Talk-only peer): ZERO Allow/Deny/Cancel buttons, NO rule offer, respond() throws.
    const blockedControl = buildPermissionControl(
      remotePermission as LaneHookRequest,
      "janitor@copyist-desktop",
      true,
      reply,
      { viewerOwnsSession: false, ownerName: "Copyist" },
    );
    expect(blockedControl.allowedActions).toEqual([]);
    expect(blockedControl.presentation?.actionLabels).toEqual({});
    expect(blockedControl.presentation?.title).toBe("Waiting for Copyist to approve");
    expect(blockedControl.answering).toBe(true);
    await expect(blockedControl.respond("allow_once")).rejects.toThrow(/owner/i);
    expect(reply).not.toHaveBeenCalled();
    expect(
      permissionRuleConfirmation(remotePermission as LaneHookRequest, true, alwaysAllow, false),
    ).toBeUndefined();

    // 2. Owner-side session: Allow/Deny actions render AND kicker attributes the remote prompter.
    const ownerControl = buildPermissionControl(
      remotePermission as LaneHookRequest,
      "janitor",
      true,
      reply,
      { viewerOwnsSession: true },
    );
    expect(ownerControl.allowedActions).toContain("allow_once");
    expect(ownerControl.allowedActions).toContain("reject_once");
    expect(ownerControl.presentation?.kicker).toContain(
      "asked while Copyist@copyist-desktop was prompting",
    );
    expect(ownerControl.presentation?.kicker).toContain("Only you can answer");

    // 3. Needs you waiting-request source MUST suppress permission requests from Talk-only or unknown remote nodes.
    publishPeerLinksCache(gatewayUrl, [
      {
        node: "copyist-desktop",
        direction: "outbound",
        mode: "talk",
        approvalState: "approved",
        ownerName: "Copyist",
        generation: 1,
        status: "connected",
        rosterSynced: true,
        rosterRevision: 1,
        remoteAgentCount: 1,
        createdAt: 1000,
        updatedAt: 2000,
      },
      {
        node: "my-laptop",
        direction: "outbound",
        mode: "owner",
        approvalState: "approved",
        generation: 1,
        status: "connected",
        rosterSynced: true,
        rosterRevision: 1,
        remoteAgentCount: 1,
        createdAt: 1000,
        updatedAt: 2000,
      },
    ]);
    const ownRemotePermission: LaneHookRequest = {
      ...(remotePermission as LaneHookRequest),
      requestId: "req_owner_remote",
      node: "my-laptop",
    };
    const fakeUi = {
      hookRequests: {
        getPendingSnapshot: () => [remotePermission as LaneHookRequest, ownRemotePermission],
        subscribe: () => () => {},
        reply,
        alwaysAllow,
      },
      store: {
        replacingPublishedAuthority: false,
        getSnapshot: () => ({ members: [], avatars: new Map() }),
        subscribe: () => () => {},
      },
      memberForAgent: () => null,
      waitingRequestContext: async () => ({}),
    } as unknown as NexusUi;
    const source = createWaitingRequestSource(fakeUi);
    const waiting = source.getSnapshot();
    // Talk-only remote permission request is completely absent; owner-mode remote machine stays.
    expect(waiting.map((item) => item.control.id)).toEqual(["req_owner_remote"]);
    source.dispose();
    clearPeerLinksCache();
  });

  it("refuses composer compaction on remote peer lanes before any local-only dispatch", () => {
    const captureSessionMutation = vi.fn();
    const fakeUi = {
      store: {
        getSnapshot: () => ({
          status: {
            configured: true,
            connected: true,
            writeAuthenticated: true,
            gatewayUrl: "http://127.0.0.1:8795",
          },
        }),
      },
      captureSessionMutation,
    } as unknown as NexusUi;

    expect(() =>
      NexusUi.prototype.runComposerCompact.call(
        fakeUi,
        "checker@laptop",
        {
          agentId: "a_shared",
          sessionId: "s_shared",
          gatewayUrl: "http://127.0.0.1:8795",
          node: "laptop",
        },
        {},
        "full",
        { text: "/compact", draftKey: 1, draftRevision: 1 },
      ),
    ).toThrow(/remote peer/i);
    expect(captureSessionMutation).not.toHaveBeenCalled();

    // Even when authority omits node, captureSessionMutation resolving a remote lane still fails closed.
    const fakeUiResolvedRemote = {
      store: {
        getSnapshot: () => ({
          status: {
            configured: true,
            connected: true,
            writeAuthenticated: true,
            gatewayUrl: "http://127.0.0.1:8795",
          },
        }),
      },
      captureSessionMutation: () => ({
        args: {
          name: "checker@laptop",
          agentId: "a_shared",
          sessionId: "s_shared",
          expectedGatewayUrl: "http://127.0.0.1:8795",
          node: "laptop",
        },
        isCurrent: () => true,
      }),
    } as unknown as NexusUi;
    expect(() =>
      NexusUi.prototype.runComposerCompact.call(
        fakeUiResolvedRemote,
        "checker@laptop",
        undefined,
        {},
        "full",
        { text: "/compact", draftKey: 1, draftRevision: 1 },
      ),
    ).toThrow(/remote peer/i);
  });

  it("preserves node in conversationHeader and nexusAgentPeek openMain, and falls back to runtime.harness in RailSection when member.agent is other", () => {
    const gatewayUrl = "http://127.0.0.1:8795";
    const snapshot: NexusSnapshot = {
      status: {
        configured: true,
        connected: true,
        gatewayUrl,
        writeAuthenticated: true,
      },
      members: [
        LOCAL_SAME_IDS,
        REMOTE_ONLINE,
        {
          agentId: "a_other",
          name: "mediator",
          sessionId: "s_mediator0001",
          agent: "other",
          role: null,
          presence: "online",
          currentWork: null,
        },
      ],
      threads: [],
      runtimes: [
        {
          agentId: "a_other",
          runtimeId: "s_mediator0001",
          active: true,
          presence: "online",
          harness: "claude",
          transport: "pty",
        },
      ],
      avatars: new Map(),
      conversationRevisions: {},
      errors: {},
      loading: false,
    };

    const memberForAgentSpy = vi.fn((target: string, authority?: { agentId: string; sessionId: string; gatewayUrl?: string; node?: string }) =>
      NexusUi.prototype.memberForAgent.call({ store: { getSnapshot: () => snapshot } } as unknown as NexusUi, target, authority),
    );
    const headerFactory = makeConversationHeader({
      store: { getSnapshot: () => snapshot, subscribe: () => () => {} },
      laneSourceCurrent: () => true,
      memberForAgent: memberForAgentSpy,
    } as unknown as NexusUi);
    const remoteHeader = headerFactory({
      surfaceInstanceId: "pane-remote",
      params: {
        mode: "session",
        target: "checker@laptop",
        agentId: "a_shared",
        sessionId: "s_shared",
        gatewayUrl,
        node: "laptop",
      },
    }).getSnapshot();
    expect(remoteHeader?.title).toBe("checker@laptop");
    expect(memberForAgentSpy).toHaveBeenCalledWith("checker@laptop", {
      agentId: "a_shared",
      sessionId: "s_shared",
      gatewayUrl,
      node: "laptop",
    });

    const openAgentSession = vi.fn();
    const peekRuntime: NexusAgentPeekRuntime = {
      store: {
        getSnapshot: () => snapshot,
        subscribe: () => () => {},
      },
      sessionStream: {
        getSnapshot: () => ({ rows: new Map(), queueCommands: new Map() }) as never,
        subscribe: () => () => {},
      },
      hookRequests: {
        watchLane: () => () => {},
        forLane: () => [],
        subscribe: () => () => {},
        reply: vi.fn() as never,
        alwaysAllow: vi.fn() as never,
      },
      identityName: () => "Supervisor",
      sessionLaneKey: () => `${gatewayUrl}\na_shared\ns_shared`,
      sessionConversationRows: () => [],
      send: vi.fn(async () => undefined),
      openAgentSession,
    };
    const peekSession = createNexusAgentPeekSession(
      peekRuntime,
      "checker@laptop",
      { gatewayUrl, agentId: "a_shared", sessionId: "s_shared", node: "laptop" },
      (snap) => snap.members.find((m) => m.name === "checker@laptop") ?? null,
    );
    peekSession.getSnapshot()?.openMain?.();
    expect(openAgentSession).toHaveBeenCalledWith("checker@laptop", {
      agentId: "a_shared",
      sessionId: "s_shared",
      node: "laptop",
    });

    openAgentSession.mockClear();
    const nodeLessPeek = createNexusAgentPeekSession(
      peekRuntime,
      "checker@laptop",
      { gatewayUrl, agentId: "a_shared", sessionId: "s_shared" },
      (snap) => snap.members.find((m) => m.name === "checker@laptop") ?? null,
    );
    expect(nodeLessPeek.getSnapshot()).toBeNull();
    expect(openAgentSession).not.toHaveBeenCalled();

    const railUi = {
      store: {
        getSnapshot: () => snapshot,
        subscribe: () => () => {},
        refresh: vi.fn(),
      },
      ctx: {
        storage: { get: (_key: string, fallback: unknown) => fallback, set: vi.fn() },
        fail: vi.fn(),
      },
      onArchiveChange: () => () => {},
      archivedThreadNames: () => new Set<string>(),
      openConversation: vi.fn(),
      openAgentSession: vi.fn(),
    } as unknown as NexusUi;
    const Rail = makeRailSection(railUi);
    render(<Rail />);
    // Retired (0.2.0): the rail's harness/session line is gone (redesign
    // B-024), so its runtime.harness fallback has nothing to label. The row
    // still renders and shows no session dump.
    const mediatorRow = screen.getByRole("button", { name: /mediator/i });
    expect(mediatorRow.textContent).not.toContain("s_mediator");
  });
});

describe("qualification fixes: live DM updates, remote open routing, and human operator labeling", () => {
  function makeLivePluginHarness(options?: {
    operatorName?: string;
    gatewayUrl?: string;
    members?: NexusMember[];
    dmEntries?: Array<{ messageId?: string; from: string; when: number; summary: string | null; body: string }>;
    dmHistory?: (args?: Record<string, unknown>) => Promise<{
      entries: Array<{ messageId?: string; from: string; when: number; summary: string | null; body: string }>;
    }>;
    dmAgentResult?: (args?: Record<string, unknown>) => unknown;
  }) {
    let gatewayUrl = options?.gatewayUrl ?? "http://127.0.0.1:8795";
    let gatewayConnected = true;
    let writeAuthenticated = true;
    let sourceGeneration: string | undefined;
    let operatorName = options?.operatorName ?? "supervisorlogin";
    let members = options?.members ?? [LOCAL_SAME_IDS, REMOTE_ONLINE];
    const dmEntries = options?.dmEntries ?? [];
    const fleetListeners = new Set<(event: unknown) => void>();
    const openSurface = vi.fn();
    const invoke = vi.fn(async (verb: string, args?: Record<string, unknown>) => {
      if (verb === "status") {
        return {
          configured: true,
          connected: gatewayConnected,
          writeAuthenticated: gatewayConnected && writeAuthenticated,
          ...(!gatewayConnected ? { offlineGatewayUrl: gatewayUrl } : {}),
          ...(sourceGeneration !== undefined ? { sourceGeneration } : {}),
          gatewayUrl,
          localOperatorName: operatorName,
          localOperatorProject: "default",
          recordingMode: "gateway",
        };
      }
      if (verb === "members") return { members: [...members] };
      if (verb === "threads") return { threads: [{ name: "general", members: [operatorName, "checker@laptop"], lastAt: 1000 }] };
      if (verb === "runtimes") return { runtimes: [] };
      if (verb === "dm_history") {
        return options?.dmHistory ? options.dmHistory(args) : { entries: [...dmEntries] };
      }
      if (verb === "dm_agent") {
        return options?.dmAgentResult ? options.dmAgentResult(args) : { status: "accepted", messageId: "m_dm_1" };
      }
      if (verb === "channel_roster") return { members: [...members] };
      if (verb === "thread_history" || verb === "thread_history_cached") return { entries: [] };
      if (verb === "links_list") return { node: "desktop", links: [] };
      return {};
    });
    const events = {
      on: (name: string, cb: (event: unknown) => void) => {
        if (name === "fleet") fleetListeners.add(cb);
        return () => fleetListeners.delete(cb);
      },
    };
    const ctx = {
      backend: { invoke },
      events,
      lanes: fleetLanesFrom(events),
      nav: { openSurface },
      storage: { get: (_key: string, fallback: unknown) => fallback, set: async () => {} },
      fail: vi.fn(),
      chatPlane: createChatPlaneContract(),
    } as unknown as PluginContext;
    const ui = new NexusUi(ctx);
    return {
      gatewayUrl,
      setGatewayConnected: (next: boolean) => { gatewayConnected = next; },
      setWriteAuthenticated: (next: boolean) => { writeAuthenticated = next; },
      setSourceGeneration: (next: string | undefined) => { sourceGeneration = next; },
      setGatewayUrl: (next: string) => {
        gatewayUrl = next;
      },
      setOperatorName: (next: string) => {
        operatorName = next;
      },
      setMembers: (next: NexusMember[]) => {
        members = [...next];
      },
      operatorName,
      ui,
      invoke,
      openSurface,
      dmEntries,
      emitFleet: (event: unknown) => {
        for (const listener of fleetListeners) listener(event);
      },
    };
  }

  it("Bug 1 + Bug 4: mounted DM lane live-updates for BOTH outbound and inbound bus events into the same mounted lane with expectedGatewayUrl, zero duplicates, and human operator kind", async () => {
    const h = makeLivePluginHarness({
      operatorName: "supervisorlogin",
      members: [
        {
          agentId: "a_echo",
          name: "echo@supervisor-test",
          sessionId: "s_echo",
          agent: "claude",
          kind: "remote.agent",
          role: null,
          presence: "online",
          currentWork: null,
          remote: true,
          node: "supervisor-test",
          remoteName: "echo",
        },
      ],
    });
    await h.ui.store.refresh();

    const Conversation = makeConversation(h.ui);
    const updateParams = vi.fn();
    render(
      <Conversation
        params={{ mode: "dm", target: "echo@supervisor-test" }}
        updateParams={updateParams}
        active
      />,
    );

    await waitFor(() => {
      expect(h.invoke).toHaveBeenCalledWith("dm_history", expect.objectContaining({
        name: "echo@supervisor-test",
        expectedGatewayUrl: h.gatewayUrl,
      }), { read: true });
    });
    const readsBefore = h.invoke.mock.calls.filter(([verb]) => verb === "dm_history").length;

    // 1. Outbound self-sent DM event (dm === operator, from === operator) refreshes the mounted peer DM lane.
    h.dmEntries.push({
      messageId: "m_out_1",
      from: "supervisorlogin",
      when: 1_700_000_001_000,
      summary: null,
      body: "outbound dm message",
    });
    act(() => {
      h.emitFleet({ kind: "message", dm: "supervisorlogin", from: "supervisorlogin" });
    });

    await waitFor(() => {
      expect(screen.getAllByText("outbound dm message")).toHaveLength(1);
    });
    const dmCallsAfterOutbound = h.invoke.mock.calls.filter(([verb]) => verb === "dm_history");
    expect(dmCallsAfterOutbound).toHaveLength(readsBefore + 1);
    expect(dmCallsAfterOutbound.at(-1)?.[1]).toMatchObject({
      name: "echo@supervisor-test",
      expectedGatewayUrl: h.gatewayUrl,
    });

    // 2. Inbound peer DM reply (dm === operator, from === "echo@supervisor-test") refreshes the SAME mounted lane.
    h.dmEntries.push({
      messageId: "m_in_1",
      from: "echo@supervisor-test",
      when: 1_700_000_002_000,
      summary: null,
      body: "Echo: outbound dm message",
    });
    act(() => {
      h.emitFleet({ kind: "message", dm: "supervisorlogin", from: "echo@supervisor-test" });
    });

    await waitFor(() => {
      expect(screen.getAllByText("Echo: outbound dm message")).toHaveLength(1);
    });
    expect(screen.getAllByText("outbound dm message")).toHaveLength(1);
    const dmCallsAfterInbound = h.invoke.mock.calls.filter(([verb]) => verb === "dm_history");
    expect(dmCallsAfterInbound).toHaveLength(readsBefore + 2);
    expect(dmCallsAfterInbound.at(-1)?.[1]).toMatchObject({
      name: "echo@supervisor-test",
      expectedGatewayUrl: h.gatewayUrl,
    });
    expect(updateParams).not.toHaveBeenCalled();

    h.ui.dispose();
  });

  it("does not send a mounted remote DM draft to a replacement agent with the same qualified name", async () => {
    const roster = [{ ...REMOTE_ONLINE }];
    const h = makeLivePluginHarness({ members: roster });
    try {
      await h.ui.store.refresh();
      const Conversation = makeConversation(h.ui);
      render(
        <Conversation
          params={{
            mode: "dm",
            target: REMOTE_ONLINE.name,
            gatewayUrl: h.gatewayUrl,
            agentId: REMOTE_ONLINE.agentId!,
            sessionId: REMOTE_ONLINE.sessionId,
            node: REMOTE_ONLINE.node!,
          }}
          updateParams={() => {}}
          active
        />,
      );
      const input = await screen.findByRole("textbox");
      fireEvent.change(input, { target: { value: "private test draft for the original agent" } });
      await act(async () => {
        roster[0] = { ...REMOTE_ONLINE, agentId: "a_replacement", sessionId: "s_replacement" };
        await h.ui.store.refresh();
      });
      expect(h.ui.memberForAgent(REMOTE_ONLINE.name)?.agentId).toBe("a_replacement");
      expect(screen.getByTestId("nexus-dm-recipient-unavailable").textContent).toMatch(/reopen/i);
      const send = screen.queryByRole("button", { name: "Send" });
      if (send) {
        await act(async () => {
          fireEvent.click(send);
        });
      }
      expect(h.invoke.mock.calls.filter(([verb]) => verb === "dm" || verb === "dm_agent")).toEqual([]);
      expect((input as HTMLTextAreaElement).value).toBe("private test draft for the original agent");
    } finally {
      h.ui.dispose();
    }
  });

  it("does not refresh or restore-read the old DM by name after a same-Gateway recipient replacement (start gate)", async () => {
    const roster = [{ ...REMOTE_ONLINE }];
    const h = makeLivePluginHarness({ members: roster });
    try {
      await h.ui.store.refresh();
      const Conversation = makeConversation(h.ui);
      const params = {
        mode: "dm",
        target: REMOTE_ONLINE.name,
        gatewayUrl: h.gatewayUrl,
        agentId: REMOTE_ONLINE.agentId!,
        sessionId: REMOTE_ONLINE.sessionId,
        node: REMOTE_ONLINE.node!,
      };
      const view = render(<Conversation key="original" params={params} updateParams={() => {}} active />);
      await waitFor(() => expect(h.invoke).toHaveBeenCalledWith("dm_history", expect.anything(), { read: true }));
      await act(async () => {
        roster[0] = { ...REMOTE_ONLINE, agentId: "a_replacement", sessionId: "s_replacement" };
        await h.ui.store.refresh();
      });
      expect(screen.getByTestId("nexus-dm-recipient-unavailable").textContent).toMatch(/reopen/i);
      const reads = h.invoke.mock.calls.filter(([verb]) => verb === "dm_history").length;
      await act(async () => {
        h.dmEntries.push({
          messageId: "replacement-1",
          from: REMOTE_ONLINE.name,
          when: 1_700_000_004_000,
          summary: null,
          body: "message from a replacement agent",
        });
        h.emitFleet({ kind: "message", dm: h.operatorName, from: REMOTE_ONLINE.name, gatewayUrl: h.gatewayUrl });
      });
      expect(h.invoke.mock.calls.filter(([verb]) => verb === "dm_history")).toHaveLength(reads);
      expect(screen.queryByText("message from a replacement agent")).toBeNull();

      // Restoring the exact old pane still must not read from the replacement.
      await act(async () => {
        view.rerender(<Conversation key="restored" params={params} updateParams={() => {}} active />);
      });
      expect(h.invoke.mock.calls.filter(([verb]) => verb === "dm_history")).toHaveLength(reads);
      expect(screen.queryByText("message from a replacement agent")).toBeNull();
      expect(screen.getByTestId("nexus-dm-recipient-unavailable").textContent).toMatch(/reopen/i);

      // Fresh mount when the roster already has the replacement makes 0 dm_history calls.
      view.unmount();
      const readsBeforeFreshMount = h.invoke.mock.calls.filter(([verb]) => verb === "dm_history").length;
      render(<Conversation key="fresh-after-replacement" params={params} updateParams={() => {}} active />);
      await act(async () => {});
      expect(h.invoke.mock.calls.filter(([verb]) => verb === "dm_history")).toHaveLength(readsBeforeFreshMount);
      expect(screen.queryByText("message from a replacement agent")).toBeNull();
      expect(screen.getByTestId("nexus-dm-recipient-unavailable").textContent).toMatch(/reopen/i);
    } finally {
      h.ui.dispose();
    }
  });

  it("discards in-flight dm_history rows when the captured DM recipient is replaced before settlement (settlement gate)", async () => {
    let resolveHistory!: (value: {
      entries: Array<{ messageId?: string; from: string; when: number; summary: string | null; body: string }>;
    }) => void;
    const roster = [{ ...REMOTE_ONLINE }];
    const h = makeLivePluginHarness({
      members: roster,
      dmHistory: () =>
        new Promise((resolve) => {
          resolveHistory = resolve;
        }),
    });
    try {
      await h.ui.store.refresh();
      const Conversation = makeConversation(h.ui);
      render(
        <Conversation
          params={{
            mode: "dm",
            target: REMOTE_ONLINE.name,
            gatewayUrl: h.gatewayUrl,
            agentId: REMOTE_ONLINE.agentId!,
            sessionId: REMOTE_ONLINE.sessionId,
            node: REMOTE_ONLINE.node!,
          }}
          updateParams={() => {}}
          active
        />,
      );
      await waitFor(() => expect(resolveHistory).toBeTypeOf("function"));

      // Replace the same-name recipient while dm_history is still in flight.
      await act(async () => {
        roster[0] = { ...REMOTE_ONLINE, agentId: "a_replacement", sessionId: "s_replacement" };
        await h.ui.store.refresh();
      });
      expect(screen.getByTestId("nexus-dm-recipient-unavailable").textContent).toMatch(/reopen/i);

      // Resolve the in-flight read with replacement rows -> must be discarded.
      await act(async () => {
        resolveHistory({
          entries: [
            {
              messageId: "inflight-replacement-1",
              from: REMOTE_ONLINE.name,
              when: 1_700_000_005_000,
              summary: null,
              body: "leaked replacement history during inflight",
            },
          ],
        });
      });
      expect(screen.queryByText("leaked replacement history during inflight")).toBeNull();
    } finally {
      h.ui.dispose();
    }
  });

  it("never shows the replacement agent's messages when another agent takes the opened agent's name", async () => {
    const replacement = { ...REMOTE_ONLINE, agentId: "a_replacement", sessionId: "s_replacement" };
    const roster = [{ ...REMOTE_ONLINE }];
    let body = "from the opened agent";
    const h = makeLivePluginHarness({
      members: roster,
      dmHistory: async () => ({
        entries: [{ messageId: `m_${body.length}`, from: REMOTE_ONLINE.name, when: 1_700_000_005_000, summary: null, body }],
      }),
    });
    try {
      await h.ui.store.refresh();
      await h.ui.conversationRows("dm", REMOTE_ONLINE.name, undefined, h.gatewayUrl);
      roster[0] = replacement;
      await h.ui.store.refresh();
      body = "from the replacement";
      await h.ui.conversationRows("dm", REMOTE_ONLINE.name, undefined, h.gatewayUrl);

      const Conversation = makeConversation(h.ui);
      const chat = (member: NexusMember) => (
        <Conversation
          params={{
            mode: "dm", target: member.name, gatewayUrl: h.gatewayUrl,
            agentId: member.agentId!, sessionId: member.sessionId, node: member.node!,
          }}
          updateParams={() => {}}
          active
        />
      );
      // On desktop without localChatCache, the replaced remote agent shows the
      // plain unavailability notice and never leaks the replacement's messages.
      const old = render(chat(REMOTE_ONLINE));
      expect((await screen.findByTestId("nexus-dm-recipient-unavailable")).textContent).toMatch(/reopen/i);
      expect(screen.queryByText("from the replacement")).toBeNull();
      expect(screen.queryByText("from the opened agent")).toBeNull();
      old.unmount();

      const live = render(chat(replacement));
      expect(await screen.findByText("from the replacement")).toBeTruthy();
      expect(screen.queryByText("from the opened agent")).toBeNull();

      // The same pane, reused for the old agent and back, without unmounting.
      live.rerender(chat(REMOTE_ONLINE));
      expect((await screen.findByTestId("nexus-dm-recipient-unavailable")).textContent).toMatch(/reopen/i);
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 60)); });
      expect(screen.queryByText("from the replacement")).toBeNull();
      expect(screen.queryByText("from the opened agent")).toBeNull();
      live.rerender(chat(replacement));
      expect(await screen.findByText("from the replacement")).toBeTruthy();
      expect(screen.queryByText("from the opened agent")).toBeNull();
    } finally {
      h.ui.dispose();
    }
  });

  it("drops a pending read when the same pane is reused for another agent with that name", async () => {
    const replacement = { ...REMOTE_ONLINE, agentId: "a_replacement", sessionId: "s_replacement" };
    const pending: Array<(value: { entries: Array<{ messageId: string; from: string; when: number; summary: null; body: string }> }) => void> = [];
    const h = makeLivePluginHarness({ members: [replacement], dmHistory: () => new Promise((resolve) => { pending.push(resolve); }) });
    try {
      await h.ui.store.refresh();
      const Conversation = makeConversation(h.ui);
      const chat = (member: NexusMember) => (
        <Conversation
          params={{
            mode: "dm", target: member.name, gatewayUrl: h.gatewayUrl,
            agentId: member.agentId!, sessionId: member.sessionId, node: member.node!,
          }}
          updateParams={() => {}}
          active
        />
      );
      const view = render(chat(replacement));
      await waitFor(() => expect(pending.length).toBeGreaterThan(0));
      view.rerender(chat(REMOTE_ONLINE));
      await act(async () => {
        for (const resolve of pending) {
          resolve({ entries: [{ messageId: "m_late", from: REMOTE_ONLINE.name, when: 1_700_000_005_000, summary: null, body: "from the replacement" }] });
        }
        await new Promise((resolve) => setTimeout(resolve, 60));
      });
      expect(screen.queryByText("from the replacement")).toBeNull();
    } finally {
      h.ui.dispose();
    }
  });

  it.each(["live", "offline"])("shows nothing from a same-name agent when the opened agent has no saved messages (%s)", async (state) => {
    const roster = [{ ...REMOTE_ONLINE, agentId: "a_replacement", sessionId: "s_replacement" }];
    const h = makeLivePluginHarness({
      members: roster,
      dmEntries: [{ messageId: "m_other", from: REMOTE_ONLINE.name, when: 1_700_000_005_000, summary: null, body: "from the replacement" }],
    });
    try {
      await h.ui.store.refresh();
      await h.ui.conversationRows("dm", REMOTE_ONLINE.name, undefined, h.gatewayUrl);
      if (state === "offline") {
        h.setGatewayConnected(false);
        await h.ui.store.refresh();
        expect(h.ui.store.getSnapshot().gatewayOffline).toBe(true);
      }
      const Conversation = makeConversation(h.ui);
      const view = render(
        <Conversation
          params={{
            mode: "dm", target: REMOTE_ONLINE.name, gatewayUrl: h.gatewayUrl,
            agentId: REMOTE_ONLINE.agentId!, sessionId: REMOTE_ONLINE.sessionId, node: REMOTE_ONLINE.node!,
          }}
          updateParams={() => {}}
          active
        />,
      );
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
      expect(view.container.childElementCount).toBeGreaterThan(0);
      expect(screen.queryByText("from the replacement")).toBeNull();
    } finally {
      h.ui.dispose();
    }
  });

  it("hydrates a valid captured remote DM after cold-boot store refresh", async () => {
    const h = makeLivePluginHarness({
      members: [REMOTE_ONLINE],
      dmEntries: [
        {
          messageId: "cold-1",
          from: REMOTE_ONLINE.name,
          when: 1_700_000_006_000,
          summary: null,
          body: "hello from verified remote after cold boot",
        },
      ],
    });
    try {
      const Conversation = makeConversation(h.ui);
      render(
        <Conversation
          params={{
            mode: "dm",
            target: REMOTE_ONLINE.name,
            gatewayUrl: h.gatewayUrl,
            agentId: REMOTE_ONLINE.agentId!,
            sessionId: REMOTE_ONLINE.sessionId,
            node: REMOTE_ONLINE.node!,
          }}
          updateParams={() => {}}
          active
        />,
      );
      await screen.findByText("hello from verified remote after cold boot");
      expect(h.invoke).toHaveBeenCalledWith("dm_history", expect.objectContaining({
        name: REMOTE_ONLINE.name,
        expectedGatewayUrl: h.gatewayUrl,
      }), { read: true });
    } finally {
      h.ui.dispose();
    }
  });

  it("refuses captured remote DM send and cross-Gateway push refresh when Gateway changes while keeping draft intact", async () => {
    const roster = [{ ...REMOTE_ONLINE }];
    const h = makeLivePluginHarness({ members: roster });
    try {
      await h.ui.store.refresh();
      const Conversation = makeConversation(h.ui);
      render(
        <Conversation
          params={{
            mode: "dm",
            target: REMOTE_ONLINE.name,
            gatewayUrl: h.gatewayUrl,
            agentId: REMOTE_ONLINE.agentId!,
            sessionId: REMOTE_ONLINE.sessionId,
            node: REMOTE_ONLINE.node!,
          }}
          updateParams={() => {}}
          active
        />,
      );
      await waitFor(() => {
        expect(h.invoke).toHaveBeenCalledWith("dm_history", expect.objectContaining({
          name: REMOTE_ONLINE.name,
          expectedGatewayUrl: h.gatewayUrl,
        }), { read: true });
      });
      const input = await screen.findByRole("textbox");
      fireEvent.change(input, { target: { value: "captured gateway-a draft" } });

      // Cross-gateway bus push while still on gateway A is ignored.
      const readsBefore = h.invoke.mock.calls.filter(([verb]) => verb === "dm_history").length;
      h.dmEntries.push({
        messageId: "m_foreign",
        from: REMOTE_ONLINE.name,
        when: 1_700_000_010_000,
        summary: null,
        body: "foreign gateway message",
      });
      act(() => {
        h.emitFleet({
          kind: "message",
          dm: h.operatorName,
          from: REMOTE_ONLINE.name,
          gatewayUrl: "http://127.0.0.1:9999",
        });
      });
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(h.invoke.mock.calls.filter(([verb]) => verb === "dm_history")).toHaveLength(readsBefore);
      expect(screen.queryByText("foreign gateway message")).toBeNull();

      // Switch live store to gateway B -> captured lane blocks reads & sends, keeps draft.
      await act(async () => {
        h.setGatewayUrl("http://127.0.0.1:9999");
        await h.ui.store.refresh();
      });
      expect(screen.getByTestId("nexus-dm-recipient-unavailable").textContent).toMatch(/another Gateway/i);
      expect((input as HTMLTextAreaElement).value).toBe("captured gateway-a draft");

      act(() => {
        h.emitFleet({
          kind: "message",
          dm: h.operatorName,
          from: REMOTE_ONLINE.name,
          gatewayUrl: "http://127.0.0.1:9999",
        });
      });
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(h.invoke.mock.calls.filter(([verb]) => verb === "dm_history")).toHaveLength(readsBefore);

      const send = screen.queryByRole("button", { name: "Send" });
      if (send) {
        await act(async () => {
          fireEvent.click(send);
        });
      }
      expect(h.invoke.mock.calls.filter(([verb]) => verb === "dm" || verb === "dm_agent")).toEqual([]);
      expect((input as HTMLTextAreaElement).value).toBe("captured gateway-a draft");
    } finally {
      h.ui.dispose();
    }
  });

  it("sends valid captured remote DM via exact dm_agent, keeps draft on refused dm_agent, and preserves live outbound+inbound DM refresh", async () => {
    let refuseDm = true;
    const h = makeLivePluginHarness({
      members: [LOCAL_SAME_IDS, REMOTE_ONLINE],
      dmAgentResult: () =>
        refuseDm
          ? { status: "refused", reason: "Gateway refused DM delivery" }
          : { status: "accepted", messageId: "m_dm_1" },
    });
    try {
      await h.ui.store.refresh();
      const Conversation = makeConversation(h.ui);
      render(
        <Conversation
          params={{
            mode: "dm",
            target: REMOTE_ONLINE.name,
            gatewayUrl: h.gatewayUrl,
            agentId: REMOTE_ONLINE.agentId!,
            sessionId: REMOTE_ONLINE.sessionId,
            node: REMOTE_ONLINE.node!,
          }}
          updateParams={() => {}}
          active
        />,
      );
      await waitFor(() => {
        expect(h.invoke).toHaveBeenCalledWith("dm_history", expect.objectContaining({
          name: REMOTE_ONLINE.name,
          expectedGatewayUrl: h.gatewayUrl,
        }), { read: true });
      });
      const readsBefore = h.invoke.mock.calls.filter(([verb]) => verb === "dm_history").length;
      const input = await screen.findByRole("textbox");
      fireEvent.change(input, { target: { value: "hello exact remote checker" } });

      // Refused dm_agent retains the typed draft.
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Send" }));
      });
      expect((input as HTMLTextAreaElement).value).toBe("hello exact remote checker");

      // Accepted dm_agent sends with exact agentId, qualified name, message, idempotencyKey, expectedGatewayUrl.
      refuseDm = false;
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Send" }));
      });
      const dmAgentCalls = h.invoke.mock.calls.filter(([verb]) => verb === "dm_agent");
      expect(dmAgentCalls).toHaveLength(2);
      expect(dmAgentCalls[1]?.[1]).toEqual({
        agentId: REMOTE_ONLINE.agentId,
        name: REMOTE_ONLINE.name,
        message: "hello exact remote checker",
        idempotencyKey: expect.stringMatching(/^[A-Za-z0-9._:-]+$/),
        expectedGatewayUrl: h.gatewayUrl,
        fromChat: true,
      });
      expect(h.invoke.mock.calls.filter(([verb]) => verb === "dm")).toEqual([]);

      h.dmEntries.push({
        messageId: "m_dm_1",
        from: h.operatorName,
        when: 1_700_000_003_000,
        summary: null,
        body: "hello exact remote checker",
      });
      act(() => {
        h.emitFleet({ kind: "message", dm: h.operatorName, from: h.operatorName, gatewayUrl: h.gatewayUrl });
      });
      await waitFor(() => {
        expect(screen.getAllByText("hello exact remote checker")).toHaveLength(1);
      });
      h.dmEntries.push({
        messageId: "m_dm_2",
        from: REMOTE_ONLINE.name,
        when: 1_700_000_004_000,
        summary: null,
        body: "reply from laptop checker",
      });
      act(() => {
        h.emitFleet({ kind: "message", dm: h.operatorName, from: REMOTE_ONLINE.name, gatewayUrl: h.gatewayUrl });
      });
      await waitFor(() => {
        expect(screen.getAllByText("reply from laptop checker")).toHaveLength(1);
      });
      expect(h.invoke.mock.calls.filter(([verb]) => verb === "dm_history")).toHaveLength(readsBefore + 2);
    } finally {
      h.ui.dispose();
    }
  });

  it("preserves remote DM draft on main <-> rail moves, isolates by recipient/viewer/Gateway, and sends via dm_agent from the moved lane", async () => {
    const h = makeLivePluginHarness({ members: [LOCAL_SAME_IDS, REMOTE_ONLINE, REMOTE_UNREACHABLE] });
    try {
      await h.ui.store.refresh();
      const Conversation = makeConversation(h.ui);
      const SideChat = makeConversation(h.ui);
      const dmParams = {
        mode: "dm",
        target: REMOTE_ONLINE.name,
        gatewayUrl: h.gatewayUrl,
        agentId: REMOTE_ONLINE.agentId!,
        sessionId: REMOTE_ONLINE.sessionId,
        node: REMOTE_ONLINE.node!,
      };
      const otherParams = {
        mode: "dm",
        target: REMOTE_UNREACHABLE.name,
        gatewayUrl: h.gatewayUrl,
        agentId: REMOTE_UNREACHABLE.agentId!,
        sessionId: REMOTE_UNREACHABLE.sessionId,
        node: REMOTE_UNREACHABLE.node!,
      };
      const view = render(
        <>
          <SurfaceFrameContext.Provider key="main-dm-1" value={{ key: "main-dm-1", placement: "main", underAppHeader: true }}>
            <Conversation params={dmParams} updateParams={() => {}} active />
          </SurfaceFrameContext.Provider>
          <SurfaceFrameContext.Provider key="main-dm-2" value={{ key: "main-dm-2", placement: "split", underAppHeader: false }}>
            <Conversation params={otherParams} updateParams={() => {}} active={false} />
          </SurfaceFrameContext.Provider>
        </>,
      );

      const boxes = await screen.findAllByRole("textbox");
      fireEvent.change(boxes[0]!, { target: { value: "remote draft moving to rail" } });

      // Move remote DM from main -> right rail via openAgentSessionInRail
      h.ui.openAgentSessionInRail(REMOTE_ONLINE.name, {
        agentId: REMOTE_ONLINE.agentId!,
        sessionId: REMOTE_ONLINE.sessionId,
        gatewayUrl: h.gatewayUrl,
        node: REMOTE_ONLINE.node!,
      });
      expect(h.openSurface).toHaveBeenLastCalledWith(
        "nexus-conversation",
        expect.objectContaining(dmParams),
        expect.objectContaining({ regionAffinity: "right", moveToRegion: true }),
      );

      view.rerender(
        <>
          <SurfaceFrameContext.Provider key="main-dm-2" value={{ key: "main-dm-2", placement: "split", underAppHeader: false }}>
            <Conversation params={otherParams} updateParams={() => {}} active={false} />
          </SurfaceFrameContext.Provider>
          <SurfaceFrameContext.Provider key="rail-dm-1" value={{ key: "rail-dm-1", placement: "rail", underAppHeader: false }}>
            <SideChat params={{ ...dmParams, sourceSurfaceId: "main-dm-1" }} updateParams={() => {}} active />
          </SurfaceFrameContext.Provider>
        </>,
      );

      const movedBoxes = screen.getAllByRole("textbox") as HTMLTextAreaElement[];
      expect(movedBoxes[0]!.value).toBe("");
      expect(movedBoxes[1]!.value).toBe("remote draft moving to rail");

      // Move back rail -> main via openAgentSession
      h.ui.openAgentSession(REMOTE_ONLINE.name, {
        agentId: REMOTE_ONLINE.agentId!,
        sessionId: REMOTE_ONLINE.sessionId,
        gatewayUrl: h.gatewayUrl,
        node: REMOTE_ONLINE.node!,
      });
      view.rerender(
        <SurfaceFrameContext.Provider key="main-dm-3" value={{ key: "main-dm-3", placement: "main", underAppHeader: true }}>
          <Conversation params={{ ...dmParams, sourceSurfaceId: "rail-dm-1" }} updateParams={() => {}} active />
        </SurfaceFrameContext.Provider>,
      );
      const backInput = screen.getByRole("textbox") as HTMLTextAreaElement;
      expect(backInput.value).toBe("remote draft moving to rail");

      // Send from the moved lane -> dispatches exact dm_agent
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Send" }));
      });
      expect(h.invoke).toHaveBeenCalledWith("dm_agent", expect.objectContaining({
        agentId: REMOTE_ONLINE.agentId,
        name: REMOTE_ONLINE.name,
        message: "remote draft moving to rail",
        expectedGatewayUrl: h.gatewayUrl,
      }));
      expect(h.invoke.mock.calls.filter(([verb]) => verb === "dm")).toEqual([]);
    } finally {
      h.ui.dispose();
    }
  });

  it("keeps a DM draft when a frame move reparents the same surface without a Nexus open request, sends cleanly, and isolates by surface/recipient/viewer/Gateway", async () => {
    const h = makeLivePluginHarness({ members: [LOCAL_SAME_IDS, REMOTE_ONLINE, REMOTE_UNREACHABLE] });
    try {
      await h.ui.store.refresh();
      const Conversation = makeConversation(h.ui);
      const SideChat = makeConversation(h.ui);
      const params = {
        mode: "dm",
        target: REMOTE_ONLINE.name,
        gatewayUrl: h.gatewayUrl,
        agentId: REMOTE_ONLINE.agentId!,
        sessionId: REMOTE_ONLINE.sessionId,
        node: REMOTE_ONLINE.node!,
      };
      const view = render(
        <SurfaceFrameContext.Provider key="main-region" value={{ key: "same-frame", placement: "main", underAppHeader: true }}>
          <Conversation params={params} updateParams={() => {}} active />
        </SurfaceFrameContext.Provider>,
      );
      fireEvent.change(await screen.findByRole("textbox"), { target: { value: "unsent on frame move" } });
      // Frame Move preserves the surface ID and params but not the React tree,
      // and does not issue a new plugin open request.
      view.rerender(
        <SurfaceFrameContext.Provider key="rail-region" value={{ key: "same-frame", placement: "rail", underAppHeader: false }}>
          <SideChat params={params} updateParams={() => {}} active />
        </SurfaceFrameContext.Provider>,
      );
      expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("unsent on frame move");
      expect(h.openSurface).not.toHaveBeenCalled();

      // A different surfaceKey without markDraftTransferForDm never inherits the draft.
      view.rerender(
        <SurfaceFrameContext.Provider key="other-surface" value={{ key: "chat-surface-2", placement: "rail", underAppHeader: false }}>
          <SideChat params={params} updateParams={() => {}} active />
        </SurfaceFrameContext.Provider>,
      );
      expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("");

      // Test explicit reparent with "chat-surface-1", sending via dm_agent, and clearing.
      view.rerender(
        <SurfaceFrameContext.Provider key="surface-1-main" value={{ key: "chat-surface-1", placement: "main", underAppHeader: true }}>
          <Conversation params={params} updateParams={() => {}} active />
        </SurfaceFrameContext.Provider>,
      );
      fireEvent.change(screen.getByRole("textbox"), { target: { value: "unsent reparent draft" } });
      view.rerender(
        <SurfaceFrameContext.Provider key="surface-1-right" value={{ key: "chat-surface-1", placement: "rail", underAppHeader: false }}>
          <SideChat params={params} updateParams={() => {}} active />
        </SurfaceFrameContext.Provider>,
      );
      expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("unsent reparent draft");

      // Different recipient, viewer, or Gateway on the same surfaceKey never inherits the draft.
      view.rerender(
        <SurfaceFrameContext.Provider key="surface-1-other-recipient" value={{ key: "chat-surface-1", placement: "rail", underAppHeader: false }}>
          <SideChat
            params={{
              ...params,
              target: REMOTE_UNREACHABLE.name,
              agentId: REMOTE_UNREACHABLE.agentId!,
              sessionId: REMOTE_UNREACHABLE.sessionId,
              node: REMOTE_UNREACHABLE.node!,
            }}
            updateParams={() => {}}
            active
          />
        </SurfaceFrameContext.Provider>,
      );
      expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("");

      view.rerender(
        <SurfaceFrameContext.Provider key="surface-1-other-gateway" value={{ key: "chat-surface-1", placement: "rail", underAppHeader: false }}>
          <SideChat params={{ ...params, gatewayUrl: "http://127.0.0.1:9999" }} updateParams={() => {}} active />
        </SurfaceFrameContext.Provider>,
      );
      expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("");

      // Restore exact surface-1, clear explicitly, and verify reparent keeps it cleared.
      view.rerender(
        <SurfaceFrameContext.Provider key="surface-1-back" value={{ key: "chat-surface-1", placement: "main", underAppHeader: true }}>
          <Conversation params={params} updateParams={() => {}} active />
        </SurfaceFrameContext.Provider>,
      );
      fireEvent.change(screen.getByRole("textbox"), { target: { value: "temporary text" } });
      fireEvent.change(screen.getByRole("textbox"), { target: { value: "" } });
      view.rerender(
        <SurfaceFrameContext.Provider key="surface-1-cleared" value={{ key: "chat-surface-1", placement: "rail", underAppHeader: false }}>
          <SideChat params={params} updateParams={() => {}} active />
        </SurfaceFrameContext.Provider>,
      );
      expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("");

      // Type "unsent reparent draft", reparent across main -> rail, and send via exact dm_agent.
      fireEvent.change(screen.getByRole("textbox"), { target: { value: "unsent reparent draft" } });
      view.rerender(
        <SurfaceFrameContext.Provider key="surface-1-moved" value={{ key: "chat-surface-1", placement: "main", underAppHeader: true }}>
          <Conversation params={params} updateParams={() => {}} active />
        </SurfaceFrameContext.Provider>,
      );
      expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("unsent reparent draft");
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Send" }));
      });
      expect(h.invoke).toHaveBeenCalledWith("dm_agent", expect.objectContaining({
        agentId: REMOTE_ONLINE.agentId,
        name: REMOTE_ONLINE.name,
        message: "unsent reparent draft",
        expectedGatewayUrl: h.gatewayUrl,
      }));
      expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("");

      // Different viewer on the same surfaceKey never inherits a typed draft.
      fireEvent.change(screen.getByRole("textbox"), { target: { value: "viewer-a draft" } });
      await act(async () => {
        h.setOperatorName("other-operator");
        await h.ui.store.refresh();
      });
      expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("");
    } finally {
      h.ui.dispose();
    }
  });

  it("refuses shared runtime rename, kill, and delete on remote members (zero backend RPCs)", async () => {
    const h = makeLivePluginHarness({ members: [LOCAL_SAME_IDS, REMOTE_ONLINE] });
    try {
      await h.ui.store.refresh();
      await expect(
        h.ui.renameAgent(REMOTE_ONLINE.agentId!, REMOTE_ONLINE.name, "checker-renamed"),
      ).rejects.toThrow(/remote/i);
      await expect(
        h.ui.renameAgent(LOCAL_SAME_IDS.agentId!, LOCAL_SAME_IDS.name, "checker-renamed", { node: "laptop" }),
      ).rejects.toThrow(/remote/i);
      await expect(h.ui.killAgent(REMOTE_ONLINE.name)).rejects.toThrow(/remote/i);
      await expect(h.ui.killAgent(LOCAL_SAME_IDS.agentId!, { node: "laptop" })).rejects.toThrow(/remote/i);
      await expect(
        h.ui.deleteAgent(REMOTE_ONLINE.agentId!, REMOTE_ONLINE.name),
      ).rejects.toThrow(/remote/i);
      await expect(
        h.ui.deleteAgentConfirmed(REMOTE_ONLINE.agentId!, REMOTE_ONLINE.name, {
          gatewayUrl: h.gatewayUrl,
          agentId: REMOTE_ONLINE.agentId!,
          sessionId: REMOTE_ONLINE.sessionId,
        }),
      ).rejects.toThrow(/remote/i);
      expect(
        h.invoke.mock.calls.filter(([verb]) =>
          verb === "rename_agent" || verb === "kill_agent" || verb === "delete_agent",
        ),
      ).toEqual([]);
    } finally {
      h.ui.dispose();
    }
  });

  it("Bug 4: labels operator absent from snapshot.members as human in both thread and DM rows while preserving viewAs agent rows", async () => {
    expect(isHumanKind("human")).toBe(true);
    expect(isHumanKind("local.human")).toBe(true);
    expect(isHumanKind("remote.human")).toBe(true);
    expect(isHumanKind("local.agent")).toBe(false);
    expect(isHumanMember({ kind: "local.human", agent: "other" })).toBe(true);
    expect(isHumanMember({ kind: "trusted.agent", agent: "human" })).toBe(true);
    expect(isHumanMember({ kind: "local.agent", agent: "claude" })).toBe(false);

    const h = makeLivePluginHarness({
      operatorName: "supervisorlogin",
      members: [LOCAL_SAME_IDS, REMOTE_ONLINE],
      dmEntries: [
        { messageId: "m1", from: "supervisorlogin", when: 1000, summary: null, body: "hi checker" },
        { messageId: "m2", from: "checker@laptop", when: 2000, summary: null, body: "hello supervisor" },
      ],
    });
    await h.ui.store.refresh();

    expect(h.ui.kindForAgent("supervisorlogin")).toBe("human");
    expect(h.ui.kindForAgent("checker@laptop")).toBe("claude");

    const dmRows = await h.ui.conversationRows("dm", "checker@laptop", undefined, h.gatewayUrl);
    expect(dmRows.map((r) => [r.author, r.authorKind, r.mine])).toEqual([
      ["supervisorlogin", "human", true],
      ["checker@laptop", "claude", false],
    ]);
    const dmContract = buildNexusChatContract({
      chatPlane: h.ui.ctx.chatPlane!,
      mode: "dm",
      target: "checker@laptop",
      identity: { chatId: "nexus:dm:checker@laptop", sessionId: "nexus:checker@laptop", surfaceId: "s" },
      operatorName: "supervisorlogin",
      rows: dmRows,
      inFlight: false,
      onSubmit: async () => {},
    });
    const dmAuthorMeta = (idx: number) =>
      (dmContract.core.transcript.messages[idx]!.metadata as { author?: { kind?: string } }).author;
    expect(dmAuthorMeta(0)?.kind).toBe("human");
    expect(dmAuthorMeta(1)?.kind).toBe("agent");

    // Agent-viewpoint (viewAs: "checker"): checker's own messages stay agent, while supervisorlogin stays human.
    const viewAsRows = await h.ui.conversationRows("dm", "supervisorlogin", "checker");
    expect(viewAsRows.map((r) => [r.author, r.authorKind])).toEqual([
      ["supervisorlogin", "human"],
      ["checker@laptop", "claude"],
    ]);

    const threadRows = h.ui.channelRows([
      { messageId: "t1", from: "supervisorlogin", when: 1000, summary: null, body: "thread post" },
      { messageId: "t2", from: "checker@laptop", when: 2000, summary: null, body: "reply" },
    ]);
    expect(threadRows.map((r) => [r.author, r.authorKind])).toEqual([
      ["supervisorlogin", "human"],
      ["checker@laptop", "claude"],
    ]);
    const threadContract = buildNexusChatContract({
      chatPlane: h.ui.ctx.chatPlane!,
      mode: "thread",
      target: "general",
      identity: { chatId: "nexus:thread:general", sessionId: "nexus:general", surfaceId: "s" },
      operatorName: "supervisorlogin",
      rows: threadRows,
      inFlight: false,
      onSubmit: async () => {},
    });
    expect(
      (threadContract.core.transcript.messages[0]!.metadata as { author?: { kind?: string } }).author?.kind,
    ).toBe("human");

    h.ui.dispose();
  });

  it("Bug 2: routes every remote agent open action to exact qualified DM (main moveToRegion + right rail) while keeping local agents on session", async () => {
    const h = makeLivePluginHarness({
      operatorName: "supervisorlogin",
      members: [LOCAL_SAME_IDS, REMOTE_ONLINE],
    });
    await h.ui.store.refresh();

    // 1. openAgentSession + openAgentSessionInRail (remote -> dm with node + moveToRegion; local -> session)
    h.ui.openAgentSession("checker@laptop", {
      agentId: "a_shared",
      sessionId: "s_shared",
      node: "laptop",
    });
    expect(h.openSurface).toHaveBeenLastCalledWith(
      "nexus-conversation",
      expect.objectContaining({
        mode: "dm",
        target: "checker@laptop",
        agentId: "a_shared",
        sessionId: "s_shared",
        node: "laptop",
        gatewayUrl: h.gatewayUrl,
      }),
      expect.objectContaining({
        title: "\u2709 checker@laptop",
        moveToRegion: true,
        chatBinding: expect.objectContaining({
          target: expect.objectContaining({
            mode: "dm",
            target: "checker@laptop",
            agentId: "a_shared",
            sessionId: "s_shared",
            node: "laptop",
            gatewayUrl: h.gatewayUrl,
          }),
        }),
      }),
      expect.any(Object),
    );

    h.openSurface.mockClear();
    h.ui.openAgentSessionInRail("checker@laptop", {
      agentId: "a_shared",
      sessionId: "s_shared",
      node: "laptop",
    });
    expect(h.openSurface).toHaveBeenCalledExactlyOnceWith(
      "nexus-conversation",
      expect.objectContaining({
        mode: "dm",
        target: "checker@laptop",
        agentId: "a_shared",
        sessionId: "s_shared",
        node: "laptop",
      }),
      expect.objectContaining({
        title: "\u2709 checker@laptop",
        regionAffinity: "right",
        moveToRegion: true,
        chatBinding: expect.objectContaining({
          target: expect.objectContaining({
            mode: "dm",
            target: "checker@laptop",
            node: "laptop",
          }),
        }),
      }),
    );

    h.openSurface.mockClear();
    h.ui.openAgentSessionInRail("checker", {
      agentId: "a_shared",
      sessionId: "s_shared",
    });
    expect(h.openSurface).toHaveBeenCalledExactlyOnceWith(
      "nexus-conversation",
      expect.objectContaining({
        mode: "session",
        target: "checker",
        agentId: "a_shared",
        sessionId: "s_shared",
      }),
      expect.objectContaining({
        title: "checker",
        regionAffinity: "right",
        moveToRegion: true,
      }),
    );
    h.ui.dispose();
  });

  it("Bug 2 UI labels & entry points: RailSection context menu, AgentsGrid, PeerLinksView, and paletteItems (owner -> session, talk -> dm)", async () => {
    clearPeerLinksCache();
    const gatewayUrl = "http://127.0.0.1:8795";
    const TALK_REMOTE_OUTPOST: NexusMember = {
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
    const snapshot: NexusSnapshot = {
      status: {
        configured: true,
        connected: true,
        gatewayUrl,
        writeAuthenticated: true,
      },
      members: [LOCAL_SAME_IDS, REMOTE_ONLINE, TALK_REMOTE_OUTPOST],
      threads: [],
      runtimes: [],
      avatars: new Map(),
      conversationRevisions: {},
      errors: {},
      loading: false,
      sourceEpoch: 1,
      rosterEpoch: 1,
    };
    const openAgentSession = vi.fn();
    const openAgentSessionInRail = vi.fn();
    const openConversation = vi.fn();
    const railUi = {
      store: {
        getSnapshot: () => snapshot,
        subscribe: () => () => {},
        refresh: vi.fn(),
      },
      ctx: {
        storage: { get: (_k: string, fallback: unknown) => fallback, set: vi.fn() },
        fail: vi.fn(),
        nav: { openSurface: vi.fn() },
        backend: {
          invoke: vi.fn(async (verb: string, args?: Record<string, unknown>) => {
            if (verb === "links_list") {
              return {
                node: "desktop",
                links: [
                  {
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
                  },
                  {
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
                  },
                ],
              };
            }
            if (verb === "link_invites_list") return { node: "desktop", invites: [] };
            if (verb === "link_threads_list") return { node: String(args?.node ?? "laptop"), threads: [] };
            return {};
          }),
        },
      },
      onArchiveChange: () => () => {},
      archivedThreadNames: () => new Set<string>(),
      onLaneChange: () => () => {},
      activeLane: () => null,
      openConversation,
      openAgentSession,
      openAgentSessionInRail,
    } as unknown as NexusUi;

    // 1. RailSection: row click & remote context menu labels (owner -> session, talk -> dm)
    const Rail = makeRailSection(railUi);
    render(<Rail />);
    // remote agents sit in a node group that starts collapsed.
    fireEvent.click(screen.getByRole("button", { name: "Remote · laptop" }));
    const remoteBtn = screen.getByRole("button", { name: /checker@laptop/i });
    fireEvent.click(remoteBtn);
    expect(openAgentSession).toHaveBeenCalledWith("checker@laptop", {
      agentId: "a_shared",
      sessionId: "s_shared",
      gatewayUrl,
      node: "laptop",
    });

    fireEvent.contextMenu(remoteBtn, { clientX: 40, clientY: 80 });
    const mainItem = await screen.findByRole("menuitem", { name: "Open agent session in main" });
    const railItem = screen.getByRole("menuitem", { name: "Open agent session in rail" });
    fireEvent.click(railItem);
    expect(openAgentSessionInRail).toHaveBeenCalledWith("checker@laptop", {
      agentId: "a_shared",
      sessionId: "s_shared",
      gatewayUrl,
      node: "laptop",
    });
    expect(mainItem).toBeTruthy();

    // Talk-linked remote agent keeps "Open DM in main" / "Open DM in rail"
    fireEvent.click(screen.getByRole("button", { name: "Remote · outpost" }));
    const talkBtn = screen.getByRole("button", { name: /approver@outpost/i });
    fireEvent.contextMenu(talkBtn, { clientX: 40, clientY: 120 });
    expect(await screen.findByRole("menuitem", { name: "Open DM in main" })).toBeTruthy();
    const talkRailItem = screen.getByRole("menuitem", { name: "Open DM in rail" });
    fireEvent.click(talkRailItem);
    expect(openAgentSessionInRail).toHaveBeenCalledWith("approver@outpost", {
      agentId: "a_outpost",
      sessionId: "s_outpost",
      gatewayUrl,
      node: "outpost",
    });

    // Local context menu keeps "Open agent session in main" / "Open agent session in rail"
    const localBtn = screen.getAllByRole("button", { name: /^checker/i }).find(
      (el) => !el.textContent?.includes("@laptop"),
    )!;
    fireEvent.contextMenu(localBtn, { clientX: 40, clientY: 80 });
    expect(await screen.findByRole("menuitem", { name: "Open agent session in main" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "Open agent session in rail" })).toBeTruthy();
    cleanup();

    // 2. AgentsGrid: every card opens the agent's profile on its exact
    // binding, remote node included; session vs DM is decided there.
    render(<AgentsGrid ui={railUi} />);
    fireEvent.click(await screen.findByRole("button", { name: "View profile for approver@outpost" }));
    expect(railUi.ctx.nav.openSurface).toHaveBeenLastCalledWith(
      "nexus",
      { view: "profile", gatewayUrl, agentId: "a_outpost", sessionId: "s_outpost", node: "outpost" },
      { title: "Nexus" },
    );
    expect(screen.queryByRole("button", { name: "Open DM" })).toBeNull();
    cleanup();

    // 3. PeerLinksView: owner remote agent "Open" opens "session", talk opens "dm"
    render(<PeerLinksView ui={railUi} onBack={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId("nexus-link-card-laptop")).toBeTruthy());
    fireEvent.click(screen.getByTestId("nexus-link-card-laptop"));
    await waitFor(() => expect(screen.getByTestId("nexus-machine-detail-laptop")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    expect(openConversation).toHaveBeenCalledWith("session", "checker@laptop", {
      agentId: "a_shared",
      sessionId: "s_shared",
      gatewayUrl,
      node: "laptop",
    });
    fireEvent.click(screen.getByRole("button", { name: "Machines" }));
    await waitFor(() => expect(screen.getByTestId("nexus-link-card-outpost")).toBeTruthy());
    fireEvent.click(screen.getByTestId("nexus-link-card-outpost"));
    await waitFor(() => expect(screen.getByTestId("nexus-machine-detail-outpost")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    expect(openConversation).toHaveBeenCalledWith("dm", "approver@outpost", {
      agentId: "a_outpost",
      sessionId: "s_outpost",
      gatewayUrl,
      node: "outpost",
    });
    cleanup();

    // 4. paletteItems: remote person item opens with node authority
    openAgentSession.mockClear();
    const palette = createPaletteItemSource(railUi);
    const remoteItem = palette.getSnapshot().find((item) => item.label === "checker@laptop")!;
    remoteItem.run();
    expect(openAgentSession).toHaveBeenCalledWith("checker@laptop", {
      agentId: "a_shared",
      sessionId: "s_shared",
      node: "laptop",
    });
    palette.dispose();
  });

  it("Bug 2: AgentContextMenuContent renders remote DM labels vs local session labels and Conversation author-click routes remote to DM", async () => {
    const view = render(
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <button type="button">Remote trigger</button>
        </ContextMenuTrigger>
        <AgentContextMenuContent
          remote
          onOpenInMain={vi.fn()}
          onOpenInRail={vi.fn()}
        />
      </ContextMenu>,
    );
    fireEvent.contextMenu(screen.getByRole("button", { name: "Remote trigger" }), {
      clientX: 20,
      clientY: 20,
    });
    expect(await screen.findByRole("menuitem", { name: "Open DM in main" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "Open DM in rail" })).toBeTruthy();

    view.rerender(
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <button type="button">Local trigger</button>
        </ContextMenuTrigger>
        <AgentContextMenuContent
          remote={false}
          onOpenInMain={vi.fn()}
          onOpenInRail={vi.fn()}
        />
      </ContextMenu>,
    );
    expect(await screen.findByRole("menuitem", { name: "Open agent session in main" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "Open agent session in rail" })).toBeTruthy();
    cleanup();

    const h = makeLivePluginHarness({
      operatorName: "supervisorlogin",
      members: [LOCAL_SAME_IDS, REMOTE_ONLINE],
    });
    await h.ui.store.refresh();
    const Conversation = makeConversation(h.ui);
    render(
      <Conversation
        params={{ mode: "thread", target: "general" }}
        updateParams={vi.fn()}
        active
      />,
    );
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent("lens:nexus-open-author", { detail: { name: "checker@laptop" } }),
      );
    });
    expect(h.openSurface).toHaveBeenCalledWith(
      "nexus-conversation",
      expect.objectContaining({
        mode: "dm",
        target: "checker@laptop",
        node: "laptop",
      }),
      expect.objectContaining({ moveToRegion: true }),
      expect.any(Object),
    );
    h.openSurface.mockClear();
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent("lens:nexus-open-author", { detail: { name: "checker" } }),
      );
    });
    expect(h.openSurface).toHaveBeenCalledWith(
      "nexus-conversation",
      expect.objectContaining({
        mode: "session",
        target: "checker",
      }),
      expect.objectContaining({ moveToRegion: true }),
      expect.any(Object),
    );
    h.ui.dispose();
  });

  it("disables remote DM composer with unreachable banner on peer drop, preserves draft, recovers on online, and surfaces uncertain 503 peer_unreachable outcome", async () => {
    let dmOutcome: unknown = {
      status: "unknown",
      reason:
        "Couldn't confirm delivery: supervisor-test is unreachable. Check after it reconnects before resending.",
    };
    const remoteEchoOnline: NexusMember = {
      agentId: "a_echo",
      name: "echo@supervisor-test",
      sessionId: "s_echo",
      agent: "claude",
      kind: "remote.agent",
      role: null,
      presence: "online",
      currentWork: null,
      remote: true,
      node: "supervisor-test",
      remoteName: "echo",
    };
    const remoteEchoUnreachable: NexusMember = {
      ...remoteEchoOnline,
      presence: "unreachable",
    };
    const localSameAgentId: NexusMember = {
      agentId: "a_echo",
      name: "echo",
      sessionId: "s_echo",
      agent: "claude",
      kind: "local.agent",
      role: null,
      presence: "unreachable",
      currentWork: null,
    };
    const h = makeLivePluginHarness({
      members: [localSameAgentId, remoteEchoOnline],
      dmAgentResult: () => dmOutcome,
    });
    try {
      await h.ui.store.refresh();
      const Conversation = makeConversation(h.ui);
      const view = render(
        <Conversation
          params={{
            mode: "dm",
            target: remoteEchoOnline.name,
            gatewayUrl: h.gatewayUrl,
            agentId: remoteEchoOnline.agentId!,
            sessionId: remoteEchoOnline.sessionId,
            node: remoteEchoOnline.node!,
          }}
          updateParams={() => {}}
          active
        />,
      );

      const input = (await screen.findByRole("textbox")) as HTMLTextAreaElement;
      const sendBtn = screen.getByRole("button", { name: "Send" }) as HTMLButtonElement;
      expect(screen.queryByTestId("nexus-remote-unreachable-banner")).toBeNull();

      // Local unreachable agent with same agentId does NOT falsely trigger unreachable on remote DM.
      fireEvent.change(input, { target: { value: "draft before link drop" } });
      expect(sendBtn.disabled).toBe(false);

      // Remote peer transitions to unreachable -> banner renders, Send disables, Enter does not dispatch, draft stays.
      await act(async () => {
        h.setMembers([localSameAgentId, remoteEchoUnreachable]);
        await h.ui.store.refresh();
      });
      const banner = await screen.findByTestId("nexus-remote-unreachable-banner");
      expect(banner.textContent).toContain(
        "supervisor-test can't be reached. Nothing is queued; try again when it reconnects.",
      );
      const machineLink = screen.getByTestId("nexus-remote-unreachable-machine-link");
      expect(machineLink.textContent).toBe("supervisor-test can't be reached");
      fireEvent.click(machineLink);
      expect(h.ui.ctx.nav.openSurface).toHaveBeenCalledWith(
        "nexus",
        { view: "links", node: "supervisor-test" },
        { title: "Machines and Devices" },
      );
      expect((screen.getByRole("button", { name: "Send" }) as HTMLButtonElement).disabled).toBe(true);
      expect(input.placeholder).toBe("Can't send: supervisor-test is unreachable. Nothing is queued.");
      expect(input.value).toBe("draft before link drop");

      await act(async () => {
        fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      });
      expect(h.invoke.mock.calls.filter(([verb]) => verb === "dm" || verb === "dm_agent")).toEqual([]);
      expect(input.value).toBe("draft before link drop");

      // Peer recovers -> banner clears, composer re-enables, draft remains intact.
      await act(async () => {
        h.setMembers([localSameAgentId, remoteEchoOnline]);
        await h.ui.store.refresh();
      });
      await waitFor(() => {
        expect(screen.queryByTestId("nexus-remote-unreachable-banner")).toBeNull();
      });
      expect((screen.getByRole("button", { name: "Send" }) as HTMLButtonElement).disabled).toBe(false);
      expect(input.value).toBe("draft before link drop");

      // Race before presence updates: 503 peer_unreachable surfaces uncertain wording, keeps draft, and never says "not delivered" or "Sending again is safe".
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Send" }));
      });
      expect(input.value).toBe("draft before link drop");
      const failCall = (h.ui.ctx.fail as ReturnType<typeof vi.fn>).mock.calls.at(-1);
      expect(String(failCall?.[1])).toContain("Couldn't confirm delivery:");
      expect(String(failCall?.[1])).toContain("supervisor-test is unreachable");
      expect(String(failCall?.[1])).toContain("Check after it reconnects before resending.");
      expect(String(failCall?.[1])).not.toMatch(/not delivered|not sent|sending again is safe/i);

      // Accepted send clears draft and dispatches exact dm_agent.
      dmOutcome = { status: "accepted", messageId: "m_recovered_1" };
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Send" }));
      });
      expect(h.invoke).toHaveBeenCalledWith("dm_agent", expect.objectContaining({
        agentId: remoteEchoOnline.agentId,
        name: remoteEchoOnline.name,
        message: "draft before link drop",
        expectedGatewayUrl: h.gatewayUrl,
      }));
      // A user retry of the same retained, unconfirmed DM must not look like
      // an unrelated new delivery if the remote peer committed the first.
      const deliveryKeys = h.invoke.mock.calls
        .filter(([verb]) => verb === "dm_agent")
        .map(([, args]) => (args as { idempotencyKey: string }).idempotencyKey);
      expect(deliveryKeys).toHaveLength(2);
      expect(deliveryKeys[1]).toBe(deliveryKeys[0]);
      expect(input.value).toBe("");

      // Unbound remote DM (without explicit agentId/node params) also disables & shows banner when unreachable.
      await act(async () => {
        h.setMembers([localSameAgentId, remoteEchoUnreachable]);
        await h.ui.store.refresh();
      });
      view.rerender(
        <Conversation
          params={{ mode: "dm", target: remoteEchoOnline.name }}
          updateParams={() => {}}
          active
        />,
      );
      expect(await screen.findByTestId("nexus-remote-unreachable-banner")).toBeTruthy();
      expect((screen.getByRole("button", { name: "Send" }) as HTMLButtonElement).disabled).toBe(true);
    } finally {
      h.ui.dispose();
    }
  });

  it.each(["editing a separate same-recipient draft", "same-viewer Gateway reconnect"])(
    "keeps an unconfirmed DM attempt across %s",
    async (caseName) => {
      const h = makeLivePluginHarness({
        dmAgentResult: () => ({ status: "unknown", reason: "Delivery was not confirmed." }),
      });
      try {
        await h.ui.store.refresh();
        const Conversation = makeConversation(h.ui);
        const params = {
          mode: "dm", target: REMOTE_ONLINE.name, gatewayUrl: h.gatewayUrl,
          agentId: REMOTE_ONLINE.agentId!, sessionId: REMOTE_ONLINE.sessionId,
          node: REMOTE_ONLINE.node!,
        };
        const showSplit = caseName === "editing a separate same-recipient draft";
        render(<>
          <SurfaceFrameContext.Provider value={{ key: "draft-a", placement: "split", underAppHeader: false }}>
            <Conversation params={params} updateParams={() => {}} active />
          </SurfaceFrameContext.Provider>
          {showSplit && <SurfaceFrameContext.Provider value={{ key: "draft-b", placement: "split", underAppHeader: false }}>
            <Conversation params={params} updateParams={() => {}} active />
          </SurfaceFrameContext.Provider>}
        </>);
        await screen.findAllByRole("textbox");
        const boxes = () => screen.getAllByRole("textbox") as HTMLTextAreaElement[];
        const send = async () => {
          await act(async () => {
            fireEvent.click(screen.getAllByRole("button", { name: "Send" })[0]!);
          });
        };
        const deliveryKeys = () => h.invoke.mock.calls.filter(([verb]) => verb === "dm_agent")
          .map(([, args]) => (args as { idempotencyKey: string }).idempotencyKey);
        fireEvent.change(boxes()[0]!, { target: { value: "possibly delivered" } });
        await send();
        expect(deliveryKeys()).toHaveLength(1);
        const original = deliveryKeys()[0];

        if (showSplit) {
          fireEvent.change(boxes()[1]!, { target: { value: "unrelated draft in other pane" } });
        } else {
          const viewer = h.ui.store.cacheAuthority;
          const epoch = h.ui.store.getSnapshot().sourceEpoch;
          await act(async () => {
            h.setGatewayConnected(false);
            await h.ui.store.refresh();
          });
          expect(h.ui.store.getSnapshot().gatewayOffline).toBe(true);
          expect(h.ui.store.getSnapshot().sourceEpoch).not.toBe(epoch);
          await act(async () => {
            h.setGatewayConnected(true);
            await h.ui.store.refresh();
          });
          expect(h.ui.store.getSnapshot().gatewayOffline).toBe(false);
          expect(h.ui.store.cacheAuthority).toBe(viewer);
        }
        expect(boxes()[0]!.value).toBe("possibly delivered");
        await send();
        expect(deliveryKeys()).toEqual([original, original]);
      } finally {
        h.ui.dispose();
      }
    },
  );

  it("isolates same-text sends across same-recipient splits so Split B acceptance never consumes Split A's retry key", async () => {
    let dmOutcome: unknown = { status: "unknown", reason: "Delivery was not confirmed." };
    const h = makeLivePluginHarness({
      dmAgentResult: () => dmOutcome,
    });
    try {
      await h.ui.store.refresh();
      const Conversation = makeConversation(h.ui);
      const params = {
        mode: "dm",
        target: REMOTE_ONLINE.name,
        gatewayUrl: h.gatewayUrl,
        agentId: REMOTE_ONLINE.agentId!,
        sessionId: REMOTE_ONLINE.sessionId,
        node: REMOTE_ONLINE.node!,
      };
      render(
        <>
          <SurfaceFrameContext.Provider value={{ key: "split-a", placement: "split", underAppHeader: false }}>
            <Conversation params={params} updateParams={() => {}} active />
          </SurfaceFrameContext.Provider>
          <SurfaceFrameContext.Provider value={{ key: "split-b", placement: "split", underAppHeader: false }}>
            <Conversation params={params} updateParams={() => {}} active />
          </SurfaceFrameContext.Provider>
        </>,
      );
      await screen.findAllByRole("textbox");
      const boxes = () => screen.getAllByRole("textbox") as HTMLTextAreaElement[];
      const sends = () => screen.getAllByRole("button", { name: "Send" });
      const deliveryKeys = () =>
        h.invoke.mock.calls
          .filter(([verb]) => verb === "dm_agent")
          .map(([, args]) => (args as { idempotencyKey: string }).idempotencyKey);

      fireEvent.change(boxes()[0]!, { target: { value: "same text in both" } });
      fireEvent.change(boxes()[1]!, { target: { value: "same text in both" } });
      await act(async () => {
        fireEvent.click(sends()[0]!);
      });
      expect(deliveryKeys()).toHaveLength(1);
      const splitAKey = deliveryKeys()[0]!;

      // Sending & accepting the exact same text in Split B uses its own fresh key and never touches Split A's attempt.
      dmOutcome = { status: "accepted", messageId: "m_split_b" };
      await act(async () => {
        fireEvent.click(sends()[1]!);
      });
      expect(deliveryKeys()).toHaveLength(2);
      expect(deliveryKeys()[1]).not.toBe(splitAKey);
      expect(boxes()[1]!.value).toBe("");
      expect(boxes()[0]!.value).toBe("same text in both");

      // Retrying Split A still reuses Split A's exact original idempotencyKey.
      await act(async () => {
        fireEvent.click(sends()[0]!);
      });
      expect(deliveryKeys()).toEqual([splitAKey, deliveryKeys()[1], splitAKey]);
      expect(boxes()[0]!.value).toBe("");
    } finally {
      h.ui.dispose();
    }
  });

  it("keeps the original uncertain DM attempt after a later retry was refused before dispatch", async () => {
    const replies = [
      { status: "unknown", reason: "Couldn't confirm delivery. Check before resending." },
      { status: "refused", reason: "Nexus is not connected; nothing was sent" },
      { status: "accepted", messageId: "confirmed" },
    ];
    const h = makeLivePluginHarness({ dmAgentResult: () => replies.shift() });
    try {
      await h.ui.store.refresh();
      const Conversation = makeConversation(h.ui);
      render(
        <SurfaceFrameContext.Provider value={{ key: "retry-a", placement: "split", underAppHeader: false }}>
          <Conversation
            params={{
              mode: "dm", target: REMOTE_ONLINE.name, gatewayUrl: h.gatewayUrl,
              agentId: REMOTE_ONLINE.agentId!, sessionId: REMOTE_ONLINE.sessionId,
              node: REMOTE_ONLINE.node!,
            }}
            updateParams={() => {}}
            active
          />
        </SurfaceFrameContext.Provider>,
      );
      const input = await screen.findByRole("textbox") as HTMLTextAreaElement;
      fireEvent.change(input, { target: { value: "possibly delivered before the outage" } });
      const send = async () => {
        await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Send" })); });
      };
      const keys = () => h.invoke.mock.calls.filter(([verb]) => verb === "dm_agent")
        .map(([, args]) => (args as { idempotencyKey: string }).idempotencyKey);
      await send();
      const initialKey = keys()[0];
      expect(initialKey).toBeTruthy();
      await send();
      expect(keys()).toEqual([initialKey, initialKey]);
      expect(input.value).toBe("possibly delivered before the outage");
      await send();
      expect(keys()).toEqual([initialKey, initialKey, initialKey]);
    } finally {
      h.ui.dispose();
    }
  });

  it("retains an unconfirmed in-flight DM when the same right rail is hidden and reopened", async () => {
    let finish!: (result: { status: string; reason: string }) => void;
    const response = new Promise<{ status: string; reason: string }>((resolve) => { finish = resolve; });
    const h = makeLivePluginHarness({ dmAgentResult: () => response });
    try {
      await h.ui.store.refresh();
      const Conversation = makeConversation(h.ui);
      const rail = (
        <SurfaceFrameContext.Provider value={{ key: "hidden-right-dm", placement: "rail", underAppHeader: false }}>
          <Conversation
            params={{
              mode: "dm", target: REMOTE_ONLINE.name, gatewayUrl: h.gatewayUrl,
              agentId: REMOTE_ONLINE.agentId!, sessionId: REMOTE_ONLINE.sessionId,
              node: REMOTE_ONLINE.node!,
            }}
            updateParams={() => {}}
            active
          />
        </SurfaceFrameContext.Provider>
      );
      const view = render(rail);
      const input = await screen.findByRole("textbox");
      fireEvent.change(input, { target: { value: "retain this unconfirmed submission" } });
      await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Send" })); });
      expect(h.invoke.mock.calls.filter(([verb]) => verb === "dm_agent")).toHaveLength(1);
      // The wide rail can be hidden without deleting the seat; restoring it
      // mounts the same physical surface ID in a later commit.
      await act(async () => { view.rerender(<div />); });
      await act(async () => { finish({ status: "unknown", reason: "Delivery could not be confirmed" }); });
      view.rerender(rail);
      const reopened = await screen.findByRole("textbox") as HTMLTextAreaElement;
      expect(reopened.value).toBe("retain this unconfirmed submission");
    } finally {
      h.ui.dispose();
    }
  });

  it.each(["new draft cleared before unknown", "new identical draft before acceptance"])(
    "does not overwrite a later edit across hide/reopen and settlement: %s",
    async (scenario) => {
      let finish!: (result: { status: string; reason?: string; messageId?: string }) => void;
      const response = new Promise<{ status: string; reason?: string; messageId?: string }>((resolve) => { finish = resolve; });
      const h = makeLivePluginHarness({ dmAgentResult: () => response });
      try {
        await h.ui.store.refresh();
        const Conversation = makeConversation(h.ui);
        const rail = (
          <SurfaceFrameContext.Provider value={{ key: "late-settlement-rail", placement: "rail", underAppHeader: false }}>
            <Conversation
              params={{
                mode: "dm", target: REMOTE_ONLINE.name, gatewayUrl: h.gatewayUrl,
                agentId: REMOTE_ONLINE.agentId!, sessionId: REMOTE_ONLINE.sessionId,
                node: REMOTE_ONLINE.node!,
              }}
              updateParams={() => {}}
              active
            />
          </SurfaceFrameContext.Provider>
        );
        const view = render(rail);
        const textbox = async () => await screen.findByRole("textbox") as HTMLTextAreaElement;
        const body = "same visible text";
        const keys = () => h.invoke.mock.calls.filter(([verb]) => verb === "dm_agent")
          .map(([, args]) => (args as { idempotencyKey: string }).idempotencyKey);
        const send = async () => {
          await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Send" })); });
        };
        const input = await textbox();
        fireEvent.change(input, { target: { value: body } });
        await send();
        expect(keys()).toHaveLength(1);
        const originalKey = keys()[0];
        const unknown = scenario === "new draft cleared before unknown";
        if (unknown) {
          await act(async () => { view.rerender(<div />); });
          view.rerender(rail);
          const reopened = await textbox();
          fireEvent.change(reopened, { target: { value: "a different draft" } });
          fireEvent.change(reopened, { target: { value: "" } });
          expect(reopened.value).toBe("");
          await act(async () => { finish({ status: "unknown", reason: "Couldn't confirm delivery." }); });
          // If the UI offers a recovered original, it must not dispatch as
          // a different message merely because the editor was cleared.
          if ((await textbox()).value === body) {
            await send();
            expect(new Set(keys())).toEqual(new Set([originalKey]));
          } else {
            expect((await textbox()).value).toBe("");
          }
        } else {
          expect(input.value).toBe("");
          fireEvent.change(input, { target: { value: body } });
          expect(input.value).toBe(body);
          await act(async () => { view.rerender(<div />); });
          await act(async () => { finish({ status: "accepted", messageId: "m_first_send" }); });
          view.rerender(rail);
          expect((await textbox()).value).toBe(body);
        }
      } finally {
        h.ui.dispose();
      }
    },
  );

  it("mints a fresh DM key after a first-attempt definite refusal and clears retained draft on unmount-during-Send acceptance", async () => {
    const replies: Array<{ status: string; reason?: string; messageId?: string } | Promise<{ status: string; reason?: string; messageId?: string }>> = [
      { status: "refused", reason: "Gateway refused DM delivery" },
      { status: "accepted", messageId: "after_first_refusal" },
    ];
    let finishPending!: (result: { status: string; reason?: string; messageId?: string }) => void;
    const h = makeLivePluginHarness({
      dmAgentResult: () => replies.shift() ?? new Promise((resolve) => { finishPending = resolve; }),
    });
    try {
      await h.ui.store.refresh();
      const Conversation = makeConversation(h.ui);
      const params = {
        mode: "dm",
        target: REMOTE_ONLINE.name,
        gatewayUrl: h.gatewayUrl,
        agentId: REMOTE_ONLINE.agentId!,
        sessionId: REMOTE_ONLINE.sessionId,
        node: REMOTE_ONLINE.node!,
      };
      const rail = (
        <SurfaceFrameContext.Provider value={{ key: "refusal-and-accept-rail", placement: "rail", underAppHeader: false }}>
          <Conversation params={params} updateParams={() => {}} active />
        </SurfaceFrameContext.Provider>
      );
      const view = render(rail);
      const keys = () =>
        h.invoke.mock.calls
          .filter(([verb]) => verb === "dm_agent")
          .map(([, args]) => (args as { idempotencyKey: string }).idempotencyKey);
      const send = async () => {
        await act(async () => {
          fireEvent.click(screen.getByRole("button", { name: "Send" }));
        });
      };

      // 1. First-attempt definite refusal keeps draft text but retires the attempt, so retry mints a fresh key.
      const input = (await screen.findByRole("textbox")) as HTMLTextAreaElement;
      fireEvent.change(input, { target: { value: "definitely refused first" } });
      await send();
      expect(input.value).toBe("definitely refused first");
      const refusedKey = keys()[0];
      expect(refusedKey).toBeTruthy();

      await send();
      expect(keys()).toHaveLength(2);
      expect(keys()[1]).not.toBe(refusedKey);
      expect(input.value).toBe("");

      // 2. Unmount while Send is pending -> accepted while unmounted must NOT resurrect the already-sent draft.
      fireEvent.change(input, { target: { value: "sent while hidden" } });
      await send();
      expect(keys()).toHaveLength(3);
      await act(async () => {
        view.rerender(<div />);
      });
      await act(async () => {
        finishPending({ status: "accepted", messageId: "m_accepted_hidden" });
      });
      view.rerender(rail);
      const reopened = (await screen.findByRole("textbox")) as HTMLTextAreaElement;
      expect(reopened.value).toBe("");

      // 3. Unmount while Send is pending -> unknown while unmounted preserves BOTH draft text and exact idempotencyKey on reopen.
      fireEvent.change(reopened, { target: { value: "unknown while hidden then retry" } });
      await send();
      expect(keys()).toHaveLength(4);
      const uncertainHiddenKey = keys()[3];
      await act(async () => {
        view.rerender(<div />);
      });
      await act(async () => {
        finishPending({ status: "unknown", reason: "Delivery could not be confirmed" });
      });
      view.rerender(rail);
      const reopenedUnknown = (await screen.findByRole("textbox")) as HTMLTextAreaElement;
      expect(reopenedUnknown.value).toBe("unknown while hidden then retry");

      replies.push({ status: "accepted", messageId: "m_after_hidden_unknown" });
      await send();
      expect(keys()).toHaveLength(5);
      expect(keys()[4]).toBe(uncertainHiddenKey);
      expect(reopenedUnknown.value).toBe("");
    } finally {
      h.ui.dispose();
    }
  });

  it("preserves an unconfirmed DM attempt and exact idempotencyKey across layout.moveSurface and Nexus moveToRegion moves", async () => {
    let dmOutcome: unknown = { status: "unknown", reason: "Delivery was not confirmed." };
    const h = makeLivePluginHarness({
      dmAgentResult: () => dmOutcome,
    });
    try {
      await h.ui.store.refresh();
      const Conversation = makeConversation(h.ui);
      const SideChat = makeConversation(h.ui);
      const params = {
        mode: "dm",
        target: REMOTE_ONLINE.name,
        gatewayUrl: h.gatewayUrl,
        agentId: REMOTE_ONLINE.agentId!,
        sessionId: REMOTE_ONLINE.sessionId,
        node: REMOTE_ONLINE.node!,
      };
      const deliveryKeys = () =>
        h.invoke.mock.calls
          .filter(([verb]) => verb === "dm_agent")
          .map(([, args]) => (args as { idempotencyKey: string }).idempotencyKey);

      // 1. layout.moveSurface (same frameSurfaceId, including async unmount through retainedSurfaceDrafts).
      const view = render(
        <SurfaceFrameContext.Provider key="main-seat" value={{ key: "move-surface-a", placement: "main", underAppHeader: true }}>
          <Conversation params={params} updateParams={() => {}} active />
        </SurfaceFrameContext.Provider>,
      );
      fireEvent.change(await screen.findByRole("textbox"), { target: { value: "move retry draft" } });
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Send" }));
      });
      expect(deliveryKeys()).toHaveLength(1);
      const originalKey = deliveryKeys()[0]!;

      // Unmount completely so microtask flushes into retainedSurfaceDrafts, then remount same frameSurfaceId in rail.
      view.rerender(<div />);
      await act(async () => {
        await Promise.resolve();
      });
      view.rerender(
        <SurfaceFrameContext.Provider key="rail-seat" value={{ key: "move-surface-a", placement: "rail", underAppHeader: false }}>
          <SideChat params={params} updateParams={() => {}} active />
        </SurfaceFrameContext.Provider>,
      );
      expect((await screen.findByRole("textbox") as HTMLTextAreaElement).value).toBe("move retry draft");

      // 2. Nexus moveToRegion (openAgentSessionInRail -> new surfaceId with sourceSurfaceId).
      h.ui.openAgentSession(REMOTE_ONLINE.name, {
        agentId: REMOTE_ONLINE.agentId!,
        sessionId: REMOTE_ONLINE.sessionId,
        gatewayUrl: h.gatewayUrl,
        node: REMOTE_ONLINE.node!,
      });
      view.rerender(
        <SurfaceFrameContext.Provider key="main-seat-2" value={{ key: "move-surface-b", placement: "main", underAppHeader: true }}>
          <Conversation params={{ ...params, sourceSurfaceId: "move-surface-a" }} updateParams={() => {}} active />
        </SurfaceFrameContext.Provider>,
      );
      expect((await screen.findByRole("textbox") as HTMLTextAreaElement).value).toBe("move retry draft");

      dmOutcome = { status: "accepted", messageId: "m_after_moves" };
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Send" }));
      });
      expect(deliveryKeys()).toEqual([originalKey, originalKey]);
      expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("");
    } finally {
      h.ui.dispose();
    }
  });

  it("fences late DM settlements by exact attempt token so an older response never clobbers a newer draft attempt", async () => {
    const pending: Array<{ resolve: (value: unknown) => void }> = [];
    const h = makeLivePluginHarness({
      dmAgentResult: () =>
        new Promise((resolve) => {
          pending.push({ resolve });
        }),
    });
    try {
      await h.ui.store.refresh();
      const Conversation = makeConversation(h.ui);
      const params = {
        mode: "dm",
        target: REMOTE_ONLINE.name,
        gatewayUrl: h.gatewayUrl,
        agentId: REMOTE_ONLINE.agentId!,
        sessionId: REMOTE_ONLINE.sessionId,
        node: REMOTE_ONLINE.node!,
      };
      const view = render(
        <SurfaceFrameContext.Provider value={{ key: "fence-a", placement: "split", underAppHeader: false }}>
          <Conversation params={params} updateParams={() => {}} active />
        </SurfaceFrameContext.Provider>,
      );
      const input = () => screen.getByRole("textbox") as HTMLTextAreaElement;
      await screen.findByRole("textbox");
      const sendBtn = () => screen.getByRole("button", { name: "Send" });
      const deliveryCalls = () =>
        h.invoke.mock.calls
          .filter(([verb]) => verb === "dm_agent")
          .map(([, args]) => args as { message: string; idempotencyKey: string });

      // 1. Attempt 1 ("first") starts in-flight; user edits draft to "second" while it is pending.
      fireEvent.change(input(), { target: { value: "first" } });
      await act(async () => {
        fireEvent.click(sendBtn());
      });
      expect(deliveryCalls()).toHaveLength(1);
      const key1 = deliveryCalls()[0]!.idempotencyKey;

      fireEvent.change(input(), { target: { value: "second" } });
      await act(async () => {
        pending[0]!.resolve({ status: "unknown", reason: "timed out" });
      });
      // Late unknown settlement of attempt 1 restores "first" ahead of "second" so neither draft is lost.
      expect(input().value).toBe("first\n\nsecond");

      // 2. Remount same frame with "second" while an older attempt ("alpha") is still pending,
      //    send "second" -> unknown, then settle "alpha" as accepted late -> "second"'s key is untouched.
      await act(async () => {
        fireEvent.click(sendBtn());
      });
      expect(deliveryCalls()).toHaveLength(2);
      const key2 = deliveryCalls()[1]!.idempotencyKey;
      expect(key2).not.toBe(key1);
      fireEvent.change(input(), { target: { value: "third" } });
      view.rerender(<div />);
      await act(async () => {
        await Promise.resolve();
      });
      view.rerender(
        <SurfaceFrameContext.Provider value={{ key: "fence-a", placement: "split", underAppHeader: false }}>
          <Conversation params={params} updateParams={() => {}} active />
        </SurfaceFrameContext.Provider>,
      );
      expect((await screen.findByRole("textbox") as HTMLTextAreaElement).value).toBe("third");

      await act(async () => {
        fireEvent.click(sendBtn());
      });
      expect(deliveryCalls()).toHaveLength(3);
      const key3 = deliveryCalls()[2]!.idempotencyKey;
      expect(key3).not.toBe(key2);
      await act(async () => {
        pending[2]!.resolve({ status: "unknown", reason: "timed out" });
      });

      // Late acceptance of superseded attempt 2 must NOT clear attempt 3's retry key.
      await act(async () => {
        pending[1]!.resolve({ status: "accepted", messageId: "m_late_2" });
      });
      expect(input().value).toBe("third");

      // Retry attempt 3 -> reuses key3.
      await act(async () => {
        fireEvent.click(sendBtn());
      });
      expect(deliveryCalls()).toHaveLength(4);
      expect(deliveryCalls()[3]!.idempotencyKey).toBe(key3);
      await act(async () => {
        pending[3]!.resolve({ status: "accepted", messageId: "m_3" });
      });
      expect(input().value).toBe("");
    } finally {
      h.ui.dispose();
    }
  });

  it("refuses blind retry (0 dispatch) when recipient proof is replaced, Gateway/viewer changes, or sourceGeneration rotates", async () => {
    const h = makeLivePluginHarness({
      dmAgentResult: () => ({ status: "unknown", reason: "Delivery was not confirmed." }),
    });
    try {
      h.setSourceGeneration("gen-1");
      await h.ui.store.refresh();
      const Conversation = makeConversation(h.ui);
      const params = {
        mode: "dm",
        target: REMOTE_ONLINE.name,
        gatewayUrl: h.gatewayUrl,
        agentId: REMOTE_ONLINE.agentId!,
        sessionId: REMOTE_ONLINE.sessionId,
        node: REMOTE_ONLINE.node!,
      };
      const view = render(
        <SurfaceFrameContext.Provider value={{ key: "refuse-a", placement: "split", underAppHeader: false }}>
          <Conversation params={params} updateParams={() => {}} active />
        </SurfaceFrameContext.Provider>,
      );
      const input = (await screen.findByRole("textbox")) as HTMLTextAreaElement;
      const deliveryKeys = () =>
        h.invoke.mock.calls
          .filter(([verb]) => verb === "dm_agent")
          .map(([, args]) => (args as { idempotencyKey: string }).idempotencyKey);

      fireEvent.change(input, { target: { value: "proof check" } });
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Send" }));
      });
      expect(deliveryKeys()).toHaveLength(1);
      const originalKey = deliveryKeys()[0]!;

      // 1. Replaced recipient in roster (same name, different agentId) -> refuse blind retry with 0 dispatch.
      await act(async () => {
        h.setMembers([
          LOCAL_SAME_IDS,
          { ...REMOTE_ONLINE, agentId: "a_remote_replaced" },
        ]);
        await h.ui.store.refresh();
      });
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Send" }));
      });
      expect(deliveryKeys()).toHaveLength(1);

      // 2. Restore exact recipient, then rotate sourceGeneration (explicit re-auth) -> old attempt key is retired (mints fresh key).
      await act(async () => {
        h.setMembers([LOCAL_SAME_IDS, REMOTE_ONLINE]);
        h.setSourceGeneration("gen-2");
        await h.ui.store.refresh();
      });
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Send" }));
      });
      expect(deliveryKeys()).toHaveLength(2);
      const gen2Key = deliveryKeys()[1]!;
      expect(gen2Key).not.toBe(originalKey);

      // 3. Gateway switches away and back -> old attempt key is retired and never dispatched on wrong Gateway.
      await act(async () => {
        h.setGatewayUrl("http://127.0.0.1:9999");
        await h.ui.store.refresh();
      });
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Send" }));
      });
      expect(deliveryKeys()).toHaveLength(2);
      await act(async () => {
        h.setGatewayUrl(h.gatewayUrl);
        await h.ui.store.refresh();
      });
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Send" }));
      });
      expect(deliveryKeys()).toHaveLength(3);
      expect(deliveryKeys()[2]).not.toBe(gen2Key);

      // 4. Direct ui.send with an explicit stale dmAttempt viewer refuses with 0 dispatch.
      await expect(
        h.ui.send("dm", REMOTE_ONLINE.name, "proof check", {
          dmRecipient: {
            target: REMOTE_ONLINE.name,
            agentId: REMOTE_ONLINE.agentId!,
            node: REMOTE_ONLINE.node!,
            gatewayUrl: h.gatewayUrl,
          },
          dmAttempt: {
            idempotencyKey: "dm:stale-attempt",
            viewer: "stale-viewer",
            operator: h.operatorName,
            sourceGeneration: "gen-2",
          },
        }),
      ).rejects.toThrow(/viewer or source changed/i);
      expect(deliveryKeys()).toHaveLength(3);

      // 5. Viewer signed out (writeAuthenticated=false) -> refuses blind retry with 0 dispatch.
      await act(async () => {
        h.setWriteAuthenticated(false);
        await h.ui.store.refresh();
      });
      view.rerender(
        <SurfaceFrameContext.Provider value={{ key: "refuse-a", placement: "split", underAppHeader: false }}>
          <Conversation params={params} updateParams={() => {}} active />
        </SurfaceFrameContext.Provider>,
      );
      await expect(
        h.ui.send("dm", REMOTE_ONLINE.name, "proof check", {
          dmRecipient: {
            target: REMOTE_ONLINE.name,
            agentId: REMOTE_ONLINE.agentId!,
            node: REMOTE_ONLINE.node!,
            gatewayUrl: h.gatewayUrl,
          },
          dmAttempt: {
            idempotencyKey: "dm:unauth",
          },
        }),
      ).rejects.toThrow(/Viewer authority cannot be verified|not connected/i);
      expect(deliveryKeys()).toHaveLength(3);
    } finally {
      h.ui.dispose();
    }
  });

  it("reuses the exact idempotencyKey when retrying an unconfirmed DM and mints a fresh key after acceptance, draft edit, or recipient/Gateway change", async () => {
    const REMOTE_OTHER: NexusMember = {
      agentId: "a_remote_other",
      name: "caretaker@laptop",
      sessionId: "s_remote_other",
      agent: "claude",
      role: null,
      presence: "online",
      currentWork: null,
      remote: true,
      node: "laptop",
      remoteName: "caretaker",
    };
    let dmOutcome:
      | { status: "unknown"; messageId?: null; reason: string }
      | { status: "accepted"; messageId: string } = {
      status: "unknown",
      messageId: null,
      reason: "Couldn't confirm delivery: Nexus did not confirm the message; it may have been sent. Check before resending.",
    };
    const h = makeLivePluginHarness({
      members: [LOCAL_SAME_IDS, REMOTE_ONLINE, REMOTE_OTHER],
      dmAgentResult: () => dmOutcome,
    });
    const dmKeys = () =>
      h.invoke.mock.calls
        .filter(([verb]) => verb === "dm_agent")
        .map(([, args]) => args as { agentId: string; message: string; idempotencyKey: string; expectedGatewayUrl: string });
    try {
      await h.ui.store.refresh();
      const Conversation = makeConversation(h.ui);
      const view = render(
        <Conversation
          params={{
            mode: "dm",
            target: REMOTE_ONLINE.name,
            gatewayUrl: h.gatewayUrl,
            agentId: REMOTE_ONLINE.agentId!,
            sessionId: REMOTE_ONLINE.sessionId,
            node: REMOTE_ONLINE.node!,
          }}
          updateParams={() => {}}
          active
        />,
      );
      const input = (await screen.findByRole("textbox")) as HTMLTextAreaElement;

      // 1. Generic 503/timeout unknown keeps draft and surfaces honest uncertain wording (never "Sending again is safe").
      fireEvent.change(input, { target: { value: "retry me" } });
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Send" }));
      });
      expect(input.value).toBe("retry me");
      const firstFail = (h.ui.ctx.fail as ReturnType<typeof vi.fn>).mock.calls.at(-1);
      expect(String(firstFail?.[1])).toContain("Couldn't confirm delivery");
      expect(String(firstFail?.[1])).toContain("Check before resending");
      expect(String(firstFail?.[1])).not.toMatch(/sending again is safe/i);
      expect(dmKeys()).toHaveLength(1);
      const firstKey = dmKeys()[0]!.idempotencyKey;

      // 2. Retrying unchanged draft uses the exact same idempotencyKey; on acceptance, draft clears.
      dmOutcome = { status: "accepted", messageId: "m_retry_ok_1" };
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Send" }));
      });
      expect(dmKeys()).toHaveLength(2);
      expect(dmKeys()[1]!.idempotencyKey).toBe(firstKey);
      expect(input.value).toBe("");

      // 3. After acceptance, sending the exact same text "retry me" again mints a fresh idempotencyKey.
      await act(async () => {
        fireEvent.change(input, { target: { value: "retry me" } });
      });
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Send" }));
      });
      expect(dmKeys()).toHaveLength(3);
      expect(dmKeys()[2]!.idempotencyKey).not.toBe(firstKey);

      // 4. Fail again, then edit draft to "different text" -> fresh idempotencyKey (even if edited before sending).
      dmOutcome = {
        status: "unknown",
        messageId: null,
        reason: "Couldn't confirm delivery: Nexus did not confirm the message; it may have been sent. Check before resending.",
      };
      await act(async () => {
        fireEvent.change(input, { target: { value: "retry me" } });
      });
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Send" }));
      });
      expect(dmKeys()).toHaveLength(4);
      const failedKey2 = dmKeys()[3]!.idempotencyKey;
      expect(failedKey2).not.toBe(firstKey);

      await act(async () => {
        fireEvent.change(input, { target: { value: "different text" } });
      });
      dmOutcome = { status: "accepted", messageId: "m_diff_ok_1" };
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Send" }));
      });
      expect(dmKeys()).toHaveLength(5);
      expect(dmKeys()[4]!.message).toBe("different text");
      expect(dmKeys()[4]!.idempotencyKey).not.toBe(failedKey2);

      // 5. Fail for REMOTE_ONLINE, then switch recipient and Gateway -> stored key is never reused across recipients/Gateways.
      dmOutcome = {
        status: "unknown",
        messageId: null,
        reason: "Couldn't confirm delivery: Nexus did not confirm the message; it may have been sent. Check before resending.",
      };
      await act(async () => {
        fireEvent.change(input, { target: { value: "scoped retry" } });
      });
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Send" }));
      });
      expect(dmKeys()).toHaveLength(6);
      const failedDmKey = dmKeys()[5]!.idempotencyKey;

      // Switch to a different recipient on the same Gateway and send the same text -> fresh key.
      view.rerender(
        <Conversation
          params={{
            mode: "dm",
            target: REMOTE_OTHER.name,
            gatewayUrl: h.gatewayUrl,
            agentId: REMOTE_OTHER.agentId!,
            sessionId: REMOTE_OTHER.sessionId,
            node: REMOTE_OTHER.node!,
          }}
          updateParams={() => {}}
          active
        />,
      );
      const otherInput = (await screen.findByRole("textbox")) as HTMLTextAreaElement;
      dmOutcome = { status: "accepted", messageId: "m_other_1" };
      await act(async () => {
        fireEvent.change(otherInput, { target: { value: "scoped retry" } });
      });
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Send" }));
      });
      expect(dmKeys()).toHaveLength(7);
      expect(dmKeys()[6]!.agentId).toBe(REMOTE_OTHER.agentId);
      expect(dmKeys()[6]!.idempotencyKey).not.toBe(failedDmKey);

      // Gateway change clears stored retry keys even when returning to REMOTE_ONLINE on the new Gateway.
      const nextGateway = "http://gateway-b.local";
      h.setGatewayUrl(nextGateway);
      await act(async () => {
        await h.ui.store.refresh();
      });
      view.rerender(
        <Conversation
          params={{
            mode: "dm",
            target: REMOTE_ONLINE.name,
            gatewayUrl: nextGateway,
            agentId: REMOTE_ONLINE.agentId!,
            sessionId: REMOTE_ONLINE.sessionId,
            node: REMOTE_ONLINE.node!,
          }}
          updateParams={() => {}}
          active
        />,
      );
      const newGwInput = (await screen.findByRole("textbox")) as HTMLTextAreaElement;
      await act(async () => {
        fireEvent.change(newGwInput, { target: { value: "scoped retry" } });
      });
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Send" }));
      });
      expect(dmKeys()).toHaveLength(8);
      expect(dmKeys()[7]!.expectedGatewayUrl).toBe(nextGateway);
      expect(dmKeys()[7]!.idempotencyKey).not.toBe(failedDmKey);
    } finally {
      h.ui.dispose();
    }
  });
});
