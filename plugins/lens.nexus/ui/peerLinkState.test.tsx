// @vitest-environment jsdom
// Peer link connection state, Nexus versions and the waiting-for-peer DM queue
// (Gateway contract: links localNexusVersion / remoteNexusVersion / queuedDmCount,
// 201 queued DM, origin row deliveryStatus waiting_for_peer -> delivered | not_delivered).
import { fleetLanesFrom } from "./nexusLanes.testShim";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { makeConversation } from "./components/Conversation";
import { PeerLinksView } from "./components/PeerLinksView";
import {
  clearPeerLinksCache,
  nexusVersionsDiffer,
  peerLinkQueuesDms,
  type PeerLink,
} from "./linksApi";
import type { PluginContext } from "./plugin-api";
import { NexusUi, peerDmDeliveryOf } from "./runtime";
import type { NexusMember } from "./model";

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

afterEach(() => {
  cleanup();
  clearPeerLinksCache();
});

describe("peer link helpers", () => {
  it("queues DMs only for approved, non-error links on a Gateway that reports queuedDmCount", () => {
    expect(peerLinkQueuesDms(link({ node: "a", status: "disconnected", queuedDmCount: 0 }))).toBe(true);
    expect(peerLinkQueuesDms(link({ node: "a", status: "connecting", queuedDmCount: 2 }))).toBe(true);
    expect(peerLinkQueuesDms(link({ node: "a", status: "error", queuedDmCount: 0 }))).toBe(false);
    expect(peerLinkQueuesDms(link({ node: "a", approvalState: "refused", status: "disconnected", queuedDmCount: 0 }))).toBe(false);
    expect(peerLinkQueuesDms(link({ node: "a", approvalState: "pending", status: "disconnected", queuedDmCount: 0 }))).toBe(false);
    // An older Gateway (no queuedDmCount) cannot queue: still blocked.
    expect(peerLinkQueuesDms(link({ node: "a", status: "disconnected" }))).toBe(false);
    expect(peerLinkQueuesDms(null)).toBe(false);
  });

  it("calls versions different only when both sides reported one", () => {
    expect(nexusVersionsDiffer("0.2.4", "0.2.5")).toBe(true);
    expect(nexusVersionsDiffer("v0.2.5", "0.2.5")).toBe(false);
    expect(nexusVersionsDiffer(undefined, "0.2.5")).toBe(false);
    expect(nexusVersionsDiffer("0.2.4", null)).toBe(false);
  });

  it("maps origin delivery fields to a row status", () => {
    expect(peerDmDeliveryOf({ deliveryStatus: "waiting_for_peer", waitingReason: "waiting for Outpost's machine" }))
      .toEqual({ outgoingStatus: "waiting", outgoingReason: "waiting for Outpost's machine" });
    expect(peerDmDeliveryOf({ deliveryStatus: "not_delivered", deliveryError: "peer refused the DM" }))
      .toEqual({ outgoingStatus: "not_delivered", outgoingReason: "peer refused the DM" });
    expect(peerDmDeliveryOf({ deliveryStatus: "delivered" })).toBeNull();
    expect(peerDmDeliveryOf({})).toBeNull();
  });
});

describe("Machines view: connection state, queued count and versions", () => {
  const links = () => ({
    localNexusVersion: "0.2.5",
    links: [
      link({ node: "laptop", ownerName: "Outpost", remoteNexusVersion: "0.2.4", queuedDmCount: 0 }),
      link({ node: "studio", status: "disconnected", queuedDmCount: 3 }),
      link({ node: "rack", status: "connected", rosterSynced: false, remoteNexusVersion: "0.2.5", queuedDmCount: 0 }),
      link({ node: "lab", status: "error", lastError: "handshake rejected", queuedDmCount: 0 }),
    ],
  });

  it("shows each link's state, the queued count and a version mismatch on the list", async () => {
    const h = makeHarness({ links });
    try {
      await h.ui.store.refresh();
      render(<PeerLinksView ui={h.ui} onBack={() => {}} />);
      await screen.findByTestId("nexus-link-card-laptop");
      expect(screen.getByTestId("nexus-link-status-laptop").textContent).toBe("Connected");
      expect(screen.getByTestId("nexus-link-status-studio").textContent).toBe("Disconnected");
      expect(screen.getByTestId("nexus-link-status-rack").textContent).toBe("Syncing");
      expect(screen.getByTestId("nexus-link-status-lab").textContent).toBe("Error");
      expect(screen.getByTestId("nexus-link-queued-studio").textContent).toBe("3 queued");
      expect(screen.queryByTestId("nexus-link-queued-laptop")).toBeNull();
      expect(screen.getByTestId("nexus-link-version-mismatch-laptop").textContent).toBe("Version differs");
      expect(screen.getByTestId("nexus-link-version-mismatch-laptop").getAttribute("data-tone")).toBe("warning");
      expect(screen.queryByTestId("nexus-link-version-mismatch-studio")).toBeNull();
      expect(screen.queryByTestId("nexus-link-version-mismatch-rack")).toBeNull();
      expect(screen.getByTestId("nexus-link-card-laptop").textContent).toContain("Nexus 0.2.4");
      expect(screen.getByTestId("nexus-link-card-studio").textContent).toContain("Nexus unknown");
      expect(screen.getByTestId("nexus-links-local-node").textContent).toContain("Nexus 0.2.5");
    } finally {
      h.ui.dispose();
    }
  });

  it("shows both versions and the queue on one machine's page", async () => {
    const h = makeHarness({ links });
    try {
      await h.ui.store.refresh();
      const view = render(<PeerLinksView ui={h.ui} initialNode="studio" onBack={() => {}} />);
      const panel = await screen.findByTestId("nexus-machine-connection-studio");
      expect(within(panel).getByTestId("nexus-machine-status-studio").textContent).toBe("Disconnected");
      expect(within(panel).getByTestId("nexus-machine-queued-studio").textContent).toBe("3 queued");
      expect(within(panel).getByTestId("nexus-machine-remote-version-studio").textContent).toBe("unknown");
      expect(within(panel).getByTestId("nexus-machine-local-version-studio").textContent).toBe("0.2.5");
      expect(within(panel).queryByTestId("nexus-link-version-mismatch-studio")).toBeNull();
      expect(screen.getByTestId("nexus-machine-unreachable-note").textContent).toContain(
        "3 messages are waiting for studio",
      );
      view.unmount();

      render(<PeerLinksView ui={h.ui} initialNode="laptop" onBack={() => {}} />);
      const laptop = await screen.findByTestId("nexus-machine-connection-laptop");
      expect(within(laptop).getByTestId("nexus-machine-remote-version-laptop").textContent).toBe("0.2.4");
      expect(within(laptop).getByTestId("nexus-link-version-mismatch-laptop")).toBeTruthy();
      expect(screen.getByTestId("nexus-machine-version-note-laptop").textContent).toContain(
        "laptop runs Nexus 0.2.4; this machine runs Nexus 0.2.5",
      );
    } finally {
      h.ui.dispose();
    }
  });
});

describe("remote DM composer and waiting-for-peer status", () => {
  it("does not block an approved, disconnected peer: a 201 queued send succeeds and shows the waiting reason", async () => {
    const h = makeHarness({
      links: () => ({
        localNexusVersion: "0.2.5",
        links: [link({ node: "supervisor-test", ownerName: "Outpost", status: "disconnected", queuedDmCount: 0 })],
      }),
      dmAgentResult: () => ({
        status: "accepted",
        messageId: "m_queued_1",
        queued: true,
        deliveryStatus: "waiting_for_peer",
        waitingReason: "waiting for Outpost's machine",
      }),
    });
    try {
      await h.ui.store.refresh();
      renderDm(h.ui);
      const banner = await screen.findByTestId("nexus-remote-dm-queue-banner");
      expect(banner.textContent).toContain("wait for Outpost's machine and deliver when it reconnects");
      expect(screen.queryByTestId("nexus-remote-unreachable-banner")).toBeNull();
      const input = (await screen.findByRole("textbox")) as HTMLTextAreaElement;
      fireEvent.change(input, { target: { value: "see you when you're back" } });
      const send = screen.getByRole("button", { name: "Send" }) as HTMLButtonElement;
      expect(send.disabled).toBe(false);
      h.dmEntries.push({ messageId: "m_queued_1", from: OPERATOR, when: 1_700_000_001_000, summary: null, body: "see you when you're back" });
      await act(async () => {
        fireEvent.click(send);
      });
      expect(h.invoke).toHaveBeenCalledWith("dm_agent", expect.objectContaining({ message: "see you when you're back" }));
      expect(h.ui.ctx.fail).not.toHaveBeenCalled();
      expect(input.value).toBe("");
      act(() => h.emitDm());
      await waitFor(() => {
        expect(deliveryStatusOf("see you when you're back")?.textContent).toBe("Waiting for Outpost's machine");
      });
      // The existing delivery line, worded with the Gateway's reason (no checkmark).
      expect(deliveryStatusOf("see you when you're back")?.querySelector(".lens-chat-user-delivery-check")).toBeNull();
    } finally {
      h.ui.dispose();
    }
  });

  it.each(["refused", "pending"] as const)("still blocks a %s peer link", async (approvalState) => {
    const h = makeHarness({
      links: () => ({ links: [link({ node: "supervisor-test", approvalState, status: "disconnected", queuedDmCount: 0 })] }),
    });
    try {
      await h.ui.store.refresh();
      renderDm(h.ui);
      expect(await screen.findByTestId("nexus-remote-unreachable-banner")).toBeTruthy();
      await waitFor(() => {
        expect((screen.getByRole("button", { name: "Send" }) as HTMLButtonElement).disabled).toBe(true);
      });
      expect(screen.queryByTestId("nexus-remote-dm-queue-banner")).toBeNull();
    } finally {
      h.ui.dispose();
    }
  });

  it("still blocks an errored link", async () => {
    const h = makeHarness({
      links: () => ({ links: [link({ node: "supervisor-test", status: "error", queuedDmCount: 0 })] }),
    });
    try {
      await h.ui.store.refresh();
      renderDm(h.ui);
      expect(await screen.findByTestId("nexus-remote-unreachable-banner")).toBeTruthy();
      expect((screen.getByRole("button", { name: "Send" }) as HTMLButtonElement).disabled).toBe(true);
    } finally {
      h.ui.dispose();
    }
  });

  it("switches a waiting DM to delivered or Not delivered on the live update", async () => {
    const entry: Entry = {
      messageId: "m_wait_1",
      from: OPERATOR,
      when: 1_700_000_001_000,
      summary: null,
      body: "queued hello",
      deliveryStatus: "waiting_for_peer",
      waitingReason: "waiting for Outpost's machine",
    };
    const failing: Entry = { ...entry, messageId: "m_wait_2", when: 1_700_000_002_000, body: "queued second" };
    const h = makeHarness({
      links: () => ({ links: [link({ node: "supervisor-test", ownerName: "Outpost", status: "disconnected", queuedDmCount: 2 })] }),
      dmEntries: [entry, failing],
    });
    try {
      await h.ui.store.refresh();
      renderDm(h.ui);
      await waitFor(() => {
        expect(deliveryStatusOf("queued hello")?.textContent).toBe("Waiting for Outpost's machine");
        expect(deliveryStatusOf("queued second")?.textContent).toBe("Waiting for Outpost's machine");
      });

      h.dmEntries[0] = { ...entry, deliveryStatus: "delivered", waitingReason: undefined };
      h.dmEntries[1] = { ...failing, deliveryStatus: "not_delivered", waitingReason: undefined, deliveryError: "peer refused the DM" };
      act(() => h.emitDm());
      await waitFor(() => {
        expect(deliveryStatusOf("queued hello")).toBeNull();
        expect(
          deliveryStatusOf("queued second")?.querySelector(".lens-chat-user-delivery-label")?.textContent,
        ).toMatch(/^Not delivered · .+ · peer refused the DM$/);
      });
      expect(deliveryStatusOf("queued second")?.getAttribute("data-delivery-status")).toBe("not_delivered");
      // The existing Not delivered line keeps its Resend action.
      expect(within(deliveryStatusOf("queued second")!).getByRole("button", { name: "Resend" })).toBeTruthy();
    } finally {
      h.ui.dispose();
    }
  });
});
