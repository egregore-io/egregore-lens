// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { makeConversation } from "./components/Conversation";
import { clearPeerLinksCache, type PeerLink } from "./linksApi";
import type { NexusMember, NexusRuntime } from "./model";
import type { PluginContext } from "./plugin-api";
import { NexusUi } from "./runtime";

vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({ listProviders: async () => ({ groups: [] }) }),
}));

(globalThis as Record<string, unknown>).ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};

const GATEWAY_URL = "http://127.0.0.1:4100";

const OWNER_LINK: PeerLink = {
  node: "other-computer",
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
  node: "talk-box",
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

const REMOTE_MEMBER: NexusMember = {
  agentId: "a_visitor",
  name: "Visitor@other-computer",
  sessionId: "s_visitor",
  kind: "agent",
  agent: "claude",
  role: null,
  presence: "online",
  currentWork: null,
  remote: true,
  node: "other-computer",
  remoteName: "Visitor",
};

const TALK_REMOTE: NexusMember = {
  agentId: "a_talk",
  name: "Helper@talk-box",
  sessionId: "s_talk",
  kind: "agent",
  agent: "claude",
  role: null,
  presence: "online",
  currentWork: null,
  remote: true,
  node: "talk-box",
  remoteName: "Helper",
};

const REMOTE_RUNTIME: NexusRuntime = {
  agentId: "a_visitor",
  runtimeId: "s_visitor",
  harness: "claude",
  transport: "pty",
  presence: "online",
  active: true,
  remote: true,
  node: "other-computer",
  capabilities: ["prompt", "observe", "attach"],
};

const TALK_RUNTIME: NexusRuntime = {
  agentId: "a_talk",
  runtimeId: "s_talk",
  harness: "claude",
  transport: "pty",
  presence: "online",
  active: true,
  remote: true,
  node: "talk-box",
  capabilities: ["prompt", "observe"],
};

function makeHarness(opts?: {
  transcriptError?: string;
  transcriptEvents?: Array<Record<string, unknown>>;
  observeEvents?: Array<Record<string, unknown>>;
}) {
  const eventHandlers = new Map<string, Array<(payload: unknown) => void>>();
  const calls: Array<{ verb: string; args: Record<string, unknown> }> = [];

  const invoke = vi.fn(async (verb: string, args: Record<string, unknown> = {}) => {
    calls.push({ verb, args });
    if (verb === "status") {
      return {
        connected: true,
        authenticated: true,
        writeAuthenticated: true,
        agentLifecycleAuthorized: true,
        gatewayUrl: GATEWAY_URL,
        localOperatorName: "supervisor",
        localOperatorProject: "default",
        recordingMode: "gateway",
        sourceGeneration: "gen-1",
      };
    }
    if (verb === "members") return { members: [REMOTE_MEMBER, TALK_REMOTE] };
    if (verb === "threads") return { threads: [] };
    if (verb === "runtimes") return { runtimes: [REMOTE_RUNTIME, TALK_RUNTIME] };
    if (verb === "links_list") return { node: "workstation", links: [OWNER_LINK, TALK_LINK] };
    if (verb === "link_invites_list") return { node: "workstation", invites: [] };
    if (verb === "link_threads_list") return { node: String(args.node ?? ""), threads: [] };
    if (verb === "session_hitl_status") return { state: "idle" };
    if (verb === "agent_skills" || verb === "command_catalog" || verb === "commands") {
      return { skills: [], commands: [], catalogVersion: "1" };
    }
    if (verb === "models") {
      if (args.node !== "other-computer") {
        throw new Error("404 exact agent session not found");
      }
      return {
        version: 1,
        binding: { agentId: "a_visitor", runtimeId: "s_visitor", sessionId: "s_visitor" },
        agentId: "a_visitor",
        sessionId: "s_visitor",
        runtimeId: "s_visitor",
        backend: "headed",
        revision: 3,
        availability: "available",
        effortAvailability: "available",
        reason: null,
        reportedActive: {
          kind: "responseReported",
          modelId: "claude-opus-4-6",
          source: "claude.transcript",
          observedAt: 1700000001000,
        },
        modelCatalog: {
          source: "claude.cli.initialize",
          effortAvailability: "available",
          options: [
            {
              modelId: "claude-opus-4-6",
              name: "Claude Opus 4.6",
              efforts: ["low", "medium", "high"],
              effortAvailability: "available",
            },
          ],
        },
        configOptions: [],
        selectors: [],
        configured: [],
        methods: ["_nexus/session/queue_model_switch"],
      };
    }
    if (verb === "session_transcript") {
      if (args.node !== "other-computer") {
        throw new Error("404 exact agent session not found");
      }
      if (opts?.transcriptError) {
        throw new Error(opts.transcriptError);
      }
      return {
        events: opts?.transcriptEvents ?? [
          {
            id: "hist-1",
            role: "assistant",
            text: "Previous Visitor history from other-computer",
            ts: 1700000000100,
            seq: 10,
          },
        ],
        hasBefore: false,
        hasAfter: false,
        pageMeta: { headRootId: "root-1", headSeq: 10 },
      };
    }
    if (verb === "session_transcript_cached") {
      return null;
    }
    if (verb === "observe_tail") {
      return {
        events: opts?.observeEvents ?? [
          {
            id: "live-1",
            role: "assistant",
            text: "Live Visitor reply from other-computer",
            ts: 1700000002000,
          },
        ],
        live: true,
        activityLive: true,
        turnActive: false,
        sourceGeneration: "gen-1",
      };
    }
    if (verb === "queue_snapshot") {
      return {
        target: String(args.name ?? ""),
        sessionId: String(args.sessionId ?? ""),
        turnActive: false,
        steerCapability: "native",
        seq: 5,
        revision: 5,
        commands: [],
        sourceGeneration: "gen-1",
      };
    }
    if (verb === "observe_park" || verb === "observe_stop") {
      return { ok: true };
    }
    return {};
  });

  const ctx = {
    backend: { invoke },
    events: {
      on: vi.fn((name: string, cb: (event: unknown) => void) => {
        const list = eventHandlers.get(name) ?? [];
        list.push(cb);
        eventHandlers.set(name, list);
        return Object.assign(
          vi.fn(() => {
            const cur = eventHandlers.get(name) ?? [];
            eventHandlers.set(
              name,
              cur.filter((fn) => fn !== cb),
            );
          }),
          { ready: Promise.resolve() },
        );
      }),
    },
    nav: { openSurface: vi.fn() },
    terminal: { open: vi.fn() },
    storage: { get: (_key: string, fallback: unknown) => fallback, set: async () => {} },
    fail: vi.fn(),
    chatPlane: createChatPlaneContract(),
  } as unknown as PluginContext;

  const ui = new NexusUi(ctx);
  return {
    ui,
    invoke,
    calls,
    emit(name: string, payload: unknown) {
      for (const cb of eventHandlers.get(name) ?? []) {
        cb({ payload });
      }
    },
  };
}

beforeEach(() => {
  clearPeerLinksCache();
});

afterEach(() => {
  cleanup();
  clearPeerLinksCache();
});

describe("Owner remote session view: models, history, live stream, and queue", () => {
  it("eagerly fetches session model catalog WITH node on Owner remote Conversation mount instead of showing Model not reported", async () => {
    const h = makeHarness();
    await h.ui.store.refresh();
    await waitFor(() => expect(h.ui.isOwnerRemoteNode("other-computer")).toBe(true));

    const Conversation = makeConversation(h.ui);
    render(
      <Conversation
        params={{
          mode: "session",
          target: REMOTE_MEMBER.name,
          agentId: REMOTE_MEMBER.agentId,
          sessionId: REMOTE_MEMBER.sessionId,
          gatewayUrl: GATEWAY_URL,
          node: "other-computer",
        }}
        updateParams={vi.fn()}
        active={true}
      />,
    );

    await waitFor(() => {
      const modelCall = h.calls.find(
        (c) => c.verb === "models" && c.args.agentId === "a_visitor" && c.args.node === "other-computer",
      );
      expect(modelCall).toBeDefined();
      expect(screen.queryByText("Model not reported")).toBeNull();
    });
    h.ui.dispose();
  });

  it("hydrates saved session_transcript history and queue_snapshot with node for Owner remote lanes, while Talk-only remote lanes still skip queue_snapshot", async () => {
    const h = makeHarness();
    await h.ui.store.refresh();
    await waitFor(() => expect(h.ui.isOwnerRemoteNode("other-computer")).toBe(true));

    const ownerAuth = {
      agentId: REMOTE_MEMBER.agentId!,
      sessionId: REMOTE_MEMBER.sessionId!,
      gatewayUrl: GATEWAY_URL,
      node: "other-computer",
    };
    const unsubOwner = h.ui.retainSessionObserver(REMOTE_MEMBER.name, REMOTE_MEMBER.sessionId, ownerAuth);
    await h.ui.bootstrapSession(REMOTE_MEMBER.name, REMOTE_MEMBER.sessionId, true, ownerAuth);
    await waitFor(() => {
      expect(
        h.calls.some(
          (c) =>
            c.verb === "session_transcript" &&
            c.args.agentId === "a_visitor" &&
            c.args.node === "other-computer",
        ),
      ).toBe(true);
      expect(
        h.calls.some(
          (c) =>
            c.verb === "queue_snapshot" &&
            c.args.agentId === "a_visitor" &&
            c.args.node === "other-computer",
        ),
      ).toBe(true);
    });

    const laneKey = h.ui.sessionLaneKey(REMOTE_MEMBER.name, ownerAuth);
    await waitFor(() => {
      const rows = [...h.ui.sessionStream.getSnapshot(laneKey).rows.values()];
      expect(rows.some((r) => r.text.includes("Previous Visitor history from other-computer"))).toBe(true);
    });

    // Talk-only remote lane must still NOT call queue_snapshot.
    const talkAuth = {
      agentId: TALK_REMOTE.agentId!,
      sessionId: TALK_REMOTE.sessionId!,
      gatewayUrl: GATEWAY_URL,
      node: "talk-box",
    };
    const unsubTalk = h.ui.retainSessionObserver(TALK_REMOTE.name, TALK_REMOTE.sessionId, talkAuth);
    await h.ui.bootstrapSession(TALK_REMOTE.name, TALK_REMOTE.sessionId, true, talkAuth);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(
      h.calls.some((c) => c.verb === "queue_snapshot" && c.args.node === "talk-box"),
    ).toBe(false);

    unsubOwner();
    unsubTalk();
    h.ui.dispose();
  });

  it("keeps live observe_tail rows visible on Owner remote lanes even when remote recording is unavailable (503)", async () => {
    const h = makeHarness({ transcriptError: "recording_unavailable" });
    await h.ui.store.refresh();
    await waitFor(() => expect(h.ui.isOwnerRemoteNode("other-computer")).toBe(true));

    const ownerAuth = {
      agentId: REMOTE_MEMBER.agentId!,
      sessionId: REMOTE_MEMBER.sessionId!,
      gatewayUrl: GATEWAY_URL,
      node: "other-computer",
    };
    const unsubOwner = h.ui.retainSessionObserver(REMOTE_MEMBER.name, REMOTE_MEMBER.sessionId, ownerAuth);
    await h.ui.bootstrapSession(REMOTE_MEMBER.name, REMOTE_MEMBER.sessionId, true, ownerAuth);
    const laneKey = h.ui.sessionLaneKey(REMOTE_MEMBER.name, ownerAuth);
    await waitFor(() => {
      const rows = [...h.ui.sessionStream.getSnapshot(laneKey).rows.values()];
      expect(rows.some((r) => r.text.includes("Live Visitor reply from other-computer"))).toBe(true);
    });
    unsubOwner();
    h.ui.dispose();
  });

  it("preserves authorization failures on Owner remote transcript reads instead of treating them as empty history", async () => {
    const h = makeHarness({ transcriptError: "403 forbidden: peer authorization target mismatch" });
    await h.ui.store.refresh();
    await waitFor(() => expect(h.ui.isOwnerRemoteNode("other-computer")).toBe(true));

    const ownerAuth = {
      agentId: REMOTE_MEMBER.agentId!,
      sessionId: REMOTE_MEMBER.sessionId!,
      gatewayUrl: GATEWAY_URL,
      node: "other-computer",
    };
    const unsubOwner = h.ui.retainSessionObserver(REMOTE_MEMBER.name, REMOTE_MEMBER.sessionId, ownerAuth);
    await expect(
      h.ui.bootstrapSession(REMOTE_MEMBER.name, REMOTE_MEMBER.sessionId, true, ownerAuth),
    ).rejects.toThrow(/403 forbidden/i);
    unsubOwner();
    h.ui.dispose();
  });
});
