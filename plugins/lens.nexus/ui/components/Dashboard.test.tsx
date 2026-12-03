// @vitest-environment jsdom
import { createElement } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTestRuntime, LensRuntimeProvider } from "@/runtime";
import { registerBundledExtension, unregisterExtension } from "@/stores/extensions/extensionHost";
import { SessionStoreProvider } from "@/stores/session/sessions";
import { SettingsProvider } from "@/stores/workbench/appChrome";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { LayoutStoreProvider, useLayoutPort } from "@/stores/workbench/layout";
import {
  NavigationProvider,
  useNavigation,
  type Navigation,
} from "@/stores/workbench/navigation/NavigationProvider";
import { WindowStoreProvider } from "@/stores/workbench/windows";
import { PluginNavBridge } from "@/plugin/registerManifestPlugins";
import type { LayoutPort } from "@/ports/layout/LayoutPort";
import type { NexusSnapshot } from "../store";
import type { NexusUi } from "../runtime";
import { makeDashboard } from "./Dashboard";

afterEach(async () => {
  cleanup();
  vi.useRealTimers();
  await unregisterExtension("lens.nexus");
});

function makeUi(snapshot: NexusSnapshot) {
  const openSurface = vi.fn();
  const ui = {
    store: {
      getSnapshot: () => snapshot,
      subscribe: () => () => {},
      refresh: vi.fn().mockResolvedValue(undefined),
    },
    ctx: {
      backend: {
        invoke: vi.fn(async (verb: string) => {
          if (verb === "loops_list") {
            return { loops: [], candidates: [] };
          }
          if (verb === "peer_links_list") {
            return { localNode: "desktop", localOwnerName: "owner", links: [], invites: [] };
          }
          return {};
        }),
      },
      nav: { openSurface },
      fail: vi.fn(),
    },
    showFirstBootWizard: () => false,
    dismissFirstBoot: vi.fn(),
    onIdentityChange: () => () => {},
    needsFirstBoot: () => false,
    openConversation: vi.fn(),
    openAgentSession: vi.fn(),
  } as unknown as NexusUi;
  return { ui, openSurface };
}

const baseSnapshot: NexusSnapshot = {
  status: {
    configured: true,
    connected: true,
    writeAuthenticated: true,
    gatewayUrl: "http://127.0.0.1:4551",
  },
  threads: [],
  members: [],
  runtimes: [],
  avatars: new Map(),
  conversationRevisions: {},
  errors: {},
  loading: false,
};

describe("Nexus Dashboard navigation (nav invariant §5.6.3)", () => {
  it("opens Machines and returns to Nexus home via ctx.nav.openSurface instead of updateParams", () => {
    const { ui, openSurface } = makeUi(baseSnapshot);
    const Dashboard = makeDashboard(ui);
    const updateParams = vi.fn();

    const view = render(<Dashboard params={{}} active updateParams={updateParams} />);
    fireEvent.click(screen.getByTestId("nexus-dashboard-links-card"));
    expect(openSurface).toHaveBeenNthCalledWith(
      1,
      "nexus",
      { view: "links" },
      { title: "Nexus" },
    );
    expect(updateParams).not.toHaveBeenCalled();

    view.rerender(<Dashboard params={{ view: "links" }} active updateParams={updateParams} />);
    expect(screen.getByTestId("nexus-links-view")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Nexus" }));
    expect(openSurface).toHaveBeenNthCalledWith(
      2,
      "nexus",
      {},
      { title: "Nexus" },
    );
    expect(updateParams).not.toHaveBeenCalled();
  });

  it("navigates Agents, Harnesses, harness detail, Jobs and Machines via ctx.nav.openSurface with canonical params", async () => {
    const { ui, openSurface } = makeUi(baseSnapshot);
    const Dashboard = makeDashboard(ui);
    const updateParams = vi.fn();
    const canonical = (params: Record<string, string>) => ["nexus", params, { title: "Nexus" }];

    const view = render(<Dashboard params={{}} active updateParams={updateParams} />);
    await act(async () => { await Promise.resolve(); });
    // The redesigned home has no "Agents" tile: Online, Sessions and Manage agents open Agents.
    const entries: Array<[RegExp, Record<string, string>]> = [
      [/^Online/, { view: "agents" }],
      [/^Sessions/, { view: "agents" }],
      [/^Manage agents$/, { view: "agents" }],
      [/^Harnesses/, { view: "harnesses" }],
      [/^Active Jobs/, { view: "loops" }],
      [/^All jobs$/, { view: "loops" }],
    ];
    for (const [name, params] of entries) {
      fireEvent.click(screen.getByRole("button", { name }));
      expect(openSurface).toHaveBeenLastCalledWith(...canonical(params));
    }
    fireEvent.click(screen.getByTestId("nexus-dashboard-links-card"));
    expect(openSurface).toHaveBeenLastCalledWith(...canonical({ view: "links" }));
    expect(openSurface).toHaveBeenCalledTimes(entries.length + 1);
    expect(updateParams).not.toHaveBeenCalled();

    view.rerender(<Dashboard params={{ view: "harnesses" }} active updateParams={updateParams} />);
    fireEvent.click(screen.getByRole("button", { name: /Claude/ }));
    expect(openSurface).toHaveBeenLastCalledWith(
      "nexus",
      { view: "harness-status", harness: "claude" },
      { title: "Nexus" },
    );

    view.rerender(
      <Dashboard params={{ view: "harness-status", harness: "claude" }} active updateParams={updateParams} />,
    );
    expect(screen.getByRole("heading", { name: /Claude status/ })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /← Harnesses/ }));
    expect(openSurface).toHaveBeenLastCalledWith(
      "nexus",
      { view: "harnesses" },
      { title: "Nexus" },
    );
    expect(updateParams).not.toHaveBeenCalled();

    view.rerender(
      <Dashboard params={{ view: "harness-status", harness: "invalid-harness" }} active updateParams={updateParams} />,
    );
    expect(screen.getByRole("heading", { name: /Codex status/ })).toBeTruthy();
  });

  async function mountDashboardWithNavigation(initialParams: Record<string, string> = {}) {
    const { ui } = makeUi(baseSnapshot);
    const Dashboard = makeDashboard(ui);
    let layout!: LayoutPort;
    let navigation!: Navigation;

    function Probe() {
      layout = useLayoutPort();
      navigation = useNavigation();
      return null;
    }

    await unregisterExtension("lens.nexus");
    registerBundledExtension(
      {
        id: "lens.nexus",
        name: "Nexus",
        description: "Test Nexus",
        status: "installed",
        Icon: () => null,
      },
      (host) => {
        host.surfaces.register({
          id: "nexus",
          label: "Nexus",
          description: "Dashboard",
          preferredSlot: "main",
          preferredChrome: "main",
          headerInset: "offset",
          restorableParams: ["view", "harness"],
          Render: () => null,
        });
      },
      { source: "manifest" },
    );

    // Bridge ui.ctx.nav.openSurface to PluginNavBridge event just like the host plugin context.
    (ui.ctx.nav.openSurface as unknown as ReturnType<typeof vi.fn>).mockImplementation(
      (surfaceId: string, params?: Record<string, unknown>, placement?: { title?: string }) => {
        window.dispatchEvent(
          new CustomEvent("lens:plugin-nav-open-surface", {
            detail: {
              extensionId: "lens.nexus",
              surfaceId,
              params,
              placement,
            },
          }),
        );
      },
    );

    function Harness() {
      const port = useLayoutPort();
      const activeId = port.state.regions.main.activeSurfaceId ?? "";
      const activeSurface = port.state.surfaces[activeId];
      if (
        activeSurface?.kind === "extension" &&
        activeSurface.extensionId === "lens.nexus" &&
        activeSurface.extensionSurfaceId === "nexus"
      ) {
        return (
          <Dashboard
            params={activeSurface.params ?? {}}
            active
            updateParams={(next) => port.updateSurfaceParams(activeId, next)}
          />
        );
      }
      return null;
    }

    const runtime = createTestRuntime();
    const rendered = render(
      createElement(LensRuntimeProvider, {
        runtime,
        children: createElement(
          WorkbenchEngineProvider,
          null,
          createElement(
            WindowStoreProvider,
            null,
            createElement(
              SessionStoreProvider,
              null,
              createElement(LayoutStoreProvider, {
                ephemeral: true,
                children: createElement(
                  SettingsProvider,
                  null,
                  createElement(
                    NavigationProvider,
                    null,
                    createElement(PluginNavBridge),
                    createElement(Probe),
                    createElement(Harness),
                  ),
                ),
              }),
            ),
          ),
        ),
      }),
    );

    act(() => {
      navigation.to({
        kind: "extension-surface",
        extensionId: "lens.nexus",
        extensionSurfaceId: "nexus",
        params: initialParams,
        title: "Nexus",
      });
    });

    const activeParams = () =>
      layout.getState!().surfaces[layout.getState!().regions.main.activeSurfaceId ?? ""]?.params;

    return {
      rendered,
      get navigation() {
        return navigation;
      },
      activeParams,
    };
  }

  it("keeps history head aligned with live main view across Dashboard -> Machines -> Nexus breadcrumb -> Back/Forward", async () => {
    vi.useFakeTimers();
    const mounted = await mountDashboardWithNavigation({});
    await act(async () => {
      await vi.advanceTimersByTimeAsync(800);
    });
    expect(screen.getByTestId("nexus-dashboard")).toBeTruthy();

    act(() => {
      fireEvent.click(screen.getByTestId("nexus-dashboard-links-card"));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(800);
    });
    expect(screen.getByTestId("nexus-links-view")).toBeTruthy();
    expect(mounted.activeParams()).toEqual({ view: "links" });
    expect(mounted.navigation.canGoBack).toBe(true);

    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "Nexus" }));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(800);
    });
    expect(screen.getByTestId("nexus-dashboard")).toBeTruthy();
    expect(mounted.activeParams()).toEqual({});

    act(() => {
      mounted.navigation.back();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(800);
    });
    expect(screen.getByTestId("nexus-links-view")).toBeTruthy();

    act(() => {
      mounted.navigation.forward();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(800);
    });
    expect(screen.getByTestId("nexus-dashboard")).toBeTruthy();
  });

  it("preserves exact harness in canonical nav history across Back/Forward, real remount, and Machines visits", async () => {
    vi.useFakeTimers();
    const first = await mountDashboardWithNavigation({});
    await act(async () => {
      await vi.advanceTimersByTimeAsync(800);
    });
    expect(screen.getByTestId("nexus-dashboard")).toBeTruthy();

    // Visit Harnesses -> Claude
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: /^Harnesses/ }));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(800);
    });
    expect(screen.getByTestId("nexus-harnesses")).toBeTruthy();
    expect(first.activeParams()).toEqual({ view: "harnesses" });

    act(() => {
      fireEvent.click(screen.getByRole("button", { name: /Claude/ }));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(800);
    });
    expect(screen.getByTestId("nexus-harness-status")).toBeTruthy();
    expect(screen.getByRole("heading", { name: /Claude status/ })).toBeTruthy();
    expect(first.activeParams()).toEqual({ view: "harness-status", harness: "claude" });

    // Return to Harnesses (no leftover harness key) -> visit Codex
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: /← Harnesses/ }));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(800);
    });
    expect(screen.getByTestId("nexus-harnesses")).toBeTruthy();
    expect(first.activeParams()).toEqual({ view: "harnesses" });

    act(() => {
      fireEvent.click(screen.getByRole("button", { name: /Codex/ }));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(800);
    });
    expect(screen.getByRole("heading", { name: /Codex status/ })).toBeTruthy();
    expect(first.activeParams()).toEqual({ view: "harness-status", harness: "codex" });

    // Back twice -> restores Claude (not Codex), Forward twice -> restores Codex
    act(() => {
      first.navigation.back();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(800);
    });
    expect(screen.getByTestId("nexus-harnesses")).toBeTruthy();

    act(() => {
      first.navigation.back();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(800);
    });
    expect(screen.getByRole("heading", { name: /Claude status/ })).toBeTruthy();
    expect(first.activeParams()).toEqual({ view: "harness-status", harness: "claude" });

    act(() => {
      first.navigation.forward();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(800);
    });
    expect(screen.getByTestId("nexus-harnesses")).toBeTruthy();

    act(() => {
      first.navigation.forward();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(800);
    });
    expect(screen.getByRole("heading", { name: /Codex status/ })).toBeTruthy();
    expect(first.activeParams()).toEqual({ view: "harness-status", harness: "codex" });

    // Machines Back/Forward stays clean past the 750ms assertNavHeadMatchesView settle window
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: /← Harnesses/ }));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(800);
    });
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: /← Dashboard/ }));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(800);
    });
    expect(first.activeParams()).toEqual({});

    act(() => {
      fireEvent.click(screen.getByTestId("nexus-dashboard-links-card"));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(800);
    });
    expect(screen.getByTestId("nexus-links-view")).toBeTruthy();
    expect(first.activeParams()).toEqual({ view: "links" });

    act(() => {
      first.navigation.back();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(800);
    });
    expect(screen.getByTestId("nexus-dashboard")).toBeTruthy();
    expect(first.activeParams()).toEqual({});

    act(() => {
      first.navigation.forward();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(800);
    });
    expect(screen.getByTestId("nexus-links-view")).toBeTruthy();
    expect(first.activeParams()).toEqual({ view: "links" });

    // Real remount with restored { view: "harness-status", harness: "claude" } renders Claude (not Codex)
    first.rendered.unmount();
    const remounted = await mountDashboardWithNavigation({
      view: "harness-status",
      harness: "claude",
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(800);
    });
    expect(screen.getByTestId("nexus-harness-status")).toBeTruthy();
    expect(screen.getByRole("heading", { name: /Claude status/ })).toBeTruthy();
    expect(remounted.activeParams()).toEqual({ view: "harness-status", harness: "claude" });
  });
});
