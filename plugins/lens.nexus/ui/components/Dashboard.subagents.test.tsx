// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NexusSnapshot } from "../store";
import type { NexusUi } from "../runtime";
import { makeDashboard } from "./Dashboard";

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
    openAgentBrief: vi.fn(),
  } as unknown as NexusUi;
  return ui;
}

describe("Nexus Dashboard agent activity", () => {
  it("counts delegated tasks on the Agent activity card and lists them on the activity page with their exact parent", () => {
    const now = Date.now();
    const snapshot: NexusSnapshot = {
      status: { configured: true, connected: true, writeAuthenticated: true, gatewayUrl: "http://127.0.0.1:4551" },
      threads: [],
      members: [
        {
          agentId: "a_sender",
          name: "Sender",
          sessionId: "s_sender",
          agent: "claude",
          role: "lead",
          presence: "online",
          currentWork: null,
        },
        {
          agentId: "a_implementer",
          name: "Implementer",
          sessionId: "s_implementer",
          agent: "codex",
          role: null,
          presence: "busy",
          currentWork: "Testing",
        },
      ],
      // Live gateway runtime rows omit `name` and match by agentId/runtimeId.
      runtimes: [
        {
          agentId: "a_sender",
          runtimeId: "s_sender",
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
          agentId: "a_implementer",
          runtimeId: "s_implementer",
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

    const activity = screen.getByTestId("nexus-dashboard-activity");
    expect(activity.textContent).toContain("Agent activity");
    expect(activity.textContent).toContain("2 delegated tasks in progress");
    fireEvent.click(activity);
    expect(ui.ctx.nav.openSurface).toHaveBeenLastCalledWith(
      "nexus",
      { view: "activity" },
      { title: "Nexus" },
    );

    cleanup();
    render(<Dashboard params={{ view: "activity" }} active updateParams={vi.fn()} />);
    expect(screen.getByRole("heading", { level: 1, name: "Agent activity" })).toBeTruthy();
    expect(screen.getByText("2 tasks are running.")).toBeTruthy();
    const tasks = screen.getByTestId("nexus-activity-tasks");
    expect(within(tasks).getByText("Draft spec")).toBeTruthy();
    expect(within(tasks).getByText("Run suite")).toBeTruthy();
    expect(within(tasks).getAllByText("Running")).toHaveLength(2);
    // Finished tasks have no Nexus source yet: the real "not available" row.
    expect(
      within(screen.getByTestId("nexus-activity-finished-unavailable")).getByText(
        /Not available yet/,
      ),
    ).toBeTruthy();
    // Selecting a task shows its exact parent and opens that parent's brief.
    fireEvent.click(within(tasks).getByRole("button", { name: /Run suite/ }));
    expect(ui.openAgentBrief).toHaveBeenLastCalledWith("Implementer", {
      agentId: "a_implementer",
      sessionId: "s_implementer",
    });
    fireEvent.click(screen.getByRole("button", { name: /Open conversation/ }));
    expect(ui.openAgentSession).toHaveBeenLastCalledWith("Implementer", {
      agentId: "a_implementer",
      sessionId: "s_implementer",
    });
  });

  it("says no delegated tasks are running when none are", () => {
    const ui = makeUi({
      status: { configured: true, connected: true, writeAuthenticated: true },
      // One channel, so the home is the dashboard, not "Your first conversation".
      threads: [{ name: "general", threadId: "t_gen", members: [], lastAt: 1 }],
      members: [],
      runtimes: [],
      avatars: new Map(),
      conversationRevisions: {},
      errors: {},
      loading: false,
    });
    const Dashboard = makeDashboard(ui);
    render(<Dashboard params={{}} active updateParams={vi.fn()} />);
    expect(screen.getByTestId("nexus-dashboard-activity").textContent).toContain(
      "No delegated tasks running",
    );
  });

  it("renders the v5 home with recurring jobs, the All jobs door, and Nexus Settings with truthful No reading + real Restart now", async () => {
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
              target: "coordinator",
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
      threads: [{ name: "general", threadId: "t_gen", members: ["Sender"], lastAt: Date.now() }],
      members: [
        {
          agentId: "a_sender",
          name: "Sender",
          sessionId: "s_sender",
          agent: "claude",
          role: "lead",
          presence: "online",
          currentWork: "Reviewing jobs",
        },
      ],
      runtimes: [
        {
          agentId: "a_sender",
          runtimeId: "s_sender",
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

    expect(screen.getByRole("heading", { name: "Nexus" })).toBeTruthy();
    expect(screen.getByTestId("gateway-settings").textContent).toBe("Connected · 127.0.0.1:8788");
    // home lists jobs with schedule and kind; enable/disable lives on Jobs.
    const job = await screen.findByRole("button", { name: /branch-hygiene/ });
    expect(job.textContent).toContain("Every hour");
    expect(job.textContent).toContain("Reminder");
    expect(screen.queryByRole("switch", { name: "Enable branch-hygiene" })).toBeNull();
    fireEvent.click(job);
    expect(ui.ctx.nav.openSurface).toHaveBeenLastCalledWith("nexus", { view: "loops" }, { title: "Nexus" });

    fireEvent.click(screen.getByRole("button", { name: "All jobs" }));
    expect(ui.ctx.nav.openSurface).toHaveBeenCalledWith("nexus", { view: "loops" }, { title: "Nexus" });

    fireEvent.click(screen.getByRole("button", { name: /^Settings/ }));
    expect(ui.ctx.nav.openSurface).toHaveBeenCalledWith("nexus", { view: "settings", section: "memory" }, { title: "Nexus" });

    // Render Nexus Settings → Memory & restarts: truthful "No reading", exact one-line note, and confirmed Restart now
    rerender(<Dashboard params={{ view: "settings", section: "memory" }} active updateParams={updateParams} />);
    expect(screen.getByRole("heading", { level: 1, name: "Memory & restarts" })).toBeTruthy();
    expect(screen.getByText("Memory in use is not available yet")).toBeTruthy();
    expect(screen.getAllByText(/^No reading · /).length).toBeGreaterThan(0);
    expect(screen.queryByText(/\bHeld\b/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Delivery" })).toBeNull();
    // Restart opens the focused review; nothing restarts until it is confirmed.
    fireEvent.click(screen.getAllByRole("button", { name: "Restart" })[0]!);
    expect(runAgentLifecycleAction).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Confirm restart" }));
    expect(runAgentLifecycleAction).toHaveBeenCalledWith(snapshot.members[0], "restart");

    // Clicking an agent name opens its Agent memory page.
    fireEvent.click(screen.getByRole("button", { name: "Sender" }));
    expect(ui.ctx.nav.openSurface).toHaveBeenCalledWith(
      "nexus",
      expect.objectContaining({ view: "agent-memory", agentId: expect.any(String) }),
      { title: "Nexus" },
    );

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

  // RCA: the census counted every Gateway thread while the rail and
  // recent conversations hide locally archived ones, so Channels read 4 with
  // three channels on screen after an archive.
  it("counts only unarchived channels in the census and opens the first of them", () => {
    const ui = makeUi({
      status: { configured: true, connected: true, writeAuthenticated: true, gatewayUrl: "http://g" },
      threads: [
        { name: "archived-one", threadId: "t1", members: [], lastAt: 1 },
        { name: "release", threadId: "t2", members: [], lastAt: 2 },
      ],
      members: [],
      runtimes: [],
      avatars: new Map(),
      conversationRevisions: {},
      errors: {},
      loading: false,
    });
    (ui as unknown as { archivedThreadNames: () => Set<string> }).archivedThreadNames = () =>
      new Set(["archived-one"]);
    const Dashboard = makeDashboard(ui);
    render(<Dashboard params={{}} active updateParams={vi.fn()} />);
    const channels = screen.getByRole("button", { name: /^Channels\s*\d+$/ });
    expect(channels.textContent).toBe("Channels1");
    fireEvent.click(channels);
    expect(ui.openConversation).toHaveBeenCalledWith("thread", "release");
  });
});
