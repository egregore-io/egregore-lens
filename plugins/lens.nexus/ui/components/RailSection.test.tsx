// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NexusSnapshot } from "../store";
import type { NexusUi } from "../runtime";
import { makeRailSection } from "./RailSection";
import { agentAttentionEndpoint, reportLaneAttention } from "../laneAttention";

afterEach(cleanup);

const snapshot: NexusSnapshot = {
  status: { configured: true, connected: true },
  threads: [{ name: "egregore-lens", members: ["indigo"], lastAt: 100 }],
  members: [
    {
      agentId: "agent-dexter",
      name: "dexter",
      sessionId: "s_dexter0001",
      agent: "codex",
      role: "review",
      presence: "online",
      currentWork: null,
    },
  ],
  runtimes: [],
  avatars: new Map(),
  conversationRevisions: {},
  errors: {},
  loading: false,
};

function makeUi(overrides: Partial<NexusUi> = {}) {
  const openAgentSession = vi.fn();
  const refresh = vi.fn();
  const ui = {
    store: {
      getSnapshot: () => snapshot,
      subscribe: () => () => {},
      refresh,
    },
    ctx: {
      storage: {
        get: (_key: string, fallback: unknown) => fallback,
        set: vi.fn(),
      },
      fail: vi.fn(),
    },
    onArchiveChange: () => () => {},
    archivedThreadNames: () => new Set<string>(),
    openConversation: vi.fn(),
    openAgentSession,
    ...overrides,
  } as unknown as NexusUi & {
    openAgentSession: ReturnType<typeof vi.fn>;
    store: { refresh: ReturnType<typeof vi.fn> };
  };
  return { ui, openAgentSession, refresh };
}

describe("NexusRailSection launch affordance", () => {
  it("opens an existing agent through its exact stable-agent and session lane", () => {
    const { ui, openAgentSession } = makeUi();
    const Rail = makeRailSection(ui);
    render(<Rail />);

    fireEvent.click(screen.getByRole("button", { name: /dexter/i }));

    expect(openAgentSession).toHaveBeenCalledWith("dexter", {
      agentId: "agent-dexter",
      sessionId: "s_dexter0001",
    });
  });

  it("marks an unopened agent lane and clears the mark when waiting settles", () => {
    const { ui, openAgentSession } = makeUi();
    const gatewayUrl = "http://nexus.test";
    vi.spyOn(ui.store, "getSnapshot").mockReturnValue({
      ...snapshot,
      status: { ...snapshot.status!, gatewayUrl },
    });
    const Rail = makeRailSection(ui);
    render(<Rail />);

    const member = snapshot.members[0];
    const stale = reportLaneAttention(agentAttentionEndpoint(gatewayUrl, { ...member, sessionId: "old" })!, "waiting");
    const row = screen.getByRole("button", { name: /dexter/i });
    let settle: ReturnType<typeof reportLaneAttention> | undefined;
    try {
      expect(screen.queryByRole("img", { name: "waiting on you" })).toBeNull();
      act(() => { settle = reportLaneAttention(agentAttentionEndpoint(gatewayUrl, member)!, "waiting", 2); });
      const mark = screen.getByRole("img", { name: "waiting on you (2)" });
      expect(row.querySelector(".nx-agent-ident-wrap > .nx-agent-waiting-dot")).toBeTruthy();
      expect(row.lastElementChild).toBe(mark);
      expect(mark.textContent).toBe("2");
      expect(screen.getByLabelText("2 waiting requests").textContent).toBe("2");
      act(() => settle?.updateCount(1));
      expect(mark.textContent).toBe("");
      expect(screen.getByLabelText("1 waiting request").textContent).toBe("1");
      expect(openAgentSession).not.toHaveBeenCalled();
      act(() => settle?.());
      expect(screen.queryByRole("img", { name: "waiting on you" })).toBeNull();
      expect(row.querySelector(".nx-agent-waiting-dot")).toBeNull();
      expect(screen.queryByLabelText(/waiting requests?/)).toBeNull();
    } finally {
      act(() => { stale(); settle?.(); });
    }
  });

  it("keeps saved destinations available and disables creation during a Gateway outage", () => {
    const { ui, openAgentSession } = makeUi();
    const offline = { ...snapshot, gatewayOffline: true, status: { configured: true, connected: false } };
    vi.spyOn(ui.store, "getSnapshot").mockReturnValue(offline);
    const Rail = makeRailSection(ui);
    render(<Rail />);
    expect((screen.getByTestId("nexus-rail-new-agent") as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "New channel" }) as HTMLButtonElement).disabled).toBe(true);

    const channel = screen.getByRole("button", { name: /egregore-lens/ });
    fireEvent.contextMenu(channel);
    expect(screen.queryByText("Delete channel")).toBeNull();
    fireEvent.click(channel);
    expect(ui.openConversation).toHaveBeenCalledWith("thread", "egregore-lens");
    fireEvent.click(screen.getByRole("button", { name: /dexter/i }));
    expect(openAgentSession).toHaveBeenCalledWith("dexter", { agentId: "agent-dexter", sessionId: "s_dexter0001" });
  });

  it("groups threads truthfully as global without canonical project links", () => {
    const { ui } = makeUi();
    const Rail = makeRailSection(ui);
    render(<Rail />);

    expect(screen.getByText("global")).toBeTruthy();
    expect(screen.queryByText("egregore")).toBeNull();
  });

  it("launches an agent from the wire New-agent modal and opens its session", async () => {
    const invoke = vi
      .fn()
      .mockResolvedValue({ name: "alpha", sessionId: "s_alpha" });
    const { ui, openAgentSession, refresh } = makeUi();
    (ui.ctx as unknown as { backend: unknown }).backend = { invoke };
    const Rail = makeRailSection(ui);
    render(<Rail />);

    // Wire affordance: dashed ghost row pinned above the first agent.
    fireEvent.click(screen.getByTestId("nexus-rail-new-agent"));
    expect(screen.getByRole("heading", { name: "New agent" })).toBeTruthy();

    // Launch is GATED on a name (wire: disabled until typed).
    const launch = screen.getByRole("button", { name: "Launch agent" });
    expect((launch as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Name"), {
      target: { value: "alpha" },
    });
    expect((launch as HTMLButtonElement).disabled).toBe(false);
    fireEvent.change(screen.getByLabelText(/Working directory/), {
      target: { value: "/home/owner/Projects/egregore-lens" },
    });
    fireEvent.click(launch);

    await vi.waitFor(() => {
      expect(openAgentSession).toHaveBeenCalledWith("alpha");
    });
    expect(invoke).toHaveBeenCalledWith("agent_launch", {
      kind: "claude",
      name: "alpha",
      cwd: "/home/owner/Projects/egregore-lens",
    });
    expect(refresh).toHaveBeenCalled();
    expect(screen.queryByRole("heading", { name: "New agent" })).toBeNull();
  });

  it("still opens the modal from the Agents section-head +", () => {
    const invoke = vi.fn();
    const { ui } = makeUi();
    (ui.ctx as unknown as { backend: unknown }).backend = { invoke };
    const Rail = makeRailSection(ui);
    render(<Rail />);

    // Two affordances share the accessible name: the dashed rail row and
    // the section-head +. This test exercises the section-head one.
    const sectionHeadAdd = screen
      .getAllByRole("button", { name: "New agent" })
      .find((button) => button.classList.contains("nx-rail-add"));
    fireEvent.click(sectionHeadAdd!);
    expect(screen.getByRole("heading", { name: "New agent" })).toBeTruthy();
  });

  it("closes the modal without launching", () => {
    const invoke = vi.fn();
    const { ui } = makeUi();
    (ui.ctx as unknown as { backend: unknown }).backend = { invoke };
    const Rail = makeRailSection(ui);
    render(<Rail />);

    fireEvent.click(screen.getByTestId("nexus-rail-new-agent"));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    expect(screen.queryByRole("heading", { name: "New agent" })).toBeNull();
    expect(invoke).not.toHaveBeenCalled();
  });
});
