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

  it("renders compact monochrome vendor bars with tightest-account rollup and opens the centered Usage modal in OverlayHost", () => {
    render(
      <>
        <RailUsageStrip />
        <OverlayHost />
      </>,
    );

    const trigger = screen.getByRole("button", { name: "Open usage quick view" });
    const meters = trigger.querySelectorAll<HTMLElement>(".lens-rl-meter");
    expect(meters).toHaveLength(3);

    const claudeMeter = trigger.querySelector<HTMLElement>(
      '.lens-rl-meter[data-provider="claude"]',
    );
    expect(claudeMeter?.dataset.tone).toBe("alert");
    expect(claudeMeter?.getAttribute("aria-label")).toContain(
      "tightest of 2 accounts · 11% left",
    );

    const codexMeter = trigger.querySelector<HTMLElement>(
      '.lens-rl-meter[data-provider="codex"]',
    );
    expect(codexMeter?.dataset.tone).toBe("warn");

    const ocgMeter = trigger.querySelector<HTMLElement>(
      '.lens-rl-meter[data-provider="opencode-go"]',
    );
    expect(ocgMeter?.dataset.tone).toBe("off");
    expect(trigger.querySelectorAll(".lens-usage-vendor-mark.is-mono")).toHaveLength(3);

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
