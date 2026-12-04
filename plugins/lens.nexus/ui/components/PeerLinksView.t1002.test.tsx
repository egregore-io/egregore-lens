// @vitest-environment jsdom
// T-1002: make (and accept) Nexus Talk invites from the Peer Links view, matching the 0.2.2
// `nexus link invite` / `nexus link accept` flow: Talk by default, no machine name needed, no
// grants, and the inviter sees the other machine appear without a manual refresh.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { clearPeerLinksCache, type PeerLink } from "../linksApi";
import type { NexusUi } from "../runtime";
import type { NexusSnapshot } from "../store";
import { PeerLinksView } from "./PeerLinksView";

const GATEWAY = "http://127.0.0.1:8795";

function snapshot(): NexusSnapshot {
  return {
    status: { configured: true, connected: true, gatewayUrl: GATEWAY, writeAuthenticated: true },
    members: [],
    threads: [],
    runtimes: [],
    avatars: new Map(),
    conversationRevisions: {},
    errors: {},
    loading: false,
    sourceEpoch: 1,
    rosterEpoch: 1,
  } as unknown as NexusSnapshot;
}

function encodeInvite(payload: Record<string, unknown>): string {
  return `nxinvite_${Buffer.from(JSON.stringify(payload), "utf8").toString("base64url")}`;
}

function talkLink(node: string): PeerLink {
  return {
    node, direction: "inbound", mode: "talk", generation: 1, status: "connected",
    rosterSynced: true, rosterRevision: 1, remoteAgentCount: 2, createdAt: 1000, updatedAt: 2000,
  } as PeerLink;
}

function setup() {
  const state: { links: PeerLink[]; consumed: boolean } = { links: [], consumed: false };
  const expiresAt = Date.now() + 15 * 60_000;
  const invoke = vi.fn((verb: string, _args?: Record<string, unknown>): Promise<unknown> => {
    if (verb === "links_list") return Promise.resolve({ node: "pop-os", ownerName: "Earl", links: state.links });
    if (verb === "link_invites_list") {
      return Promise.resolve({
        node: "pop-os",
        invites: [{
          inviteId: "inv_talk", node: "*", mode: "talk", expiresAt, createdAt: 1000, grants: [],
          ...(state.consumed ? { consumedAt: Date.now() } : {}),
        }],
      });
    }
    if (verb === "link_threads_list") return Promise.resolve({ node: "box", threads: [] });
    if (verb === "link_invite_create") {
      return Promise.resolve({
        invite: { inviteId: "inv_talk", node: "*", mode: "talk", expiresAt, createdAt: 1000, grants: [] },
        token: "nxinv_1234567890abcdef",
        inviteCode: "nxinvite_talk_code",
      });
    }
    return Promise.resolve({ ok: true });
  });
  const stable = snapshot();
  const store = {
    getSnapshot: () => stable,
    subscribe: () => () => {},
    refresh: vi.fn(async () => {}),
    cacheAuthority: "viewer-a",
  };
  const ui = { store, openConversation: vi.fn(), ctx: { backend: { invoke } } } as unknown as NexusUi;
  return { ui, invoke, state };
}

describe("T-1002 Talk invites from Lens", () => {
  beforeEach(() => clearPeerLinksCache());
  afterEach(() => {
    cleanup();
    clearPeerLinksCache();
    vi.useRealTimers();
  });

  it("creates a Talk invite by default without a machine name and shows the code", async () => {
    const { ui, invoke } = setup();
    render(<PeerLinksView ui={ui} onBack={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId("nexus-links-open-add")).toBeTruthy());
    fireEvent.click(screen.getByTestId("nexus-links-open-add"));

    expect(screen.getByTestId("nexus-links-invite-mode-talk").getAttribute("aria-checked")).toBe("true");
    const submit = screen.getByTestId("nexus-links-create-submit") as HTMLButtonElement;
    expect(submit.disabled).toBe(false);
    fireEvent.click(submit);

    await waitFor(() => expect(screen.getByTestId("nexus-links-invite-code").textContent).toBe("nxinvite_talk_code"));
    const call = invoke.mock.calls.find(([verb]) => verb === "link_invite_create");
    expect(call?.[1]).toMatchObject({ expectedGatewayUrl: GATEWAY, mode: "talk" });
    expect(call?.[1]).not.toHaveProperty("node");
    expect(call?.[1]).not.toHaveProperty("grants");
    expect(screen.getByTestId("nexus-links-created-invite").textContent).toContain("Talk only");
  });

  it("requires a machine name only for a My machine (owner) invite", async () => {
    const { ui, invoke } = setup();
    render(<PeerLinksView ui={ui} onBack={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId("nexus-links-open-add")).toBeTruthy());
    fireEvent.click(screen.getByTestId("nexus-links-open-add"));
    fireEvent.click(screen.getByTestId("nexus-links-invite-mode-owner"));
    const submit = screen.getByTestId("nexus-links-create-submit") as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    fireEvent.change(screen.getByTestId("nexus-links-invite-node"), { target: { value: "laptop" } });
    expect(submit.disabled).toBe(false);
    fireEvent.click(submit);
    await waitFor(() => expect(invoke.mock.calls.some(([verb]) => verb === "link_invite_create")).toBe(true));
    expect(invoke.mock.calls.find(([verb]) => verb === "link_invite_create")?.[1])
      .toMatchObject({ node: "laptop", mode: "owner" });
  });

  it("previews a pasted Talk invite as Talk and accepts it with the code alone", async () => {
    const { ui, invoke } = setup();
    invoke.mockImplementation((verb: string): Promise<unknown> => {
      if (verb === "links_list") return Promise.resolve({ node: "box", links: [] });
      if (verb === "link_invites_list") return Promise.resolve({ node: "box", invites: [] });
      if (verb === "link_accept") return Promise.resolve({ link: talkLink("pop-os") });
      return Promise.resolve({ ok: true });
    });
    render(<PeerLinksView ui={ui} onBack={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId("nexus-links-open-add")).toBeTruthy());
    fireEvent.click(screen.getByTestId("nexus-links-open-add"));
    fireEvent.click(screen.getByRole("tab", { name: "I have an invite" }));
    const code = encodeInvite({
      v: 1, node: "pop-os", url: "https://relay.example/peer/slot", token: "nxinv_1234567890abcdef",
      mode: "talk", owner: "Earl", expiresAt: Date.now() + 600_000,
    });
    fireEvent.change(screen.getByTestId("nexus-links-accept-code-input"), { target: { value: code } });
    const preview = screen.getByTestId("nexus-links-accept-preview").textContent ?? "";
    expect(preview).toContain("Talk only");
    expect(preview).toContain("each machine keeps its own sessions");
    expect(preview).not.toContain("permission prompts");
    fireEvent.click(screen.getByTestId("nexus-links-accept-submit"));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("link_accept", { expectedGatewayUrl: GATEWAY, inviteCode: code }));
  });

  it("shows the other machine and the used invite without a manual refresh", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { ui, invoke, state } = setup();
    render(<PeerLinksView ui={ui} onBack={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId("nexus-links-open-add")).toBeTruthy());
    fireEvent.click(screen.getByTestId("nexus-links-open-add"));
    fireEvent.click(screen.getByTestId("nexus-links-create-submit"));
    await waitFor(() => expect(screen.getByTestId("nexus-links-invite-code")).toBeTruthy());

    // The box runs `nexus link accept`: the invite is used and the link appears.
    state.consumed = true;
    state.links = [talkLink("box")];
    const listsBefore = invoke.mock.calls.filter(([verb]) => verb === "links_list").length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_500);
    });
    await waitFor(() => expect(screen.getByTestId("nexus-links-invite-used")).toBeTruthy());
    expect(invoke.mock.calls.filter(([verb]) => verb === "links_list").length).toBeGreaterThan(listsBefore);
    fireEvent.click(screen.getByText("Done"));
    await waitFor(() => expect(screen.getByTestId("nexus-link-card-box")).toBeTruthy());
  });
});
