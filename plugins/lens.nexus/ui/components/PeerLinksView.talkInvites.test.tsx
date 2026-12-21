// @vitest-environment jsdom
// make (and accept) Nexus Talk invites from the Peer Links view, matching the 0.2.2
// `nexus link invite` / `nexus link accept` flow: Talk by default, no machine name needed, no
// grants, and the inviter sees the other machine appear without a manual refresh.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { clearPeerLinksCache, notifyPeerLinksChanged, type PeerLink } from "../linksApi";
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

// The Gateway redeems in one transaction: the receipt gets the admitted label and consumedAt,
// and the inbound link is inserted with createdAt = consumedAt (store.ts consumePeerInvite).
const REDEEMED_AT = 5_000;

function talkLink(node: string, createdAt = REDEEMED_AT): PeerLink {
  return {
    node, direction: "inbound", mode: "talk", generation: 1, status: "connected",
    rosterSynced: true, rosterRevision: 1, remoteAgentCount: 2, createdAt, updatedAt: createdAt,
  } as PeerLink;
}

function setup() {
  const state: { links: PeerLink[]; consumed: boolean } = { links: [], consumed: false };
  const expiresAt = Date.now() + 15 * 60_000;
  const invoke = vi.fn((verb: string, _args?: Record<string, unknown>): Promise<unknown> => {
    if (verb === "links_list") return Promise.resolve({ node: "workstation", ownerName: "Principal", links: state.links });
    if (verb === "link_invites_list") {
      return Promise.resolve({
        node: "workstation",
        invites: [{
          inviteId: "inv_talk", node: state.consumed ? "box" : "*", mode: "talk", expiresAt,
          createdAt: 1000, grants: [],
          ...(state.consumed ? { consumedAt: REDEEMED_AT } : {}),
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

// audit B7: the view re-reads when the Gateway pushes a peer-links change
// (members/events -> lens.nexus/link -> notifyPeerLinksChanged), not on a 3 s timer.
async function pushPeerLinksChange() {
  await act(async () => {
    notifyPeerLinksChanged();
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("Talk invites from Lens", () => {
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

    expect((screen.getByTestId("nexus-links-invite-mode") as HTMLSelectElement).value).toBe("talk");
    expect(screen.getByRole("heading", { name: "Invite a machine" })).toBeTruthy();
    expect(screen.getByText("Send a single-use invitation to the owner of the other Gateway.")).toBeTruthy();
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
    fireEvent.change(screen.getByTestId("nexus-links-invite-mode"), { target: { value: "owner" } });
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
      if (verb === "link_accept") return Promise.resolve({ link: talkLink("workstation") });
      return Promise.resolve({ ok: true });
    });
    render(<PeerLinksView ui={ui} onBack={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId("nexus-links-open-add")).toBeTruthy());
    fireEvent.click(screen.getByTestId("nexus-links-open-add"));
    fireEvent.click(screen.getByRole("button", { name: "I have an invite" }));
    expect(screen.getByRole("heading", { name: "Join a machine" })).toBeTruthy();
    const code = encodeInvite({
      v: 1, node: "workstation", url: "https://relay.example/peer/slot", token: "nxinv_1234567890abcdef",
      mode: "talk", owner: "Principal", expiresAt: Date.now() + 600_000,
    });
    fireEvent.change(screen.getByTestId("nexus-links-accept-code-input"), { target: { value: code } });
    const preview = screen.getByTestId("nexus-links-accept-preview").textContent ?? "";
    expect(preview).toContain("Talk only");
    expect(preview).toContain("each machine keeps its own sessions");
    expect(preview).not.toContain("permission prompts");
    expect(preview).toContain("Available");
    expect(screen.getByTestId("nexus-links-accept-submit").textContent).toBe("Link machine");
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
    await pushPeerLinksChange();
    await waitFor(() => expect(screen.getByTestId("nexus-links-invite-used")).toBeTruthy());
    expect(invoke.mock.calls.filter(([verb]) => verb === "links_list").length).toBeGreaterThan(listsBefore);
    fireEvent.click(screen.getByText("Done"));
    await waitFor(() => expect(screen.getByTestId("nexus-link-card-box")).toBeTruthy());
  });

  it("never offers a token-only Talk result as a code: it withdraws it and recovers with a reachable URL", async () => {
    const { ui, invoke } = setup();
    const expiresAt = Date.now() + 15 * 60_000;
    invoke.mockImplementation((verb: string, args?: Record<string, unknown>): Promise<unknown> => {
      if (verb === "links_list") return Promise.resolve({ node: "workstation", links: [] });
      if (verb === "link_invites_list") return Promise.resolve({ node: "workstation", invites: [] });
      if (verb === "link_invite_create") {
        const invite = { inviteId: args?.publicUrl ? "inv_2" : "inv_1", node: "*", mode: "talk", expiresAt, createdAt: 1000, grants: [] };
        return Promise.resolve(args?.publicUrl
          ? { invite, token: "nxinv_1234567890abcdef", inviteCode: "nxinvite_with_url" }
          : { invite, token: "nxinv_1234567890abcdef" });
      }
      return Promise.resolve({ ok: true });
    });
    render(<PeerLinksView ui={ui} onBack={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId("nexus-links-open-add")).toBeTruthy());
    fireEvent.click(screen.getByTestId("nexus-links-open-add"));
    fireEvent.click(screen.getByTestId("nexus-links-create-submit"));

    await waitFor(() => expect(screen.getAllByRole("alert").some((el) =>
      (el.textContent ?? "").includes("Reachable Gateway URL"))).toBe(true));
    expect(invoke).toHaveBeenCalledWith("link_invite_revoke", { expectedGatewayUrl: GATEWAY, inviteId: "inv_1" });
    expect(screen.queryByTestId("nexus-links-created-invite")).toBeNull();
    expect(screen.queryByTestId("nexus-links-invite-token")).toBeNull();
    expect(document.body.textContent).not.toContain("Use a pairing token");

    fireEvent.change(screen.getByLabelText("Reachable Gateway URL (optional)"), {
      target: { value: "http://100.64.0.10:4100" },
    });
    fireEvent.click(screen.getByTestId("nexus-links-create-submit"));
    await waitFor(() => expect(screen.getByTestId("nexus-links-invite-code").textContent).toBe("nxinvite_with_url"));
    expect(invoke.mock.calls.filter(([verb]) => verb === "link_invite_create").at(-1)?.[1])
      .toMatchObject({ mode: "talk", publicUrl: "http://100.64.0.10:4100" });
  });

  it("keeps honest manual instructions for a token-only My machine invite", async () => {
    const { ui, invoke } = setup();
    invoke.mockImplementation((verb: string): Promise<unknown> => {
      if (verb === "links_list") return Promise.resolve({ node: "workstation", links: [] });
      if (verb === "link_invites_list") return Promise.resolve({ node: "workstation", invites: [] });
      if (verb === "link_invite_create") {
        return Promise.resolve({
          invite: { inviteId: "inv_o", node: "laptop", mode: "owner", expiresAt: Date.now() + 60_000, createdAt: 1000, grants: [] },
          token: "nxinv_ownertoken12345",
        });
      }
      return Promise.resolve({ ok: true });
    });
    render(<PeerLinksView ui={ui} onBack={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId("nexus-links-open-add")).toBeTruthy());
    fireEvent.click(screen.getByTestId("nexus-links-open-add"));
    fireEvent.change(screen.getByTestId("nexus-links-invite-mode"), { target: { value: "owner" } });
    fireEvent.change(screen.getByTestId("nexus-links-invite-node"), { target: { value: "laptop" } });
    fireEvent.click(screen.getByTestId("nexus-links-create-submit"));
    await waitFor(() => expect(screen.getByTestId("nexus-links-invite-token").textContent).toBe("nxinv_ownertoken12345"));
    const help = screen.getByTestId("nexus-links-manual-token-help").textContent ?? "";
    expect(help).toContain("not an invite code");
    expect(help).toContain("Use a pairing token");
    expect(help).toContain("workstation");
  });

  it("serializes background reads: changes pushed during a held read re-read once after it, without overlap", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { ui, invoke, state } = setup();
    const base = invoke.getMockImplementation()!;
    let inFlight = 0;
    let maxInFlight = 0;
    let hold: (() => void) | null = null;
    let holdNext = false;
    invoke.mockImplementation((verb: string, args?: Record<string, unknown>): Promise<unknown> => {
      if (verb !== "links_list") return base(verb, args);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const done = () => { inFlight -= 1; };
      if (holdNext) {
        holdNext = false;
        return new Promise((resolve) => {
          hold = () => { done(); resolve(base(verb, args)); };
        });
      }
      return (base(verb, args) as Promise<unknown>).finally(done);
    });
    render(<PeerLinksView ui={ui} onBack={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId("nexus-links-open-add")).toBeTruthy());
    fireEvent.click(screen.getByTestId("nexus-links-open-add"));
    fireEvent.click(screen.getByTestId("nexus-links-create-submit"));
    await waitFor(() => expect(screen.getByTestId("nexus-links-invite-code")).toBeTruthy());

    state.consumed = true;
    state.links = [talkLink("box")];
    holdNext = true;
    await pushPeerLinksChange();
    expect(hold).not.toBeNull();
    const callsWhileHeld = invoke.mock.calls.filter(([verb]) => verb === "links_list").length;
    await pushPeerLinksChange();
    await pushPeerLinksChange();
    expect(invoke.mock.calls.filter(([verb]) => verb === "links_list").length).toBe(callsWhileHeld);
    await act(async () => { hold!(); await Promise.resolve(); });
    await waitFor(() => expect(screen.getByTestId("nexus-links-invite-used").textContent).toContain("box"));
    await waitFor(() => expect(invoke.mock.calls.filter(([verb]) => verb === "links_list").length).toBe(callsWhileHeld + 1));
    expect(maxInFlight).toBe(1);
  });

  it("starts no more background reads once the result is closed and no invite is active", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { ui, invoke, state } = setup();
    render(<PeerLinksView ui={ui} onBack={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId("nexus-links-open-add")).toBeTruthy());
    fireEvent.click(screen.getByTestId("nexus-links-open-add"));
    fireEvent.click(screen.getByTestId("nexus-links-create-submit"));
    await waitFor(() => expect(screen.getByTestId("nexus-links-invite-code")).toBeTruthy());
    state.consumed = true;
    await pushPeerLinksChange();
    await waitFor(() => expect(screen.getByTestId("nexus-links-invite-used")).toBeTruthy());
    fireEvent.click(screen.getByText("Done"));
    const settled = invoke.mock.calls.filter(([verb]) => verb === "links_list").length;
    await pushPeerLinksChange();
    await act(async () => { await vi.advanceTimersByTimeAsync(12_000); });
    expect(invoke.mock.calls.filter(([verb]) => verb === "links_list").length).toBe(settled);
  });

  it("names only the exact redeemed link: never an unrelated or re-created Talk link", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { ui, state } = setup();
    render(<PeerLinksView ui={ui} onBack={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId("nexus-links-open-add")).toBeTruthy());
    fireEvent.click(screen.getByTestId("nexus-links-open-add"));
    fireEvent.click(screen.getByTestId("nexus-links-create-submit"));
    await waitFor(() => expect(screen.getByTestId("nexus-links-invite-code")).toBeTruthy());

    // Used, but the list holds only an unrelated, newer Talk link (another invite's machine).
    state.consumed = true;
    state.links = [talkLink("aaa-other", REDEEMED_AT + 7)];
    await pushPeerLinksChange();
    await waitFor(() => expect(screen.getByTestId("nexus-links-invite-used")).toBeTruthy());
    expect(screen.getByTestId("nexus-links-invite-used").textContent).not.toContain("aaa-other");
    expect(screen.getByTestId("nexus-links-invite-used").textContent).toContain("Waiting");

    // A link with the admitted label but another creation time is a re-created link, not this one.
    state.links = [talkLink("aaa-other", REDEEMED_AT + 7), talkLink("box", REDEEMED_AT + 9_000)];
    await pushPeerLinksChange();
    expect(screen.getByTestId("nexus-links-invite-used").textContent).not.toContain("box");
    expect(screen.getByTestId("nexus-links-invite-used").textContent).toContain("Waiting");

    // Both rows, the unrelated one sorted first: only the exact redemption is named.
    state.links = [talkLink("aaa-other", REDEEMED_AT + 7), talkLink("box", REDEEMED_AT)];
    await pushPeerLinksChange();
    await waitFor(() => expect(screen.getByTestId("nexus-links-invite-used").textContent).toContain("box"));
    expect(screen.getByTestId("nexus-links-invite-used").textContent).not.toContain("aaa-other");
  });

  it("stops looking for the redeemed link after a bounded time and shows Used unnamed", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { ui, invoke, state } = setup();
    render(<PeerLinksView ui={ui} onBack={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId("nexus-links-open-add")).toBeTruthy());
    fireEvent.click(screen.getByTestId("nexus-links-open-add"));
    fireEvent.click(screen.getByTestId("nexus-links-create-submit"));
    await waitFor(() => expect(screen.getByTestId("nexus-links-invite-code")).toBeTruthy());
    state.consumed = true; // the exact link was removed before Lens saw it
    await pushPeerLinksChange();
    await waitFor(() => expect(screen.getByTestId("nexus-links-invite-used").textContent).toContain("Waiting"));
    // No more changes arrive: the 60 s lookup ends at its own deadline, without a read.
    const beforeDeadline = invoke.mock.calls.filter(([verb]) => verb === "links_list").length;
    for (let step = 0; step < 7; step += 1) {
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    }
    const used = screen.getByTestId("nexus-links-invite-used").textContent ?? "";
    expect(used).toContain("Used.");
    expect(used).not.toContain("Waiting");
    const settled = invoke.mock.calls.filter(([verb]) => verb === "links_list").length;
    expect(settled).toBe(beforeDeadline);
    await pushPeerLinksChange();
    expect(invoke.mock.calls.filter(([verb]) => verb === "links_list").length).toBe(settled);
  });

  it("times out one used invite's lookup without stopping the reads another active invite needs", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { ui, invoke } = setup();
    const expiresAt = Date.now() + 60 * 60_000;
    const live = { aUsed: false, bUsed: false, links: [] as PeerLink[] };
    invoke.mockImplementation((verb: string): Promise<unknown> => {
      if (verb === "links_list") return Promise.resolve({ node: "workstation", links: live.links });
      if (verb === "link_invites_list") {
        return Promise.resolve({ node: "workstation", invites: [
          { inviteId: "inv_a", node: live.aUsed ? "gone" : "*", mode: "talk", expiresAt, createdAt: 1000, grants: [],
            ...(live.aUsed ? { consumedAt: REDEEMED_AT } : {}) },
          { inviteId: "inv_b", node: live.bUsed ? "beta" : "*", mode: "talk", expiresAt, createdAt: 1100, grants: [],
            ...(live.bUsed ? { consumedAt: REDEEMED_AT + 100_000 } : {}) },
        ] });
      }
      if (verb === "link_invite_create") {
        return Promise.resolve({
          invite: { inviteId: "inv_a", node: "*", mode: "talk", expiresAt, createdAt: 1000, grants: [] },
          token: "nxinv_1234567890abcdef", inviteCode: "nxinvite_a",
        });
      }
      return Promise.resolve({ ok: true });
    });
    render(<PeerLinksView ui={ui} onBack={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId("nexus-links-open-add")).toBeTruthy());
    fireEvent.click(screen.getByTestId("nexus-links-open-add"));
    fireEvent.click(screen.getByTestId("nexus-links-create-submit"));
    await waitFor(() => expect(screen.getByTestId("nexus-links-invite-code")).toBeTruthy());

    live.aUsed = true; // A's exact link never appears (removed)
    await pushPeerLinksChange();
    for (let step = 0; step < 7; step += 1) {
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    }
    const used = screen.getByTestId("nexus-links-invite-used").textContent ?? "";
    expect(used).toContain("Used.");
    expect(used).not.toContain("Waiting");

    // B is still active: the view keeps listening, and B's machine appears once B is redeemed.
    live.bUsed = true;
    live.links = [talkLink("beta", REDEEMED_AT + 100_000)];
    const before = invoke.mock.calls.filter(([verb]) => verb === "links_list").length;
    await pushPeerLinksChange();
    expect(invoke.mock.calls.filter(([verb]) => verb === "links_list").length).toBeGreaterThan(before);
    fireEvent.click(screen.getByText("Done"));
    await waitFor(() => expect(screen.getByTestId("nexus-link-card-beta")).toBeTruthy());
  });

  it("an unreadable invite list keeps the open result listening only until the invite expires", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { ui, invoke } = setup();
    const expiresAt = Date.now() + 20_000;
    invoke.mockImplementation((verb: string): Promise<unknown> => {
      if (verb === "links_list") return Promise.resolve({ node: "workstation", links: [] });
      if (verb === "link_invites_list") return Promise.reject(new Error("invite list unavailable"));
      if (verb === "link_invite_create") {
        return Promise.resolve({
          invite: { inviteId: "inv_x", node: "*", mode: "talk", expiresAt, createdAt: 1000, grants: [] },
          token: "nxinv_1234567890abcdef", inviteCode: "nxinvite_x",
        });
      }
      return Promise.resolve({ ok: true });
    });
    render(<PeerLinksView ui={ui} onBack={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId("nexus-links-open-add")).toBeTruthy());
    fireEvent.click(screen.getByTestId("nexus-links-open-add"));
    fireEvent.click(screen.getByTestId("nexus-links-create-submit"));
    await waitFor(() => expect(screen.getByTestId("nexus-links-invite-code")).toBeTruthy());
    const beforePush = invoke.mock.calls.filter(([verb]) => verb === "links_list").length;
    await pushPeerLinksChange();
    await waitFor(() => expect(invoke.mock.calls.filter(([verb]) => verb === "links_list").length).toBe(beforePush + 1));
    for (let step = 0; step < 3; step += 1) {
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    }
    const settled = invoke.mock.calls.filter(([verb]) => verb === "links_list").length;
    expect(settled).toBe(beforePush + 1);          // the expiry passed without a read
    await pushPeerLinksChange();
    expect(invoke.mock.calls.filter(([verb]) => verb === "links_list").length).toBe(settled);
  });

  it("never re-reads on a timer while an invite waits: only a pushed change reads", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { ui, invoke } = setup();
    render(<PeerLinksView ui={ui} onBack={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId("nexus-links-open-add")).toBeTruthy());
    fireEvent.click(screen.getByTestId("nexus-links-open-add"));
    fireEvent.click(screen.getByTestId("nexus-links-create-submit"));
    await waitFor(() => expect(screen.getByTestId("nexus-links-invite-code")).toBeTruthy());
    const settled = invoke.mock.calls.filter(([verb]) => verb === "links_list").length;
    for (let step = 0; step < 3; step += 1) {
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    }
    expect(invoke.mock.calls.filter(([verb]) => verb === "links_list").length).toBe(settled);
    await pushPeerLinksChange();
    await waitFor(() => expect(invoke.mock.calls.filter(([verb]) => verb === "links_list").length).toBe(settled + 1));
  });

  it("removes an existing active invite at expiry and stops listening without a network read", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { ui, invoke } = setup();
    render(<PeerLinksView ui={ui} onBack={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId("nexus-links-pending-row")).toBeTruthy());

    // An invite loaded on mount keeps the view listening without opening its result.
    const beforePush = invoke.mock.calls.filter(([verb]) => verb === "links_list").length;
    await pushPeerLinksChange();
    expect(invoke.mock.calls.filter(([verb]) => verb === "links_list").length).toBe(beforePush + 1);
    const settled = invoke.mock.calls.length;

    await act(async () => { await vi.advanceTimersByTimeAsync(15 * 60_000 + 1); });
    expect(invoke.mock.calls.length).toBe(settled);
    expect.soft(screen.queryByTestId("nexus-links-pending-row")).toBeNull();
    expect.soft(screen.queryByTestId("nexus-links-empty")).not.toBeNull();

    await pushPeerLinksChange();
    expect(invoke.mock.calls.length).toBe(settled);
  });
});
