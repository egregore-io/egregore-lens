// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NexusSnapshot, NexusStore } from "./store";
import type { NexusUi } from "./runtime";
import { buildThreadBriefContract, ThreadBrief } from "./threadBrief";

afterEach(() => {
  cleanup();
});

function makeUi(overrides: {
  snapshot: NexusSnapshot;
  threadHistory?: ReturnType<typeof vi.fn>;
  openConversation?: ReturnType<typeof vi.fn>;
  openAgentBrief?: ReturnType<typeof vi.fn>;
  refresh?: ReturnType<typeof vi.fn>;
}) {
  const threadHistory = overrides.threadHistory ?? vi.fn(async () => []);
  const openConversation = overrides.openConversation ?? vi.fn();
  const openAgentBrief = overrides.openAgentBrief ?? vi.fn();
  const refresh = overrides.refresh ?? vi.fn(async () => {});
  const listeners = new Set<() => void>();
  const store = {
    getSnapshot: () => overrides.snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    threadHistory,
    refresh,
  } as unknown as NexusStore;
  const ui = {
    store,
    openConversation,
    openAgentBrief,
    // The runtime reads a known Gateway's channel through its lane; here it
    // is the history double, so calls are asserted on one function.
    channelEntries: (name: string, gateway: string) => (threadHistory as unknown as (...args: unknown[]) => Promise<unknown>)(name, 200, gateway),
  } as unknown as NexusUi;
  const notify = () => {
    for (const listener of listeners) listener();
  };
  return { ui, threadHistory, openConversation, openAgentBrief, refresh, notify };
}

describe("buildThreadBriefContract", () => {
  it("maps a Nexus thread to the shared session brief contract", () => {
    const openThread = vi.fn();
    const openAgentBrief = vi.fn();
    const contract = buildThreadBriefContract({
      thread: {
        name: "egregore-nexus",
        members: ["integrator", "attendant"],
        lastAt: Date.now() - 40_000,
      },
      members: [
        {
          agentId: "a1",
          name: "integrator",
          sessionId: "s1",
          agent: "claude",
          role: "lead",
          presence: "online",
          currentWork: "gate re-run green",
        },
      ],
      history: [
        {
          from: "integrator",
          when: Date.now() - 40_000,
          summary: "gate re-run green",
          body: "gate re-run green on wt-p17",
        },
      ],
      openThread,
      openAgentBrief,
    });

    expect(contract.hero.name).toBe("#egregore-nexus");
    expect(contract.context.kind).toBe("traffic");
    expect(contract.members?.rows[0]?.name).toBe("integrator");
    expect(contract.drilldown.latest[0]?.name).toBe("integrator");
  });

  it("derives traffic bars and count from real history timestamps only", () => {
    const now = Date.now();
    const contract = buildThreadBriefContract({
      thread: { name: "t", members: [], lastAt: now },
      members: [],
      history: [
        { from: "a", when: now - 1_000, summary: null, body: "x" },
        { from: "b", when: now - 2_000, summary: null, body: "y" },
        // older than 24h — excluded from the 24h traffic strip
        { from: "c", when: now - 90_000_000, summary: null, body: "z" },
      ],
      openThread: vi.fn(),
      openAgentBrief: vi.fn(),
    });
    if (contract.context.kind !== "traffic") throw new Error("wrong kind");
    expect(contract.context.countLabel).toBe("2 msgs · 24h");
    // No unread feed exists — the pill must not render invented counts.
    expect(contract.context.unreadLabel).toBeUndefined();
  });

  it("routes member Brief clicks to the agent brief", () => {
    const openAgentBrief = vi.fn();
    const contract = buildThreadBriefContract({
      thread: { name: "t", members: ["integrator"], lastAt: null },
      members: [
        {
          agentId: "a1",
          name: "integrator",
          sessionId: "s1",
          agent: "claude",
          role: null,
          presence: "offline",
          currentWork: null,
        },
      ],
      history: [],
      openThread: vi.fn(),
      openAgentBrief,
    });
    contract.members?.rows[0]?.openBrief?.();
    expect(openAgentBrief).toHaveBeenCalledWith("integrator");
  });

  it("projects busy members as running instead of offline", () => {
    const contract = buildThreadBriefContract({
      thread: { name: "t", members: ["integrator"], lastAt: null },
      members: [
        {
          agentId: "a1",
          name: "integrator",
          sessionId: "s1",
          agent: "claude",
          role: null,
          presence: "busy",
          currentWork: "handling a turn",
        },
      ],
      history: [],
      openThread: vi.fn(),
      openAgentBrief: vi.fn(),
    });

    expect(contract.members?.rows[0]?.presence).toBe("running");
  });

  it("searches thread history by author, summary and body", async () => {
    const contract = buildThreadBriefContract({
      thread: { name: "t", members: [], lastAt: null },
      members: [],
      history: [
        { from: "integrator", when: 5, summary: "gate green", body: "all clear" },
        { from: "watcher", when: 4, summary: null, body: "binding contract" },
      ],
      openThread: vi.fn(),
      openAgentBrief: vi.fn(),
    });
    const byAuthor = await contract.drilldown.search("integrator");
    expect(byAuthor.map((a) => a.name)).toEqual(["integrator"]);
    const byBody = await contract.drilldown.search("binding");
    expect(byBody.map((a) => a.name)).toEqual(["watcher"]);
    expect(await contract.drilldown.search("   ")).toEqual([]);
  });

  it("orders chronological (oldest-first) Gateway history newest-first for Latest, latestAt, and Earlier", () => {
    const base = Date.now() - 600_000;
    const chronological = [
      { messageId: "m1", from: "supervisor", when: base + 1_000, summary: "onboarding", body: "welcome" },
      { messageId: "m2", from: "linker", when: base + 2_000, summary: "second", body: "second body" },
      { messageId: "m3", from: "planner", when: base + 3_000, summary: "third", body: "third body" },
      { messageId: "m4", from: "checker", when: base + 4_000, summary: "fourth", body: "fourth body" },
      { messageId: "m5", from: "auditor", when: base + 5_000, summary: "fifth", body: "fifth body" },
      { messageId: "m6", from: "prober", when: base + 6_000, summary: "newest post", body: "newest body" },
    ];
    const contract = buildThreadBriefContract({
      thread: { name: "nexus-team", members: ["supervisor", "prober"], lastAt: base + 6_000 },
      members: [],
      history: chronological,
      openThread: vi.fn(),
      openAgentBrief: vi.fn(),
    });

    expect(contract.drilldown.latestAt).toBe(base + 6_000);
    expect(contract.drilldown.latest.map((post) => post.name)).toEqual([
      "prober",
      "auditor",
      "checker",
      "planner",
    ]);
    expect(contract.drilldown.history.initial[0]?.artifacts.map((post) => post.name)).toEqual([
      "linker",
      "supervisor",
    ]);
  });

  it("marks 24h traffic as capped when every post in the fetch window is within 24h", () => {
    const now = Date.now();
    const fullWindow = Array.from({ length: 200 }, (_, index) => ({
      messageId: `m${index}`,
      from: "planner",
      when: now - (200 - index) * 1_000,
      summary: null,
      body: `msg ${index}`,
    }));
    const contract = buildThreadBriefContract({
      thread: { name: "Nexus", members: ["planner"], lastAt: now },
      members: [],
      history: fullWindow,
      openThread: vi.fn(),
      openAgentBrief: vi.fn(),
    });
    if (contract.context.kind !== "traffic") throw new Error("wrong kind");
    expect(contract.context.countLabel).toBe("200+ msgs · 24h");
  });
});

describe("ThreadBrief component", () => {
  const snapshot = (
    gatewayUrl: string,
    overrides: Partial<NexusSnapshot> = {},
  ): NexusSnapshot => ({
    status: { configured: true, connected: true, gatewayUrl },
    threads: ["alpha", "beta"].map((name) => ({ name, members: [], lastAt: null })),
    members: [],
    runtimes: [],
    avatars: new Map(),
    conversationRevisions: {},
    errors: {},
    loading: false,
    ...overrides,
  });
  const rowA = {
    messageId: "m1",
    from: "approver",
    when: Date.now(),
    summary: "private alpha row",
    body: "private",
  };
  const rowB = {
    messageId: "m2",
    from: "checker",
    when: Date.now() + 1_000,
    summary: "fresh beta row",
    body: "beta body",
  };

  it("witness: retargeting the open brief never shows Alpha's posts in Beta", async () => {
    const history = vi.fn((name: string) =>
      name === "alpha" ? Promise.resolve([rowA]) : new Promise(() => {}),
    );
    const { ui } = makeUi({ snapshot: snapshot("https://a"), threadHistory: history });
    const view = render(<ThreadBrief ui={ui} name="alpha" />);
    await screen.findByText("private alpha row");
    view.rerender(<ThreadBrief ui={ui} name="beta" />);
    expect(history.mock.calls.map((c) => c[0])).toEqual(["alpha", "beta"]);
    expect(screen.queryByText("private alpha row")).toBeNull();
    // Loading state must never claim 0 msgs · 24h.
    expect(screen.queryByText("0 msgs · 24h")).toBeNull();
  });

  it("witness: same-name channel refresh cannot adopt a previous gateway's late history", async () => {
    let answer!: (rows: unknown[]) => void;
    const opts = {
      snapshot: snapshot("https://a"),
      threadHistory: vi.fn(() => new Promise((r) => (answer = r))),
    };
    const { ui } = makeUi(opts);
    const view = render(<ThreadBrief ui={ui} name="alpha" />);
    const answerA = answer;
    expect(opts.threadHistory).toHaveBeenCalledWith("alpha", 200, "https://a");
    opts.snapshot = snapshot("https://b");
    view.rerender(<ThreadBrief ui={ui} name="alpha" />);
    expect(opts.threadHistory).toHaveBeenCalledWith("alpha", 200, "https://b");
    await act(async () => answerA([rowA]));
    expect(screen.queryByText("private alpha row")).toBeNull();
  });

  it("loads fresh Beta after retargeting from Alpha and View opens Beta", async () => {
    let answerB!: (rows: unknown[]) => void;
    const history = vi.fn((name: string) =>
      name === "alpha"
        ? Promise.resolve([rowA])
        : new Promise((resolve) => {
            answerB = resolve;
          }),
    );
    const { ui, openConversation } = makeUi({
      snapshot: snapshot("https://a"),
      threadHistory: history,
    });
    const view = render(<ThreadBrief ui={ui} name="alpha" />);
    await screen.findByText("private alpha row");

    view.rerender(<ThreadBrief ui={ui} name="beta" />);
    expect(screen.queryByText("private alpha row")).toBeNull();

    await act(async () => answerB([rowB]));
    expect(await screen.findByText("fresh beta row")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "View" }));
    expect(openConversation).toHaveBeenCalledWith("thread", "beta");
  });

  it("View opens a channel with a matching durable thread ID and refuses deleted/missing-ID adoption", async () => {
    const opts = {
      snapshot: snapshot("https://a", {
        threads: [{ name: "beta", threadId: "thread-beta", members: [], lastAt: null }],
      }),
      threadHistory: vi.fn(async () => [rowB]),
    };
    const { ui, openConversation, notify } = makeUi(opts);
    render(<ThreadBrief ui={ui} name="beta" gatewayUrl="https://a" threadId="thread-beta" />);
    await screen.findByText("fresh beta row");
    fireEvent.click(screen.getByRole("button", { name: "View" }));
    expect(openConversation).toHaveBeenCalledTimes(1);

    // Deleting the channel or losing durable threadId proof refuses View.
    openConversation.mockReset();
    opts.snapshot = snapshot("https://a", {
      threads: [{ name: "beta", members: [], lastAt: null }],
    });
    act(() => {
      notify();
    });
    const viewBtn = screen.queryByRole("button", { name: "View" });
    if (viewBtn) fireEvent.click(viewBtn);
    expect(openConversation).not.toHaveBeenCalled();
  });

  it("refuses a tombstoned channel even while the previous same-ID roster row is retained", async () => {
    const { ui, openConversation } = makeUi({
      snapshot: snapshot("https://a", {
        threads: [{ name: "beta", threadId: "thread-beta", members: [], lastAt: null }],
      }),
      threadHistory: vi.fn(async () => [rowB]),
    });
    const deleted = vi.fn(() => false);
    ui.isThreadIncarnationDeleted = deleted;
    render(<ThreadBrief ui={ui} name="beta" gatewayUrl="https://a" threadId="thread-beta" />);
    await screen.findByText("fresh beta row");
    deleted.mockReturnValue(true);
    const viewBtn = screen.queryByRole("button", { name: "View" });
    if (viewBtn) fireEvent.click(viewBtn);
    expect(openConversation).not.toHaveBeenCalled();
  });

  it("refreshes the same channel on conversationRevisions and preserves labeled last-known data on transient refresh failure", async () => {
    const rowA2 = {
      messageId: "m3",
      from: "collaborator",
      when: Date.now() + 2_000,
      summary: "live revision post",
      body: "new post",
    };
    let call = 0;
    const opts = {
      snapshot: snapshot("https://a", { conversationRevisions: { "thread:alpha": 1 } }),
      threadHistory: vi.fn(() => {
        call += 1;
        if (call === 1) return Promise.resolve([rowA]);
        if (call === 2) return Promise.resolve([rowA, rowA2]);
        return Promise.reject(new Error("transient gateway timeout"));
      }),
    };
    const { ui, notify } = makeUi(opts);
    render(<ThreadBrief ui={ui} name="alpha" />);
    expect(await screen.findByText("private alpha row")).toBeTruthy();

    opts.snapshot = snapshot("https://a", { conversationRevisions: { "thread:alpha": 2 } });
    act(() => notify());
    expect(await screen.findByText("live revision post")).toBeTruthy();

    opts.snapshot = snapshot("https://a", { conversationRevisions: { "thread:alpha": 3 } });
    act(() => notify());
    await waitFor(() =>
      expect(screen.getByText(/last known/)).toBeTruthy(),
    );
    expect(screen.getByText("live revision post")).toBeTruthy();
  });

  it("renders initial history rejection as unavailable (never 0 msgs) and recovers on retry", async () => {
    let fail = true;
    const opts = {
      snapshot: snapshot("https://a", { conversationRevisions: { "thread:alpha": 1 } }),
      threadHistory: vi.fn(() =>
        fail ? Promise.reject(new Error("gateway down")) : Promise.resolve([rowA]),
      ),
    };
    const { ui, notify } = makeUi(opts);
    render(<ThreadBrief ui={ui} name="alpha" />);

    await waitFor(() =>
      expect(screen.getAllByText(/history unavailable/i).length).toBeGreaterThanOrEqual(1),
    );
    expect(screen.queryByText("0 msgs · 24h")).toBeNull();

    fail = false;
    opts.snapshot = snapshot("https://a", { conversationRevisions: { "thread:alpha": 2 } });
    act(() => notify());
    expect(await screen.findByText("private alpha row")).toBeTruthy();
    expect(screen.getByText("1 msgs · 24h")).toBeTruthy();
  });

  it("clears prior cards, search, and traffic immediately on disconnect or login change", async () => {
    const opts = {
      snapshot: snapshot("https://a", {
        status: {
          configured: true,
          connected: true,
          gatewayUrl: "https://a",
          localOperatorName: "Human Supervisor",
          writeAuthenticated: true,
        },
      }),
      threadHistory: vi.fn(() => Promise.resolve([rowA])),
    };
    const { ui, notify } = makeUi(opts);
    render(<ThreadBrief ui={ui} name="alpha" />);
    expect(await screen.findByText("private alpha row")).toBeTruthy();

    // Disconnect clears prior owner immediately.
    opts.snapshot = snapshot("https://a", {
      status: {
        configured: true,
        connected: false,
        gatewayUrl: "https://a",
        localOperatorName: "Human Supervisor",
        writeAuthenticated: true,
      },
    });
    act(() => notify());
    expect(screen.queryByText("private alpha row")).toBeNull();
    expect(screen.queryByText("0 msgs · 24h")).toBeNull();

    // Reconnect as a different principal re-fetches and does not reuse old cards while pending.
    let answerNewPrincipal!: (rows: (typeof rowB)[]) => void;
    opts.threadHistory.mockImplementationOnce(
      () => new Promise<(typeof rowB)[]>((resolve) => (answerNewPrincipal = resolve)),
    );
    opts.snapshot = snapshot("https://a", {
      status: {
        configured: true,
        connected: true,
        gatewayUrl: "https://a",
        localOperatorName: "Other Human",
        writeAuthenticated: true,
      },
    });
    act(() => notify());
    expect(screen.queryByText("private alpha row")).toBeNull();
    await act(async () => answerNewPrincipal([rowB]));
    expect(await screen.findByText("fresh beta row")).toBeTruthy();
  });

  it("renders newest posts with enabled View buttons, shows every channel member with neutral unreported presence, fetches 200 posts, and avoids fake hero labels", async () => {
    const now = Date.now();
    const chronological = [
      { messageId: "m1", from: "Human Supervisor", when: now - 60_000, summary: "oldest onboarding post", body: "welcome" },
      { messageId: "m2", from: "planner", when: now - 50_000, summary: "post two", body: "body two" },
      { messageId: "m3", from: "checker", when: now - 40_000, summary: "post three", body: "body three" },
      { messageId: "m4", from: "auditor", when: now - 30_000, summary: "post four", body: "body four" },
      { messageId: "m5", from: "prober", when: now - 10_000, summary: "brand new update", body: "body five" },
    ];
    const snapshot: NexusSnapshot = {
      status: {
        configured: true,
        connected: true,
        localOperatorName: "Human Supervisor",
      },
      threads: [
        {
          name: "nexus-team",
          members: ["Human Supervisor", "planner", "linker"],
          lastAt: now - 10_000,
        },
      ],
      members: [
        {
          agentId: "a_planner",
          name: "planner",
          sessionId: "s_planner",
          agent: "claude",
          role: "pm",
          presence: "online",
          currentWork: "coordinating",
        },
      ],
      runtimes: [],
      avatars: new Map(),
      conversationRevisions: {},
      errors: {},
      loading: false,
    };
    const { ui, threadHistory, openConversation, openAgentBrief } = makeUi({
      snapshot,
      threadHistory: vi.fn(async () => chronological),
    });

    render(<ThreadBrief ui={ui} name="nexus-team" />);

    await waitFor(() =>
      expect(screen.getByText("brand new update")).toBeTruthy(),
    );
    expect(threadHistory).toHaveBeenCalledWith("nexus-team", 200);

    // Hero must not invent Model: thread, Project: nexus, or Worktree: 3 members.
    expect(screen.queryByText("Model")).toBeNull();
    expect(screen.queryByText("Worktree")).toBeNull();
    expect(screen.queryByText("Project")).toBeNull();
    expect(screen.queryByText("thread")).toBeNull();

    // Latest tray starts with the newest post and has an enabled View button that opens the thread.
    const viewButtons = screen.getAllByRole("button", { name: "View" });
    expect(viewButtons.length).toBeGreaterThanOrEqual(4);
    for (const button of viewButtons) {
      expect((button as HTMLButtonElement).disabled).toBe(false);
    }
    fireEvent.click(viewButtons[0]!);
    expect(openConversation).toHaveBeenCalledWith("thread", "nexus-team");

    // Members tab shows all 3 channel members, with neutral unreported presence for non-roster names (Human Supervisor and linker).
    const membersTab = screen.getByRole("tab", { name: /Members\s*3/ });
    fireEvent.click(membersTab);
    expect(screen.getByText("Human Supervisor")).toBeTruthy();
    expect(screen.getByText("human")).toBeTruthy();
    expect(screen.getByText("planner")).toBeTruthy();
    expect(screen.getByText("linker")).toBeTruthy();

    const operatorRow = screen.getByText("Human Supervisor").closest(".lens-brief-member");
    const agentRow = screen.getByText("planner").closest(".lens-brief-member");
    const relayerRow = screen.getByText("linker").closest(".lens-brief-member");
    expect(operatorRow?.getAttribute("data-presence")).toBe("unknown");
    expect(relayerRow?.getAttribute("data-presence")).toBe("unknown");
    expect(agentRow?.getAttribute("data-presence")).toBe("online");

    // Only the live agent has an agent Brief action; clicking it routes to planner.
    const briefButtons = screen.getAllByRole("button", { name: "Brief" });
    expect(briefButtons).toHaveLength(1);
    fireEvent.click(briefButtons[0]!);
    expect(openAgentBrief).toHaveBeenCalledWith("planner");
  });

  it("refuses a recreated channel with the same name when captured threadId differs", () => {
    const history = vi.fn(async () => [
      { messageId: "m_new", from: "planner", when: 1_700_000_000, summary: null, body: "recreated channel secret" },
    ]);
    const { ui } = makeUi({
      snapshot: {
        status: { configured: true, connected: true, gatewayUrl: "https://a", writeAuthenticated: true },
        threads: [{ name: "ops", threadId: "th_recreated", members: ["planner"], lastAt: 1_700_000_000 }],
        members: [],
        conversationRevisions: {},
        dmThreads: [],
        runtimes: [],
        inbox: [],
        errors: {},
        loading: false,
      } as never,
      threadHistory: history,
    });
    render(<ThreadBrief ui={ui} name="ops" gatewayUrl="https://a" threadId="th_original" />);
    expect(history).not.toHaveBeenCalled();
    expect(screen.queryByText("recreated channel secret")).toBeNull();
  });

  it("paints cached channel entries synchronously before background sync resolves", async () => {
    let resolveSync!: (rows: unknown[]) => void;
    const threadHistory = vi.fn(
      () => new Promise<unknown[]>((resolve) => { resolveSync = resolve; }),
    );
    const { ui } = makeUi({
      snapshot: {
        status: { connected: true, configured: true, gatewayUrl: "http://127.0.0.1:4100", writeAuthenticated: true },
        threads: [{ name: "egregore-nexus", members: ["planner"], lastAt: 2_000 }],
        members: [],
        runtimes: [],
        avatars: {},
        conversationRevisions: {},
        errors: {},
        loading: false,
        sourceEpoch: 1,
        rosterEpoch: 1,
      } as unknown as NexusSnapshot,
      threadHistory,
    });
    (ui as unknown as { peekChannelEntries: (name: string, gw: string) => unknown[] }).peekChannelEntries = () => [
      { messageId: "m_1", from: "planner", when: 1_000, summary: null, body: "Cached hello" },
    ];

    render(<ThreadBrief ui={ui} name="egregore-nexus" gatewayUrl="http://127.0.0.1:4100" />);
    // Immediately painted from cache while sync promise is still pending.
    expect(screen.getByText("Cached hello")).toBeTruthy();

    await act(async () => {
      resolveSync([
        { messageId: "m_1", from: "planner", when: 1_000, summary: null, body: "Cached hello" },
        { messageId: "m_2", from: "runner", when: 2_000, summary: null, body: "Fresh update" },
      ]);
    });
    await waitFor(() => expect(screen.getByText("Fresh update")).toBeTruthy());
  });
});
