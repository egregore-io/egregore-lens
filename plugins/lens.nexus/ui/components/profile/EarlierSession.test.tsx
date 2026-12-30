// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NexusUi } from "../../runtime";
import type { NexusSnapshot } from "../../store";
import { PreviousSessionsDialog } from "./ActivityTab";
import { EarlierSessionView } from "./EarlierSession";

let contract: { readOnly?: boolean; rows?: unknown[] } | null = null;
vi.mock("../../chatContract", () => ({ buildNexusChatContract: (options: { rows: unknown[] }) => (contract = options) }));
vi.mock("@/ui/features/chat/ChatPanel", () => ({
  ChatPanel: ({ contract: c, composer }: { contract: { rows: { body: string }[] }; composer: React.ReactNode }) => (
    <div data-testid="transcript">{c.rows.map((r) => <p key={r.body}>{r.body}</p>)}{composer}</div>
  ),
}));

const GW = "http://127.0.0.1:1";
const member = { name: "designer", agentId: "a_designer", sessionId: "s_live", agent: "claude", presence: "online" };
const SAVED: Record<string, string> = { s_old: "first conversation", s_live: "second conversation" };
const runtimes = [
  { agentId: "a_designer", runtimeId: "s_live", active: true, startedAt: 1_800_000_000 },
  { agentId: "a_designer", runtimeId: "s_older", active: false, startedAt: 1_700_000_000, stoppedAt: 1_700_000_500 },
  { agentId: "a_designer", runtimeId: "s_old", active: false, startedAt: 1_750_000_000, stoppedAt: 1_750_000_500 },
  { agentId: "a_other", runtimeId: "s_theirs", active: false, startedAt: 1, stoppedAt: 2 },
];

function world(rows: unknown[] | Error = runtimes) {
  let answer = rows;
  const invoke = vi.fn(async () => {
    if (answer instanceof Error) throw answer;
    return { runtimes: answer };
  });
  const snapshot = {
    status: { connected: true, gatewayUrl: GW }, members: [member], runtimes: [runtimes[0]], threads: [], errors: {}, sourceEpoch: 1, rosterEpoch: 1,
  } as unknown as NexusSnapshot;
  const held = new Set<string>();
  let lane = { hasBefore: false, loadingBefore: false };
  const listeners = new Set<() => void>();
  const ui = {
    ctx: { backend: { invoke }, nav: { openSurface: vi.fn() } },
    store: { getSnapshot: () => snapshot, subscribe: () => () => {} },
    sessionStream: { getSnapshot: () => lane, subscribe: (l: () => void) => { listeners.add(l); return () => listeners.delete(l); } },
    sessionLaneKey: (_: string, a: { sessionId: string }) => a.sessionId,
    identityName: () => "operator",
    resolveConversationIdentity: () => ({ surfaceId: "s" }),
    refreshSessionDelta: vi.fn(async (_: string, a: { sessionId: string }) => {
      held.add(a.sessionId);
      lane = { ...lane };
      listeners.forEach((l) => l());
    }),
    sessionConversationRows: (_: string, __: string, a: { sessionId: string }) => (held.has(a.sessionId) ? [{ body: SAVED[a.sessionId] }] : []),
    loadEarlierSessionPage: vi.fn(),
    openAgentSession: vi.fn(), openConversation: vi.fn(), bootstrapSession: vi.fn(), retainSessionObserver: vi.fn(),
  };
  return { ui: ui as unknown as NexusUi, spies: ui, snapshot, invoke, answer: (next: unknown[] | Error) => { answer = next; } };
}
const list = (w: ReturnType<typeof world>, m: object = member) =>
  render(<PreviousSessionsDialog ui={w.ui} snapshot={w.snapshot} member={m as never} onClose={() => {}} />);

afterEach(() => {
  cleanup();
  contract = null;
});

describe("previous sessions", () => {
  it("asks for this agent's ended sessions, and lists them newest first without the current one", async () => {
    const w = world();
    list(w);
    const rows = await screen.findAllByRole("button", { name: /^Started/ });
    expect(w.invoke).toHaveBeenCalledWith("runtimes", { endedForAgent: "a_designer", expectedGatewayUrl: GW }, { read: true });
    expect(rows).toHaveLength(2);
    fireEvent.click(rows[0]);
    expect(w.spies.ctx.nav.openSurface).toHaveBeenCalledWith(
      "nexus", expect.objectContaining({ view: "earlier-session", agentId: "a_designer", sessionId: "s_old" }), { title: "Nexus" });
    // The live conversation's own way in would lead to the running session.
    expect(w.spies.openAgentSession).not.toHaveBeenCalled();
  });

  it("says it found none only after an answer, and never what Nexus keeps", async () => {
    const w = world([runtimes[0]]);
    list(w);
    expect(screen.queryByText("No earlier sessions were found.")).toBeNull();
    expect(await screen.findByText("No earlier sessions were found.")).toBeTruthy();
    expect(document.body.textContent).not.toContain("keeps no");
  });

  it("does not take a failed read for an empty list", async () => {
    const w = world(new Error("down"));
    list(w);
    expect((await screen.findByRole("alert")).textContent).toContain("could not be read");
    w.answer(runtimes);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findAllByRole("button", { name: /^Started/ })).toHaveLength(2);
  });
});

describe("an earlier session", () => {
  const show = (w: ReturnType<typeof world>) =>
    render(<EarlierSessionView ui={w.ui} params={{ gatewayUrl: GW, name: "designer", agentId: "a_designer", sessionId: "s_old", startedAt: "1750000000" }} />);

  it("shows that exact session while the agent runs another, with nothing to send with", async () => {
    const w = world();
    show(w);
    expect(await screen.findByText("first conversation")).toBeTruthy();
    expect(screen.queryByText("second conversation")).toBeNull();
    expect(w.spies.refreshSessionDelta).toHaveBeenCalledWith("designer", { gatewayUrl: GW, agentId: "a_designer", sessionId: "s_old" });
    expect(contract?.readOnly).toBe(true);
    expect(screen.queryByRole("textbox")).toBeNull();
    for (const live of [w.spies.openAgentSession, w.spies.openConversation, w.spies.bootstrapSession, w.spies.retainSessionObserver])
      expect(live).not.toHaveBeenCalled();
  });

  it("says continuing is not available, and offers the current conversation instead", async () => {
    const w = world();
    show(w);
    expect(screen.getByRole("note").textContent).toContain("Continuing it is not available yet.");
    expect(screen.queryByRole("button", { name: /continue|resume/i })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Current conversation" }));
    expect(w.spies.openAgentSession).toHaveBeenCalledWith("designer", { gatewayUrl: GW, agentId: "a_designer", sessionId: "s_live" });
  });

  it("links to no one on another Gateway, even an agent with the same id", () => {
    const w = world();
    Object.assign(w.snapshot, { status: { connected: true, gatewayUrl: "http://127.0.0.1:2" }, members: [{ ...member, name: "someone else" }] });
    show(w);
    expect(screen.getByText("Reconnect to read this session.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Current conversation" })).toBeNull();
    expect(screen.queryByRole("button", { name: "designer" })).toBeNull();
    expect(document.body.textContent).not.toContain("someone else");
    expect(w.spies.refreshSessionDelta).not.toHaveBeenCalled();
  });

  it.each([
    ["from an earlier connection", { rosterEpoch: 0 }],
    ["restored from the cache", { hydratedFromCache: true }],
    ["that failed to refresh", { errors: { members: "down" } }],
  ])("reads the session but links to no one while the roster is one %s", async (_, stale) => {
    const w = world();
    Object.assign(w.snapshot, stale);
    show(w);
    expect(await screen.findByText("first conversation")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Current conversation" })).toBeNull();
    expect(screen.queryByRole("button", { name: "designer" })).toBeNull();
  });

  it.each([
    ["is offline", { members: [{ ...member, presence: "offline" }] }],
    ["has stopped", { runtimes: [{ ...runtimes[0], active: false, stoppedAt: 9 }] }],
    ["is this very session", { members: [{ ...member, sessionId: "s_old" }] }],
  ])("keeps the profile link but offers no current conversation when the agent's session %s", async (_, change) => {
    const w = world();
    Object.assign(w.snapshot, change);
    show(w);
    expect(await screen.findByRole("button", { name: "designer" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Current conversation" })).toBeNull();
  });

  it("offers another try when its history cannot be read", async () => {
    const w = world();
    w.spies.refreshSessionDelta.mockRejectedValueOnce(new Error("recording offline"));
    show(w);
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.getByText("first conversation")).toBeTruthy());
  });
});
