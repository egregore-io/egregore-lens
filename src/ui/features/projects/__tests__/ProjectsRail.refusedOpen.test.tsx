// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import type { ComponentType } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { RegisteredExtension } from "@/ports";
import { createTestRuntime, LensRuntimeProvider } from "@/runtime";
import { registerBundledExtension } from "@/stores/extensions/extensionHost";
import "@/stores/extensions/extensionPaneContributions";
import { SessionStoreProvider } from "@/stores/session/sessions";
import { SettingsProvider } from "@/stores/workbench/appChrome";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { LayoutStoreProvider, useLayoutPort } from "@/stores/workbench/layout";
import {
  NavigationProvider,
  useNavigation,
} from "@/stores/workbench/navigation/NavigationProvider";
import { resetRailShellForTests } from "@/stores/workbench/railShell";
import { WindowStoreProvider } from "@/stores/workbench/windows";
import { registerPaneContribution } from "@/ui/workbench/protocol/paneContributions";
import { useWorkbenchViewActivationEvents } from "@/ui/workbench/routing/viewActivation";
import { registerDefaultWorkbenchViews } from "@/ui/workbench/views/register";
import { useProjectsRailModel } from "../rail/useProjectsRailModel";

const Icon: ComponentType<{ className?: string }> = ({ className }) => (
  <svg className={className} />
);

function mainSurfaceOf(layout: ReturnType<typeof useLayoutPort>) {
  const activeId = layout.state.regions.main.activeSurfaceId;
  return activeId ? layout.state.surfaces[activeId] ?? null : null;
}

describe("refused rail surface placement keeps active page and history", () => {
  const registered: RegisteredExtension[] = [];

  beforeEach(() => {
    localStorage.clear();
    resetRailShellForTests();
    registerDefaultWorkbenchViews();
    for (const id of ["agents", "settings"] as const) {
      registerPaneContribution({
        id,
        kind: "native",
        title: id,
        defaultPane: { kind: id, slot: "main" },
        headerInset: "offset",
        Render: () => null,
      });
    }
  });

  afterEach(async () => {
    cleanup();
    resetRailShellForTests();
    localStorage.clear();
    while (registered.length > 0) {
      await registered.pop()?.dispose();
    }
  });

  function mountHarness() {
    const runtime = createTestRuntime();
    const refs: {
      layout?: ReturnType<typeof useLayoutPort>;
      nav?: ReturnType<typeof useNavigation>;
      model?: ReturnType<typeof useProjectsRailModel>;
    } = {};

    function Probe() {
      useWorkbenchViewActivationEvents();
      refs.layout = useLayoutPort();
      refs.nav = useNavigation();
      refs.model = useProjectsRailModel();
      return null;
    }

    render(
      <LensRuntimeProvider runtime={runtime}>
        <WorkbenchEngineProvider>
          <WindowStoreProvider>
            <SessionStoreProvider>
              <LayoutStoreProvider ephemeral>
                <SettingsProvider>
                  <NavigationProvider>
                    <Probe />
                  </NavigationProvider>
                </SettingsProvider>
              </LayoutStoreProvider>
            </SessionStoreProvider>
          </WindowStoreProvider>
        </WorkbenchEngineProvider>
      </LensRuntimeProvider>,
    );

    return {
      getLayout: () => refs.layout!,
      getNav: () => refs.nav!,
      getModel: () => refs.model!,
    };
  }

  it("keeps Settings takeover and navigation history unchanged on refused open", () => {
    const { getLayout, getNav, getModel } = mountHarness();

    // Navigate Agents -> Settings so we have an active Settings takeover and real Back history.
    act(() => {
      getNav().to({ kind: "app-page", page: "agents" });
    });
    expect(mainSurfaceOf(getLayout())?.kind).toBe("page");
    expect(mainSurfaceOf(getLayout())?.params?.contributionId).toBe("agents");

    act(() => {
      getNav().to({ kind: "takeover", viewDefId: "settings", params: {} });
    });

    const settingsBefore = mainSurfaceOf(getLayout());
    expect(settingsBefore?.kind).toBe("settings");
    expect(getNav().canGoBack).toBe(true);
    expect(getNav().canGoForward).toBe(false);

    // Attempt to open an unavailable/unregistered rail surface -> openExtensionSurface returns null.
    let refusedPaneId: string | null = "unexpected";
    act(() => {
      refusedPaneId = getModel().openRailSurface("lens.missing", "unregistered-surface");
    });

    expect(refusedPaneId).toBeNull();
    const settingsAfter = mainSurfaceOf(getLayout());
    expect(settingsAfter?.id).toBe(settingsBefore?.id);
    expect(settingsAfter?.kind).toBe("settings");
    expect(getNav().canGoBack).toBe(true);
    expect(getNav().canGoForward).toBe(false);

    // Back still lands cleanly on Agents (no spurious entry recorded or dropped).
    act(() => {
      getNav().back();
    });
    expect(mainSurfaceOf(getLayout())?.kind).toBe("page");
    expect(mainSurfaceOf(getLayout())?.params?.contributionId).toBe("agents");
    expect(getNav().canGoForward).toBe(true);
  });

  it("keeps an active main app page on refused open, and still closes it when a non-exclusive rail surface opens", () => {
    registered.push(
      registerBundledExtension(
        {
          id: "lens.side-demo",
          name: "Side Demo",
          description: "Demo",
          status: "installed",
          Icon,
        },
        (host) => {
          host.surfaces.register({
            id: "side-panel",
            label: "Side Panel",
            description: "Demo side panel",
            preferredChrome: "inspector",
            preferredSlot: "right",
            regionClaim: "shared",
            Render: () => null,
          });
        },
        { source: "legacy-builtin" },
      ),
    );

    const { getLayout, getNav, getModel } = mountHarness();

    act(() => {
      getNav().to({ kind: "app-page", page: "agents" });
    });
    const pageBefore = mainSurfaceOf(getLayout());
    expect(pageBefore?.kind).toBe("page");
    expect(pageBefore?.params?.contributionId).toBe("agents");

    let refusedPaneId: string | null = "unexpected";
    act(() => {
      refusedPaneId = getModel().openRailSurface("lens.missing", "unregistered-surface");
    });
    expect(refusedPaneId).toBeNull();
    expect(mainSurfaceOf(getLayout())?.id).toBe(pageBefore?.id);
    expect(mainSurfaceOf(getLayout())?.kind).toBe("page");

    let openedPaneId: string | null = null;
    act(() => {
      openedPaneId = getModel().openRailSurface("lens.side-demo", "side-panel");
    });
    expect(openedPaneId).toBeTruthy();
    expect(mainSurfaceOf(getLayout())?.kind).toBe("chat");
  });
});
