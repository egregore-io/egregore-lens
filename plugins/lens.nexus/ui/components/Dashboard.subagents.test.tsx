// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NexusSnapshot } from "../store";
import type { NexusUi } from "../runtime";
import { makeDashboard } from "./Dashboard";
import { AgentsGrid } from "./AgentsGrid";

afterEach(cleanup);

function makeUi(snapshot: NexusSnapshot) {
  const ui = {
    store: {
      getSnapshot: () => snapshot,
      subscribe: () => () => {},
      refresh: vi.fn(),
    },
    ctx: {
      backend: {
        invoke: vi.fn().mockResolvedValue({ loops: [], candidates: [] }),
      },
      nav: { openSurface: vi.fn() },
      fail: vi.fn(),
    },
    showFirstBootWizard: () => false,
    dismissFirstBoot: vi.fn(),
    onIdentityChange: () => () => {},
    needsFirstBoot: () => false,
    openConversation: vi.fn(),
    openAgentSession: vi.fn(),
  } as unknown as NexusUi;
  return ui;
}

describe("Nexus Dashboard & AgentsGrid subagents", () => {
  it("shows machine total pill on dashboard and per-agent badge on AgentsGrid cards", () => {
    const now = Date.now();
    const snapshot: NexusSnapshot = {
      status: { configured: true, connected: true, writeAuthenticated: true, gatewayUrl: "http://127.0.0.1:4551" },
      threads: [],
      members: [
        {
          agentId: "a_alpha",
          name: "Alpha",
          sessionId: "s_alpha",
          agent: "claude",
          role: "lead",
          presence: "online",
          currentWork: null,
        },
        {
          agentId: "a_bravo",
          name: "Bravo",
          sessionId: "s_bravo",
          agent: "codex",
          role: null,
          presence: "busy",
          currentWork: "Testing",
        },
      ],
      // Live gateway runtime rows omit `name` and match by agentId/runtimeId.
      runtimes: [
        {
          agentId: "a_alpha",
          runtimeId: "s_alpha",
          active: true,
          presence: "online",
          harness: "claude",
          transport: "pty",
          subagents: [
            {
              id: "sub-1",
              who: "planner",
              task: "Draft spec",
              model: "claude-sonnet-4-5",
              startedAt: now - 12_000,
              live: true,
            },
          ],
        },
        {
          agentId: "a_bravo",
          runtimeId: "s_bravo",
          active: true,
          presence: "busy",
          harness: "codex",
          transport: "codex-appserver",
          subagents: [
            {
              id: "sub-2",
              who: "runner",
              task: "Run suite",
              startedAt: now - 5_000,
              live: true,
            },
          ],
        },
      ],
      avatars: new Map(),
      conversationRevisions: {},
      errors: {},
      loading: false,
    };

    const ui = makeUi(snapshot);
    const Dashboard = makeDashboard(ui);
    render(
      <Dashboard
        params={{}}
        active
        updateParams={vi.fn()}
      />,
    );

    const machineTrigger = screen.getByTestId("nexus-dashboard-subagents");
    expect(machineTrigger.textContent).toBe("2 subagents running");

    fireEvent.click(machineTrigger);
    expect(screen.getByText("Alpha")).toBeTruthy();
    expect(screen.getByText("Bravo")).toBeTruthy();
    expect(screen.getByText("planner")).toBeTruthy();
    expect(screen.getByText("runner")).toBeTruthy();
    expect(screen.getByText("claude-sonnet-4-5")).toBeTruthy();

    cleanup();
    render(<AgentsGrid ui={ui} />);
    const advisorBadge = screen.getByTestId("nexus-agent-card-subagents-Alpha");
    expect(advisorBadge.textContent).toBe("1 subagent running");
    fireEvent.click(advisorBadge);
    expect(screen.getByText("Draft spec")).toBeTruthy();
  });

  it("hides machine total when zero subagents are running", () => {
    const ui = makeUi({
      status: { configured: true, connected: true, writeAuthenticated: true },
      threads: [],
      members: [],
      runtimes: [],
      avatars: new Map(),
      conversationRevisions: {},
      errors: {},
      loading: false,
    });
    const Dashboard = makeDashboard(ui);
    render(<Dashboard params={{}} active updateParams={vi.fn()} />);
    expect(screen.queryByTestId("nexus-dashboard-subagents")).toBeNull();
  });
});
