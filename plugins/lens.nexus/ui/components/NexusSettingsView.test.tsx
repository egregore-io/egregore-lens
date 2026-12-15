// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NexusSnapshot } from "../store";
import type { NexusUi } from "../runtime";
import { agentLifecycleTargetKey } from "../agentLifecycle";
import type { AgentMemorySettingsResponse } from "../memorySettingsApi";
import { makeDashboard } from "./Dashboard";
import { resetLoopsCacheForTest } from "../loopsApi";
import { NexusSettingsView, normalizeNexusSettingsSection } from "./NexusSettingsView";
import { AgentMemoryModal } from "./AgentMemoryModal";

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
      { name: "engineering", members: ["Alpha", "Bravo"], lastAt: null },
    ],
    members: [
      {
        agentId: "a_alpha",
        name: "Alpha",
        sessionId: "s_alpha",
        agent: "claude",
        role: "lead",
        presence: "online",
        currentWork: "Reviewing Jobs UI",
      },
      {
        agentId: "a_bravo",
        name: "Bravo",
        sessionId: "s_bravo",
        agent: "codex",
        role: "reviewer",
        presence: "online",
        currentWork: null,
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
      {
        agentId: "a_bravo",
        runtimeId: "s_bravo",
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
    if (cmd === "loops_list") {
      return {
        companion_ready: true,
        scheduler: "in-process",
        loops: [
          {
            id: "job_1",
            name: "Daily triage",
            kind: "reminder",
            target: "Alpha",
            delivery: "quiet",
            schedule: "Every 1h",
            command: "Summarize open PRs",
            project: null,
            scheduler: "in-process",
            made_by: "Owner",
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

describe("Iteration 8 — Nexus Dashboard, Nexus Settings & Agent Memory modal", () => {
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
    const retained = screen.queryByLabelText("Slow down at");
    if (retained) {
      fireEvent.change(retained, { target: { value: "2.5G" } });
      const save = screen.queryByRole("button", { name: "Save limits" });
      if (save) fireEvent.click(save);
    }
    expect(
      invoke.mock.calls.filter(([command]) => command === "agent_memory_settings_set"),
    ).toEqual([]);
  });

  it("retires the open agent inspection modal when the Gateway switches (Board P1 #1)", async () => {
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
    fireEvent.click(screen.getByRole("button", { name: /Ada/ }));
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

    expect(screen.getByText("Nexus Bus")).toBeTruthy();
    expect(screen.getByText("Active Jobs")).toBeTruthy();
    await waitFor(() => {
      expect(screen.getByText("Daily triage")).toBeTruthy();
    });

    const toggle = screen.getByRole("switch");
    fireEvent.click(toggle);
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("loops_set_enabled", {
        loopId: "job_1",
        enabled: false,
      });
    });

    // Connected agents list shows honest state without role pills or fake memory numbers
    expect(screen.getByText("Alpha")).toBeTruthy();
    expect(screen.queryByText("lead")).toBeNull();
    expect(screen.queryByText("reviewer")).toBeNull();
    expect(screen.queryByText(/GB/i)).toBeNull();
    expect(screen.queryByText(/Loops/i)).toBeNull();

    // Settings button navigates to settings view
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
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
    expect(screen.getByRole("button", { name: "Gateway" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Delivery/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /Agent skills/i })).toBeNull();

    // Idle restart is honestly marked unavailable; live memory readings stay No reading
    expect(screen.getByText(/Idle restart is not available yet\./)).toBeTruthy();
    expect(screen.getAllByText("No reading").length).toBe(2);
    expect(screen.queryByText(/In use now/i)).toBeNull();
    // Role tags removed from agent rows
    expect(screen.queryByText("lead")).toBeNull();
    expect(screen.queryByText("reviewer")).toBeNull();

    // T-661 default limits and Antigravity cap load and save
    const slowDown = await screen.findByLabelText("Slow down at") as HTMLInputElement;
    const stopAt = screen.getByLabelText("Stop at") as HTMLInputElement;
    expect(slowDown.value).toBe("2G");
    expect(stopAt.value).toBe("3G");

    // Validation rejects Slow down at > Stop at
    fireEvent.change(slowDown, { target: { value: "5G" } });
    fireEvent.click(screen.getByRole("button", { name: "Save limits" }));
    expect(screen.getByRole("alert").textContent).toMatch(/cannot exceed Stop at/);

    // Valid edit saves via agent_memory_settings_set
    fireEvent.change(slowDown, { target: { value: "2.5G" } });
    fireEvent.change(stopAt, { target: { value: "4G" } });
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

    // Antigravity cap controls & What this sets disclosure
    expect(screen.getByText("What this sets")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Normal" }));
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

    // Clicking Restart now requires explicit confirmation
    const restartButtons = screen.getAllByRole("button", { name: "Restart now" });
    fireEvent.click(restartButtons[0]!);
    expect(runAgentLifecycleAction).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Confirm restart" }));
    await waitFor(() => {
      expect(runAgentLifecycleAction).toHaveBeenCalledTimes(1);
      expect(runAgentLifecycleAction).toHaveBeenCalledWith(snapshot.members[0], "restart");
    });
  });

  it("renders AgentMemoryModal with Details, per-agent custom regression limits, and confirmed restart", async () => {
    const snapshot = makeSnapshot();
    const { ui, invoke, runAgentLifecycleAction } = makeUi(snapshot);

    render(
      <AgentMemoryModal
        ui={ui}
        member={snapshot.members[0]!}
        initialTab="memory"
        onClose={vi.fn()}
      />,
    );

    const dialog = screen.getByRole("dialog", { name: /Ada/ });
    expect(
      within(dialog).getByText("Memory readings and idle restart are not available yet."),
    ).toBeTruthy();
    expect(within(dialog).queryByText(/Swap/i)).toBeNull();

    // Switch to Custom per-agent limits and save
    await within(dialog).findByRole("button", { name: "Custom" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Custom" }));
    fireEvent.change(within(dialog).getByLabelText("Slow down at"), {
      target: { value: "4G" },
    });
    fireEvent.change(within(dialog).getByLabelText("Stop at"), {
      target: { value: "6G" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save custom limits" }));
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith(
        "agent_memory_settings_set",
        expect.objectContaining({
          agents: expect.objectContaining({
            a_ada: { memoryHigh: "4G", memoryMax: "6G" },
          }),
        }),
      );
    });

    fireEvent.click(within(dialog).getByRole("button", { name: "Restart now" }));
    expect(runAgentLifecycleAction).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Confirm restart" }));
    await waitFor(() => {
      expect(runAgentLifecycleAction).toHaveBeenCalledWith(snapshot.members[0], "restart");
    });

    // Switching to Details tab displays observed metadata
    fireEvent.click(within(dialog).getByRole("tab", { name: "Details" }));
    expect(within(dialog).getByText("Reviewing Jobs UI")).toBeTruthy();
  });

  it.each(["settings", "modal"] as const)(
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
          <AgentMemoryModal ui={ui} member={snapshot.members[0]!} onClose={vi.fn()} />
        );
      const mounted = render(view());
      fireEvent.click(screen.getAllByRole("button", { name: "Restart now" })[0]!);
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
        agentLifecycleTargetKey(snapshot.status!.gatewayUrl!, "a_alpha", "s_alpha"),
        {
          gatewayUrl: snapshot.status!.gatewayUrl!,
          agentId: "a_alpha",
          sessionId: "s_alpha",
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
    expect(screen.getAllByRole("button", { name: "Restart now" })).toHaveLength(2);
  });

  it("does not silently drop a click on a different enabled job while the first is pending", async () => {
    const { ui, invoke } = makeUi(makeSnapshot());
    const previous = invoke.getMockImplementation()!;
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    invoke.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "loops_set_enabled" && args?.loopId === "job_1") await pending;
      const response = await previous(cmd, args);
      return cmd === "loops_list"
        ? {
            ...response,
            loops: [...response.loops, { ...response.loops[0], id: "job_2", name: "Second job" }],
          }
        : response;
    });
    const Dashboard = makeDashboard(ui);
    render(<Dashboard params={{}} active updateParams={vi.fn()} />);
    const first = (await screen.findByRole("switch", { name: "Enable Daily triage" })) as HTMLButtonElement;
    const second = (await screen.findByRole("switch", { name: "Enable Second job" })) as HTMLButtonElement;
    fireEvent.click(first);
    const offered = !second.disabled && second.getAttribute("aria-disabled") !== "true";
    if (offered) fireEvent.click(second);
    release();
    if (offered) {
      await waitFor(() =>
        expect(invoke).toHaveBeenCalledWith("loops_set_enabled", {
          loopId: "job_2",
          enabled: false,
        }),
      );
    }
  });

  it("keeps keyboard focus inside the modal while agent details is open", () => {
    const snapshot = makeSnapshot();
    const { ui } = makeUi(snapshot);
    render(
      <>
        <AgentMemoryModal ui={ui} member={snapshot.members[0]!} onClose={vi.fn()} />
        <button type="button">Background control</button>
      </>,
    );
    const dialog = screen.getByRole("dialog", { name: /Ada/ });
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(screen.queryByRole("button", { name: "Background control" })).toBeNull();
    screen.getByRole("button", { name: "Background control", hidden: true }).focus();
    expect(dialog.contains(document.activeElement)).toBe(true);
  });
});

describe("Nexus settings section routing", () => {
  // Owner, Lens 7.2: a 'Pair' click landed on Memory & restarts because any section the view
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
    fireEvent.click(screen.getByRole("button", { name: "Devices & remote access" }));
  });
});
