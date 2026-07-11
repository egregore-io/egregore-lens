// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { buildThreadBriefContract } from "./threadBrief";

describe("buildThreadBriefContract", () => {
  it("maps a Nexus thread to the shared session brief contract", () => {
    const openThread = vi.fn();
    const openAgentBrief = vi.fn();
    const contract = buildThreadBriefContract({
      thread: {
        name: "egregore-nexus",
        members: ["harbor", "bianca"],
        lastAt: Date.now() - 40_000,
      },
      members: [
        {
          agentId: "a1",
          name: "harbor",
          sessionId: "s1",
          agent: "claude",
          role: "lead",
          presence: "online",
          currentWork: "gate re-run green",
        },
      ],
      history: [
        {
          from: "harbor",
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
    expect(contract.members?.rows[0]?.name).toBe("harbor");
    expect(contract.drilldown.latest[0]?.name).toBe("harbor");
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
      thread: { name: "t", members: ["harbor"], lastAt: null },
      members: [
        {
          agentId: "a1",
          name: "harbor",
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
    expect(openAgentBrief).toHaveBeenCalledWith("harbor");
  });

  it("projects busy members as running instead of offline", () => {
    const contract = buildThreadBriefContract({
      thread: { name: "t", members: ["harbor"], lastAt: null },
      members: [
        {
          agentId: "a1",
          name: "harbor",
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
        { from: "harbor", when: 5, summary: "gate green", body: "all clear" },
        { from: "indigo", when: 4, summary: null, body: "binding contract" },
      ],
      openThread: vi.fn(),
      openAgentBrief: vi.fn(),
    });
    const byAuthor = await contract.drilldown.search("harbor");
    expect(byAuthor.map((a) => a.name)).toEqual(["harbor"]);
    const byBody = await contract.drilldown.search("binding");
    expect(byBody.map((a) => a.name)).toEqual(["indigo"]);
    expect(await contract.drilldown.search("   ")).toEqual([]);
  });
});
