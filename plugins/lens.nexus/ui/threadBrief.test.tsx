// @vitest-environment jsdom
import {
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
  const store = {
    getSnapshot: () => overrides.snapshot,
    subscribe: () => () => {},
    threadHistory,
    refresh,
  } as unknown as NexusStore;
  const ui = {
    store,
    openConversation,
    openAgentBrief,
  } as unknown as NexusUi;
  return { ui, threadHistory, openConversation, openAgentBrief, refresh };
}

describe("buildThreadBriefContract", () => {
  it("maps a Nexus thread to the shared session brief contract", () => {
    const openThread = vi.fn();
    const openAgentBrief = vi.fn();
    const contract = buildThreadBriefContract({
      thread: {
        name: "egregore-nexus",
        members: ["hugo", "bianca"],
        lastAt: Date.now() - 40_000,
      },
      members: [
        {
          agentId: "a1",
          name: "hugo",
          sessionId: "s1",
          agent: "claude",
          role: "lead",
          presence: "online",
          currentWork: "gate re-run green",
        },
      ],
      history: [
        {
          from: "hugo",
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
    expect(contract.members?.rows[0]?.name).toBe("hugo");
    expect(contract.drilldown.latest[0]?.name).toBe("hugo");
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
      thread: { name: "t", members: ["hugo"], lastAt: null },
      members: [
        {
          agentId: "a1",
          name: "hugo",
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
    expect(openAgentBrief).toHaveBeenCalledWith("hugo");
  });

  it("projects busy members as running instead of offline", () => {
    const contract = buildThreadBriefContract({
      thread: { name: "t", members: ["hugo"], lastAt: null },
      members: [
        {
          agentId: "a1",
          name: "hugo",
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
        { from: "hugo", when: 5, summary: "gate green", body: "all clear" },
        { from: "iris", when: 4, summary: null, body: "binding contract" },
      ],
      openThread: vi.fn(),
      openAgentBrief: vi.fn(),
    });
    const byAuthor = await contract.drilldown.search("hugo");
    expect(byAuthor.map((a) => a.name)).toEqual(["hugo"]);
    const byBody = await contract.drilldown.search("binding");
    expect(byBody.map((a) => a.name)).toEqual(["iris"]);
    expect(await contract.drilldown.search("   ")).toEqual([]);
  });

  it("orders chronological (oldest-first) Gateway history newest-first for Latest, latestAt, and Earlier", () => {
    const base = Date.now() - 600_000;
    const chronological = [
      { messageId: "m1", from: "earl", when: base + 1_000, summary: "onboarding", body: "welcome" },
      { messageId: "m2", from: "ray", when: base + 2_000, summary: "second", body: "second body" },
      { messageId: "m3", from: "trisha", when: base + 3_000, summary: "third", body: "third body" },
      { messageId: "m4", from: "bob", when: base + 4_000, summary: "fourth", body: "fourth body" },
      { messageId: "m5", from: "paul", when: base + 5_000, summary: "fifth", body: "fifth body" },
      { messageId: "m6", from: "vega", when: base + 6_000, summary: "newest post", body: "newest body" },
    ];
    const contract = buildThreadBriefContract({
      thread: { name: "nexus-team", members: ["earl", "vega"], lastAt: base + 6_000 },
      members: [],
      history: chronological,
      openThread: vi.fn(),
      openAgentBrief: vi.fn(),
    });

    expect(contract.drilldown.latestAt).toBe(base + 6_000);
    expect(contract.drilldown.latest.map((post) => post.name)).toEqual([
      "vega",
      "paul",
      "bob",
      "trisha",
    ]);
    expect(contract.drilldown.history.initial[0]?.artifacts.map((post) => post.name)).toEqual([
      "ray",
      "earl",
    ]);
  });

  it("marks 24h traffic as capped when every post in the fetch window is within 24h", () => {
    const now = Date.now();
    const fullWindow = Array.from({ length: 200 }, (_, index) => ({
      messageId: `m${index}`,
      from: "trisha",
      when: now - (200 - index) * 1_000,
      summary: null,
      body: `msg ${index}`,
    }));
    const contract = buildThreadBriefContract({
      thread: { name: "Nexus", members: ["trisha"], lastAt: now },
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
  it("renders newest posts with enabled View buttons, shows every channel member including Earl, fetches 200 posts, and avoids fake hero labels", async () => {
    const now = Date.now();
    const chronological = [
      { messageId: "m1", from: "Earl Tan", when: now - 60_000, summary: "oldest onboarding post", body: "welcome" },
      { messageId: "m2", from: "trisha", when: now - 50_000, summary: "post two", body: "body two" },
      { messageId: "m3", from: "bob", when: now - 40_000, summary: "post three", body: "body three" },
      { messageId: "m4", from: "paul", when: now - 30_000, summary: "post four", body: "body four" },
      { messageId: "m5", from: "vega", when: now - 10_000, summary: "brand new update", body: "body five" },
    ];
    const snapshot: NexusSnapshot = {
      status: {
        configured: true,
        connected: true,
        localOperatorName: "Earl Tan",
      },
      threads: [
        {
          name: "nexus-team",
          members: ["Earl Tan", "trisha", "ray"],
          lastAt: now - 10_000,
        },
      ],
      members: [
        {
          agentId: "a_trisha",
          name: "trisha",
          sessionId: "s_trisha",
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

    // Members tab shows all 3 channel members, including Earl Tan (human) and ray (offline).
    const membersTab = screen.getByRole("tab", { name: /Members\s*3/ });
    fireEvent.click(membersTab);
    expect(screen.getByText("Earl Tan")).toBeTruthy();
    expect(screen.getByText("human")).toBeTruthy();
    expect(screen.getByText("trisha")).toBeTruthy();
    expect(screen.getByText("ray")).toBeTruthy();

    // Only the live agent has an agent Brief action; clicking it routes to trisha.
    const briefButtons = screen.getAllByRole("button", { name: "Brief" });
    expect(briefButtons).toHaveLength(1);
    fireEvent.click(briefButtons[0]!);
    expect(openAgentBrief).toHaveBeenCalledWith("trisha");
  });
});
