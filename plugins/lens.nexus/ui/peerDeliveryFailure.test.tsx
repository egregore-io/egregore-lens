// @vitest-environment jsdom
// A peer's Nexus took my DM (delivered), then its agent could not take the
// turn; the peer reports back as a notification DM from "peer.delivery.failure"
// (body: reportId, localMessageId, remoteMessageId, failedRecipientAgentId,
// attempt, errorCode receiver_delivery_failed, operatorName). The original
// message reads Not delivered to <agent>; the report row is never drawn as JSON.
import { fleetLanesFrom } from "./nexusLanes.testShim";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { makeConversation } from "./components/Conversation";
import { clearPeerLinksCache, type PeerLink } from "./linksApi";
import type { PluginContext } from "./plugin-api";
import { NexusUi } from "./runtime";
import type { NexusMember } from "./model";
import { recentDmMessages } from "./dmPreview";
import { peerDeliveryFailureOf } from "./peerDeliveryFailure";

vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({ listProviders: async () => ({ groups: [] }) }),
}));

(globalThis as Record<string, unknown>).ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};

const OPERATOR = "supervisorlogin";
const GATEWAY = "http://127.0.0.1:8795";

const ECHO_UNREACHABLE: NexusMember = {
  agentId: "a_echo",
  name: "echo@supervisor-test",
  sessionId: "s_echo",
  agent: "claude",
  kind: "remote.agent",
  role: null,
  presence: "unreachable",
  currentWork: null,
  remote: true,
  node: "supervisor-test",
  remoteName: "echo",
};

function link(overrides: Partial<PeerLink> & Pick<PeerLink, "node">): PeerLink {
  return {
    direction: "outbound",
    mode: "talk",
    approvalState: "approved",
    ownerName: null,
    generation: 1,
    status: "connected",
    rosterSynced: true,
    rosterRevision: 1,
    remoteAgentCount: 1,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

type Entry = {
  messageId?: string;
  from: string;
  when: number;
  summary: string | null;
  body: string;
  deliveryStatus?: string;
  waitingReason?: string;
  deliveryError?: string;
  fromKind?: string;
};

function makeHarness(options: {
  members?: NexusMember[];
  links: () => { localNexusVersion?: string; links: PeerLink[] };
  dmEntries?: Entry[];
  dmAgentResult?: () => unknown;
}) {
  const members = options.members ?? [ECHO_UNREACHABLE];
  const dmEntries = options.dmEntries ?? [];
  const fleetListeners = new Set<(event: unknown) => void>();
  const invoke = vi.fn(async (verb: string) => {
    if (verb === "status") {
      return {
        configured: true,
        connected: true,
        writeAuthenticated: true,
        gatewayUrl: GATEWAY,
        localOperatorName: OPERATOR,
        localOperatorProject: "default",
        recordingMode: "gateway",
      };
    }
    if (verb === "members" || verb === "channel_roster") return { members: [...members] };
    if (verb === "threads") return { threads: [] };
    if (verb === "runtimes") return { runtimes: [] };
    if (verb === "dm_history") return { entries: dmEntries.map((entry) => ({ ...entry })) };
    if (verb === "dm_agent") {
      return options.dmAgentResult ? options.dmAgentResult() : { status: "accepted", messageId: "m_dm_1" };
    }
    if (verb === "links_list") return { node: "desktop", ownerName: "Supervisor", ...options.links() };
    if (verb === "link_invites_list") return { node: "desktop", invites: [] };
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
    nav: { openSurface: vi.fn() },
    storage: { get: (_key: string, fallback: unknown) => fallback, set: async () => {} },
    fail: vi.fn(),
    chatPlane: createChatPlaneContract(),
  } as unknown as PluginContext;
  const ui = new NexusUi(ctx);
  return {
    ui,
    invoke,
    dmEntries,
    emitDm: () => {
      for (const listener of fleetListeners) listener({ kind: "message", dm: OPERATOR, from: OPERATOR });
    },
  };
}

function renderDm(ui: NexusUi) {
  const Conversation = makeConversation(ui);
  return render(
    <Conversation
      params={{
        mode: "dm",
        target: ECHO_UNREACHABLE.name,
        gatewayUrl: GATEWAY,
        agentId: ECHO_UNREACHABLE.agentId!,
        sessionId: ECHO_UNREACHABLE.sessionId,
        node: ECHO_UNREACHABLE.node!,
      }}
      updateParams={() => {}}
      active
    />,
  );
}

function deliveryStatusOf(body: string): HTMLElement | null {
  const row = screen.getByText(body).closest(".lens-chat-user-column, [data-testid='channel-message']") as HTMLElement | null;
  return row?.querySelector(".lens-chat-user-delivery-status") ?? null;
}

const REASON = "it reached their machine, but the agent couldn't take it";

function report(localMessageId: string, overrides: Partial<Entry> = {}): Entry {
  return {
    messageId: `peer_failure_${localMessageId}`,
    from: "peer.delivery.failure",
    fromKind: "notification",
    when: 1_700_000_009_000,
    summary: "Committed peer DM: receiver delivery failed",
    body: JSON.stringify({
      reportId: "f".repeat(64),
      localMessageId,
      remoteMessageId: "m_remote_1",
      failedRecipientAgentId: "a_echo_remote",
      attempt: 1,
      errorCode: "receiver_delivery_failed",
      operatorName: "Supervisor",
    }),
    ...overrides,
  };
}

const connected = () => ({
  links: [link({ node: "supervisor-test", ownerName: "Outpost", status: "connected", queuedDmCount: 0 })],
});

function labelOf(body: string): string | null | undefined {
  return deliveryStatusOf(body)?.querySelector(".lens-chat-user-delivery-label")?.textContent;
}

afterEach(() => {
  cleanup();
  clearPeerLinksCache();
});

describe("peer delivery failure reports", () => {
  it("reads only notification rows from peer.delivery.failure as reports", () => {
    expect(peerDeliveryFailureOf(report("m_1"))).toEqual({ localMessageId: "m_1" });
    expect(peerDeliveryFailureOf({ ...report("m_1"), fromKind: undefined })).toEqual({ localMessageId: "m_1" });
    expect(peerDeliveryFailureOf({ ...report("m_1"), fromKind: "agent" })).toBeNull();
    expect(peerDeliveryFailureOf({ ...report("m_1"), from: "echo" })).toBeNull();
    // A body that can't be read is still a report, with nothing to match.
    expect(peerDeliveryFailureOf({ ...report("m_1"), body: "not json" })).toEqual({ localMessageId: null });
    expect(peerDeliveryFailureOf(report("m_1", { body: JSON.stringify({ localMessageId: "m_1", errorCode: "other" }) })))
      .toEqual({ localMessageId: null });
  });

  it("marks the original message Not delivered to the agent and hides the report row", async () => {
    const sent: Entry = {
      messageId: "m_sent_1", from: OPERATOR, when: 1_700_000_001_000, summary: null,
      body: "hello delta", deliveryStatus: "delivered",
    };
    const h = makeHarness({ links: connected, dmEntries: [sent, report("m_sent_1")] });
    try {
      await h.ui.store.refresh();
      renderDm(h.ui);
      await waitFor(() => {
        expect(labelOf("hello delta")).toMatch(new RegExp(`^Not delivered to echo · .+ · ${REASON}$`));
      });
      expect(deliveryStatusOf("hello delta")?.getAttribute("data-delivery-status")).toBe("not_delivered");
      expect(document.body.textContent).not.toContain("receiver_delivery_failed");
      expect(document.body.textContent).not.toContain("peer.delivery.failure");
      expect(document.body.textContent).not.toContain("localMessageId");
      expect(screen.queryByText(/was not delivered: it reached/)).toBeNull();
    } finally {
      h.ui.dispose();
    }
  });

  it("shows a report that names no message here as one readable line, not JSON", async () => {
    const sent: Entry = {
      messageId: "m_sent_1", from: OPERATOR, when: 1_700_000_001_000, summary: null,
      body: "hello delta", deliveryStatus: "delivered",
    };
    const garbled = report("m_x", { messageId: "peer_failure_garbled", when: 1_700_000_010_000, body: "{not json" });
    const h = makeHarness({ links: connected, dmEntries: [sent, report("m_older_not_shown"), garbled] });
    try {
      await h.ui.store.refresh();
      renderDm(h.ui);
      const lines = await screen.findAllByText(
        "A message to echo was not delivered: it reached their machine, but the agent couldn't take it.",
      );
      expect(lines).toHaveLength(2);
      expect(document.body.textContent).not.toContain("receiver_delivery_failed");
      expect(document.body.textContent).not.toContain("{not json");
      // The message itself stays as the Gateway reported it.
      expect(deliveryStatusOf("hello delta")).toBeNull();
    } finally {
      h.ui.dispose();
    }
  });

  it("leaves normal delivered messages unchanged", async () => {
    const h = makeHarness({
      links: connected,
      dmEntries: [
        { messageId: "m_a", from: OPERATOR, when: 1_700_000_001_000, summary: null, body: "first", deliveryStatus: "delivered" },
        { messageId: "m_b", from: "echo@supervisor-test", when: 1_700_000_002_000, summary: null, body: "got it" },
        { messageId: "m_c", from: OPERATOR, when: 1_700_000_003_000, summary: null, body: "second" },
      ],
    });
    try {
      await h.ui.store.refresh();
      renderDm(h.ui);
      await screen.findByText("got it");
      expect(deliveryStatusOf("first")).toBeNull();
      expect(deliveryStatusOf("second")).toBeNull();
      expect(screen.queryByText(/Not delivered/)).toBeNull();
    } finally {
      h.ui.dispose();
    }
  });

  it("goes waiting -> delivered -> Not delivered when the report arrives", async () => {
    const entry: Entry = {
      messageId: "m_wait_1", from: OPERATOR, when: 1_700_000_001_000, summary: null,
      body: "queued hello", deliveryStatus: "waiting_for_peer", waitingReason: "waiting for Outpost's machine",
    };
    let links = { links: [link({ node: "supervisor-test", ownerName: "Outpost", status: "disconnected", queuedDmCount: 1 })] };
    const h = makeHarness({ links: () => links, dmEntries: [entry] });
    try {
      await h.ui.store.refresh();
      renderDm(h.ui);
      await waitFor(() => {
        expect(deliveryStatusOf("queued hello")?.textContent).toBe("Waiting for Outpost's machine");
      });

      links = connected();
      h.dmEntries[0] = { ...entry, deliveryStatus: "delivered", waitingReason: undefined };
      act(() => h.emitDm());
      await waitFor(() => {
        expect(deliveryStatusOf("queued hello")).toBeNull();
      });

      h.dmEntries.push(report("m_wait_1"));
      act(() => h.emitDm());
      await waitFor(() => {
        expect(labelOf("queued hello")).toMatch(new RegExp(`^Not delivered to echo · .+ · ${REASON}$`));
      });
      expect(document.body.textContent).not.toContain("receiver_delivery_failed");
    } finally {
      h.ui.dispose();
    }
  });

  it("reads a report as a sentence in the recent-DM preview", () => {
    const rows = recentDmMessages([
      { messageId: "m_1", from: OPERATOR, when: 1, body: "hello" },
      report("m_1"),
    ]);
    expect(rows.map((row) => row.body)).toEqual([
      "hello",
      "A message was not delivered: it reached the other machine, but the agent couldn't take it.",
    ]);
  });
});
