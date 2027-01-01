// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NexusSnapshot } from "../store";
import type { NexusUi } from "../runtime";
import { agentLifecycleTargetKey } from "../agentLifecycle";
import type { AgentMemorySettingsResponse } from "../memorySettingsApi";
import { makeDashboard, makeNexusSettings } from "./Dashboard";
import { resetLoopsCacheForTest } from "../loopsApi";
import { NexusSettingsView, normalizeNexusSettingsSection } from "./NexusSettingsView";
import { AgentMemoryView } from "./AgentMemoryPage";

const AGENT_MEMORY_PAGE = {
  view: "agent-memory",
  gatewayUrl: "http://127.0.0.1:4551",
  agentId: "a_sender",
  sessionId: "s_sender",
};

afterEach(() => {
  cleanup();
  resetLoopsCacheForTest();
});

function makeMemorySettings(
  overrides: Partial<AgentMemorySettingsResponse> = {},
): AgentMemorySettingsResponse {
  return {
    defaults: {
      memoryHigh: "2G",
      memoryMax: "3G",
      harnesses: {
        agy: { env: { GOMEMLIMIT: "1500MiB", GOGC: "50" } },
      },
    },
    global: { memoryHigh: "2G", memoryMax: "3G" },
    harnesses: {
      agy: { env: { GOMEMLIMIT: "1500MiB", GOGC: "50" } },
    },
    agents: {},
    applyPolicy: "next_natural_restart",
    ...overrides,
  };
}

function makeSnapshot(): NexusSnapshot {
  return {
    status: {
      configured: true,
      connected: true,
      writeAuthenticated: true,
      agentLifecycleAuthorized: true,
      gatewayUrl: "http://127.0.0.1:4551",
    },
    threads: [
      { name: "engineering", members: ["Sender", "Implementer"], lastAt: null },
    ],
    members: [
      {
        agentId: "a_sender",
        name: "Sender",
        sessionId: "s_sender",
        agent: "claude",
        role: "lead",
        presence: "online",
        currentWork: "Reviewing Jobs UI",
      },
      {
        agentId: "a_implementer",
        name: "Implementer",
        sessionId: "s_implementer",
        agent: "codex",
        role: "reviewer",
        presence: "online",
        currentWork: null,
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
      {
        agentId: "a_implementer",
        runtimeId: "s_implementer",
        active: true,
        presence: "online",
        harness: "codex",
        transport: "codex-appserver",
      },
    ],
    avatars: new Map(),
    conversationRevisions: {},
    errors: {},
    loading: false,
  };
}

function makeUi(
  snapshot: NexusSnapshot,
  overrides: Partial<NexusUi> = {},
  initialMemory: AgentMemorySettingsResponse = makeMemorySettings(),
) {
  let memoryState = initialMemory;
  const invoke = vi.fn().mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
    if (cmd === "devices_overview") throw new Error("No device service in this fixture");
    if (cmd === "voice_models") return { models: [], cleanupModel: "codex" };
    if (cmd === "loops_list") {
      return {
        companion_ready: true,
        scheduler: "in-process",
        loops: [
          {
            id: "job_1",
            name: "Daily triage",
            kind: "reminder",
            target: "Sender",
            delivery: "quiet",
            schedule: "Every 1h",
            command: "Summarize open PRs",
            project: null,
            scheduler: "in-process",
            made_by: "Principal",
            origin: "managed",
            unit: null,
            enabled: true,
            last_run: null,
            next_run: null,
            result: "ok",
            attention: null,
            changed_at: null,
          },
        ],
        candidates: [],
      };
    }
    if (cmd === "loops_set_enabled") {
      return {
        id: String(args?.id ?? args?.loopId ?? "job_1"),
        enabled: Boolean(args?.enabled),
      };
    }
    if (cmd === "agent_memory_settings_get") {
      return memoryState;
    }
    if (cmd === "agent_memory_settings_set") {
      memoryState = {
        ...memoryState,
        global: (args?.global as AgentMemorySettingsResponse["global"]) ?? memoryState.global,
        harnesses:
          (args?.harnesses as AgentMemorySettingsResponse["harnesses"]) ?? memoryState.harnesses,
        agents: (args?.agents as AgentMemorySettingsResponse["agents"]) ?? memoryState.agents,
      };
      return memoryState;
    }
    return {};
  });

  const runAgentLifecycleAction = vi.fn().mockResolvedValue(undefined);
  const ui = {
    store: {
      getSnapshot: () => snapshot,
      subscribe: () => () => {},
      refresh: vi.fn(),
    },
    ctx: {
      backend: { invoke },
      nav: { openSurface: vi.fn() },
      fail: vi.fn(),
    },
    showFirstBootWizard: () => false,
    dismissFirstBoot: vi.fn(),
    onIdentityChange: () => () => {},
    needsFirstBoot: () => false,
    openConversation: vi.fn(),
    openAgentSession: vi.fn(),
    agentLifecycleActions: {},
    runAgentLifecycleAction,
    ...overrides,
  } as unknown as NexusUi;
  return { ui, invoke, runAgentLifecycleAction };
}

describe("Iteration 8 — Nexus Dashboard, Nexus Settings & Agent memory page", () => {
  it("does not submit a previous Gateway's settings while the new Gateway loads", async () => {
    const oldSettings = makeMemorySettings({ agents: { a_old: { memoryMax: "8G" } } });
    const snapshot = makeSnapshot();
    const newGateway = "http://127.0.0.1:4552";
    const { ui, invoke } = makeUi(snapshot);
    invoke.mockImplementation((command: string, args?: Record<string, unknown>) => {
      if (command === "agent_memory_settings_get" && args?.expectedGatewayUrl === newGateway) {
        return new Promise(() => {});
      }
      return Promise.resolve(oldSettings);
    });
    const view = () => (
      <NexusSettingsView
        ui={ui}
        section="memory"
        onSection={vi.fn()}
        onBack={vi.fn()}
        onSetGateway={vi.fn()}
      />
    );
    const { rerender } = render(view());
    await screen.findByRole("region", { name: "Default memory limits" });
    snapshot.status = { ...snapshot.status!, gatewayUrl: newGateway };
    rerender(view());
    expect(invoke).toHaveBeenCalledWith(
      "agent_memory_settings_get",
      expect.objectContaining({ expectedGatewayUrl: newGateway }),
    );
    // Previous Gateway's form fields are immediately retired while new Gateway loads.
    expect(screen.queryByRole("region", { name: "Default memory limits" })).toBeNull();
    const retained = screen.queryByLabelText("Slow down at (GB)");
    if (retained) {
      fireEvent.change(retained, { target: { value: "2.5G" } });
      const save = screen.queryByRole("button", { name: "Save limits" });
      if (save) fireEvent.click(save);
    }
    expect(
      invoke.mock.calls.filter(([command]) => command === "agent_memory_settings_set"),
    ).toEqual([]);
  });

  it("retires the open restart review when the Gateway switches", async () => {
    const snapshot = makeSnapshot();
    const newGateway = "http://127.0.0.1:4552";
    const { ui } = makeUi(snapshot);
    const view = () => (
      <NexusSettingsView
        ui={ui}
        section="memory"
        onSection={vi.fn()}
        onBack={vi.fn()}
        onSetGateway={vi.fn()}
      />
    );
    const { rerender } = render(view());
    await screen.findByRole("region", { name: "Default memory limits" });
    fireEvent.click(screen.getAllByRole("button", { name: "Restart" })[0]!);
    expect(await screen.findByRole("dialog")).toBeTruthy();

    snapshot.status = { ...snapshot.status!, gatewayUrl: newGateway };
    rerender(view());
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("does not pass systemd-only units or infinity through as raw Go GOMEMLIMIT caps", async () => {
    const { ui, invoke } = makeUi(makeSnapshot());
    render(
      <NexusSettingsView
        ui={ui}
        section="memory"
        onSection={vi.fn()}
        onBack={vi.fn()}
        onSetGateway={vi.fn()}
      />,
    );
    const save = await screen.findByRole("button", { name: "Save Antigravity cap" });
    const input = screen.getByDisplayValue("1500MiB");

    // Systemd "2G" normalizes to valid Go binary unit "2GiB" (never raw "2G").
    fireEvent.change(input, { target: { value: "2G" } });
    fireEvent.click(save);
    await waitFor(() => {
      const request = invoke.mock.calls.find(
        ([command]) => command === "agent_memory_settings_set",
      );
      expect(request).toBeTruthy();
      expect(request![1]).not.toMatchObject({
        harnesses: { agy: { env: { GOMEMLIMIT: "2G" } } },
      });
      expect(request![1]).toMatchObject({
        harnesses: { agy: { env: { GOMEMLIMIT: "2GiB" } } },
      });
    });

    // Systemd "infinity" is refused for GOMEMLIMIT (Go expects "off").
    invoke.mockClear();
    fireEvent.change(input, { target: { value: "infinity" } });
    fireEvent.click(save);
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(
      invoke.mock.calls.filter(([command]) => command === "agent_memory_settings_set"),
    ).toEqual([]);

    // Fractional shorthand "1.5G" normalizes to integer "1536MiB" for Go parseByteCount.
    fireEvent.change(input, { target: { value: "1.5G" } });
    fireEvent.click(save);
    await waitFor(() => {
      const request = invoke.mock.calls.find(
        ([command]) => command === "agent_memory_settings_set",
      );
      expect(request?.[1]).toMatchObject({
        harnesses: { agy: { env: { GOMEMLIMIT: "1536MiB" } } },
      });
    });
  });

  it("renders Jobs section with live toggle and clean agent rows without role pills or fake memory figures", async () => {
    const snapshot = makeSnapshot();
    const { ui, invoke } = makeUi(snapshot);
    const updateParams = vi.fn();
    const Dashboard = makeDashboard(ui);

    render(<Dashboard params={{}} active updateParams={updateParams} />);

    expect(screen.getByRole("heading", { name: "Nexus" })).toBeTruthy();
    expect(screen.getByText("Active jobs")).toBeTruthy();
    await waitFor(() => {
      expect(screen.getByText("Daily triage")).toBeTruthy();
    });

    // home: jobs are rows that open Jobs; enabling and pausing live there.
    expect(screen.queryByRole("switch")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Daily triage/ }));
    expect(ui.ctx.nav.openSurface).toHaveBeenCalledWith("nexus", { view: "loops" }, { title: "Nexus" });
    expect(invoke).not.toHaveBeenCalledWith("loops_set_enabled", expect.anything());

    // Connected agents list shows honest state without role pills or fake memory numbers
    expect(screen.getByText("Sender")).toBeTruthy();
    expect(screen.queryByText("lead")).toBeNull();
    expect(screen.queryByText("reviewer")).toBeNull();
    expect(screen.queryByText(/GB/i)).toBeNull();
    expect(screen.queryByText(/Loops/i)).toBeNull();

    // Settings button navigates to settings view
    fireEvent.click(screen.getByRole("button", { name: /^Settings/ }));
    expect(ui.ctx.nav.openSurface).toHaveBeenCalledWith("nexus", { view: "settings", section: "memory" }, { title: "Nexus" });
  });

  it("renders memory limits, Antigravity cap, no role tags, and confirms restart", async () => {
    const snapshot = makeSnapshot();
    const { ui, invoke, runAgentLifecycleAction } = makeUi(snapshot);
    const onSelectSection = vi.fn();

    render(
      <NexusSettingsView
        ui={ui}
        section="memory"
        onSection={onSelectSection}
        onBack={vi.fn()}
        onSetGateway={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    // Only sections with real content are shown (no empty Delivery / Agent skills)
    expect(screen.getByRole("button", { name: "Memory & restarts" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Devices" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Voice" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Gateway" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Delivery/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /Agent skills/i })).toBeNull();

    // Memory in use is honestly marked unavailable; live memory readings stay No reading
    expect(screen.getByText("Memory in use is not available yet")).toBeTruthy();
    expect(screen.getAllByText(/^No reading · /).length).toBe(2);
    expect(screen.queryByText(/In use now/i)).toBeNull();
    // Role tags removed from agent rows
    expect(screen.queryByText("lead")).toBeNull();
    expect(screen.queryByText("reviewer")).toBeNull();

    // default limits and Antigravity cap load and save
    const slowDown = await screen.findByLabelText("Slow down at (GB)") as HTMLInputElement;
    const stopAt = screen.getByLabelText("Stop at (GB)") as HTMLInputElement;
    expect(slowDown.value).toBe("2");
    expect(stopAt.value).toBe("3");

    // Validation rejects Slow down at > Stop at
    fireEvent.change(slowDown, { target: { value: "5" } });
    fireEvent.click(screen.getByRole("button", { name: "Save limits" }));
    expect(screen.getByRole("alert").textContent).toMatch(/cannot exceed Stop at/);

    // Valid edit saves via agent_memory_settings_set
    fireEvent.change(slowDown, { target: { value: "2.5" } });
    fireEvent.change(stopAt, { target: { value: "4" } });
    fireEvent.click(screen.getByRole("button", { name: "Save limits" }));
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith(
        "agent_memory_settings_set",
        expect.objectContaining({
          expectedGatewayUrl: "http://127.0.0.1:4551",
          global: { memoryHigh: "2.5G", memoryMax: "4G" },
        }),
      );
    });

    // Antigravity cap controls
    fireEvent.change(screen.getByLabelText("Garbage collection"), { target: { value: "100" } });
    fireEvent.click(screen.getByRole("button", { name: "Save Antigravity cap" }));
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith(
        "agent_memory_settings_set",
        expect.objectContaining({
          harnesses: expect.objectContaining({
            agy: expect.objectContaining({
              env: expect.objectContaining({ GOMEMLIMIT: "1500MiB", GOGC: "100" }),
            }),
          }),
        }),
      );
    });

    // Clicking Restart opens the focused review; nothing restarts until confirmed
    const restartButtons = screen.getAllByRole("button", { name: "Restart" });
    fireEvent.click(restartButtons[0]!);
    expect(screen.getByRole("dialog", { name: "Restart Sender?" })).toBeTruthy();
    expect(screen.getByText("Memory in use is not available yet · 4 GB limit.")).toBeTruthy();
    expect(runAgentLifecycleAction).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Confirm restart" }));
    await waitFor(() => {
      expect(runAgentLifecycleAction).toHaveBeenCalledTimes(1);
      expect(runAgentLifecycleAction).toHaveBeenCalledWith(snapshot.members[0], "restart");
    });
  });

  it("renders the agent memory page with per-agent custom limits and a confirmed restart", async () => {
    const snapshot = makeSnapshot();
    const { ui, invoke, runAgentLifecycleAction } = makeUi(snapshot);

    render(<AgentMemoryView ui={ui} params={AGENT_MEMORY_PAGE} />);

    const page = screen.getByTestId("nexus-agent-memory");
    expect(within(page).getByText("Sender · This session")).toBeTruthy();
    expect(within(page).getByText("Memory readings are not available yet.")).toBeTruthy();
    expect(within(page).getByText("Restart history is not available yet.")).toBeTruthy();
    expect(within(page).queryByText(/Swap/i)).toBeNull();

    // Switch to Custom per-agent limits and save
    const mode = await within(page).findByLabelText("Limit mode");
    await waitFor(() => expect((mode as HTMLSelectElement).disabled).toBe(false));
    fireEvent.change(mode, { target: { value: "custom" } });
    fireEvent.change(within(page).getByLabelText("Slow down at · GB"), {
      target: { value: "4" },
    });
    fireEvent.change(within(page).getByLabelText("Stop at · GB"), {
      target: { value: "6" },
    });
    fireEvent.click(within(page).getByRole("button", { name: "Save limits" }));
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith(
        "agent_memory_settings_set",
        expect.objectContaining({
          agents: expect.objectContaining({
            a_sender: { memoryHigh: "4G", memoryMax: "6G" },
          }),
        }),
      );
    });

    fireEvent.click(within(page).getByRole("button", { name: "Restart now" }));
    expect(runAgentLifecycleAction).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Confirm restart" }));
    await waitFor(() => {
      expect(runAgentLifecycleAction).toHaveBeenCalledWith(snapshot.members[0], "restart");
    });

    // Workspace defaults opens the settings memory section
    fireEvent.click(within(page).getByRole("button", { name: "Workspace defaults" }));
    expect(ui.ctx.nav.openSurface).toHaveBeenCalledWith(
      "nexus",
      { view: "settings", section: "memory" },
      { title: "Nexus" },
    );
  });

  it.each(["settings", "page"] as const)(
    "retires a %s Restart confirmation when the Gateway authority changes",
    (seat) => {
      const snapshot = makeSnapshot();
      const { ui, runAgentLifecycleAction } = makeUi(snapshot);
      const view = () =>
        seat === "settings" ? (
          <NexusSettingsView
            ui={ui}
            section="memory"
            onSection={vi.fn()}
            onBack={vi.fn()}
            onSetGateway={vi.fn()}
          />
        ) : (
          <AgentMemoryView ui={ui} params={AGENT_MEMORY_PAGE} />
        );
      const mounted = render(view());
      fireEvent.click(
        screen.getAllByRole("button", { name: seat === "settings" ? "Restart" : "Restart now" })[0]!,
      );
      expect(screen.getByRole("button", { name: "Confirm restart" })).toBeTruthy();
      snapshot.status = { ...snapshot.status!, gatewayUrl: "http://127.0.0.1:4552" };
      mounted.rerender(view());
      // A new authority requires a new user intent, even if it has the same durable IDs.
      const confirm = screen.queryByRole("button", { name: "Confirm restart" });
      if (confirm) fireEvent.click(confirm);
      expect(runAgentLifecycleAction).not.toHaveBeenCalled();
    },
  );

  it("leaves a live agent restartable after a restart reports a terminal failure", () => {
    const snapshot = makeSnapshot();
    const operations: ReturnType<NexusUi["getAgentLifecycleSnapshot"]> = new Map([
      [
        agentLifecycleTargetKey(snapshot.status!.gatewayUrl!, "a_sender", "s_sender"),
        {
          gatewayUrl: snapshot.status!.gatewayUrl!,
          agentId: "a_sender",
          sessionId: "s_sender",
          action: "restart",
          phase: "failed",
          reason: null,
          error: "daemon refused prior restart",
          commandId: null,
          idempotencyKey: "prior",
          receiptStatus: null,
          submitting: false,
          revision: 1,
          updatedAt: 1,
        },
      ],
    ]);
    const { ui } = makeUi(snapshot, { getAgentLifecycleSnapshot: () => operations });
    render(
      <NexusSettingsView
        ui={ui}
        section="memory"
        onSection={vi.fn()}
        onBack={vi.fn()}
        onSetGateway={vi.fn()}
      />,
    );
    expect(screen.getByText("Restart failed")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "Restart" })).toHaveLength(2);
  });

  it("lists each recurring job on the v5 home with its schedule and kind, three at most", async () => {
    const { ui, invoke } = makeUi(makeSnapshot());
    const previous = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      const response = await previous(cmd, args);
      return cmd === "loops_list"
        ? {
            ...response,
            loops: [
              ...response.loops,
              ...["Second job", "Third job", "Fourth job"].map((name, i) => ({
                ...response.loops[0],
                id: `job_${i + 2}`,
                name,
              })),
            ],
          }
        : response;
    });
    const Dashboard = makeDashboard(ui);
    render(<Dashboard params={{}} active updateParams={vi.fn()} />);
    const jobs = await screen.findByRole("region", { name: "Recurring jobs" });
    await waitFor(() => expect(within(jobs).getByText("Daily triage")).toBeTruthy());
    expect(within(jobs).getByText("Third job")).toBeTruthy();
    expect(within(jobs).queryByText("Fourth job")).toBeNull();
    expect(within(jobs).queryByRole("switch")).toBeNull();
  });

  it("opens an agent's memory page from its settings row", async () => {
    const snapshot = makeSnapshot();
    const { ui } = makeUi(snapshot);
    render(
      <NexusSettingsView
        ui={ui}
        section="memory"
        onSection={vi.fn()}
        onBack={vi.fn()}
        onSetGateway={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Inspect Sender" }));
    expect(ui.ctx.nav.openSurface).toHaveBeenCalledWith(
      "nexus",
      { view: "agent-memory", gatewayUrl: "http://127.0.0.1:4551", agentId: "a_sender", sessionId: "s_sender" },
      { title: "Nexus" },
    );
  });
});

describe("Nexus settings section routing", () => {
  // Operator, Lens 7.2: a 'Pair' click landed on Memory & restarts because any section the view
  // does not know fell back to memory. Only a missing section defaults to memory; an unknown
  // one shows a plain "not available" page instead of silently opening a different section.
  it("defaults only a missing section to memory and never maps an unknown one onto it", () => {
    expect(normalizeNexusSettingsSection(undefined)).toBe("memory");
    expect(normalizeNexusSettingsSection("memory")).toBe("memory");
    expect(normalizeNexusSettingsSection("devices")).toBe("devices");
    expect(normalizeNexusSettingsSection("gateway")).toBe("gateway");
    for (const raw of ["pair", "pairing", "remote-access", "Devices", 7]) {
      expect(normalizeNexusSettingsSection(raw), String(raw)).toBe("unavailable");
    }
  });

  it("renders an unknown settings section as not available, not as Memory & restarts", async () => {
    const { ui } = makeUi(makeSnapshot());
    const Dashboard = makeDashboard(ui);
    render(
      <Dashboard params={{ view: "settings", section: "pair" }} active updateParams={vi.fn()} />,
    );
    expect(await screen.findByTestId("nexus-settings-unavailable")).toBeTruthy();
    expect(screen.queryByTestId("nexus-settings-memory")).toBeNull();
    expect(screen.getByText("This settings page isn't available yet.")).toBeTruthy();
    // The section list stays usable: Devices is one click away.
    fireEvent.click(screen.getByRole("button", { name: "Devices" }));
  });
});

describe("memory in use and restart history", () => {
  const GB = 1024 ** 3;
  const usage = {
    available: true,
    machine: { currentBytes: 6.8 * GB, peakBytes: 7.2 * GB, limitBytes: null, history: [
      { at: new Date(Date.now() - 3600_000).toISOString(), bytes: 5 * GB },
      { at: new Date().toISOString(), bytes: 6.8 * GB },
    ] },
    agents: [
      { agentId: "a_sender", name: "Sender", state: "running", currentBytes: 2.8 * GB, peakBytes: 3.1 * GB, limitBytes: 6 * GB },
      { agentId: "a_implementer", name: "Implementer", state: "idle", currentBytes: 0.9 * GB, peakBytes: 1.2 * GB, limitBytes: 6 * GB },
    ],
    restarts: [{ agentId: "a_sender", at: new Date().toISOString(), trigger: "manual", reason: "user", actor: "Principal" }],
  };
  const withUsage = (snapshot: NexusSnapshot, reply: unknown = usage) => {
    const made = makeUi(snapshot);
    const base = made.invoke.getMockImplementation()!;
    made.invoke.mockImplementation(async (cmd: string, args?: Record<string, unknown>) =>
      cmd === "admin_memory_usage" ? reply : base(cmd, args),
    );
    return made;
  };

  it("fills the Settings headline, chart, per-agent readings and the restart confirm", async () => {
    const { ui, invoke } = withUsage(makeSnapshot());
    render(<NexusSettingsView ui={ui} section="memory" onSection={vi.fn()} onBack={vi.fn()} onSetGateway={vi.fn()} />);
    expect(await screen.findByText("6.8 GB in use")).toBeTruthy();
    expect(invoke).toHaveBeenCalledWith("admin_memory_usage", { windowHours: 24 });
    expect(screen.getByText(/1 restart in the last 24 hours\./)).toBeTruthy();
    expect(screen.getByTestId("nexus-settings-memory-chart").querySelectorAll("i")).toHaveLength(2);
    expect(screen.getByText("2.8 GB · Quiet")).toBeTruthy();
    expect(screen.getByText("0.9 GB · Quiet")).toBeTruthy();
    fireEvent.click(screen.getAllByRole("button", { name: "Restart" })[0]!);
    expect(await screen.findByText("Using 2.8 GB of the 3 GB limit.")).toBeTruthy();
  });

  it("fills the agent memory page with in use, peak and restart history", async () => {
    const { ui } = withUsage(makeSnapshot());
    render(<AgentMemoryView ui={ui} params={AGENT_MEMORY_PAGE} />);
    const page = screen.getByTestId("nexus-agent-memory");
    expect((await within(page).findByTestId("nexus-agent-memory-reading")).textContent).toBe("2.8 GB");
    expect(within(page).getByText("3.1 GB")).toBeTruthy();
    expect(within(page).getByText("Restarted by Principal")).toBeTruthy();
  });

  it("keeps the not-available state when the Gateway refuses the memory route", async () => {
    const { ui, invoke } = withUsage(makeSnapshot(), { available: false });
    render(<NexusSettingsView ui={ui} section="memory" onSection={vi.fn()} onBack={vi.fn()} onSetGateway={vi.fn()} />);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("admin_memory_usage", { windowHours: 24 }));
    expect(screen.getByText("Memory in use is not available yet")).toBeTruthy();
    expect(screen.getAllByText(/^No reading · /).length).toBe(2);
  });
});

describe("Unified Settings Nexus page", () => {
  it("uses the host tabs and fetches memory only when selected", async () => {
    const { ui, invoke } = makeUi(makeSnapshot());
    const Page = makeNexusSettings(ui);
    const updateParams = vi.fn();
    const page = (sectionId: string) => <Page active params={{ sectionId }} updateParams={updateParams} />;
    const { container, rerender } = render(page("gateway"));
    expect(await screen.findByTestId("nexus-settings-gateway")).toBeTruthy();
    expect(container.querySelector('[data-settings-row="connection"]')).toBeTruthy();
    fireEvent.click(screen.getByText("Remote access"));
    expect(updateParams).toHaveBeenCalledWith({ sectionId: "devices" });
    expect(screen.queryByLabelText("Nexus settings sections")).toBeNull();
    expect(invoke.mock.calls.some(([cmd]) => cmd === "agent_memory_settings_get")).toBe(false);
    rerender(page("memory"));
    expect(await screen.findByLabelText("Slow down at (GB)")).toBeTruthy();
    expect(screen.getByLabelText("Stop at (GB)")).toBeTruthy();
    expect(container.querySelector('[data-settings-row="limits"]')).toBeTruthy();
    rerender(page("devices"));
    expect(await screen.findByTestId("nexus-settings-devices")).toBeTruthy();
    rerender(page("voice"));
    expect(await screen.findByTestId("nexus-settings-voice")).toBeTruthy();
  });
});
