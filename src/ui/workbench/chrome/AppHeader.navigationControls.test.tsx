// @vitest-environment jsdom
// Top-left navigation pill (sidebar toggle + Back + Forward) stays
// visible and unclipped across expanded left rail, collapsed 46px icon spine,
// and closed left rail.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import postcss, { type Rule } from "postcss";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { createTestRuntime, LensRuntimeProvider } from "@/runtime";
import { SettingsProvider } from "@/stores/workbench/appChrome";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { LayoutStoreProvider, setActiveViewSlotLocks, useLayoutPort } from "@/stores/workbench/layout";
import { NavigationProvider, useNavigation } from "@/stores/workbench/navigation/NavigationProvider";
import { SessionStoreProvider } from "@/stores/session/sessions";
import { WindowStoreProvider } from "@/stores/workbench/windows";
import { getRailShellState, resetRailShellForTests } from "@/stores/workbench/railShell";
import { markNavDriven } from "@/ui/workbench/contracts/conformanceGate";
import { AppHeader } from "./AppHeader";
import { useRailShellHotkey } from "./useRailShellHotkey";

const runtime = createTestRuntime();

afterEach(() => {
  setActiveViewSlotLocks({});
  cleanup();
  resetRailShellForTests();
  document.documentElement.style.removeProperty("--rail-panel-width-px");
  vi.restoreAllMocks();
});

type Probe = {
  layout: ReturnType<typeof useLayoutPort>;
  navigation: ReturnType<typeof useNavigation>;
};

function Shell({ children, onProbe, windowId }: { children: ReactNode; onProbe: (probe: Probe) => void; windowId?: string }) {
  function ProbeReader() {
    onProbe({ layout: useLayoutPort(), navigation: useNavigation() });
    return null;
  }
  return (
    <LensRuntimeProvider runtime={runtime}>
      <WorkbenchEngineProvider>
        <WindowStoreProvider>
          <SessionStoreProvider>
            <LayoutStoreProvider ephemeral windowId={windowId}>
              <SettingsProvider>
                <NavigationProvider>
                  <ProbeReader />
                  {children}
                </NavigationProvider>
              </SettingsProvider>
            </LayoutStoreProvider>
          </SessionStoreProvider>
        </WindowStoreProvider>
      </WorkbenchEngineProvider>
    </LensRuntimeProvider>
  );
}

function mountHeader(windowId?: string) {
  let probe: Probe | null = null;
  const view = render(
    <Shell windowId={windowId} onProbe={(next) => { probe = next; }}>
      <AppHeader />
    </Shell>,
  );
  const current = () => {
    if (!probe) throw new Error("header probe not mounted");
    return probe;
  };
  return { view, current };
}

describe("AppHeader top-left navigation controls across rail modes", () => {
  it("keeps sidebar toggle, Back, and Forward mounted, clickable, and floored to closed pill width across expanded, spine, and closed rail states", () => {
    const { view, current } = mountHeader();
    const rootEl = view.container;

    // Seed three history entries and step back once so both Back and Forward are enabled.
    act(() => {
      current().navigation.to({ kind: "app-page", page: "extensions" });
    });
    act(() => {
      current().navigation.to({ kind: "app-page", page: "agents" });
    });
    act(() => {
      current().navigation.to({ kind: "app-page", page: "profiles" });
    });
    act(() => {
      current().navigation.back();
    });

    const assertAllThreeControlsUsable = (expectedRailOpen: "true" | "false") => {
      const header = rootEl.querySelector<HTMLElement>(".lens-app-header")!;
      expect(header.dataset.railOpen).toBe(expectedRailOpen);
      const railWidthVar = header.style.getPropertyValue("--lens-header-rail-width");
      expect(railWidthVar).toContain("--lens-header-rail-closed-width");

      const edgeSlot = rootEl.querySelector<HTMLElement>(".lens-header-edge-slot-start")!;
      const pill = edgeSlot.querySelector<HTMLElement>(".lens-header-pill-group")!;
      expect(pill).toBeTruthy();

      const toggle = screen.getByTestId("rail-toggle");
      const backBtn = screen.getByRole("button", { name: "Back" });
      const forwardBtn = screen.getByRole("button", { name: "Forward" });
      expect(pill.contains(toggle)).toBe(true);
      expect(pill.contains(backBtn)).toBe(true);
      expect(pill.contains(forwardBtn)).toBe(true);
      expect((backBtn as HTMLButtonElement).disabled).toBe(false);
      expect((forwardBtn as HTMLButtonElement).disabled).toBe(false);
    };

    // 1. Expanded left rail (e.g. 260px)
    document.documentElement.style.setProperty("--rail-panel-width-px", "260px");
    assertAllThreeControlsUsable("true");

    // 2. Collapsed icon spine (46px --rail-panel-width-px while left.mode === "open")
    document.documentElement.style.setProperty("--rail-panel-width-px", "46px");
    assertAllThreeControlsUsable("true");
    // Verify Back and Forward actually navigate while in 46px spine mode.
    fireEvent.click(screen.getByRole("button", { name: "Forward" }));
    expect(current().navigation.canGoForward).toBe(false);
    expect(current().navigation.canGoBack).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(current().navigation.canGoForward).toBe(true);

    // 3. Clicking rail-toggle collapses to spine while keeping left region open
    expect(getRailShellState().mode).toBe("expanded");
    fireEvent.click(screen.getByTestId("rail-toggle"));
    expect(getRailShellState().mode).toBe("spine");
    expect(current().layout.state.regions.left.mode).toBe("open");
    assertAllThreeControlsUsable("true");
    fireEvent.click(screen.getByTestId("rail-toggle"));
    expect(getRailShellState().mode).toBe("expanded");

    // 4. Closed left rail fallback + restore returns to expanded
    act(() => {
      current().layout.closeRegion("left");
    });
    document.documentElement.style.setProperty("--rail-panel-width-px", "0px");
    assertAllThreeControlsUsable("false");
    fireEvent.click(screen.getByTestId("rail-toggle"));
    expect(getRailShellState().mode).toBe("expanded");
    expect(current().layout.state.regions.left.mode).toBe("open");
  });

  it("refuses header toggle and Ctrl/Cmd+B while left rail is locked by Settings/Coding takeover", () => {
    function HotkeyHost() {
      useRailShellHotkey();
      return <AppHeader />;
    }
    let probe: Probe | null = null;
    render(
      <Shell onProbe={(next) => { probe = next; }}>
        <HotkeyHost />
      </Shell>,
    );

    expect(getRailShellState().mode).toBe("expanded");
    act(() => {
      setActiveViewSlotLocks({ left: { mode: "locked-open" } });
    });

    const toggle = screen.getByTestId("rail-toggle") as HTMLButtonElement;
    expect(toggle.disabled).toBe(true);
    fireEvent.click(toggle);
    expect(getRailShellState().mode).toBe("expanded");

    act(() => {
      fireEvent.keyDown(window, { key: "b", code: "KeyB", ctrlKey: true });
    });
    expect(getRailShellState().mode).toBe("expanded");
    expect(probe!.layout.state.regions.left.mode).toBe("open");

    // Exiting takeover re-enables normal spine toggle via click and hotkey.
    act(() => {
      setActiveViewSlotLocks({});
    });
    expect((screen.getByTestId("rail-toggle") as HTMLButtonElement).disabled).toBe(false);
    act(() => {
      fireEvent.keyDown(window, { key: "b", code: "KeyB", ctrlKey: true });
    });
    expect(getRailShellState().mode).toBe("spine");
    fireEvent.click(screen.getByTestId("rail-toggle"));
    expect(getRailShellState().mode).toBe("expanded");
  });

  it("hides rail-toggle in a separate window while keeping Back and Forward", () => {
    mountHeader("popout-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee");
    expect(screen.queryByTestId("rail-toggle")).toBeNull();
    expect(screen.getByRole("button", { name: "Back" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Forward" })).toBeTruthy();
  });

  it("pins shell-base.css edge slot and pill group against shrinking below the 3-button pill width", () => {
    const css = readFileSync(
      resolve(__dirname, "../../../app/styles/shell-base.css"),
      "utf8",
    );
    const root = postcss.parse(css);
    const declsFor = (selector: string) => {
      const map = new Map<string, string>();
      root.walkRules((rule: Rule) => {
        if (rule.selectors.includes(selector)) {
          rule.walkDecls((decl) => {
            map.set(decl.prop, decl.value);
          });
        }
      });
      return map;
    };

    const appHeader = declsFor(".lens-app-header");
    expect(appHeader.get("--lens-header-rail-width")).toMatch(
      /max\(\s*var\(--lens-header-rail-closed-width\)/,
    );
    expect(appHeader.get("--lens-header-rail-closed-width")).toContain("+ 2rem");

    const edgeSlot = declsFor(".lens-header-edge-slot");
    expect(edgeSlot.get("flex")).toBe("0 0 var(--lens-header-rail-width)");
    expect(edgeSlot.get("inline-size")).toBe("var(--lens-header-rail-width)");
    expect(edgeSlot.get("min-inline-size")).toBe("var(--lens-header-rail-closed-width)");

    const pillGroup = declsFor(".lens-header-pill-group");
    expect(pillGroup.get("flex-shrink")).toBe("0");

    const sideTabs = declsFor(".lens-header-side-tabs");
    expect(sideTabs.get("min-inline-size")).toBe("0");
    expect(sideTabs.get("overflow-x")).toBe("auto");
    expect(sideTabs.get("overflow-y")).toBe("hidden");
    expect(sideTabs.get("scrollbar-width")).toBe("none");

    const sideTabBtn = declsFor(".lens-header-side-tabs .lens-button");
    expect(sideTabBtn.get("flex-shrink")).toBe("0");

    const addPaneBtn = declsFor(".lens-header-add-pane");
    expect(addPaneBtn.get("flex-shrink")).toBe("0");
  });

  it("Show side panel restores preserved right-rail tab instead of opening New pane picker on top", () => {
    const { current } = mountHeader();

    // Put a non-chat surface in main so Show side panel runs the restoreRegion branch.
    act(() => {
      current().layout.openSurface({
        kind: "files",
        title: "Files",
        regionAffinity: "main",
        navProvenance: markNavDriven("to"),
      });
    });

    let paId = "";
    let coordinatorId = "";
    act(() => {
      paId = current().layout.openSurface({
        kind: "extension",
        surfaceId: "extension:lens.nexus:nexus-conversation:main:chat-pa",
        extensionId: "lens.nexus",
        extensionSurfaceId: "nexus-conversation",
        title: "PA",
        regionAffinity: "right",
        placement: "tab",
        chatBinding: {
          resolverId: "lens.nexus.conversation",
          target: {
            mode: "session",
            target: "PA",
            agentId: "a_pa",
            sessionId: "s_pa",
            gatewayUrl: "http://127.0.0.1:4100",
          },
        },
        params: { agent: "PA" },
      });
      coordinatorId = current().layout.openSurface({
        kind: "extension",
        surfaceId: "extension:lens.nexus:nexus-conversation:main:chat-triage",
        extensionId: "lens.nexus",
        extensionSurfaceId: "nexus-conversation",
        title: "triage",
        regionAffinity: "right",
        placement: "tab",
        chatBinding: {
          resolverId: "lens.nexus.conversation",
          target: {
            mode: "session",
            target: "triage",
            agentId: "a_triage",
            sessionId: "s_triage",
            gatewayUrl: "http://127.0.0.1:4100",
          },
        },
        params: { agent: "triage" },
      });
    });
    expect(current().layout.state.regions.right.activeSurfaceId).toBe(coordinatorId);
    expect(paId).not.toBe(coordinatorId);

    act(() => {
      current().layout.closeRegion("right");
    });
    expect(current().layout.state.regions.right.mode).toBe("closed");

    const showSideButton = screen.getByRole("button", { name: "Show side panel" });
    act(() => {
      fireEvent.click(showSideButton);
    });

    const right = current().layout.state.regions.right;
    expect(right.mode).toBe("open");
    expect(right.activeSurfaceId).toBe(coordinatorId);
    expect(
      Object.values(current().layout.state.surfaces).some((surface) => surface.kind === "picker"),
    ).toBe(false);
  });
});
