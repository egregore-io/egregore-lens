import { describe, expect, it } from "vitest";
import {
  filterBriefTimeline,
  mapLegacyBriefTabToSubview,
  selectBriefSummary,
  type AgentBriefInputs,
} from "./agentBriefModel";
import type { AgentTimelineEventFact } from "./agentSessionFacts";

function makeInputs(over: Partial<AgentBriefInputs> = {}): AgentBriefInputs {
  return {
    agent: {
      agentId: "agent-harbor",
      sessionId: "sess-harbor",
      node: null,
      name: "Harbor",
      avatarSeed: "Harbor",
      harness: "Codex",
      currentWork: "Checking token cascade",
      remote: false,
      offline: false,
      status: { tone: "working", label: "Working", workingSince: null },
      signInRequired: false,
      canOpenProfile: true,
    },
    context: {
      kind: "observed",
      usedPercent: 64,
      warning: false,
      remainingLabel: "36% remaining",
      tokensLabel: "128k of 200k tokens",
    },
    files: [
      { id: "f1", name: "Brief.tsx", path: "src/Brief.tsx", action: "created" },
      { id: "f2", name: "brief.css", path: "src/brief.css", action: "edited" },
      { id: "f3", name: "notes.md", path: "docs/notes.md", action: "read" },
    ],
    helpers: [
      { id: "h1", name: "Atlas", task: "Inspecting selectors", model: "flash", startedAt: 1_000 },
    ],
    inbox: {
      known: true,
      count: 2,
      unreadCount: 1,
      preview: "Beacon: Ready for review",
    },
    waiting: [
      { id: "w1", kind: "queued", summary: "Run full build next", detail: "Queued" },
    ],
    timeline: [
      {
        id: "t1",
        kind: "you",
        when: new Date(2025, 0, 1, 15, 40).getTime(),
        title: "Build the right rail brief",
        detail: null,
        actor: "You",
        filePath: null,
        fileAction: null,
      },
      {
        id: "t2",
        kind: "file",
        when: new Date(2025, 0, 1, 15, 58).getTime(),
        title: "Brief.tsx",
        detail: "Made",
        actor: null,
        filePath: "src/Brief.tsx",
        fileAction: "created",
      },
      {
        id: "t3",
        kind: "message",
        when: new Date(2025, 0, 1, 16, 2).getTime(),
        title: "Ready for review",
        detail: "dm",
        actor: "Beacon",
        filePath: null,
        fileAction: null,
      },
    ],
    modelControl: {
      modelId: "gpt-5",
      modelLabel: "GPT-5",
      effortLabel: "High",
      autoApprove: "ask",
      compactionLabel: null,
      compactionActive: false,
      canCompact: true,
      compactState: "idle",
    },
    sessionMeta: {
      harness: "codex",
      harnessName: "Codex",
      transport: "pty",
      cwd: "/work/lens",
      startedAt: new Date(2025, 0, 1, 13, 38).getTime(),
      lastHeartbeatAt: new Date(2025, 0, 1, 16, 12).getTime(),
      runtimeCount: 1,
      capabilities: ["compact"],
      isPinned: false,
      operatorStopped: false,
      runtimeStopped: false,
      connectionReason: null,
      canOpenTerminal: true,
      canStop: true,
      canEnd: true,
      canRestart: true,
    },
    grants: {
      status: "ready",
      skillsCount: 6,
      totalSkillsCount: 24,
      toolsCount: 18,
      totalToolsCount: 40,
      mcpsCount: 3,
      totalMcpsCount: 5,
      attentionMcpsCount: 1,
      nextBootRequired: true,
      readOnly: false,
      hubReadOnly: false,
    },
    runningAccount: { kind: "named", runningName: "Personal", percentLeft: 74, nextStartName: "Work" },
    ...over,
  };
}

describe("agentBriefModel", () => {
  it("projects non-empty live rows, tiles, the account and what happened", () => {
    const summary = selectBriefSummary(makeInputs());
    expect(summary.headline).toBe("Checking token cascade");
    expect(summary.subtitleLine).toBe("Codex, this computer");
    expect(summary.liveRows.map((row) => [row.id, row.label, row.detail])).toEqual([
      ["help", "1 help it", "Atlas"],
      ["files", "2 files", "Brief.tsx"],
      ["msgs", "2 from others", "Beacon: Ready for review"],
    ]);
    expect(summary.tiles).toEqual({ modelValue: "GPT-5", thinksValue: "High", asksValue: "First" });
    expect(summary.account).toEqual({ text: "Personal · 74% left", nextStart: "next start: Work" });
    expect(summary.showNextBootNotice).toBe(true);
    expect(summary.compact).toEqual({
      available: true,
      busy: false,
      uncertain: false,
      label: "Make room",
    });
    expect(summary.happenedDetail).toBe("3 things since 15:40");
  });

  it("names the work and the model the way a person would", () => {
    const base = makeInputs();
    const working = {
      ...base,
      agent: { ...base.agent, currentWork: null, status: { ...base.agent.status, tone: "working" as const } },
      modelControl: { ...base.modelControl, modelId: "claude-opus-5-6", modelLabel: "claude-opus-5-6" },
    };
    const step = selectBriefSummary({ ...working, currentStep: "Run the header tests" });
    expect(step.headline).toBe("Run the header tests");
    expect(step.tiles.modelValue).toBe("Opus 5.6");
    const asked = [{ id: "you:1", kind: "you" as const, when: 1, title: "Make the brief like the drawing\nplease", detail: null, actor: "You", filePath: null, fileAction: null }];
    expect(selectBriefSummary({ ...working, currentStep: null, timeline: asked }).headline).toBe("Make the brief like the drawing");
    expect(selectBriefSummary({ ...working, currentStep: null, timeline: [] }).headline).toBe("");
  });

  it("omits empty live rows and reports honest fallback copy when offline or unreported", () => {
    const summary = selectBriefSummary(
      makeInputs({
        agent: {
          agentId: "agent-harbor",
          sessionId: "sess-harbor",
          node: "builder",
          name: "Harbor",
          avatarSeed: "Harbor",
          harness: "Codex",
          currentWork: null,
          remote: true,
          offline: true,
          status: { tone: "offline", label: "Not reachable", workingSince: null },
          signInRequired: false,
          canOpenProfile: true,
        },
        files: [],
        helpers: [{ id: "h1", name: "Atlas", startedAt: 1_000 }],
        inbox: { known: true, count: 0, unreadCount: 0, preview: null },
        waiting: [],
        timeline: [],
        modelControl: {
          modelId: null,
          modelLabel: null,
          effortLabel: null,
          autoApprove: "unavailable",
          compactionLabel: null,
          compactionActive: false,
          canCompact: true,
          compactState: "idle",
        },
        grants: {
          status: "loading",
          skillsCount: 0,
          totalSkillsCount: 0,
          toolsCount: 0,
          totalToolsCount: 0,
          mcpsCount: 0,
          totalMcpsCount: 0,
          attentionMcpsCount: 0,
          nextBootRequired: false,
          readOnly: true,
          hubReadOnly: true,
        },
        runningAccount: undefined,
      }),
    );

    expect(summary.liveRows).toEqual([]);
    expect(summary.staleReadings).toBe(true);
    expect(summary.headline).toBe("builder cannot be reached.");
    expect(summary.compact.available).toBe(false);
    expect(summary.tiles.modelValue).toBe("Unknown");
    expect(summary.tiles.thinksValue).toBe("Unknown");
    expect(summary.tiles.asksValue).toBe("Unavailable");
    expect(summary.account.text).toBe("Not known yet");
    expect(summary.happenedDetail).toBeNull();
  });

  it("maps legacy brief tabs to subviews and filters timeline events", () => {
    expect(mapLegacyBriefTabToSubview("overview")).toBeNull();
    expect(mapLegacyBriefTabToSubview("drilldown")).toBeNull();
    expect(mapLegacyBriefTabToSubview("artifacts")).toBe("files");
    expect(mapLegacyBriefTabToSubview("usage")).toBe("use");
    expect(mapLegacyBriefTabToSubview("session")).toBe("ses");
    expect(mapLegacyBriefTabToSubview("details")).toBe("ses");
    expect(mapLegacyBriefTabToSubview("controls")).toBe("ctl");
    expect(mapLegacyBriefTabToSubview("skills")).toBe("skills");
    expect(mapLegacyBriefTabToSubview("access")).toBe("access");

    const events: AgentTimelineEventFact[] = makeInputs().timeline as AgentTimelineEventFact[];
    expect(filterBriefTimeline(events, "all")).toHaveLength(3);
    expect(filterBriefTimeline(events, "you").map((e) => e.id)).toEqual(["t1"]);
    expect(filterBriefTimeline(events, "files").map((e) => e.id)).toEqual(["t2"]);
    expect(filterBriefTimeline(events, "others").map((e) => e.id)).toEqual(["t3"]);
  });
});
