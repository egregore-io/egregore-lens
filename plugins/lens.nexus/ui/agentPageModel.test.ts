import { describe, expect, it } from "vitest";
import {
  AGENT_PAGE_GROUPS,
  mapProfileTabToSection,
  selectAgentPageSummary,
  type AgentPageInputs,
} from "./agentPageModel";

function makeInputs(over: Partial<AgentPageInputs> = {}): AgentPageInputs {
  return {
    agent: {
      agentId: "agent-harbor",
      sessionId: "sess-harbor",
      node: null,
      name: "Harbor",
      avatarSeed: "Harbor",
      harness: "claude",
      currentWork: "Draws the pages for agents and jobs",
      remote: false,
      offline: false,
      status: { tone: "working", label: "Working", workingSince: null },
      signInRequired: false,
      canOpenProfile: true,
    },
    roleLabel: "Builds the screens",
    currentProjectName: "Lens",
    modelControl: {
      modelId: "claude-opus-4-6",
      modelLabel: "Opus 4.6",
      effortLabel: "High",
      autoApprove: "ask",
      compactionLabel: null,
      compactionActive: false,
      canCompact: true,
      compactState: "idle",
    },
    sessionMeta: {
      harness: "claude",
      harnessName: "Claude",
      transport: "pty",
      cwd: "/work/lens",
      startedAt: Date.now() - 3600_000,
      lastHeartbeatAt: Date.now() - 4000,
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
      skillsCount: 5,
      totalSkillsCount: 24,
      toolsCount: 12,
      totalToolsCount: 40,
      mcpsCount: 2,
      totalMcpsCount: 5,
      attentionMcpsCount: 0,
      nextBootRequired: false,
      readOnly: false,
      hubReadOnly: false,
    },
    topSkillNames: ["review", "tokens", "design"],
    activeToolServerNames: ["GitHub", "Linear"],
    standingRules: "Short, plain words.\nAlways verify before hand-in.",
    account: {
      status: "ready",
      accountLabel: "Personal",
      windows: [{ label: "Week", weekly: true, percentLeft: 62, resetsAt: null }],
      stale: false,
    },
    runningAccount: {
      kind: "named",
      runningName: "Personal",
      percentLeft: 62,
      nextStartName: null,
    },
    access: {
      mode: { label: "Approval mode", value: "Ask me first", flag: null },
      autoApprove: null,
      folders: [
        { path: "/work/lens", kind: "workspace", mode: "rw", locked: false },
        { path: "/docs", kind: "extra", mode: "r", locked: false },
      ],
      network: [{ name: "Open", on: true }],
      hooks: { nexus: ["bridge"], own: [] },
      plugins: [],
      rules: null,
      notice: null,
    },
    memberships: [
      {
        projectId: "p-lens",
        name: "Lens",
        roleId: "builder",
        joinedAt: null,
        current: true,
      },
    ],
    endedSessions: [
      {
        agentId: "agent-harbor",
        runtimeId: "sess-old-1",
        harness: "claude",
        active: false,
        startedAt: 1000,
        stoppedAt: 2000,
      } as AgentPageInputs["endedSessions"][number],
    ],
    endedSessionsStatus: "ready",
    files: [],
    waiting: [],
    timeline: [],
    activityPoints: [
      { start: "2026-01-01T10:00:00Z", count: 4 },
      { start: "2026-01-01T11:00:00Z", count: 9 },
    ],
    ramCurrentBytes: 3.6 * 1024 ** 3,
    ramPeakBytes: 4.1 * 1024 ** 3,
    ramLimitMaxBytes: 9 * 1024 ** 3,
    compacting: false,
    compactingWaitingCount: 0,
    ...over,
  };
}

describe("agentPageModel", () => {
  it("projects the 4 grouped headings, readable harness name, section summaries, and 42h total", () => {
    expect(AGENT_PAGE_GROUPS.map((g) => g.title)).toEqual([
      "How it works",
      "What it can do",
      "Itself",
      "To look back",
    ]);

    const summary = selectAgentPageSummary(makeInputs());
    expect(summary.harnessName).toBe("Claude Code");
    expect(summary.subtitleLine).toBe("Builds the screens, Lens");
    expect(summary.runningAccountLabel).toBe("Personal · 62% left");
    expect(summary.totalMessages42h).toBe(13);
    expect(summary.sections.run.summary).toBe("Claude Code, Opus 4.6");
    expect(summary.sections.ram.summary).toBe("3.6 GB of 9 GB");
    expect(summary.sections.ram.ramPercent).toBe(40);
    expect(summary.sections.projects.summary).toBe("Lens");
    expect(summary.sections.skills.summary).toBe("5 of 24, with review, tokens, design");
    expect(summary.sections.tools.summary).toBe("12 from GitHub and Linear");
    expect(summary.sections.access.summary).toBe("1 folder, 1 only to read");
    expect(summary.sections.rules.summary).toBe("Short, plain words.");
    expect(summary.sections.sessions.summary).toBe("1 earlier one");
    expect(summary.sections.id.summary).toBe("This computer");
  });

  it("handles signed-out, compacting, and offline remote read-only sections honestly", () => {
    const signedOut = selectAgentPageSummary(
      makeInputs({
        agent: {
          ...makeInputs().agent,
          signInRequired: true,
          status: { tone: "sign_in", label: "Sign-in required", workingSince: null },
        },
      }),
    );
    expect(signedOut.showSignInPrimary).toBe(true);
    expect(signedOut.statusLabel).toBe("Signed out");
    expect(signedOut.showRestartAndStop).toBe(false);

    const compacting = selectAgentPageSummary(
      makeInputs({ compacting: true, compactingWaitingCount: 2 }),
    );
    expect(compacting.statusLabel).toBe("Compacting");
    expect(compacting.headline).toContain("2 messages wait");

    const remoteOff = selectAgentPageSummary(
      makeInputs({
        agent: {
          ...makeInputs().agent,
          node: "other-computer",
          remote: true,
          offline: true,
          status: { tone: "offline", label: "Not reachable", workingSince: null },
        },
      }),
    );
    expect(remoteOff.headline).toBe("other-computer is not reachable right now.");
    expect(remoteOff.activityUnavailableReason).toBe("is kept on other-computer");
    expect(remoteOff.sections.run.readOnlyNotice).toContain("other-computer cannot be reached");
    expect(remoteOff.sections.now.readOnlyNotice).toBeNull();
  });

  it("maps legacy profile tabs to Deco section keys", () => {
    expect(mapProfileTabToSection("overview")).toBeNull();
    expect(mapProfileTabToSection("activity")).toBe("now");
    expect(mapProfileTabToSection("projects")).toBe("projects");
    expect(mapProfileTabToSection("skills")).toBe("skills");
    expect(mapProfileTabToSection("tools")).toBe("tools");
    expect(mapProfileTabToSection("access")).toBe("access");
    expect(mapProfileTabToSection("ram")).toBe("ram");
  });

  it("formats raw model IDs cleanly and avoids idle filler headline when working without currentWork", () => {
    const withStep = selectAgentPageSummary(
      makeInputs({
        agent: {
          ...makeInputs().agent,
          currentWork: null,
          status: { tone: "working", label: "Working", workingSince: null },
        },
        currentStep: "Running the token checks",
        modelControl: {
          ...makeInputs().modelControl,
          modelLabel: "claude-opus-4-6",
        },
      }),
    );
    expect(withStep.headline).toBe("Running the token checks");
    expect(withStep.modelDisplayLabel).toBe("Opus 4.6");
    expect(withStep.sections.run.summary).toBe("Claude Code, Opus 4.6");

    const withLastAsk = selectAgentPageSummary(
      makeInputs({
        agent: {
          ...makeInputs().agent,
          currentWork: null,
          status: { tone: "working", label: "Working", workingSince: null },
        },
        currentStep: null,
        timeline: [
          {
            id: "ev-1",
            kind: "you",
            when: 1000,
            title: "Check the layout on narrow panes\nwith extra lines",
            detail: null,
            actor: null,
            filePath: null,
            fileAction: null,
          },
        ],
      }),
    );
    expect(withLastAsk.headline).toBe("Check the layout on narrow panes");

    const workingSilent = selectAgentPageSummary(
      makeInputs({
        agent: {
          ...makeInputs().agent,
          currentWork: null,
          status: { tone: "working", label: "Working", workingSince: null },
        },
        currentStep: null,
        timeline: [],
      }),
    );
    expect(workingSilent.headline).toBe("");

    const idleAgent = selectAgentPageSummary(
      makeInputs({
        agent: {
          ...makeInputs().agent,
          currentWork: null,
          status: { tone: "idle", label: "Idle", workingSince: null },
        },
      }),
    );
    expect(idleAgent.headline).toBe("Nothing to do right now.");
  });

  it("keeps loading, empty, and failed distinct across section summaries", () => {
    const loading = selectAgentPageSummary(
      makeInputs({
        grants: { ...makeInputs().grants, status: "loading" },
        standingRules: "",
        memberships: [],
        projectsStatus: "loading",
        access: null,
        accessStatus: "loading",
        endedSessions: [],
        endedSessionsStatus: "loading",
        ramCurrentBytes: null,
        ramStatus: "loading",
        agent: { ...makeInputs().agent, currentWork: null },
        timeline: [],
        timelineStatus: "loading",
      }),
    );
    expect(loading.sections.rules.loading).toBe(true);
    expect(loading.sections.rules.summary).toBe("");
    expect(loading.sections.projects.loading).toBe(true);
    expect(loading.sections.projects.summary).toBe("");
    expect(loading.sections.skills.loading).toBe(true);
    expect(loading.sections.tools.loading).toBe(true);
    expect(loading.sections.access.loading).toBe(true);
    expect(loading.sections.ram.loading).toBe(true);
    expect(loading.sections.sessions.loading).toBe(true);
    expect(loading.sections.now.loading).toBe(true);

    const failed = selectAgentPageSummary(
      makeInputs({
        grants: { ...makeInputs().grants, status: "unavailable" },
        standingRules: "",
        memberships: [],
        projectsStatus: "unavailable",
        access: null,
        accessStatus: "unavailable",
        endedSessions: [],
        endedSessionsStatus: "unavailable",
        ramCurrentBytes: null,
        ramStatus: "unavailable",
        agent: { ...makeInputs().agent, currentWork: null },
        timeline: [],
        timelineStatus: "unavailable",
      }),
    );
    expect(failed.sections.rules.failed).toBe(true);
    expect(failed.sections.rules.summary).toBe("Could not read");
    expect(failed.sections.projects.failed).toBe(true);
    expect(failed.sections.projects.summary).toBe("Could not read");
    expect(failed.sections.skills.failed).toBe(true);
    expect(failed.sections.access.failed).toBe(true);
    expect(failed.sections.ram.failed).toBe(true);
    expect(failed.sections.sessions.failed).toBe(true);
    expect(failed.sections.now.failed).toBe(true);

    const empty = selectAgentPageSummary(
      makeInputs({
        grants: { ...makeInputs().grants, status: "ready", skillsCount: 0, totalSkillsCount: 0, toolsCount: 0 },
        topSkillNames: [],
        activeToolServerNames: [],
        standingRules: "",
        memberships: [],
        projectsStatus: "ready",
        endedSessions: [],
        endedSessionsStatus: "ready",
      }),
    );
    expect(empty.sections.rules.loading).toBe(false);
    expect(empty.sections.rules.failed).toBe(false);
    expect(empty.sections.rules.summary).toBe("None yet");
    expect(empty.sections.projects.summary).toBe("None");
    expect(empty.sections.sessions.summary).toBe("No earlier ones");
  });
});
