// @vitest-environment jsdom
import { useEffect, useState } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import * as pluginPublic from "@lens/plugin";
import { LayoutGrid, ListTree } from "lucide-react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestRuntime, LensRuntimeProvider } from "@/runtime";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { SettingsProvider } from "@/stores/workbench/appChrome";
import { SessionStoreProvider } from "@/stores/session/sessions";
import { LayoutStoreProvider, useLayoutPort } from "@/stores/workbench/layout";
import {
  registerAgentReach,
  type AgentNotice,
  type AgentReach,
  type ReachableAgent,
} from "@/stores/workbench/agentReach";
import {
  resetRailShellForTests,
  setRailShellMode,
  useRailShell,
} from "@/stores/workbench/railShell";
import {
  registerBundledExtension,
  unregisterExtension,
} from "@/stores/extensions/extensionHost";
import {
  getFileEditorForPath,
  resetFileEditorsForTest,
} from "@/ui/features/explorer/fileEditorRegistry";
import { registerManifestPlugins } from "@/plugin/registerManifestPlugins";
import {
  publishSurfaceHeader,
  resetSurfaceHeadersForTest,
} from "@/ui/workbench/frame/surfaceHeader";
import { PaneTab } from "@/ui/workbench/frame/PaneTab";
import { SurfaceFrameRailSeat } from "@/ui/workbench/frame/SurfaceFrameRailSeat";
import { EaseOfAccess } from "@/ui/extensions/projects-dashboard/access/EaseOfAccess";
import type { AgentPeekLiveState } from "@/ui/features/references/references";

vi.mock("@/stores/workbench/navigation/NavigationProvider", async (original) => ({
  ...(await original<object>()),
  useNavigation: () => ({ to: vi.fn(), back: vi.fn() }),
}));
import {
  buildChromeContract,
  buildRailContract,
  createUnavailableCapabilities,
} from "@/ui/workbench/contracts";
import { markNavDriven } from "@/ui/workbench/contracts/conformanceGate";
import {
  closeSurface,
  createDefaultLayout,
  createIdFactory,
  maximizeSurface,
  openSurface,
  restoreMaximizedSurface,
  wholeScreenRightSizeKey,
} from "@/ui/workbench/protocol";
import { AppHeader } from "@/ui/workbench/chrome/AppHeader";
import { TiledLayout } from "@/ui/workbench/layout/TiledLayout";
import { OverlayHost } from "@/ui/workbench/overlays/OverlayHost";
import { LeftRail, type WindowHalf } from "@/ui/features/left-rail/LeftRail";
import {
  clearMovements,
  isMovementActive,
} from "@/ui/workbench/routing/panelDragSignals";
import { DesignRunView } from "@/ui/features/mockups/designRun/DesignRunView";
import type { DesignRunManifest } from "@/ui/features/mockups/designRun/designRunModel";
import { extractFileOutline } from "@/ui/features/explorer/fileOutline";
import { FileViewer } from "@/ui/features/explorer/FileViewer";
import { promoteManifest } from "@/plugin/loadManifests";
import {
  canTakeWholeScreen,
  resetSurfaceActiveFilePathsForTest,
  setSurfaceActiveFilePath,
  WholeScreenLeftTab,
  WholeScreenLeftTarget,
  WholeScreenOwnerContext,
  WholeScreenRightTab,
  WholeScreenRightTarget,
  WholeScreenSlotsProvider,
  resolveWholeScreenRightSelection,
  useSurfaceLeftTabs,
  useSurfaceRightState,
  useSurfaceRightTabs,
  useWholeScreenActive,
  useWholeScreenLeftHosted,
  useWholeScreenRightControls,
  useWholeScreenRightHosted,
  useWholeScreenSlotsStore,
  wholeScreenSurfaceOf,
} from "./index";

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  if (typeof Element !== "undefined" && !Element.prototype.animate) {
    Element.prototype.animate = (() => {
      const anim = {
        onfinish: null as null | (() => void),
        oncancel: null as null | (() => void),
        cancel() {
          this.oncancel?.();
        },
        finish() {
          this.onfinish?.();
        },
      };
      queueMicrotask(() => anim.onfinish?.());
      return anim;
    }) as unknown as Element["animate"];
  }
});

afterEach(() => {
  cleanup();
  clearMovements();
  resetRailShellForTests();
  unregisterExtension("lens.test-whole-screen");
  vi.unstubAllGlobals();
});

const SAMPLE_RUN: DesignRunManifest = {
  schema: "lens.design-run",
  version: 1,
  id: "run-sample",
  title: "Workspace Shell",
  ticket: null,
  generation: 1,
  viewports: [{ id: "desktop", kind: "desktop", width: 1280, height: 800 }],
  screens: [
    { id: "home", label: "Home", icon: "Home", states: [{ id: "default", label: "Default" }] },
    { id: "settings", label: "Settings", icon: "Settings", states: [{ id: "default", label: "Default" }] },
  ],
  directions: [{ id: "dir-a", letter: "A", name: "Quiet rail" }],
  revisions: [
    {
      id: "a1",
      direction: "dir-a",
      label: "A1",
      title: "Initial pass",
      parent: null,
      files: { "a1-home.html": "hash-a1" },
      boards: [{ screen: "home", state: "default", viewport: "desktop", entry: "a1-home.html" }],
    },
  ],
  order: ["a1"],
  default: { revision: "a1", screen: "home", state: "default", viewport: "desktop" },
};

function TestLeftRail({
  surfaceId,
  wholeScreen,
}: {
  surfaceId: string | null;
  wholeScreen: boolean;
}) {
  const railShell = useRailShell();
  const declared = useSurfaceLeftTabs(surfaceId);
  const halves: readonly WindowHalf[] = declared.map((tab) => ({
    id: `${surfaceId}/${tab.id}`,
    label: tab.label,
    Icon: tab.Icon ?? LayoutGrid,
    content: (
      <WholeScreenLeftTarget
        key={`${surfaceId}/${tab.id}`}
        owner={surfaceId!}
        tabId={tab.id}
      />
    ),
  }));
  return (
    <LeftRail
      folded={railShell.mode === "spine"}
      toggle={() => setRailShellMode(railShell.mode === "spine" ? "expanded" : "spine")}
      search={() => {}}
      settings={{ active: false, open: () => {} }}
      windowId={surfaceId ?? "chat"}
      halves={halves}
      wholeScreen={wholeScreen}
      pages={[]}
      limits={null}
      workspace={{
        chats: null,
        conversation: "",
        agents: 0,
        tasks: false,
        blocks: [],
        projects: [],
        activeProjectId: null,
        projectsLoading: false,
        openProject: () => {},
        createProject: () => {},
      }}
    />
  );
}

describe("whole-screen surface eligibility", () => {
  it("allows mockups and files, excludes chat and session brief, and honours plugin opt-out", () => {
    const ids = createIdFactory();
    const base = createDefaultLayout(ids);
    const chatId = base.regions.main.activeSurfaceId!;
    const mockups = openSurface(base, {
      kind: "mockups",
      title: "Mock-ups",
      regionAffinity: "right",
      placement: "tab",
      cardinality: 1,
    }, ids);
    const brief = openSurface(mockups.state, {
      kind: "context",
      title: "Session Brief",
      regionAffinity: "right",
      placement: "tab",
      cardinality: 1,
    }, ids);

    expect(canTakeWholeScreen(brief.state.surfaces[chatId])).toBe(false);
    expect(canTakeWholeScreen(brief.state.surfaces[brief.surfaceId])).toBe(false);
    expect(canTakeWholeScreen(brief.state.surfaces[mockups.surfaceId])).toBe(true);

    registerBundledExtension(
      {
        id: "lens.test-whole-screen",
        name: "Test Plugin",
        description: "Test",
        status: "installed",
        Icon: LayoutGrid,
      },
      (host) => {
        host.surfaces.register({
          id: "opt-out-view",
          label: "Opt Out",
          description: "Opt Out",
          preferredChrome: "main",
          preferredSlot: "main",
          headerInset: "offset",
          wholeScreen: { eligible: false },
          Render: () => null,
        });
        host.surfaces.register({
          id: "plain-view",
          label: "Plain",
          description: "Plain",
          preferredChrome: "main",
          preferredSlot: "main",
          headerInset: "offset",
          Render: () => null,
        });
      },
      { source: "manifest" },
    );

    const optOut = openSurface(brief.state, {
      kind: "extension",
      extensionId: "lens.test-whole-screen",
      extensionSurfaceId: "opt-out-view",
      title: "Opt Out",
      regionAffinity: "right",
      placement: "tab",
    }, ids);
    const plain = openSurface(optOut.state, {
      kind: "extension",
      extensionId: "lens.test-whole-screen",
      extensionSurfaceId: "plain-view",
      title: "Plain",
      regionAffinity: "right",
      placement: "tab",
    }, ids);

    expect(canTakeWholeScreen(plain.state.surfaces[optOut.surfaceId])).toBe(false);
    expect(canTakeWholeScreen(plain.state.surfaces[plain.surfaceId])).toBe(true);
    expect(wholeScreenSurfaceOf(maximizeSurface(plain.state, mockups.surfaceId), true)?.id).toBe(
      mockups.surfaceId,
    );
    expect(wholeScreenSurfaceOf(maximizeSurface(plain.state, mockups.surfaceId), false)).toBeNull();
  });
});

describe("layout restore on leave, close, and pop-out", () => {
  it("restores right rail mode and size on restore and on closing the maximized surface", () => {
    const ids = createIdFactory();
    const base = createDefaultLayout(ids);
    const opened = openSurface(base, {
      kind: "mockups",
      title: "Mock-ups",
      regionAffinity: "right",
      placement: "tab",
      cardinality: 1,
    }, ids);
    const withRightSize = {
      ...opened.state,
      regions: {
        ...opened.state.regions,
        right: { ...opened.state.regions.right, mode: "open" as const, size: 410 },
      },
    };

    const expanded = maximizeSurface(withRightSize, opened.surfaceId);
    expect(expanded.maximized?.wholeScreenRestore).toMatchObject({
      rightMode: "open",
      rightSize: 410,
    });

    const mutated = {
      ...expanded,
      regions: {
        ...expanded.regions,
        right: { ...expanded.regions.right, mode: "closed" as const, size: 300 },
      },
    };
    const restored = restoreMaximizedSurface(mutated);
    expect(restored.maximized).toBeNull();
    expect(restored.regions.right.mode).toBe("open");
    expect(restored.regions.right.size).toBe(410);

    const closedWhileExpanded = closeSurface(mutated, opened.surfaceId, ids);
    expect(closedWhileExpanded.maximized).toBeNull();
    expect(closedWhileExpanded.regions.right.tree).toBeNull();
    expect(closedWhileExpanded.regions.right.mode).toBe("closed");
    expect(closedWhileExpanded.regions.right.size).toBe(410);
  });
});

describe("whole-screen slots, left rail multi-tab, right drawer, docked chat, and Escape", () => {
  function mountWorkbench(options?: {
    twoLeftTabs?: boolean;
    noRightTabs?: boolean;
    surfaceKind?: "mockups" | "files";
    surfaceRegion?: "main" | "right";
    preOpenRightFile?: boolean;
  }) {
    const ids = createIdFactory();
    let seed = createDefaultLayout(ids);
    let preOpenedRightId: string | null = null;
    if (options?.preOpenRightFile) {
      const pre = openSurface(seed, {
        kind: "files",
        title: "Prior Right File",
        regionAffinity: "right",
        placement: "tab",
      }, ids);
      seed = pre.state;
      preOpenedRightId = pre.surfaceId;
    }
    const opened = openSurface(seed, {
      kind: options?.surfaceKind ?? "mockups",
      title: options?.surfaceKind === "files" ? "Files" : "Mock-ups",
      regionAffinity: options?.surfaceRegion ?? "right",
      placement: "tab",
      cardinality: options?.surfaceKind === "files" ? undefined : 1,
      ...(options?.surfaceRegion === "main" ? { navProvenance: markNavDriven("to") } : {}),
    }, ids);
    const rail = buildRailContract({
      id: "left",
      label: "Workspace",
      header: buildChromeContract({ layout: opened.state }).header,
      controls: "none",
      capabilities: createUnavailableCapabilities(),
      composition: {
        kind: "single",
        paneChrome: "none",
        backdrop: "full-rail",
        pane: { surfaceId: "projects", contributionId: "projects", kind: "projects", title: "Workspace" },
      },
    });

    let layout!: ReturnType<typeof useLayoutPort>;
    let slotsStore!: NonNullable<ReturnType<typeof useWholeScreenSlotsStore>>;
    let surfaceMountCount = 0;

    function MockSurface() {
      useEffect(() => {
        surfaceMountCount += 1;
      }, []);
      const leftHosted = useWholeScreenLeftHosted("mockups");
      const rightHosted = useWholeScreenRightHosted("notes");
      const rightControls = useWholeScreenRightControls();
      return (
        <div data-testid="mock-surface-body" data-left-hosted={String(leftHosted)} data-right-hosted={String(rightHosted)}>
          <WholeScreenLeftTab id="mockups" label="Mock-ups" Icon={LayoutGrid}>
            <div data-testid="portaled-left-mockups">Mock-ups rail list</div>
          </WholeScreenLeftTab>
          {options?.twoLeftTabs ? (
            <WholeScreenLeftTab id="outline" label="Very Long Outline Tab Heading That Truncates" Icon={ListTree}>
              <div data-testid="portaled-left-outline">Document outline</div>
            </WholeScreenLeftTab>
          ) : null}
          {!options?.noRightTabs ? (
            <>
              <WholeScreenRightTab id="notes" label="Notes" badge={2}>
                <div data-testid="portaled-right-notes">Notes drawer content</div>
              </WholeScreenRightTab>
              <WholeScreenRightTab id="marks" label="Marks">
                <div data-testid="portaled-right-marks">Marks drawer content</div>
              </WholeScreenRightTab>
            </>
          ) : null}
          <button type="button" onClick={() => rightControls.openTab("notes")}>
            Open notes from body
          </button>
          <input type="search" aria-label="Search inside pane" />
          <div className="cm-editor">
            <div contentEditable suppressContentEditableWarning aria-label="Code editor">
              hello
            </div>
          </div>
          <div role="dialog" aria-label="Inline dialog">
            <button type="button">Inside dialog</button>
          </div>
        </div>
      );
    }

    function Harness() {
      layout = useLayoutPort();
      slotsStore = useWholeScreenSlotsStore()!;
      const wholeScreenOwner = wholeScreenSurfaceOf(layout.state, true);
      const ownerId = wholeScreenOwner?.id ?? null;
      return (
        <>
          <TiledLayout
            port={layout}
            railContract={rail}
            renderRailPane={() => (
              <TestLeftRail
                surfaceId={ownerId}
                wholeScreen={Boolean(wholeScreenOwner)}
              />
            )}
            renderSurface={(surface) => {
              const isOwner = surface.id === ownerId;
              const body =
                surface.id === opened.surfaceId ? (
                  <MockSurface />
                ) : surface.id === preOpenedRightId ? (
                  <div data-testid="stashed-prior-right">Prior Right File Body</div>
                ) : surface.kind === "picker" ? (
                  <div data-testid="docked-picker-body">New pane picker</div>
                ) : (
                  <div data-testid={`surface-body-${surface.id}`}>{surface.title}</div>
                );
              return (
                <WholeScreenOwnerContext.Provider
                  value={{
                    surfaceId: surface.id,
                    wholeScreen: isOwner,
                    ownsLeftRail: isOwner,
                    ownsRightDrawer: isOwner,
                  }}
                >
                  {body}
                </WholeScreenOwnerContext.Provider>
              );
            }}
          />
          <AppHeader />
          <OverlayHost />
        </>
      );
    }

    render(
      <LensRuntimeProvider runtime={createTestRuntime()}>
        <WorkbenchEngineProvider>
          <SessionStoreProvider>
            <SettingsProvider>
              <WholeScreenSlotsProvider>
                <LayoutStoreProvider ephemeral initialLayout={opened.state}>
                  <Harness />
                </LayoutStoreProvider>
              </WholeScreenSlotsProvider>
            </SettingsProvider>
          </SessionStoreProvider>
        </WorkbenchEngineProvider>
      </LensRuntimeProvider>,
    );

    return {
      surfaceId: opened.surfaceId,
      preOpenedRightId,
      layout: () => layout,
      slots: () => slotsStore,
      mountCount: () => surfaceMountCount,
    };
  }

  it("mounts 1 or 2 own left-rail tabs beside Workspace, switches tabs, and shows folded icon stack", () => {
    const wb = mountWorkbench({ twoLeftTabs: true });
    act(() => wb.layout().maximizeSurface(wb.surfaceId));

    const wsButton = screen.getByRole("button", { name: "Workspace" });
    const mockupsButton = screen.getByRole("button", { name: "Mock-ups" });
    const outlineButton = screen.getByRole("button", {
      name: "Very Long Outline Tab Heading That Truncates",
    });

    expect(wsButton).toBeTruthy();
    expect(mockupsButton.getAttribute("aria-pressed")).toBe("true");
    expect(outlineButton.getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByTestId("portaled-left-mockups")).toBeTruthy();

    fireEvent.click(outlineButton);
    expect(outlineButton.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByTestId("portaled-left-outline")).toBeTruthy();

    vi.useFakeTimers();
    try {
      act(() => setRailShellMode("spine"));
      act(() => {
        vi.advanceTimersByTime(500);
      });
    } finally {
      vi.useRealTimers();
    }
    expect(document.querySelector(".lens-lr-stack")).not.toBeNull();
    expect(screen.getByRole("button", { name: "Workspace" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Mock-ups" })).toBeTruthy();
  });

  it("hosts own right tabs in the regular right rail alongside docked chat and + tabs, and returns docked chat on leave", async () => {
    const wb = mountWorkbench();
    act(() => wb.layout().maximizeSurface(wb.surfaceId));

    // No second right-drawer button exists; the regular side-panel button opens it.
    expect(document.querySelector("[data-whole-screen-right-toggle]")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Open notes from body" }));
    expect(document.querySelector('[data-whole-screen-side="true"]')).not.toBeNull();
    expect(screen.getByTestId("portaled-right-notes")).toBeTruthy();
    expect(screen.getByRole("tab", { name: /Notes/i }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("tab", { name: /Marks/i })).toBeTruthy();
    // Own tabs are unclosable.
    expect(screen.getByRole("tab", { name: /Notes/i }).querySelector("button")).toBeNull();
    // No hairline divider yet while only own tabs exist.
    expect(document.querySelector(".lens-ws-right-tab-sep")).toBeNull();
    expect(wb.mountCount()).toBe(1);

    const onUndock = vi.fn();
    let draftText = "unsent draft line";
    act(() => {
      wb.slots().dockChat(wb.surfaceId, {
        id: "agent-peer",
        title: "peer",
        content: (
          <textarea
            aria-label="Docked chat composer"
            defaultValue={draftText}
            onChange={(e) => {
              draftText = e.target.value;
            }}
          />
        ),
        onUndock,
      });
    });

    // Hairline divider appears between own tabs and docked chat.
    expect(document.querySelector(".lens-ws-right-tab-sep")).not.toBeNull();
    const composer = screen.getByLabelText("Docked chat composer") as HTMLTextAreaElement;
    expect(composer.value).toBe("unsent draft line");
    fireEvent.change(composer, { target: { value: "still typing before Esc" } });
    expect(draftText).toBe("still typing before Esc");

    // + opens a real docked pane alongside own tabs without leaving whole-screen.
    fireEvent.click(screen.getByTestId("header-add-pane"));
    expect(wb.layout().state.maximized?.surfaceId).toBe(wb.surfaceId);
    expect(screen.getByTestId("docked-picker-body")).toBeTruthy();

    // Hide/Show uses the single regular side-panel toggle.
    fireEvent.click(screen.getByTitle("Hide side panel"));
    expect(document.querySelector('[data-whole-screen-side="true"]')).toBeNull();
    fireEvent.click(screen.getByTitle("Show side panel"));
    expect(document.querySelector('[data-whole-screen-side="true"]')).not.toBeNull();

    act(() => wb.slots().returnAllDockedChats());
    await act(async () => {
      await Promise.resolve();
    });
    expect(onUndock).toHaveBeenCalledTimes(1);
    expect(draftText).toBe("still typing before Esc");
    expect(isMovementActive()).toBe(false);
  });

  it("starts right rail shut for a surface without own tabs, opens picker on Show side panel, and restores prior right rail on Esc", () => {
    const wb = mountWorkbench({
      noRightTabs: true,
      surfaceKind: "files",
      surfaceRegion: "main",
      preOpenRightFile: true,
    });
    const priorRightId = wb.preOpenedRightId!;
    const beforeSize = wb.layout().state.regions.right.size;

    act(() => wb.layout().maximizeSurface(wb.surfaceId));
    expect(document.querySelector('[data-whole-screen-side="true"]')).toBeNull();
    // Stashed pre-expand right rail remains mounted behind maximized.
    const stashed = screen.getByTestId("stashed-prior-right");
    expect(stashed.closest("[data-behind-maximized]")).not.toBeNull();

    // Regular Show side panel opens the New-pane picker into the whole-screen right rail.
    fireEvent.click(screen.getByTitle("Show side panel"));
    expect(document.querySelector('[data-whole-screen-side="true"]')).not.toBeNull();
    expect(screen.getByTestId("docked-picker-body")).toBeTruthy();

    // Resizing while large remembers width per surface kind without permanently overwriting regular right width.
    act(() => wb.layout().resizeRegion("right", 0.42));
    const maxSurface = wb.layout().state.surfaces[wb.surfaceId]!;
    expect(wb.layout().state.regions.right.kindSizes?.[wholeScreenRightSizeKey(maxSurface)]).toBeCloseTo(0.42, 4);

    // Leaving via Esc drops the transient picker and restores prior right tab and width.
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(wb.layout().state.maximized).toBeNull();
    expect(wb.layout().state.regions.right.mode).toBe("open");
    expect(wb.layout().state.regions.right.activeSurfaceId).toBe(priorRightId);
    expect(wb.layout().state.regions.right.size).toBeCloseTo(beforeSize, 4);
    expect(screen.queryByTestId("docked-picker-body")).toBeNull();

    // Re-entering whole-screen for the same kind remembers the chosen 0.42 width.
    act(() => wb.layout().maximizeSurface(wb.surfaceId));
    fireEvent.click(screen.getByTitle("Show side panel"));
    const sideEl = document.querySelector<HTMLElement>('[data-whole-screen-side="true"]');
    expect(sideEl?.style.flex).toContain("42%");
  });

  it("yields Escape to search boxes, editors, and dialogs, and leaves whole-screen only when pane owns it", () => {
    const wb = mountWorkbench();
    act(() => wb.layout().maximizeSurface(wb.surfaceId));

    fireEvent.keyDown(screen.getByLabelText("Search inside pane"), { key: "Escape" });
    expect(wb.layout().state.maximized).not.toBeNull();

    fireEvent.keyDown(screen.getByLabelText("Code editor"), { key: "Escape" });
    expect(wb.layout().state.maximized).not.toBeNull();

    fireEvent.keyDown(screen.getByRole("button", { name: "Inside dialog" }), { key: "Escape" });
    expect(wb.layout().state.maximized).not.toBeNull();

    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(wb.layout().state.maximized).toBeNull();
  });
});

describe("DesignRunView whole-screen integration", () => {
  it("portals navigator to the left rail and NotesDock to the right drawer with no duplicate panels", () => {
    const surfaceId = "surf-mockups";
    render(
      <LensRuntimeProvider runtime={createTestRuntime()}>
        <WholeScreenSlotsProvider>
          <div style={{ display: "flex", width: 1280, height: 800 }}>
            <TestLeftRail surfaceId={surfaceId} wholeScreen={true} />
            <WholeScreenOwnerContext.Provider
              value={{
                surfaceId,
                wholeScreen: true,
                ownsLeftRail: true,
                ownsRightDrawer: true,
              }}
            >
              <DesignRunView
                run={SAMPLE_RUN}
                root="/tmp/mockups/run-sample"
                manifestPath="/tmp/mockups/run-sample/design-run.json"
                target={null}
                lastSelection={null}
                onSelectionChange={() => {}}
                mode="canvas"
                onModeChange={() => {}}
              />
            </WholeScreenOwnerContext.Provider>
          </div>
        </WholeScreenSlotsProvider>
      </LensRuntimeProvider>,
    );

    // Navigator sits inside the left rail slot, not duplicated inside DesignRunView.
    const leftSlot = document.querySelector<HTMLElement>('[data-whole-screen-left-tab="mockups"]');
    expect(leftSlot).not.toBeNull();
    expect(leftSlot!.querySelector('aside[aria-label="Navigator"]')).not.toBeNull();
    expect(document.querySelectorAll('aside[aria-label="Navigator"]').length).toBe(1);
    expect(screen.getByRole("button", { name: "Mock-ups" })).toBeTruthy();
  });
});

describe("plugin manifest wholeScreen schema validation", () => {
  it("accepts valid surface and fileEditor wholeScreen declarations and rejects invalid counts or duplicate ids", () => {
    const valid = promoteManifest("lens.sample-ws", {
      id: "lens.sample-ws",
      name: "Sample",
      version: "0.1.0",
      contributes: {
        surfaces: [
          {
            id: "board",
            label: "Board",
            slot: "main",
            chrome: "main",
            headerInset: "offset",
            wholeScreen: {
              eligible: true,
              leftTabs: [
                { id: "clips", label: "Clips" },
                { id: "sound", label: "Sound" },
                { id: "lookbook", label: "Lookbook" },
                { id: "storyboard", label: "Storyboard", icon: "ListTree" },
              ],
              rightTabs: [
                { id: "changes", label: "Changes", defaultOpen: false },
                { id: "look", label: "Look" },
                { id: "text", label: "Text" },
                { id: "mixer", label: "Mixer" },
              ],
            },
          },
        ],
        fileEditors: [
          {
            id: "deck",
            title: "Deck",
            extensions: [".deck"],
            binaryCapable: true,
            maxEditBytes: 1024,
            wholeScreen: {
              leftTab: { id: "slides", label: "Slides" },
              rightTabs: [{ id: "notes", label: "Notes" }],
            },
          },
        ],
      },
    });
    expect(valid.error).toBeNull();
    expect(valid.manifest?.contributes.surfaces?.[0]?.wholeScreen?.leftTabs).toHaveLength(4);
    expect(valid.manifest?.contributes.surfaces?.[0]?.wholeScreen?.rightTabs).toHaveLength(4);
    expect(valid.manifest?.contributes.fileEditors?.[0]?.wholeScreen?.rightTabs).toHaveLength(1);

    const tooManyLeft = promoteManifest("lens.sample-ws-bad", {
      id: "lens.sample-ws-bad",
      name: "Sample",
      version: "0.1.0",
      contributes: {
        surfaces: [
          {
            id: "board",
            label: "Board",
            slot: "main",
            chrome: "main",
            headerInset: "offset",
            wholeScreen: {
              leftTabs: [
                { id: "a", label: "A" },
                { id: "b", label: "B" },
                { id: "c", label: "C" },
                { id: "d", label: "D" },
                { id: "e", label: "E" },
              ],
            },
          },
        ],
      },
    });
    expect(tooManyLeft.manifest).toBeNull();
    expect(tooManyLeft.error).toContain("wholeScreen");

    const tooManyRight = promoteManifest("lens.sample-ws-bad-right", {
      id: "lens.sample-ws-bad-right",
      name: "Sample",
      version: "0.1.0",
      contributes: {
        surfaces: [
          {
            id: "board",
            label: "Board",
            slot: "main",
            chrome: "main",
            headerInset: "offset",
            wholeScreen: {
              rightTabs: [
                { id: "a", label: "A" },
                { id: "b", label: "B" },
                { id: "c", label: "C" },
                { id: "d", label: "D" },
                { id: "e", label: "E" },
              ],
            },
          },
        ],
      },
    });
    expect(tooManyRight.manifest).toBeNull();
    expect(tooManyRight.error).toContain("wholeScreen");

    const duplicateRight = promoteManifest("lens.sample-ws-dup", {
      id: "lens.sample-ws-dup",
      name: "Sample",
      version: "0.1.0",
      contributes: {
        fileEditors: [
          {
            id: "deck",
            title: "Deck",
            extensions: [".deck"],
            binaryCapable: false,
            maxEditBytes: 1024,
            wholeScreen: {
              rightTabs: [
                { id: "notes", label: "Notes" },
                { id: "notes", label: "Other" },
              ],
            },
          },
        ],
      },
    });
    expect(duplicateRight.manifest).toBeNull();
    expect(duplicateRight.error).toContain("wholeScreen");
  });

  it("preserves fileEditor.wholeScreen through manifest registration and honors editor opt-out", async () => {
    const promoted = promoteManifest("lens.sample-editor-optout", {
      id: "lens.sample-editor-optout",
      name: "Optout Editor",
      version: "0.1.0",
      frontend: { entry: "./ui/index.ts" },
      contributes: {
        fileEditors: [
          {
            id: "locked-viewer",
            title: "Locked Viewer",
            extensions: [".optout"],
            binaryCapable: false,
            maxEditBytes: 4096,
            wholeScreen: { eligible: false },
          },
        ],
      },
    });
    expect(promoted.error).toBeNull();
    const manifest = promoted.manifest!;
    const reg = registerManifestPlugins({
      manifests: [promoted],
      entries: {
        [manifest.id]: async () => ({
          default: { id: manifest.id, activate: () => {} },
        }),
      },
    });
    expect(reg.failed).toEqual([]);
    try {
      const editor = getFileEditorForPath("/workspace/diagram.optout");
      expect(editor?.wholeScreen?.eligible).toBe(false);

      const ids = createIdFactory();
      const base = createDefaultLayout(ids);
      const files = openSurface(
        base,
        {
          kind: "files",
          title: "Files",
          regionAffinity: "right",
          placement: "tab",
          params: { path: "/workspace/diagram.optout" },
        },
        ids,
      );
      expect(canTakeWholeScreen(files.state.surfaces[files.surfaceId])).toBe(false);

      setSurfaceActiveFilePath(files.surfaceId, "/workspace/notes.md");
      expect(canTakeWholeScreen(files.state.surfaces[files.surfaceId])).toBe(true);

      setSurfaceActiveFilePath(files.surfaceId, "/workspace/diagram.optout");
      expect(canTakeWholeScreen(files.state.surfaces[files.surfaceId])).toBe(false);
    } finally {
      resetSurfaceActiveFilePathsForTest();
      await unregisterExtension(manifest.id);
      resetFileEditorsForTest();
    }
  });
});

describe("whole-screen restore when closing maximized right-rail tabs", () => {
  it("keeps the right rail closed when its sole maximized tab is closed", () => {
    const ids = createIdFactory();
    const base = createDefaultLayout(ids);
    const sole = openSurface(
      base,
      { kind: "mockups", title: "Mock-ups", regionAffinity: "right", placement: "tab" },
      ids,
    );
    expect(sole.state.regions.right.mode).toBe("open");
    const expanded = maximizeSurface(sole.state, sole.surfaceId);
    const afterClose = closeSurface(expanded, sole.surfaceId, ids);
    expect(afterClose.maximized).toBeNull();
    expect(afterClose.regions.right.tree).toBeNull();
    expect(afterClose.regions.right.mode).toBe("closed");
  });

  it("restores the right rail open when another tab remains after closing the maximized tab", () => {
    const ids = createIdFactory();
    const base = createDefaultLayout(ids);
    const first = openSurface(
      base,
      { kind: "files", title: "Files", regionAffinity: "right", placement: "tab" },
      ids,
    );
    const second = openSurface(
      first.state,
      { kind: "mockups", title: "Mock-ups", regionAffinity: "right", placement: "tab" },
      ids,
    );
    const expanded = maximizeSurface(second.state, second.surfaceId);
    const afterClose = closeSurface(expanded, second.surfaceId, ids);
    expect(afterClose.maximized).toBeNull();
    expect(afterClose.regions.right.tree).not.toBeNull();
    expect(afterClose.regions.right.mode).toBe("open");
  });
});

describe("folded left rail and whole-screen tab title", () => {
  afterEach(() => {
    resetSurfaceHeadersForTest();
  });

  it("keeps the surface tab marked and hides Workspace agents when folded, unfolding on press", () => {
    const ownTabs: readonly WindowHalf[] = [
      {
        id: "mockups",
        label: "Mock-ups",
        Icon: LayoutGrid,
        content: <div>Mock-up directions</div>,
      },
    ];
    function Harness() {
      const [folded, setFolded] = useState(false);
      return (
        <LeftRail
          folded={folded}
          toggle={() => setFolded((v) => !v)}
          search={() => {}}
          settings={{ active: false, open: () => {} }}
          windowId="mockups-win"
          halves={ownTabs}
          wholeScreen
          pages={[]}
          limits={null}
          workspace={{
            chats: null,
            conversation: "",
            agents: 1,
            tasks: false,
            blocks: [],
            projects: [],
            activeProjectId: null,
            projectsLoading: false,
            openProject: () => {},
            createProject: () => {},
          }}
        />
      );
    }
    const { container } = render(<Harness />);
    // Fold the rail while Mock-ups is active.
    fireEvent.click(screen.getByRole("button", { name: "Collapse rail" }));
    const mockupsBtn = screen.getByRole("button", { name: "Mock-ups" });
    const workspaceBtn = screen.getByRole("button", { name: "Workspace" });
    expect(mockupsBtn.getAttribute("aria-pressed")).toBe("true");
    expect(workspaceBtn.getAttribute("aria-pressed")).toBe("false");
    const wsSide = container.querySelector(".lens-lr-side");
    expect(wsSide?.hasAttribute("data-shown")).toBe(false);

    // Clicking Workspace unfolds directly onto Workspace.
    fireEvent.click(workspaceBtn);
    expect(container.querySelector(".lens-lr")?.hasAttribute("data-folded")).toBe(false);
    expect(screen.getByRole("button", { name: "Workspace" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("uses the open item title on the whole-screen tab with crumb in tooltip and omits duplicate seat title", () => {
    const ids = createIdFactory();
    const base = createDefaultLayout(ids);
    const opened = openSurface(
      base,
      { kind: "mockups", title: "Mock-ups", regionAffinity: "right", placement: "tab" },
      ids,
    );
    const expanded = maximizeSurface(opened.state, opened.surfaceId);
    publishSurfaceHeader(opened.surfaceId, {
      identity: { title: "Profile settings redesign", crumb: "PRJ-42" },
    });

    function StripHarness() {
      const port = useLayoutPort();
      const surface = port.state.surfaces[opened.surfaceId]!;
      return (
        <div>
          <PaneTab
            pane={{
              id: surface.id,
              surfaceId: surface.id,
              kind: "mockups",
              title: surface.title,
              slot: "right",
              chrome: "rail",
              closable: true,
              active: true,
            }}
            surface={surface}
            port={port}
            isActive
            onClose={() => {}}
            onSelect={() => {}}
          />
          <SurfaceFrameRailSeat surface={surface} port={port} />
        </div>
      );
    }

    const runtime = createTestRuntime();
    render(
      <LensRuntimeProvider runtime={runtime}>
        <WorkbenchEngineProvider>
          <LayoutStoreProvider ephemeral initialLayout={expanded}>
            <WholeScreenSlotsProvider>
              <StripHarness />
            </WholeScreenSlotsProvider>
          </LayoutStoreProvider>
        </WorkbenchEngineProvider>
      </LensRuntimeProvider>,
    );

    const tab = screen.getByRole("tab");
    expect(tab.textContent).toContain("Profile settings redesign");
    expect(tab.getAttribute("title")).toBe("Profile settings redesign · PRJ-42");
    expect(tab.getAttribute("data-whole-screen-tab")).toBe("true");
    const seatedTitles = document.querySelectorAll('[data-seat="rail-strip"] .lens-surface-frame-title');
    expect(seatedTitles.length).toBe(0);
  });

  it("uses a plugin header descriptor title on the whole-screen tab and updates live", () => {
    const extensionId = "lens.descriptor-whole-screen-test";
    let currentTitle = "Opening reel";
    let currentSubtitle = "01:24";
    const listeners = new Set<() => void>();
    registerBundledExtension(
      {
        id: extensionId,
        name: "Video",
        description: "Video",
        status: "installed",
        Icon: LayoutGrid,
      },
      (host) => {
        host.surfaces.register({
          id: "studio",
          label: "Video",
          description: "Video",
          preferredChrome: "main",
          preferredSlot: "main",
          headerInset: "offset",
          header: "descriptor",
          headerFactory: () => ({
            getSnapshot: () => ({
              title: currentTitle,
              subtitle: currentSubtitle,
            }),
            subscribe: (listener: () => void) => {
              listeners.add(listener);
              return () => {
                listeners.delete(listener);
              };
            },
          }),
          Render: () => <div>Video studio</div>,
        });
      },
      { source: "manifest" },
    );

    try {
      const ids = createIdFactory();
      const base = createDefaultLayout(ids);
      const opened = openSurface(
        base,
        {
          kind: "extension",
          extensionId,
          extensionSurfaceId: "studio",
          title: "Video",
          regionAffinity: "main",
          placement: "tab",
          navProvenance: markNavDriven("to"),
        },
        ids,
      );
      const expanded = maximizeSurface(opened.state, opened.surfaceId);

      function DescriptorTabHarness() {
        const port = useLayoutPort();
        const surface = port.state.surfaces[opened.surfaceId]!;
        return (
          <div>
            <PaneTab
              pane={{
                id: surface.id,
                surfaceId: surface.id,
                kind: "extension",
                extensionId,
                extensionSurfaceId: "studio",
                title: surface.title,
                slot: "main",
                chrome: "main",
                closable: true,
                active: true,
              }}
              surface={surface}
              port={port}
              isActive
              onClose={() => {}}
              onSelect={() => {}}
            />
            <button type="button" onClick={() => port.restoreMaximizedSurface()}>
              Restore
            </button>
          </div>
        );
      }

      const runtime = createTestRuntime();
      render(
        <LensRuntimeProvider runtime={runtime}>
          <WorkbenchEngineProvider>
            <LayoutStoreProvider ephemeral initialLayout={expanded}>
              <WholeScreenSlotsProvider>
                <DescriptorTabHarness />
              </WholeScreenSlotsProvider>
            </LayoutStoreProvider>
          </WorkbenchEngineProvider>
        </LensRuntimeProvider>,
      );

      const tab = screen.getByRole("tab");
      expect(tab.textContent).toContain("Opening reel");
      expect(tab.getAttribute("title")).toBe("Opening reel · 01:24");
      expect(tab.getAttribute("data-whole-screen-tab")).toBe("true");
      expect(screen.getByRole("button", { name: "Close Opening reel" })).toBeTruthy();

      act(() => {
        currentTitle = "Final cut";
        currentSubtitle = "02:10";
        for (const listener of listeners) listener();
      });

      expect(tab.textContent).toContain("Final cut");
      expect(tab.getAttribute("title")).toBe("Final cut · 02:10");

      fireEvent.click(screen.getByRole("button", { name: "Restore" }));
      const restoredTab = screen.getByRole("tab");
      expect(restoredTab.textContent).toContain("Video");
      expect(restoredTab.textContent).not.toContain("Final cut");
      expect(restoredTab.getAttribute("data-whole-screen-tab")).toBeNull();
    } finally {
      unregisterExtension(extensionId);
    }
  });
});

describe("docked small chat live session replacement and scroll follow", () => {
  it("reconnects docked chat when an agent restarts and follows new messages after returning from Notes", async () => {
    const ids = createIdFactory();
    const talk = openSurface(
      createDefaultLayout(ids),
      {
        kind: "extension",
        extensionId: "lens.nexus",
        extensionSurfaceId: "nexus-conversation",
        presentation: "chat",
        title: "scout",
        params: { target: "scout", agentId: "a_scout" },
        regionAffinity: "right",
        placement: "tab",
      },
      ids,
    );
    const mockups = openSurface(
      talk.state,
      { kind: "mockups", title: "Mock-ups", regionAffinity: "right", placement: "tab" },
      ids,
    );
    const expanded = maximizeSurface(mockups.state, mockups.surfaceId);

    let seat = "seat-1";
    let sessionSnapshot: AgentPeekLiveState | null = {
      name: "scout",
      state: "idle",
      messages: [{ id: "m1", mine: false, author: "scout", body: "Initial reply." }],
      canSend: true,
      send: async () => {},
    };
    const agentListeners = new Set<() => void>();
    const sessionListeners = new Set<() => void>();
    const noticeListeners = new Set<() => void>();
    const notices: AgentNotice[] = [];

    const reach: AgentReach = {
      useAgents: () => {
        const [, setTick] = useState(0);
        useEffect(() => {
          const bump = () => setTick((t) => t + 1);
          agentListeners.add(bump);
          return () => {
            agentListeners.delete(bump);
          };
        }, []);
        const agent: ReachableAgent = {
          key: "a_scout",
          seat,
          name: "scout",
          agentId: "a_scout",
          seed: "scout",
          working: false,
          offline: false,
          state: "Idle",
        };
        return { agents: [agent], recent: ["a_scout"] };
      },
      openSession: () => {
        const capturedSeat = seat;
        return {
          getSnapshot: () => (capturedSeat === seat ? sessionSnapshot : null),
          subscribe: (listener) => {
            sessionListeners.add(listener);
            return () => {
              sessionListeners.delete(listener);
            };
          },
        };
      },
      openChat: () => true,
      dockChat: () => true,
      notices: {
        getSnapshot: () => notices,
        subscribe: (listener) => {
          noticeListeners.add(listener);
          return () => {
            noticeListeners.delete(listener);
          };
        },
        dismiss: () => {},
      },
    };
    const stopReach = registerAgentReach(reach);

    function TestRightRailHost({ owner }: { owner: string }) {
      const store = useWholeScreenSlotsStore()!;
      const tabs = useSurfaceRightTabs(owner);
      const state = useSurfaceRightState(owner);
      const selection = resolveWholeScreenRightSelection(tabs, state, [], null);
      if (!state.open || selection.kind === "none") return null;
      return (
        <div data-whole-screen-side="true">
          <div role="tablist">
            {tabs.map((tab) => (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={selection.kind === "own" && selection.tabId === tab.id}
                onClick={() => store.openRightTab(owner, tab.id)}
              >
                {tab.label}
              </button>
            ))}
            {state.dockedChat ? (
              <button
                type="button"
                role="tab"
                aria-selected={selection.kind === "chat"}
                onClick={() => store.openRightTab(owner, "@chat")}
              >
                {state.dockedChat.title}
              </button>
            ) : null}
          </div>
          {tabs.map((tab) => (
            <WholeScreenRightTarget
              key={tab.id}
              owner={owner}
              tabId={tab.id}
              shown={selection.kind === "own" && selection.tabId === tab.id}
            />
          ))}
          {state.dockedChat ? (
            <div hidden={selection.kind !== "chat" || undefined}>
              {state.dockedChat.content}
            </div>
          ) : null}
        </div>
      );
    }

    function DockHarness() {
      return (
        <>
          <WholeScreenOwnerContext.Provider
            value={{
              surfaceId: mockups.surfaceId,
              wholeScreen: true,
              ownsLeftRail: true,
              ownsRightDrawer: true,
            }}
          >
            <WholeScreenRightTab id="notes" label="Notes">
              <div>Notes body</div>
            </WholeScreenRightTab>
          </WholeScreenOwnerContext.Provider>
          <TestRightRailHost owner={mockups.surfaceId} />
          <EaseOfAccess popout requests={[]} />
        </>
      );
    }

    const runtime = createTestRuntime();
    try {
      render(
        <LensRuntimeProvider runtime={runtime}>
          <WorkbenchEngineProvider>
            <LayoutStoreProvider ephemeral initialLayout={expanded}>
              <WholeScreenSlotsProvider>
                <DockHarness />
              </WholeScreenSlotsProvider>
            </LayoutStoreProvider>
          </WorkbenchEngineProvider>
        </LensRuntimeProvider>,
      );

      // Open the corner EaseOfAccess fan, choose scout, and dock to the right drawer.
      const cornerBtn = document.querySelector<HTMLButtonElement>(".lens-access-button")!;
      expect(cornerBtn).not.toBeNull();
      fireEvent.click(cornerBtn);
      fireEvent.click(screen.getByRole("menuitem", { name: /scout/i }));
      const expandChat = document.querySelector<HTMLButtonElement>(".lens-access-line");
      if (expandChat) fireEvent.click(expandChat);
      fireEvent.click(screen.getByRole("button", { name: "Dock to right rail" }));

      expect(screen.getByText("Initial reply.")).toBeTruthy();

      // Simulate agent restart: old session drops (returns null -> Connecting…), then live seat updates.
      act(() => {
        seat = "seat-2";
        sessionSnapshot = {
          name: "scout",
          state: "idle",
          messages: [
            { id: "m1", mine: false, author: "scout", body: "Initial reply." },
            { id: "m2", mine: false, author: "scout", body: "Back after restart." },
          ],
          canSend: true,
          send: async () => {},
        };
        for (const l of sessionListeners) l();
        for (const l of agentListeners) l();
      });

      expect(screen.getByText("Back after restart.")).toBeTruthy();
      expect(screen.queryByPlaceholderText("Connecting…")).toBeNull();

      // Switch to Notes tab, deliver a new message while chat is hidden, and return to docked chat.
      fireEvent.click(screen.getByRole("tab", { name: "Notes" }));
      const logEl = document.querySelector<HTMLDivElement>(".lens-access-said")!;
      Object.defineProperty(logEl, "scrollHeight", { configurable: true, value: 640 });
      Object.defineProperty(logEl, "clientHeight", { configurable: true, value: 200 });
      logEl.scrollTop = 100;

      act(() => {
        sessionSnapshot = {
          name: "scout",
          state: "idle",
          messages: [
            { id: "m1", mine: false, author: "scout", body: "Initial reply." },
            { id: "m2", mine: false, author: "scout", body: "Back after restart." },
            { id: "m3", mine: false, author: "scout", body: "Arrived while reading notes." },
          ],
          canSend: true,
          send: async () => {},
        };
        for (const l of sessionListeners) l();
      });

      fireEvent.click(screen.getByRole("tab", { name: /scout/i }));
      expect(screen.getByText("Arrived while reading notes.")).toBeTruthy();
      expect(logEl.scrollTop).toBe(640);
    } finally {
      stopReach();
    }
  });
});

describe("Files whole-screen left tabs, outline extraction, and right comments drawer", () => {
  it("extracts Markdown headings outside fenced code blocks and code symbols with exact lines", () => {
    const md = [
      "# Team brief",
      "Intro paragraph.",
      "```md",
      "# Not a real heading",
      "```",
      "## Working agreement",
      "### Handoff",
    ].join("\n");
    const mdOutline = extractFileOutline("/repo/team-brief.md", md);
    expect(mdOutline?.kind).toBe("markdown");
    expect(mdOutline?.items.map((i) => [i.label, i.depth, i.line])).toEqual([
      ["Team brief", 0, 1],
      ["Working agreement", 1, 6],
      ["Handoff", 2, 7],
    ]);

    const ts = [
      "export class TabInHand {",
      "  look() {",
      "    return true;",
      "  }",
      "  move(x: number) {",
      "    return x;",
      "  }",
      "}",
      "export function watchTabs() {",
      "  return null;",
      "}",
    ].join("\n");
    const tsOutline = extractFileOutline("/repo/tabInHand.ts", ts);
    expect(tsOutline?.kind).toBe("code");
    expect(tsOutline?.items.map((i) => [i.label, i.depth, i.line])).toEqual([
      ["TabInHand", 0, 1],
      ["look", 1, 2],
      ["move", 1, 5],
      ["watchTabs", 0, 9],
    ]);

    const py = [
      "class Runner:",
      "    def start(self):",
      "        pass",
      "def main():",
      "    return 0",
    ].join("\n");
    const pyOutline = extractFileOutline("/repo/runner.py", py);
    expect(pyOutline?.items.map((i) => [i.label, i.depth, i.line])).toEqual([
      ["Runner", 0, 1],
      ["start", 1, 2],
      ["main", 0, 4],
    ]);
  });

  it("portals Files and Outline into the left rail and Comments into the right drawer with zero duplicate panes", () => {
    const surfaceId = "files-whole-test";
    const sampleFile = {
      path: "/repo/docs/guide.md",
      contents:
        "# Architecture\n\nOverview text.\n\n## Contracts\n\nFirst details.\n\n## Contracts\n\nSecond details.\n",
      size_bytes: 94,
      lines: 11,
      tokens: 18,
      truncated: false,
      binary: false,
    };
    const paneState = {
      place: "beside" as const,
      wide: true,
      shown: true,
      visited: true,
      widths: { list: 240, drawer: 280, aside: 300 },
      show: () => {},
      hide: () => {},
      toggle: () => {},
      leave: () => {},
      setWidth: () => {},
    };
    function TestFilesRightRail({ owner }: { owner: string }) {
      const store = useWholeScreenSlotsStore()!;
      const tabs = useSurfaceRightTabs(owner);
      const state = useSurfaceRightState(owner);
      const selection = resolveWholeScreenRightSelection(tabs, state, [], null);
      return (
        <>
          <button
            type="button"
            title={state.open ? "Hide side panel" : "Show side panel"}
            onClick={() => store.toggleRightDrawer(owner)}
          >
            Side panel
          </button>
          {state.open ? (
            <div data-whole-screen-side="true">
              <div role="tablist">
                {tabs.map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={selection.kind === "own" && selection.tabId === tab.id}
                    onClick={() => store.openRightTab(owner, tab.id)}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>
              {tabs.map((tab) => (
                <WholeScreenRightTarget
                  key={tab.id}
                  owner={owner}
                  tabId={tab.id}
                  shown={selection.kind === "own" && selection.tabId === tab.id}
                />
              ))}
            </div>
          ) : null}
        </>
      );
    }

    const runtime = createTestRuntime();
    const renderHarness = (wholeScreen: boolean) => (
      <LensRuntimeProvider runtime={runtime}>
        <WholeScreenSlotsProvider>
          <div style={{ display: "flex" }}>
            <TestLeftRail surfaceId={surfaceId} wholeScreen={wholeScreen} />
            <WholeScreenOwnerContext.Provider
              value={{
                surfaceId,
                wholeScreen,
                ownsLeftRail: true,
                ownsRightDrawer: wholeScreen,
              }}
            >
              <FileViewer
                file={sampleFile}
                openPaths={[sampleFile.path]}
                activePath={sampleFile.path}
                loading={false}
                error={null}
                treeOpen={true}
                onSelectFile={() => {}}
                onCloseFile={() => {}}
                onNewTab={() => {}}
                onOpenPath={() => {}}
                onToggleTree={() => {}}
                commentsPane={<div data-testid="hosted-comments-body">Comments list</div>}
                commentsOpen={true}
                commentCount={2}
                onToggleComments={() => {}}
                filesRail={{
                  browsing: false,
                  allFilesPane: null,
                  onShowAllFiles: () => {},
                  onUp: () => {},
                  upDisabled: false,
                  upLabel: "Up",
                  folderPath: "/repo/docs",
                  onSubmitFolderPath: () => {},
                  bar: {
                    pane: paneState,
                    list: <div data-testid="hosted-files-tree">Project file tree</div>,
                    onFind: () => {},
                    onOpenPath: () => {},
                  },
                }}
              />
            </WholeScreenOwnerContext.Provider>
            {wholeScreen ? <TestFilesRightRail owner={surfaceId} /> : null}
          </div>
        </WholeScreenSlotsProvider>
      </LensRuntimeProvider>
    );
    const { container, rerender } = render(renderHarness(true));

    // Left rail owns both Files and Outline tabs beside Workspace, with zero duplicate internal list.
    const filesSlot = container.querySelector('[data-whole-screen-left-tab="files"]');
    const outlineSlot = container.querySelector('[data-whole-screen-left-tab="outline"]');
    expect(filesSlot?.querySelector('[data-testid="hosted-files-tree"]')).not.toBeNull();
    expect(container.querySelectorAll('[data-testid="hosted-files-tree"]').length).toBe(1);
    expect(container.querySelector(".list-pane-list")).toBeNull();
    expect(container.querySelector("[data-list-toggle]")).toBeNull();

    // Switch to Outline tab in the left rail and verify duplicate Markdown headings scroll by occurrence.
    fireEvent.click(screen.getByRole("button", { name: "Outline" }));
    expect(outlineSlot?.textContent).toContain("Architecture");
    expect(outlineSlot?.textContent).toContain("Contracts");
    const renderedH2s = [...container.querySelectorAll<HTMLElement>("h2")].filter(
      (el) => el.textContent?.trim() === "Contracts",
    );
    expect(renderedH2s.length).toBe(2);
    const firstScroll = vi.fn();
    const secondScroll = vi.fn();
    renderedH2s[0].scrollIntoView = firstScroll;
    renderedH2s[1].scrollIntoView = secondScroll;
    const contractButtons = [
      ...(outlineSlot?.querySelectorAll<HTMLButtonElement>("button") ?? []),
    ].filter((btn) => btn.textContent?.trim() === "Contracts");
    expect(contractButtons.length).toBe(2);
    fireEvent.click(contractButtons[1]);
    expect(secondScroll).toHaveBeenCalledTimes(1);
    expect(firstScroll).not.toHaveBeenCalled();

    // Open the regular right rail and verify Comments sits inside with zero duplicate inline aside.
    fireEvent.click(screen.getByTitle("Show side panel"));
    expect(container.querySelector(".list-pane-aside")).toBeNull();
    expect(container.querySelectorAll('[data-testid="hosted-comments-body"]').length).toBe(1);
    expect(screen.getByRole("tab", { name: /Comments/i })).toBeTruthy();

    // Leaving whole-screen mode detaches Files/Outline from the left rail and restores inline ListPane.
    rerender(renderHarness(false));
    expect(container.querySelector('[data-whole-screen-left-tab="files"]')).toBeNull();
    expect(container.querySelector('[data-whole-screen-left-tab="outline"]')).toBeNull();
    expect(container.querySelector(".list-pane-list")).not.toBeNull();
  });

  it("updates the active outline heading as the markdown reading pane scrolls via IntersectionObserver", () => {
    let observerCallback: IntersectionObserverCallback | null = null;
    const observed: Element[] = [];
    const OriginalIO = globalThis.IntersectionObserver;
    globalThis.IntersectionObserver = class {
      constructor(cb: IntersectionObserverCallback) {
        observerCallback = cb;
      }
      observe(el: Element) {
        observed.push(el);
      }
      unobserve() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
      root = null;
      rootMargin = "";
      thresholds = [];
    } as unknown as typeof IntersectionObserver;

    try {
      const surfaceId = "files-scroll-spy-test";
      const sampleFile = {
        path: "/repo/docs/guide.md",
        contents:
          "# Team brief\n\nIntro.\n\n## One ticket\n\nBody.\n\n## Who does what\n\nDetails.\n",
        size_bytes: 76,
        lines: 11,
        tokens: 16,
        truncated: false,
        binary: false,
      };
      const paneState = {
        place: "beside" as const,
        wide: true,
        shown: true,
        visited: true,
        widths: { list: 240, drawer: 280, aside: 300 },
        show: () => {},
        hide: () => {},
        toggle: () => {},
        leave: () => {},
        setWidth: () => {},
      };
      const runtime = createTestRuntime();
      const { container } = render(
        <LensRuntimeProvider runtime={runtime}>
          <WholeScreenSlotsProvider>
            <div style={{ display: "flex" }}>
              <TestLeftRail surfaceId={surfaceId} wholeScreen={true} />
              <WholeScreenOwnerContext.Provider
                value={{
                  surfaceId,
                  wholeScreen: true,
                  ownsLeftRail: true,
                  ownsRightDrawer: true,
                }}
              >
                <FileViewer
                  file={sampleFile}
                  openPaths={[sampleFile.path]}
                  activePath={sampleFile.path}
                  loading={false}
                  error={null}
                  treeOpen={true}
                  onSelectFile={() => {}}
                  onCloseFile={() => {}}
                  onNewTab={() => {}}
                  onOpenPath={() => {}}
                  onToggleTree={() => {}}
                  filesRail={{
                    browsing: false,
                    allFilesPane: null,
                    onShowAllFiles: () => {},
                    onUp: () => {},
                    upDisabled: false,
                    upLabel: "Up",
                    folderPath: "/repo/docs",
                    onSubmitFolderPath: () => {},
                    bar: {
                      pane: paneState,
                      list: <div>Tree</div>,
                      onFind: () => {},
                      onOpenPath: () => {},
                    },
                  }}
                />
              </WholeScreenOwnerContext.Provider>
            </div>
          </WholeScreenSlotsProvider>
        </LensRuntimeProvider>,
      );

      fireEvent.click(screen.getByRole("button", { name: "Outline" }));
      expect(observerCallback).not.toBeNull();
      expect(observed.length).toBe(3);

      act(() => {
        observerCallback?.(
          [
            {
              target: observed[0],
              isIntersecting: false,
              boundingClientRect: { top: -120 } as DOMRectReadOnly,
              rootBounds: { top: 0 } as DOMRectReadOnly,
            } as IntersectionObserverEntry,
            {
              target: observed[1],
              isIntersecting: false,
              boundingClientRect: { top: -40 } as DOMRectReadOnly,
              rootBounds: { top: 0 } as DOMRectReadOnly,
            } as IntersectionObserverEntry,
            {
              target: observed[2],
              isIntersecting: true,
              boundingClientRect: { top: 12 } as DOMRectReadOnly,
              rootBounds: { top: 0 } as DOMRectReadOnly,
            } as IntersectionObserverEntry,
          ],
          {} as IntersectionObserver,
        );
      });

      const activeBtn = container.querySelector<HTMLButtonElement>(
        '.file-outline-item[data-active="true"]',
      );
      expect(activeBtn?.textContent?.trim()).toBe("Who does what");
    } finally {
      globalThis.IntersectionObserver = OriginalIO;
    }
  });

  it("matches virtualized write-mode headings by source line and observes headings mounted later on scroll", async () => {
    let observerCallback: IntersectionObserverCallback | null = null;
    const observed = new Set<Element>();
    const OriginalIO = globalThis.IntersectionObserver;
    globalThis.IntersectionObserver = class {
      constructor(cb: IntersectionObserverCallback) {
        observerCallback = cb;
      }
      observe(el: Element) {
        observed.add(el);
      }
      unobserve(el: Element) {
        observed.delete(el);
      }
      disconnect() {
        observed.clear();
      }
      takeRecords() {
        return [];
      }
      root = null;
      rootMargin = "";
      thresholds = [];
    } as unknown as typeof IntersectionObserver;

    try {
      const filler = Array.from({ length: 299 }, (_, idx) => `Body line ${idx + 2}`).join("\n");
      const longContents = `# First\n${filler}\n## Last\n\nClosing.\n`;
      const sampleFile = {
        path: "/repo/docs/long.md",
        contents: longContents,
        size_bytes: longContents.length,
        lines: 303,
        tokens: 400,
        truncated: false,
        binary: false,
      };
      const paneState = {
        place: "beside" as const,
        wide: true,
        shown: true,
        visited: true,
        widths: { list: 240, drawer: 280, aside: 300 },
        show: () => {},
        hide: () => {},
        toggle: () => {},
        leave: () => {},
        setWidth: () => {},
      };
      const surfaceId = "files-virtual-write-test";
      const runtime = createTestRuntime();
      const { container } = render(
        <LensRuntimeProvider runtime={runtime}>
          <WholeScreenSlotsProvider>
            <div style={{ display: "flex" }}>
              <TestLeftRail surfaceId={surfaceId} wholeScreen={true} />
              <WholeScreenOwnerContext.Provider
                value={{
                  surfaceId,
                  wholeScreen: true,
                  ownsLeftRail: true,
                  ownsRightDrawer: true,
                }}
              >
                <FileViewer
                  file={sampleFile}
                  openPaths={[sampleFile.path]}
                  activePath={sampleFile.path}
                  loading={false}
                  error={null}
                  treeOpen={true}
                  onSelectFile={() => {}}
                  onCloseFile={() => {}}
                  onNewTab={() => {}}
                  onOpenPath={() => {}}
                  onToggleTree={() => {}}
                  filesRail={{
                    browsing: false,
                    allFilesPane: null,
                    onShowAllFiles: () => {},
                    onUp: () => {},
                    upDisabled: false,
                    upLabel: "Up",
                    folderPath: "/repo/docs",
                    onSubmitFolderPath: () => {},
                    bar: {
                      pane: paneState,
                      list: <div>Tree</div>,
                      onFind: () => {},
                      onOpenPath: () => {},
                    },
                  }}
                />
              </WholeScreenOwnerContext.Provider>
            </div>
          </WholeScreenSlotsProvider>
        </LensRuntimeProvider>,
      );

      fireEvent.click(screen.getByRole("button", { name: "Outline" }));

      // Simulate CodeMirror Write mode rendering inside the FileViewer container.
      const viewerEl = container.querySelector<HTMLElement>("[data-files-bar]")!;
      expect(viewerEl).not.toBeNull();
      // Remove preview node so the virtualized CodeMirror scroller is the active root.
      viewerEl.querySelector(".markdown-file-preview")?.remove();
      const cmEditor = document.createElement("div");
      cmEditor.className = "cm-editor lens-md-written";
      const cmScroller = document.createElement("div");
      cmScroller.className = "cm-scroller";
      const cmContent = document.createElement("div");
      cmContent.className = "cm-content";
      cmScroller.appendChild(cmContent);
      cmEditor.appendChild(cmScroller);

      // Probe 1: render ONLY Last (line 301) even without data-source-line — must resolve to line 301, never line 1 via headings[index].
      const lastOnly = document.createElement("div");
      lastOnly.className = "cm-line lens-md-heading lens-md-h2";
      lastOnly.textContent = "Last";
      cmContent.appendChild(lastOnly);
      viewerEl.appendChild(cmEditor);

      await act(async () => {
        await Promise.resolve();
      });
      expect(observed.has(lastOnly)).toBe(true);
      act(() => {
        observerCallback?.(
          [
            {
              target: lastOnly,
              isIntersecting: true,
              boundingClientRect: { top: 8 } as DOMRectReadOnly,
              rootBounds: { top: 0 } as DOMRectReadOnly,
            } as unknown as IntersectionObserverEntry,
          ],
          {} as IntersectionObserver,
        );
      });
      expect(
        container.querySelector<HTMLButtonElement>('.file-outline-item[data-active="true"]')?.textContent?.trim(),
      ).toBe("Last");

      // Probe 2: start with First (line 1) visible, then scroll replaces First with Last (line 301) in DOM.
      cmContent.innerHTML = "";
      const firstLine = document.createElement("div");
      firstLine.className = "cm-line lens-md-heading lens-md-h1";
      firstLine.setAttribute("data-source-line", "1");
      firstLine.textContent = "First";
      cmContent.appendChild(firstLine);

      await act(async () => {
        await Promise.resolve();
      });
      expect(observed.has(firstLine)).toBe(true);
      act(() => {
        observerCallback?.(
          [
            {
              target: firstLine,
              isIntersecting: true,
              boundingClientRect: { top: 8 } as DOMRectReadOnly,
              rootBounds: { top: 0 } as DOMRectReadOnly,
            } as unknown as IntersectionObserverEntry,
          ],
          {} as IntersectionObserver,
        );
      });
      expect(
        container.querySelector<HTMLButtonElement>('.file-outline-item[data-active="true"]')?.textContent?.trim(),
      ).toBe("First");

      // Viewport scroll unmounts First and pre-renders Last below the tracking band first:
      // must keep First active while Last is still below the viewport, and switch to Last
      // only once Last reaches the tracking area.
      firstLine.remove();
      const scrolledLast = document.createElement("div");
      scrolledLast.className = "cm-line lens-md-heading lens-md-h2";
      scrolledLast.setAttribute("data-source-line", "301");
      scrolledLast.textContent = "Last";
      cmContent.appendChild(scrolledLast);

      await act(async () => {
        await Promise.resolve();
      });
      expect(observed.has(firstLine)).toBe(false);
      expect(observed.has(scrolledLast)).toBe(true);
      act(() => {
        observerCallback?.(
          [
            {
              target: scrolledLast,
              isIntersecting: false,
              boundingClientRect: { top: 900 } as DOMRectReadOnly,
              rootBounds: { top: 0, bottom: 150 } as DOMRectReadOnly,
            } as unknown as IntersectionObserverEntry,
          ],
          {} as IntersectionObserver,
        );
      });
      expect(
        container.querySelector<HTMLButtonElement>('.file-outline-item[data-active="true"]')?.textContent?.trim(),
      ).toBe("First");

      act(() => {
        observerCallback?.(
          [
            {
              target: scrolledLast,
              isIntersecting: true,
              boundingClientRect: { top: 10 } as DOMRectReadOnly,
              rootBounds: { top: 0, bottom: 150 } as DOMRectReadOnly,
            } as unknown as IntersectionObserverEntry,
          ],
          {} as IntersectionObserver,
        );
      });
      expect(
        container.querySelector<HTMLButtonElement>('.file-outline-item[data-active="true"]')?.textContent?.trim(),
      ).toBe("Last");
    } finally {
      globalThis.IntersectionObserver = OriginalIO;
    }
  });
});

describe("@lens/plugin whole-screen public contract", () => {
  it("exports the exact same whole-screen tabs, hooks, and 4/4 caps as Lens uses internally", () => {
    expect(pluginPublic.WholeScreenLeftTab).toBe(WholeScreenLeftTab);
    expect(pluginPublic.WholeScreenRightTab).toBe(WholeScreenRightTab);
    expect(pluginPublic.canTakeWholeScreen).toBe(canTakeWholeScreen);
    expect(pluginPublic.useWholeScreenActive).toBe(useWholeScreenActive);
    expect(pluginPublic.useWholeScreenLeftHosted).toBe(useWholeScreenLeftHosted);
    expect(pluginPublic.useWholeScreenRightHosted).toBe(useWholeScreenRightHosted);
    expect(pluginPublic.useWholeScreenRightControls).toBe(useWholeScreenRightControls);
    expect(pluginPublic.MAX_WHOLE_SCREEN_LEFT_TABS).toBe(4);
    expect(pluginPublic.MAX_WHOLE_SCREEN_RIGHT_TABS).toBe(4);
  });

  it("supports 4 left tabs in compact icon-with-active-label mode and 4 right tabs", () => {
    const surfaceId = "plugin-four-tabs";
    function FourTabSurface() {
      return (
        <div>
          <pluginPublic.WholeScreenLeftTab id="clips" label="Clips" Icon={LayoutGrid} order={0}>
            <div data-testid="left-clips">Clips list</div>
          </pluginPublic.WholeScreenLeftTab>
          <pluginPublic.WholeScreenLeftTab id="sound" label="Sound" Icon={ListTree} order={1}>
            <div data-testid="left-sound">Sound list</div>
          </pluginPublic.WholeScreenLeftTab>
          <pluginPublic.WholeScreenLeftTab id="lookbook" label="Lookbook" Icon={LayoutGrid} order={2}>
            <div data-testid="left-lookbook">Lookbook list</div>
          </pluginPublic.WholeScreenLeftTab>
          <pluginPublic.WholeScreenLeftTab id="storyboard" label="Storyboard" Icon={ListTree} order={3}>
            <div data-testid="left-storyboard">Storyboard list</div>
          </pluginPublic.WholeScreenLeftTab>
          <pluginPublic.WholeScreenRightTab id="changes" label="Changes" defaultOpen order={0}>
            <div data-testid="right-changes">Changes panel</div>
          </pluginPublic.WholeScreenRightTab>
          <pluginPublic.WholeScreenRightTab id="look" label="Look" order={1}>
            <div data-testid="right-look">Look panel</div>
          </pluginPublic.WholeScreenRightTab>
          <pluginPublic.WholeScreenRightTab id="text" label="Text" order={2}>
            <div data-testid="right-text">Text panel</div>
          </pluginPublic.WholeScreenRightTab>
          <pluginPublic.WholeScreenRightTab id="mixer" label="Mixer" order={3}>
            <div data-testid="right-mixer">Mixer panel</div>
          </pluginPublic.WholeScreenRightTab>
        </div>
      );
    }

    function FourTabRightProbe({ owner }: { owner: string }) {
      const tabs = useSurfaceRightTabs(owner);
      const state = useSurfaceRightState(owner);
      const selection = resolveWholeScreenRightSelection(tabs, state, [], null);
      return (
        <div>
          {tabs.map((tab) => (
            <button key={tab.id} type="button" data-right-tab={tab.id}>
              {tab.label}
            </button>
          ))}
          {tabs.map((tab) => (
            <WholeScreenRightTarget
              key={tab.id}
              owner={owner}
              tabId={tab.id}
              shown={selection.kind === "own" && selection.tabId === tab.id}
            />
          ))}
        </div>
      );
    }

    const { container } = render(
      <LensRuntimeProvider runtime={createTestRuntime()}>
        <WholeScreenSlotsProvider>
          <div style={{ display: "flex" }}>
            <TestLeftRail surfaceId={surfaceId} wholeScreen={true} />
            <WholeScreenOwnerContext.Provider
              value={{
                surfaceId,
                wholeScreen: true,
                ownsLeftRail: true,
                ownsRightDrawer: true,
              }}
            >
              <FourTabSurface />
            </WholeScreenOwnerContext.Provider>
            <FourTabRightProbe owner={surfaceId} />
          </div>
        </WholeScreenSlotsProvider>
      </LensRuntimeProvider>,
    );

    const ownContainer = container.querySelector<HTMLElement>(".lens-lr-own");
    expect(ownContainer?.dataset.compact).toBe("true");
    const ownButtons = [...container.querySelectorAll<HTMLButtonElement>("[data-rail-own-tab]")];
    expect(ownButtons.map((btn) => btn.getAttribute("title"))).toEqual([
      "Clips",
      "Sound",
      "Lookbook",
      "Storyboard",
    ]);
    expect(ownButtons.map((btn) => btn.getAttribute("aria-label"))).toEqual([
      "Clips",
      "Sound",
      "Lookbook",
      "Storyboard",
    ]);
    expect(ownButtons[0]!.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByTestId("left-clips")).toBeTruthy();

    fireEvent.click(ownButtons[3]!);
    expect(ownButtons[3]!.getAttribute("aria-pressed")).toBe("true");
    expect(ownButtons[0]!.getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByTestId("left-storyboard")).toBeTruthy();

    const rightTabs = [...container.querySelectorAll<HTMLButtonElement>("[data-right-tab]")];
    expect(rightTabs.map((btn) => btn.dataset.rightTab)).toEqual([
      "changes",
      "look",
      "text",
      "mixer",
    ]);

    vi.useFakeTimers();
    try {
      act(() => setRailShellMode("spine"));
      act(() => {
        vi.advanceTimersByTime(500);
      });
    } finally {
      vi.useRealTimers();
    }
    const foldedButtons = [...container.querySelectorAll<HTMLButtonElement>(".lens-lr-stack-btn")];
    // Workspace + all 4 own tabs stacked in the folded rail.
    expect(foldedButtons.map((btn) => btn.getAttribute("title"))).toEqual([
      "Workspace",
      "Clips",
      "Sound",
      "Lookbook",
      "Storyboard",
    ]);
  });
});
