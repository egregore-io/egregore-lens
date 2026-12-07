// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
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
    const popover = screen.getByRole("dialog");
    expect(within(popover).getByText("Alpha")).toBeTruthy();
    expect(within(popover).getByText("Bravo")).toBeTruthy();
    expect(within(popover).getByText("planner")).toBeTruthy();
    expect(within(popover).getByText("runner")).toBeTruthy();
    expect(within(popover).getByText("claude-sonnet-4-5")).toBeTruthy();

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

  it("renders Nexus Bus dashboard with Recurring jobs inline toggle, All jobs door, and Nexus Settings with truthful No reading + real Restart now", async () => {
    const runAgentLifecycleAction = vi.fn(async () => null);
    const invoke = vi.fn(async (verb: string) => {
      if (verb === "loops_list") {
        return {
          loops: [
            {
              id: "job-1",
              name: "branch-hygiene",
              kind: "reminder",
              command: "Check stale branches",
              target: "triage",
              delivery: "quiet",
              schedule: "hourly",
              enabled: true,
              made_by: "operator",
              project: "lens",
              scheduler: "systemd",
              unit: "lens-nexus-loop-branch-hygiene.timer",
              origin: "managed",
              result: "ok",
              last_run: null,
              next_run: null,
              attention: null,
              changed_at: null,
            },
          ],
          candidates: [],
          scheduler: "systemd",
          companion_ready: true,
        };
      }
      return { ok: true };
    });
    const snapshot: NexusSnapshot = {
      status: {
        configured: true,
        connected: true,
        writeAuthenticated: true,
        agentLifecycleAuthorized: true,
        gatewayUrl: "http://127.0.0.1:8788",
      },
      threads: [{ name: "general", threadId: "t_gen", members: ["Alpha"], lastAt: Date.now() }],
      members: [
        {
          agentId: "a_alpha",
          name: "Alpha",
          sessionId: "s_alpha",
          agent: "claude",
          role: "lead",
          presence: "online",
          currentWork: "Reviewing jobs",
        },
      ],
      runtimes: [
        {
          agentId: "a_alpha",
          runtimeId: "s_alpha",
          active: true,
          presence: "online",
          harness: "claude",
          transport: "pty",
        },
      ],
      avatars: new Map(),
      conversationRevisions: {},
      errors: {},
      loading: false,
    };
    const ui = {
      ...makeUi(snapshot),
      ctx: {
        backend: { invoke },
        nav: { openSurface: vi.fn() },
        fail: vi.fn(),
      },
      runAgentLifecycleAction,
    } as unknown as NexusUi;

    const updateParams = vi.fn();
    const Dashboard = makeDashboard(ui);
    const { rerender } = render(
      <Dashboard params={{}} active updateParams={updateParams} />,
    );

    expect(screen.getByRole("heading", { name: "Nexus Bus" })).toBeTruthy();
    expect(screen.getByText("Gateway · 127.0.0.1:8788")).toBeTruthy();
    const jobToggle = await screen.findByRole("switch", { name: "Enable branch-hygiene" });
    fireEvent.click(jobToggle);
    expect(invoke).toHaveBeenCalledWith("loops_set_enabled", { loopId: "job-1", enabled: false });

    fireEvent.click(screen.getByRole("button", { name: "All jobs" }));
    expect(ui.ctx.nav.openSurface).toHaveBeenCalledWith("nexus", { view: "loops" }, { title: "Nexus" });

    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    expect(ui.ctx.nav.openSurface).toHaveBeenCalledWith("nexus", { view: "settings", section: "memory" }, { title: "Nexus" });

    // Render Nexus Settings → Memory & restarts: truthful "No reading", exact one-line note, and confirmed T-795 Restart now
    rerender(<Dashboard params={{ view: "settings", section: "memory" }} active updateParams={updateParams} />);
    expect(screen.getByRole("heading", { name: "Nexus settings" })).toBeTruthy();
    expect(
      screen.getByText(
        "Set memory limits for agents on this Gateway and restart an agent in place. Idle restart is not available yet.",
      ),
    ).toBeTruthy();
    expect(screen.getByText("No reading")).toBeTruthy();
    expect(screen.queryByText(/\bHeld\b/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Delivery" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Restart now" }));
    expect(runAgentLifecycleAction).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Confirm restart" }));
    expect(runAgentLifecycleAction).toHaveBeenCalledWith(snapshot.members[0], "restart");

    // Clicking an agent row opens the centered Agent Details modal on the Memory & restarts tab
    fireEvent.click(screen.getByRole("button", { name: /Ada/ }));
    const agentModal = screen.getByRole("dialog", { name: /Ada/ });
    expect(within(agentModal).getByTestId("agent-memory-tab")).toBeTruthy();
    expect(
      within(agentModal).getByText(
        "Memory readings and idle restart are not available yet.",
      ),
    ).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });

    // Switch to Gateway section inside Nexus Settings
    fireEvent.click(screen.getByRole("button", { name: "Gateway" }));
    expect(ui.ctx.nav.openSurface).toHaveBeenCalledWith(
      "nexus",
      { view: "settings", section: "gateway" },
      { title: "Nexus" },
    );
    rerender(<Dashboard params={{ view: "settings", section: "gateway" }} active updateParams={updateParams} />);
    expect(screen.getByTestId("nexus-settings-gateway")).toBeTruthy();
  });
});
