// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UsageAccount } from "@/ports/usage/UsagePort";
import { registerManifestPlugins } from "@/plugin/registerManifestPlugins";
import {
  listRegisteredExtensions,
  setRegisteredExtensionDisabled,
  unregisterExtension,
} from "@/stores/extensions/extensionHost";
import {
  listFooterRailSections,
  resolveExtensionRailSlot,
  useProjectRailSlots,
} from "@/ui/features/projects/projectRailSlots";
import type { SurfaceInstance } from "@/ui/workbench/protocol/tiling";
import type { WindowPortSnapshot } from "@/ports";
import { listExtensionRailContributions } from "@/stores/extensions";
import { OverlayHost } from "@/ui/workbench/overlays/OverlayHost";
import { __resetOverlaysForTest } from "@/stores/workbench/overlays/overlayStore";
import { __resetOverlayRegistryForTest } from "@/ui/workbench/overlays/overlayRegistry";
import { RailUsageStrip } from "@/ui/extensions/projects-dashboard/usage/RailUsageStrip";
import { USAGE_STRIP_STORAGE_KEY } from "@/ui/extensions/projects-dashboard/usage/usageStripPreferences";
import { CliManagerRail } from "@/ui/extensions/projects-dashboard/usage/CliManagerRail";
import { CliManagerPage } from "@/ui/extensions/projects-dashboard/usage/CliProxyPage";

const { usage, navigate } = vi.hoisted(() => ({
  navigate: vi.fn(),
  usage: {
    accounts: [] as UsageAccount[],
    warn: 40,
    alert: 15,
    loading: false,
    error: null as string | null,
    readFailed: false,
    refresh: vi.fn(async () => undefined),
    setEnabled: vi.fn(async () => undefined),
    setThresholds: vi.fn(async () => undefined),
    redeemReset: vi.fn(async () => "reset" as const),
    startLogin: vi.fn(),
    cancelLogin: vi.fn(),
    submitKey: vi.fn(),
    removeAccount: vi.fn(),
    listActiveAgents: vi.fn(async () => ({ status: "available", agents: [] })),
  },
}));

vi.mock("@/ports/usage/UsagePort", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/ports/usage/UsagePort")>();
  return {
    ...actual,
    useUsage: () => usage,
  };
});

vi.mock("@/stores/workbench/navigation/NavigationProvider", async (importOriginal) => {
  const actual = await importOriginal<
    typeof import("@/stores/workbench/navigation/NavigationProvider")
  >();
  return {
    ...actual,
    useNavigation: () => ({ to: navigate }),
    useNavigationOptional: () => ({ to: navigate }),
  };
});

const now = 1_800_000_000;
const makeAccount = (
  provider: UsageAccount["provider"],
  changes: Partial<UsageAccount> = {},
): UsageAccount => ({
  provider,
  slot: 1,
  enabled: true,
  connected: true,
  account_version: "v1",
  auth_state: "ok",
  stale: false,
  plan: "Pro",
  reset_credits: null,
  history: [],
  observed_at: now - 30,
  next_check_at: now + 300,
  windows: [
    {
      key: "seven_day",
      label: "7-day limit",
      weekly: true,
      percent_left: 64,
      remaining_amount: null,
      resets_at: now + 7200,
    },
  ],
  ...changes,
});

describe("lens.cli-manager plugin and rail footer usage strip", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(now * 1000);
    navigate.mockClear();
    usage.setEnabled.mockClear();
    usage.readFailed = false;
    window.localStorage.removeItem(USAGE_STRIP_STORAGE_KEY);
    __resetOverlaysForTest();
    __resetOverlayRegistryForTest();
    usage.accounts = [
      makeAccount("claude", {
        slot: 1,
        windows: [
          {
            key: "seven_day",
            label: "7-day limit",
            weekly: true,
            percent_left: 72,
            remaining_amount: null,
            resets_at: now + 10000,
          },
          {
            key: "five_hour",
            label: "5-hour limit",
            weekly: false,
            percent_left: 41,
            remaining_amount: null,
            resets_at: now + 3600,
          },
        ],
      }),
      makeAccount("claude", {
        slot: 2,
        windows: [
          {
            key: "five_hour",
            label: "5-hour limit",
            weekly: false,
            percent_left: 11,
            remaining_amount: null,
            resets_at: now + 3600,
          },
        ],
      }),
      makeAccount("codex", {
        windows: [
          {
            key: "weekly",
            label: "Weekly",
            weekly: true,
            percent_left: 32,
            remaining_amount: null,
            resets_at: now + 7200,
          },
        ],
      }),
      makeAccount("opencode-go", {
        auth_state: "expired",
        windows: [],
      }),
    ];
  });

  afterEach(() => {
    cleanup();
    __resetOverlaysForTest();
    __resetOverlayRegistryForTest();
    setRegisteredExtensionDisabled("lens.cli-manager", false);
    vi.useRealTimers();
  });

  it("registers lens.cli-manager from its manifest with takeover rail, footer usage strip, and clean disable", () => {
    const existing = listRegisteredExtensions().find(
      (ext) => ext.id === "lens.cli-manager",
    );
    if (!existing) {
      const res = registerManifestPlugins();
      expect(res.failed.find((f) => f.pluginId === "lens.cli-manager")).toBeUndefined();
    }
    const ext = listRegisteredExtensions().find((e) => e.id === "lens.cli-manager");
    expect(ext).toBeTruthy();
    expect(ext?.name).toBe("CLI Manager");
    expect(ext?.surfaces.map((s) => s.id)).toContain("cli-manager");
    expect(ext?.rail.map((r) => ({ id: r.id, placement: r.placement }))).toEqual([
      { id: "cli-manager-nav", placement: "takeover" },
      { id: "cli-manager-usage-strip", placement: "footer" },
    ]);

    // Enabled: footer seat gets the usage strip; takeover rail resolves for cli-manager surface.
    expect(
      listFooterRailSections().some(
        (entry) =>
          entry.extension.id === "lens.cli-manager" &&
          entry.rail.id === "cli-manager-usage-strip",
      ),
    ).toBe(true);
    const takeover = resolveExtensionRailSlot(
      {
        id: "extension:lens.cli-manager:cli-manager",
        kind: "extension",
        extensionId: "lens.cli-manager",
        surfaceId: "cli-manager",
        params: { section: "usage" },
        title: "CLI Manager",
      } as never,
      listExtensionRailContributions(),
    );
    expect(takeover?.id).toBe("extension:lens.cli-manager:cli-manager-nav");

    // Disabled: footer seat and takeover rail cleanly empty out without throwing.
    setRegisteredExtensionDisabled("lens.cli-manager", true);
    expect(
      listFooterRailSections().some(
        (entry) => entry.extension.id === "lens.cli-manager",
      ),
    ).toBe(false);
    expect(
      resolveExtensionRailSlot(
        {
          id: "extension:lens.cli-manager:cli-manager",
          kind: "extension",
          extensionId: "lens.cli-manager",
          surfaceId: "cli-manager",
          params: { section: "usage" },
          title: "CLI Manager",
        } as never,
        listExtensionRailContributions(),
      ),
    ).toBeNull();

    // Cleanup if we registered it here so other tests stay isolated.
    if (!existing) {
      unregisterExtension("lens.cli-manager");
    }
  });

  it("keeps CLI Manager contextual left-rail nav mounted when a right-rail chat or Nexus pane is focused", () => {
    const existing = listRegisteredExtensions().find(
      (ext) => ext.id === "lens.cli-manager",
    );
    if (!existing) {
      registerManifestPlugins({
        backend: { invoke: vi.fn(), subscribe: vi.fn(() => () => {}) },
      } as never);
    }
    setRegisteredExtensionDisabled("lens.cli-manager", false);

    const cliMainSurface: SurfaceInstance = {
      id: "surf-cli-main",
      kind: "extension",
      extensionId: "lens.cli-manager",
      extensionSurfaceId: "cli-manager",
      title: "CLI Manager",
      params: { section: "usage" },
      closePolicy: "close-leaf",
      regionAffinity: "main",
    };
    const rightChatSurface: SurfaceInstance = {
      id: "surf-right-chat",
      kind: "chat",
      title: "Side chat",
      closePolicy: "close-leaf",
      regionAffinity: "right",
    };
    const rightNexusSurface: SurfaceInstance = {
      id: "surf-right-nexus",
      kind: "extension",
      extensionId: "lens.nexus",
      extensionSurfaceId: "nexus-conversation",
      title: "#egregore-lens",
      closePolicy: "close-leaf",
      regionAffinity: "right",
    };
    const emptyWindows = {
      activePaneId: null,
      slots: { left: [], main: [], right: [], floating: [] },
    } as unknown as WindowPortSnapshot;

    function Probe({
      focused,
      main,
    }: {
      focused: SurfaceInstance | null;
      main: SurfaceInstance | null;
    }) {
      const state = useProjectRailSlots(emptyWindows, focused, main);
      return (
        <div data-testid="slot-id">{state.activeRailSlot?.id ?? "none"}</div>
      );
    }

    const { rerender } = render(
      <Probe focused={rightChatSurface} main={cliMainSurface} />,
    );
    expect(screen.getByTestId("slot-id").textContent).toBe(
      "extension:lens.cli-manager:cli-manager-nav",
    );

    rerender(<Probe focused={rightNexusSurface} main={cliMainSurface} />);
    expect(screen.getByTestId("slot-id").textContent).toBe(
      "extension:lens.cli-manager:cli-manager-nav",
    );

    if (!existing) {
      unregisterExtension("lens.cli-manager");
    }
  });

  it("renders overlapping account windows at the footer and opens Usage in OverlayHost", () => {
    render(
      <>
        <RailUsageStrip />
        <OverlayHost />
      </>,
    );

    const trigger = screen.getByRole("button", { name: "Open usage quick view" });
    const meters = trigger.querySelectorAll<HTMLElement>(".lens-rl-meter");
    expect([...meters].map((meter) => meter.dataset.account)).toEqual([
      "claude:1", "claude:2", "codex:1", "opencode-go:1",
    ]);

    const first = trigger.querySelector<HTMLElement>('[data-account="claude:1"]');
    expect(first?.getAttribute("aria-label")).toContain("1 week: 72% left");
    expect(first?.getAttribute("aria-label")).toContain("5 hours: 41% left");
    expect(first?.querySelector<HTMLElement>('[data-window="week"] .usage-allowance-meter > span')?.style.width).toBe("72%");
    expect(first?.querySelector<HTMLElement>('[data-window="five-hours"] .usage-allowance-meter > span')?.style.width).toBe("41%");
    const second = trigger.querySelector<HTMLElement>('[data-account="claude:2"]');
    expect(second?.getAttribute("aria-label")).toContain("1 week: awaiting an update");
    expect(second?.querySelector('[data-window="week"]')).toBeNull();
    expect(second?.querySelector('[data-window="five-hours"] .usage-allowance-meter')?.getAttribute("data-reported")).toBe("true");
    expect(trigger.querySelector('[data-account="opencode-go:1"]')?.getAttribute("data-unavailable")).toBe("true");
    expect(trigger.querySelectorAll(".lens-usage-vendor-mark.is-mono")).toHaveLength(4);

    trigger.focus();
    fireEvent.click(trigger);
    const dialog = screen.getByRole("dialog", { name: "Usage" });
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(within(dialog).getByText("% left · 100% is full")).toBeTruthy();
    expect(within(dialog).queryByText("Thresholds")).toBeNull();
    expect(within(dialog).queryByText("Alerts")).toBeNull();

    // Escape dismisses the quick view and returns focus to the footer trigger.
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Usage" })).toBeNull();
    expect(document.activeElement).toBe(trigger);

    // Reopen and navigate to CLI Manager.
    fireEvent.click(trigger);
    const reopened = screen.getByRole("dialog", { name: "Usage" });
    expect(reopened.contains(document.activeElement)).toBe(true);
    fireEvent.click(within(reopened).getByRole("button", { name: /Open CLI Manager/ }));
    expect(navigate).toHaveBeenCalledWith({
      kind: "extension-surface",
      extensionId: "lens.cli-manager",
      extensionSurfaceId: "cli-manager",
      params: { section: "usage" },
    });
    expect(screen.queryByRole("dialog", { name: "Usage" })).toBeNull();
  });

  it("adds, removes and reorders strip accounts, persists the exact selection, and leaves monitoring alone", () => {
    const { unmount } = render(<><RailUsageStrip /><OverlayHost /></>);
    const strip = () => screen.getByRole("button", { name: "Open usage quick view" });
    const order = () => [...strip().querySelectorAll<HTMLElement>(".lens-rl-meter")]
      .map((meter) => meter.dataset.account);
    fireEvent.click(strip());
    const view = within(screen.getByRole("dialog", { name: "Usage" }));
    const edit = view.getByRole("button", { name: "Edit strip" });
    expect(edit.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(edit);
    expect(edit.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(view.getByRole("button", { name: "Remove Claude · Account 1 from strip" }));
    expect(order()).toEqual(["claude:2", "codex:1", "opencode-go:1"]);
    fireEvent.click(view.getByRole("button", { name: "Move Codex · Account 1 up" }));
    fireEvent.click(view.getByRole("button", { name: "Add Claude · Account 1 to strip" }));
    expect(order()).toEqual(["codex:1", "claude:2", "opencode-go:1", "claude:1"]);
    expect(JSON.parse(window.localStorage.getItem(USAGE_STRIP_STORAGE_KEY)!)).toEqual(order());
    expect(usage.setEnabled).not.toHaveBeenCalled();
    fireEvent.keyDown(document, { key: "Escape" });
    unmount();

    render(<RailUsageStrip />);
    expect(order()).toEqual(["codex:1", "claude:2", "opencode-go:1", "claude:1"]);
  });

  it("keeps an explicitly empty strip empty and distinguishes retained fills", () => {
    window.localStorage.setItem(USAGE_STRIP_STORAGE_KEY, "[]");
    const { unmount } = render(<RailUsageStrip />);
    expect(screen.getByText("No accounts on the strip")).toBeTruthy();
    unmount();

    usage.accounts[0] = { ...usage.accounts[0], stale: true };
    window.localStorage.setItem(USAGE_STRIP_STORAGE_KEY, '["claude:1"]');
    render(<RailUsageStrip />);
    const meter = screen.getByRole("button", { name: "Open usage quick view" }).querySelector(".lens-rl-meter");
    expect(meter?.getAttribute("aria-label")).toMatch(/last known/i);
    expect(meter?.querySelector('.usage-allowance-layer:not([data-last-known])')).toBeNull();
    expect(meter?.querySelectorAll('.usage-allowance-layer[data-last-known]')).toHaveLength(2);
  });

  it("keeps missing selected positions and describes a measured zero without hover", () => {
    usage.accounts[0] = {
      ...usage.accounts[0],
      windows: usage.accounts[0].windows.map((window) => window.weekly ? { ...window, percent_left: 0 } : window),
    };
    window.localStorage.setItem(USAGE_STRIP_STORAGE_KEY, '["codex:2","claude:1","agy:2"]');
    render(<RailUsageStrip />);
    const trigger = screen.getByRole("button", { name: "Open usage quick view" });
    const meters = [...trigger.querySelectorAll<HTMLElement>(".lens-rl-meter")];
    expect(meters.map((meter) => meter.dataset.account)).toEqual(["codex:2", "claude:1", "agy:2"]);
    expect(meters[0].getAttribute("aria-label")).toContain("Account unavailable");
    expect(meters[2].getAttribute("aria-label")).toContain("Account unavailable");
    expect(meters[1].querySelector('[data-window="week"][data-zero="true"]')).not.toBeNull();
    const description = document.getElementById(trigger.getAttribute("aria-describedby")!);
    expect(description?.textContent).toContain("Codex · Account 2 · Account unavailable");
    expect(description?.textContent).toContain("1 week: 0% left");
    expect(description?.textContent).toContain("5 hours: 41% left");
  });

  it("reports a failed first usage read consistently in the selected rail account and quick view", () => {
    usage.accounts = [makeAccount("glm", {
      connected: false, account_version: null, auth_state: "not_seen", observed_at: null, windows: [],
    })];
    window.localStorage.setItem(USAGE_STRIP_STORAGE_KEY, '["glm:1"]');
    const surface = <><RailUsageStrip /><OverlayHost /></>;
    const { rerender } = render(surface);
    const trigger = screen.getByRole("button", { name: "Open usage quick view" });
    const description = () => document.getElementById(trigger.getAttribute("aria-describedby")!)?.textContent;
    expect(description()).toContain("Awaiting a usage reading");

    usage.readFailed = true;
    rerender(<><RailUsageStrip /><OverlayHost /></>);
    expect(description()).toContain("GLM · Account 1 · Usage unavailable");
    expect(description()).not.toContain("Awaiting a usage reading");
    expect(trigger.querySelector(".usage-allowance-layer")).toBeNull();
    fireEvent.click(trigger);
    const dialog = screen.getByRole("dialog", { name: "Usage" });
    expect(within(dialog).getByText("Usage unavailable")).toBeTruthy();
    expect(within(dialog).queryByText("Signed in")).toBeNull();
  });

  it("returns focus after removing the last account and adding the first without replacing the trigger", () => {
    window.localStorage.setItem(USAGE_STRIP_STORAGE_KEY, '["claude:1"]');
    render(<><RailUsageStrip /><OverlayHost /></>);
    const trigger = screen.getByRole("button", { name: "Open usage quick view" });
    trigger.focus();
    fireEvent.click(trigger);
    let view = within(screen.getByRole("dialog", { name: "Usage" }));
    fireEvent.click(view.getByRole("button", { name: "Edit strip" }));
    fireEvent.click(view.getByRole("button", { name: "Remove Claude · Account 1 from strip" }));
    expect(trigger.classList.contains("is-empty")).toBe(true);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.getByRole("button", { name: "Open usage quick view" })).toBe(trigger);
    expect(document.activeElement).toBe(trigger);

    fireEvent.click(trigger);
    view = within(screen.getByRole("dialog", { name: "Usage" }));
    fireEvent.click(view.getByRole("button", { name: "Edit strip" }));
    fireEvent.click(view.getByRole("button", { name: "Add Claude · Account 1 to strip" }));
    expect(trigger.classList.contains("is-empty")).toBe(false);
    fireEvent.click(view.getByRole("button", { name: "Close usage" }));
    expect(screen.getByRole("button", { name: "Open usage quick view" })).toBe(trigger);
    expect(document.activeElement).toBe(trigger);
  });

  it("focuses the moved account's enabled action at each order boundary", () => {
    window.localStorage.setItem(USAGE_STRIP_STORAGE_KEY, '["claude:1","codex:1"]');
    render(<><RailUsageStrip /><OverlayHost /></>);
    fireEvent.click(screen.getByRole("button", { name: "Open usage quick view" }));
    const view = within(screen.getByRole("dialog", { name: "Usage" }));
    fireEvent.click(view.getByRole("button", { name: "Edit strip" }));
    const up = view.getByRole("button", { name: "Move Codex · Account 1 up" });
    const down = view.getByRole("button", { name: "Move Codex · Account 1 down" });
    up.focus();
    fireEvent.click(up);
    expect(document.activeElement).toBe(down);
    expect(view.getByRole("status").textContent).toContain("moved to position 1");
    fireEvent.click(down);
    expect(document.activeElement).toBe(up);
    expect(view.getByRole("status").textContent).toContain("moved to position 2");
  });

  it("does not refocus the Usage footer after navigating into CLI Manager", async () => {
    vi.useRealTimers();
    render(
      <>
        <RailUsageStrip />
        <OverlayHost />
        <button type="button">Destination control</button>
      </>,
    );
    const trigger = screen.getByRole("button", { name: "Open usage quick view" });
    trigger.focus();
    fireEvent.click(trigger);
    fireEvent.click(
      within(screen.getByRole("dialog", { name: "Usage" })).getByRole("button", {
        name: "Open CLI Manager",
      }),
    );
    expect(navigate).toHaveBeenCalled();
    expect(screen.queryByRole("dialog", { name: "Usage" })).toBeNull();
    const destination = screen.getByRole("button", { name: "Destination control" });
    destination.focus();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(document.activeElement).toBe(destination);
  });

  it("renders contextual CliManagerRail sections and navigates cleanly", () => {
    render(<CliManagerRail params={{ section: "usage" }} />);
    const nav = screen.getByRole("navigation", { name: "CLI Manager sections" });
    expect(within(nav).getByText("CLI Manager")).toBeTruthy();
    expect(
      within(nav)
        .getByRole("button", { name: /Allowance Windows/ })
        .getAttribute("aria-current"),
    ).toBe("page");
    expect(within(nav).getByText("2 low")).toBeTruthy();
    expect(within(nav).getByText("Soon")).toBeTruthy();
    expect(within(nav).queryByText("Held")).toBeNull();

    fireEvent.click(within(nav).getByRole("button", { name: /Failover Routing/ }));
    expect(navigate).toHaveBeenCalledWith({
      kind: "extension-surface",
      extensionId: "lens.cli-manager",
      extensionSurfaceId: "cli-manager",
      params: { section: "routing" },
    });
  });

  it("renders truthful unavailable Failover Routing state instead of fake toggles or internal gate wording", () => {
    render(<CliManagerPage section="routing" onSection={vi.fn()} />);
    expect(screen.getByRole("heading", { name: "CLI Manager" })).toBeTruthy();
    expect(screen.getByText("2 alerts")).toBeTruthy();
    expect(screen.getByText("Not available yet")).toBeTruthy();
    expect(screen.queryByText(/\bHeld\b/)).toBeNull();
    expect(screen.queryAllByRole("switch")).toHaveLength(0);
  });
});
