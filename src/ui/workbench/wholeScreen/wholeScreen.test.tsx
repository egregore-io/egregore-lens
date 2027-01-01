// @vitest-environment jsdom
import { openWorkspaceFilesPane } from "@/ui/workbench/routing/openWorkspaceFilesPane";
import { useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import * as pluginPublic from "@lens/plugin";
import { LayoutGrid, ListTree } from "lucide-react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestRuntime, LensRuntimeProvider } from "@/runtime";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { SettingsProvider } from "@/stores/workbench/appChrome";
import { SessionStoreProvider } from "@/stores/session/sessions";
import { openOrMoveBoundChatSurface } from "@/plugin/sessionSurfaceMove";
import { openTaskTab, registerTaskDiscussionResolver } from "@/plugin/taskDiscussionSideOpen";
import { LayoutStoreProvider, useLayoutPort } from "@/stores/workbench/layout";
import {
  LookedAtContext,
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
import { LeftRailHost } from "@/ui/features/left-rail/LeftRailHost";
import {
  clearMovements,
  isMovementActive,
} from "@/ui/workbench/routing/panelDragSignals";
import { DesignRunView } from "@/ui/features/mockups/designRun/DesignRunView";
import type { DesignRunManifest } from "@/ui/features/mockups/designRun/designRunModel";
import { extractFileOutline } from "@/ui/features/explorer/fileOutline";
import { FileViewer } from "@/ui/features/explorer/FileViewer";
import { PdfWholeScreenSlots } from "@/ui/features/explorer/pdf/PdfWholeScreenSlots";
import { PdfCommentsColumn } from "@/ui/features/explorer/pdf/PdfCommentsColumn";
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
  WindowSide,
  resolveWholeScreenRightSelection,
  useSurfaceLeftTabs,
  useSurfaceRightState,
  useSurfaceRightTabs,
  useWholeScreenActive,
  useWholeScreenLeftHosted,
  useWholeScreenLeftRailMounted,
  useWholeScreenLeftReveal,
  useWholeScreenLeftTabActive,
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
        pause() {},
        play() {},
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

function TestRightRailHost({ owner }: { owner: string }) {
  const store = useWholeScreenSlotsStore();
  const tabs = useSurfaceRightTabs(owner);
  const state = useSurfaceRightState(owner);
  if (tabs.length === 0) return null;
  const activeId =
    state.activeTabId && tabs.some((t) => t.id === state.activeTabId)
      ? state.activeTabId
      : tabs[0]!.id;
  return (
    <div data-test-right-rail={owner}>
      <div role="tablist">
        {tabs.map((tab) => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={tab.id === activeId}
            onClick={() => store?.openRightTab(owner, tab.id)}
          >
            {tab.label}
            {tab.badge ? ` ${tab.badge}` : ""}
          </button>
        ))}
      </div>
      <WholeScreenRightTarget owner={owner} tabId={activeId} shown />
    </div>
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
      kind: "chat",
      presentation: "inspector",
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

function ChatBody({ name }: { name: string }) {
  return <textarea aria-label={`Message ${name}`} data-looked-at={useContext(LookedAtContext)?.title} />;
}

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
                ) : surface.presentation === "chat" ? (
                  <ChatBody name={surface.title} />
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

  it("hosts own right tabs in the regular right rail alongside + tabs, and gives the normal rail back on leave", async () => {
    const wb = mountWorkbench();
    act(() => wb.layout().maximizeSurface(wb.surfaceId));
    // The list of the left rail has come in with the large window.
    clearMovements();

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

    // + opens a real docked pane alongside own tabs without leaving whole-screen.
    fireEvent.click(screen.getByTestId("header-add-pane"));
    expect(wb.layout().state.maximized?.surfaceId).toBe(wb.surfaceId);
    expect(screen.getByTestId("docked-picker-body")).toBeTruthy();
    // A hairline stands between its own tabs and what was docked.
    expect(document.querySelector(".lens-ws-right-tab-sep")).not.toBeNull();

    // Hide/Show uses the single regular side-panel toggle.
    fireEvent.click(screen.getByTitle("Hide side panel"));
    expect(document.querySelector('[data-whole-screen-side="true"]')).toBeNull();
    fireEvent.click(screen.getByTitle("Show side panel"));
    expect(document.querySelector('[data-whole-screen-side="true"]')).not.toBeNull();

    await act(async () => {
      await Promise.resolve();
    });
    expect(isMovementActive()).toBe(false);
    act(() => wb.layout().restoreMaximizedSurface());
    expect(wb.layout().state.maximized).toBeNull();
    expect(document.querySelector('[data-whole-screen-side="true"]')).toBeNull();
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

  it.each([
    ["a ticket from its card", (layout: ReturnType<typeof useLayoutPort>) => openTaskTab(layout, "T-1", "rail")],
    ["a ticket that is open behind it", (layout: ReturnType<typeof useLayoutPort>) => openTaskTab(layout, "T-2", "rail")],
    ["a page", (layout: ReturnType<typeof useLayoutPort>) => {
      layout.openSurface({ kind: "browser", title: "Page", regionAffinity: "right", placement: "tab" });
    }],
    ["a floating window", (layout: ReturnType<typeof useLayoutPort>) => {
      layout.openFloatingSurface({ kind: "browser", title: "Floats" });
      layout.dockFloatingSurface(layout.getState!().floating[0]!.id, "right");
    }],
  ])("docks %s into the right rail of the whole screen, which stays", (_name, dock) => {
    registerTaskDiscussionResolver();
    registerBundledExtension(
      { id: "lens.action-board", name: "Action Board", description: "Tickets", status: "installed", Icon: LayoutGrid },
      (host) => {
        host.surfaces.register({
          id: "action-board-task",
          label: "Ticket",
          description: "Ticket",
          listed: false,
          preferredChrome: "inspector",
          preferredSlot: "right",
          regionClaim: "shared",
          restorableParams: ["taskRef", "threadRef"],
          Render: () => null,
        });
      },
      { source: "manifest" },
    );
    const wb = mountWorkbench({ noRightTabs: true, surfaceKind: "files", surfaceRegion: "main", preOpenRightFile: true });
    act(() => openTaskTab(wb.layout(), "T-2"));
    act(() => wb.layout().maximizeSurface(wb.surfaceId));
    const mounts = wb.mountCount();
    act(() => dock(wb.layout()));

    const { maximized, activeSurfaceId } = wb.layout().state;
    expect(maximized?.surfaceId).toBe(wb.surfaceId);
    expect(activeSurfaceId).not.toBe(wb.surfaceId);
    const side = document.querySelector<HTMLElement>('[data-whole-screen-side="true"]')!;
    expect(within(side).getByTestId(`surface-body-${activeSurfaceId}`)).toBeTruthy();
    expect(wb.mountCount()).toBe(mounts);

    act(() => wb.layout().closeSurface(activeSurfaceId));
    expect(wb.layout().state.maximized?.surfaceId).toBe(wb.surfaceId);
    act(() => wb.layout().restoreMaximizedSurface());
    expect(wb.layout().state.regions.right.activeSurfaceId).toBe(wb.preOpenedRightId);
  });

  it.each(["right", "main"] as const)("docks Files that stand in the normal right rail beside a window that is large in %s", (surfaceRegion) => {
    const wb = mountWorkbench({ surfaceKind: "mockups", surfaceRegion, preOpenRightFile: true });
    act(() => wb.layout().maximizeSurface(wb.surfaceId));
    act(() => { openWorkspaceFilesPane(wb.layout(), { target: "right" }); });
    expect(wb.layout().state.maximized?.surfaceId).toBe(wb.surfaceId);
    const side = document.querySelector<HTMLElement>('[data-whole-screen-side="true"]')!;
    expect(within(side).getByTestId("stashed-prior-right")).toBeTruthy();
  });

  it("holds several chats from the corner, each with its own draft, and tells a new session of an agent from the old one", () => {
    const wb = mountWorkbench({ noRightTabs: true, surfaceKind: "files", surfaceRegion: "main" });
    act(() => wb.layout().maximizeSurface(wb.surfaceId));
    const dock = (name: string, sessionId = `s_${name}`) => act(() => {
      const chat = {
        extensionId: "lens.nexus",
        params: { mode: "session", target: name, agentId: `a_${name}`, sessionId },
        chatBinding: { resolverId: "test.chat", target: { agentId: `a_${name}`, sessionId } },
        title: name,
      };
      const moved = openOrMoveBoundChatSurface({ layout: wb.layout(), targetRegion: "right", openInputs: [], ...chat });
      if (moved === "not-found") wb.layout().openSurface({
        ...chat, kind: "extension", extensionSurfaceId: "nexus-conversation", presentation: "chat", regionAffinity: "right", placement: "tab",
      });
    });
    const drafts = () => screen.getAllByRole("textbox", { name: /^Message /, hidden: true }) as HTMLTextAreaElement[];
    const shown = () => drafts().filter((draft) => !draft.closest("[hidden]")).map((draft) => draft.value);
    for (const name of ["Ada", "Ben", "Cleo"]) {
      dock(name);
      fireEvent.change(drafts().at(-1)!, { target: { value: `for ${name}` } });
    }
    expect(wb.layout().state.maximized?.surfaceId).toBe(wb.surfaceId);
    expect(shown()).toEqual(["for Cleo"]);
    // A chat knows what stands beside it.
    expect(drafts().map((draft) => draft.dataset.lookedAt)).toEqual(["Files", "Files", "Files"]);
    dock("Ada");
    expect(shown()).toEqual(["for Ada"]);
    expect(drafts()).toHaveLength(3);

    dock("Ada", "s_new");
    expect(drafts()).toHaveLength(4);
    expect(shown()).toEqual([""]);

    act(() => wb.layout().closeSurface(Object.values(wb.layout().state.surfaces).find(({ title }) => title === "Ben")!.id));
    expect(wb.layout().state.maximized?.surfaceId).toBe(wb.surfaceId);
    expect(drafts().map((draft) => draft.value)).toEqual(["for Ada", "for Cleo", ""]);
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

  it("renders whole-screen own tabs and docked panes through the shared tab button and offsets the right body like a regular right rail", () => {
    const wb = mountWorkbench();
    act(() => wb.layout().maximizeSurface(wb.surfaceId));

    // Dock a pane beside its own tabs.
    fireEvent.click(screen.getByTestId("header-add-pane"));

    const sideStrip = document.querySelector<HTMLElement>(".lens-header-side-tabs");
    expect(sideStrip).not.toBeNull();

    const ownTab = sideStrip!.querySelector<HTMLElement>('[data-whole-screen-own-tab="notes"]');
    const paneTab = () => within(sideStrip!).getByRole("tab", { name: /New pane/ });
    expect(ownTab?.tagName).toBe("BUTTON");
    expect(paneTab().tagName).toBe("BUTTON");
    expect(ownTab?.classList.contains("lens-button")).toBe(true);
    expect(paneTab().classList.contains("lens-button")).toBe(true);
    expect(ownTab?.getAttribute("role")).toBe("tab");
    expect(paneTab().getAttribute("role")).toBe("tab");
    expect(ownTab?.querySelector(".lens-header-pane-tab-label")).not.toBeNull();
    expect(paneTab().querySelector(".lens-header-pane-tab-label")).not.toBeNull();

    // Own tabs cannot be closed.
    expect(ownTab?.querySelector(".lens-tab-close")).toBeNull();
    expect(paneTab().querySelector(".lens-tab-close")).not.toBeNull();

    // Whole-screen right body uses the same header-offset contract as regular right RegionFrame.
    const wsRightBody = document.querySelector<HTMLElement>(".lens-ws-right-body");
    expect(wsRightBody).not.toBeNull();
    expect(wsRightBody?.classList.contains("lens-region-header-offset")).toBe(true);
    expect(wsRightBody?.style.getPropertyValue("--lens-contract-header-inset-block-start")).not.toBe("");

    // Delete and Ctrl+W close what was docked and leave its own tabs.
    fireEvent.click(ownTab!);
    fireEvent.keyDown(ownTab!, { key: "Delete" });
    fireEvent.keyDown(ownTab!, { key: "w", ctrlKey: true });
    expect(ownTab!.isConnected).toBe(true);
    fireEvent.click(paneTab());
    fireEvent.keyDown(paneTab(), { key: "Delete" });
    expect(screen.queryByTestId("docked-picker-body")).toBeNull();
    expect(wb.layout().state.maximized?.surfaceId).toBe(wb.surfaceId);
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

describe("the corner beside a whole screen", () => {
  it("shows the page it stands on, and docks its chat as everywhere", async () => {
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

    const seat = "seat-1";
    const noticeListeners = new Set<() => void>();
    const notices: AgentNotice[] = [];

    const dockChat = vi.fn(() => true);
    const reach: AgentReach = {
      useAgents: () => {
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
      openChat: () => true,
      openChatNamed: () => true,
      dockChat,
      renderDockedChat: (props) => (
        <div
          data-testid="docked-real-conversation"
          data-agent-key={props.agentKey}
          data-session-id={seat}
          data-active={String(props.active)}
          data-looked-at={props.lookedAt?.title ?? ""}
        >
          {seat}
        </div>
      ),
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

    const runtime = createTestRuntime();
    try {
      render(
        <LensRuntimeProvider runtime={runtime}>
          <WorkbenchEngineProvider>
            <LayoutStoreProvider ephemeral initialLayout={expanded}>
              <WholeScreenSlotsProvider>
                <EaseOfAccess popout requests={[]} />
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
      const corner = screen.getByTestId("docked-real-conversation");
      expect(corner.dataset.agentKey).toBe("a_scout");
      expect(corner.dataset.lookedAt).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Dock to right rail" }));

      expect(dockChat).toHaveBeenCalledExactlyOnceWith("a_scout");
      expect(screen.queryByTestId("docked-real-conversation")).toBeNull();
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
      tab: { id: "files", label: "Files" },
      hosted: false,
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
                  bar: { walk: { back: null, forward: null },
                    pane: { ...paneState, hosted: wholeScreen },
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
        tab: { id: "files", label: "Files" },
        hosted: false,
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
                    bar: { walk: { back: null, forward: null },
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
        tab: { id: "files", label: "Files" },
        hosted: false,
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
                    bar: { walk: { back: null, forward: null },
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

describe("the side column of a window", () => {
  it("moves into the right rail while the window is large, opens it when asked for, and keeps what is half written", () => {
    const owner = "side-window";
    function Rail() {
      const tabs = useSurfaceRightTabs(owner);
      const { open, activeTabId } = useSurfaceRightState(owner);
      const store = useWholeScreenSlotsStore();
      return (
        <aside>
          {open ? tabs.map((tab) => <WholeScreenRightTarget key={tab.id} owner={owner} tabId={tab.id} shown={activeTabId === tab.id} />) : null}
          <button type="button" onClick={() => store?.toggleRightDrawer(owner)}>Rail button</button>
        </aside>
      );
    }
    const draw = (large: boolean, asked = "first") => (
      <WholeScreenSlotsProvider>
        <WholeScreenOwnerContext.Provider value={{ surfaceId: owner, wholeScreen: large, ownsLeftRail: true, ownsRightDrawer: large }}>
          <main><WindowSide id="comments" label="Comments" asked={asked}><textarea aria-label="Say" /></WindowSide></main>
        </WholeScreenOwnerContext.Provider>
        <Rail />
      </WholeScreenSlotsProvider>
    );
    const view = render(draw(false));
    const field = screen.getByLabelText<HTMLTextAreaElement>("Say");
    fireEvent.change(field, { target: { value: "half a thought" } });
    expect(field.closest("main")).not.toBeNull();

    view.rerender(draw(true));
    expect(screen.getByLabelText("Say")).toBe(field);
    expect(field.closest("aside")).not.toBeNull();

    fireEvent.click(screen.getByText("Rail button"));
    expect(screen.queryByLabelText("Say")).toBeNull();
    view.rerender(draw(true, "second"));
    expect(field.closest("aside")).not.toBeNull();

    view.rerender(draw(false, "second"));
    expect(field.closest("main")).not.toBeNull();
    expect(field.value).toBe("half a thought");
  });
});

describe("PDF whole-screen left tab (Find, Contents, Pages) and right tabs (Comments, Marks)", () => {
  it("renders PDF outline, search, thumbnails in the left rail and Comments + Marks in the right drawer", async () => {
    const surfaceId = "pdf-whole-test";
    const onSelectPage = vi.fn();
    const onSelectMark = vi.fn();
    const onStepSearch = vi.fn();
    const fakePdfDoc = {
      getOutline: vi.fn(async () => [
        {
          title: "1. Parties",
          dest: [0],
          items: [{ title: "1.1 Scope", dest: [1], items: [] }],
        },
        { title: "2. Delivery", dest: [2], items: [] },
      ]),
      getDestination: vi.fn(async () => null),
      getPageIndex: vi.fn(async () => 0),
    } as unknown as Parameters<typeof PdfWholeScreenSlots>[0]["pdfDoc"];

    const pages = [
      { id: "p1", origin: "source" as const, sourceIndex: 0, rotationDelta: 0 as const },
      { id: "p2", origin: "source" as const, sourceIndex: 1, rotationDelta: 0 as const },
      { id: "p3", origin: "source" as const, sourceIndex: 2, rotationDelta: 0 as const },
    ];
    const marks: Parameters<typeof PdfWholeScreenSlots>[0]["marks"] = [
      {
        number: 1,
        version: 1,
        page: 2,
        rect: [0.1, 0.2, 0.3, 0.05],
        quote: "Delivery date",
        key: "k1",
        sent: true,
        working: false,
        resend: false,
        addressed_version: null,
        kept_version: null,
        agent: null,
        thread: {
          id: "th_pdf_1",
          ref: "C-1",
          subject_kind: "file",
          subject_key: "/fixture/agreement.pdf",
          subject: {},
          subject_ref: null,
          project_id: "proj_1",
          title: null,
          state: "open",
          created_at: 1000,
          closed_at: null,
          entry_count: 1,
        },
        entries: [
          {
            id: "e1",
            ref: "C-1.1",
            thread_id: "th_pdf_1",
            number: 1,
            kind: "note",
            author: { type: "user", id: "user-self", label: "Self" },
            source: "local_user",
            relay: null,
            body: "Check the delivery date on page 2.",
            created_at: 1000,
            recipients: [],
          },
        ],
      },
      {
        number: 2,
        version: 1,
        page: 3,
        rect: [0.1, 0.3, 0.3, 0.05],
        quote: "Schedule",
        key: "k2",
        sent: true,
        working: false,
        resend: false,
        addressed_version: null,
        kept_version: null,
        agent: "reviewer",
        thread: {
          id: "th_pdf_2",
          ref: "C-2",
          subject_kind: "file",
          subject_key: "/fixture/agreement.pdf",
          subject: {},
          subject_ref: null,
          project_id: "proj_1",
          title: null,
          state: "open",
          created_at: 1100,
          closed_at: null,
          entry_count: 1,
        },
        entries: [
          {
            id: "e2",
            ref: "C-2.1",
            thread_id: "th_pdf_2",
            number: 1,
            kind: "reply",
            author: { type: "agent", id: "a_reviewer", label: "Reviewer" },
            source: "relay",
            relay: null,
            body: "Updated the delivery timeline.",
            created_at: 1100,
            recipients: [],
          },
        ],
      },
    ];
    const annotations = [
      {
        id: "ann-1",
        pageId: "p2",
        kind: "highlight" as const,
        x: 0.1,
        y: 0.2,
        width: 0.3,
        height: 0.04,
        swatch: "yellow" as const,
      },
      {
        id: "ann-2",
        pageId: "p2",
        kind: "note" as const,
        x: 0.4,
        y: 0.3,
        text: "Verify clause",
      },
    ];

    const onFindQueryChange = vi.fn();
    const { container, rerender } = render(
      <WholeScreenSlotsProvider>
        <div style={{ display: "flex" }}>
          <TestLeftRail surfaceId={surfaceId} wholeScreen />
          <WholeScreenOwnerContext.Provider
            value={{
              surfaceId,
              wholeScreen: true,
              ownsLeftRail: true,
              ownsRightDrawer: true,
            }}
          >
            <WholeScreenLeftTab id="files" label="Files" order={0}>
              <div>Files tree</div>
            </WholeScreenLeftTab>
            <PdfWholeScreenSlots
              pdfDoc={fakePdfDoc}
              pages={pages}
              activePageIdx={1}
              findQuery="delivery"
              onFindQueryChange={onFindQueryChange}
              searchHitCount={3}
              currentHitIdx={0}
              onStepSearch={onStepSearch}
              editable={false}
              canMutate={false}
              onInsertBlankPage={() => {}}
              onTriggerInsertPdf={() => {}}
              renderPageThumb={(item, idx) => (
                <button key={item.id} type="button" onClick={() => onSelectPage(idx)}>
                  Thumb {idx + 1}
                </button>
              )}
              marks={marks}
              comments={(
                <PdfCommentsColumn marks={marks} pages={pages} version={1} activeId={null} onSelect={onSelectMark}
                  onLeave={() => {}} writing={null} draft={false} send={<button type="button">Send 1</button>} />
              )}
              annotations={annotations}
              onSelectPage={onSelectPage}
            />
          </WholeScreenOwnerContext.Provider>
          <TestRightRailHost owner={surfaceId} />
        </div>
      </WholeScreenSlotsProvider>,
    );

    // Declared right tabs show counts directly in the regular right-rail strip.
    expect(screen.getByRole("tab", { name: /Comments 2/i })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /Marks 2/i })).toBeTruthy();

    // Switch left rail to the PDF tab (3rd tab beside Workspace and Files).
    fireEvent.click(screen.getByRole("button", { name: "PDF" }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByText("1. Parties")).toBeTruthy();
    expect(screen.getByText("2. Delivery")).toBeTruthy();
    expect(screen.getByText("1 / 3")).toBeTruthy();
    expect(screen.getByText("Thumb 1")).toBeTruthy();

    // Active outline tracks the current page (page 2 -> "1.1 Scope").
    expect(
      container.querySelector<HTMLButtonElement>('.pdf-ws-outline-item[data-active="true"]')?.textContent,
    ).toContain("1.1 Scope");

    // Pressing Escape inside a non-empty Find input clears search without bubbling out.
    const findInput = screen.getByRole("searchbox", { name: "Find in PDF" });
    const bubbleSpy = vi.fn();
    container.addEventListener("keydown", bubbleSpy);
    fireEvent.keyDown(findInput, { key: "Escape" });
    container.removeEventListener("keydown", bubbleSpy);
    expect(onFindQueryChange).toHaveBeenCalledWith("");
    expect(bubbleSpy).not.toHaveBeenCalled();

    fireEvent.click(screen.getByText("2. Delivery"));
    expect(onSelectPage).toHaveBeenCalledWith(2);

    fireEvent.click(screen.getByRole("button", { name: "Next match" }));
    expect(onStepSearch).toHaveBeenCalledWith(1);

    // Regular right-rail Comments tab: own and agent comments can be told apart, send footer sits at bottom.
    const commentsPanel = container.querySelector<HTMLElement>('[data-whole-screen-right-tab="comments"]')!;
    expect(within(commentsPanel).getByRole("button", { name: "Only Self" })).toBeTruthy();
    expect(within(commentsPanel).queryByText(/Operator/i)).toBeNull();
    expect(within(commentsPanel).getByRole("button", { name: "Only Reviewer" })).toBeTruthy();
    expect(within(commentsPanel).getByRole("button", { name: "Send 1" })).toBeTruthy();
    fireEvent.click(within(commentsPanel).getByText("Check the delivery date on page 2."));
    expect(onSelectMark).toHaveBeenCalledWith(marks[0]);

    fireEvent.click(screen.getByRole("tab", { name: /Marks/i }));
    const marksPanel = container.querySelector<HTMLElement>('[data-whole-screen-right-tab="marks"]')!;
    expect(within(marksPanel).getByText("Page 2")).toBeTruthy();
    expect(within(marksPanel).getByText("1 highlight, 1 note")).toBeTruthy();
    fireEvent.click(within(marksPanel).getByText("Page 2"));
    expect(onSelectPage).toHaveBeenCalledWith(1);

    // Leaving whole-screen detaches the PDF left tab and right drawer tabs cleanly.
    rerender(
      <WholeScreenSlotsProvider>
        <div style={{ display: "flex" }}>
          <TestLeftRail surfaceId={surfaceId} wholeScreen={false} />
          <WholeScreenOwnerContext.Provider
            value={{
              surfaceId,
              wholeScreen: false,
              ownsLeftRail: true,
              ownsRightDrawer: false,
            }}
          >
            <WholeScreenLeftTab id="files" label="Files" order={0}>
              <div>Files tree</div>
            </WholeScreenLeftTab>
            <PdfWholeScreenSlots
              pdfDoc={fakePdfDoc}
              pages={pages}
              activePageIdx={1}
              findQuery=""
              onFindQueryChange={onFindQueryChange}
              searchHitCount={0}
              currentHitIdx={0}
              onStepSearch={onStepSearch}
              editable={false}
              canMutate={false}
              onInsertBlankPage={() => {}}
              onTriggerInsertPdf={() => {}}
              renderPageThumb={(item, idx) => (
                <button key={item.id} type="button" onClick={() => onSelectPage(idx)}>
                  Thumb {idx + 1}
                </button>
              )}
              marks={marks}
              comments={null}
              annotations={annotations}
              onSelectPage={onSelectPage}
            />
          </WholeScreenOwnerContext.Provider>
          <TestRightRailHost owner={surfaceId} />
        </div>
      </WholeScreenSlotsProvider>,
    );
    expect(screen.queryByRole("button", { name: "PDF" })).toBeNull();
    expect(container.querySelector(`[data-test-right-rail="${surfaceId}"]`)).toBeNull();
  });

  it("maps outline and comment source indices through inserted, reordered, and deleted pages", async () => {
    const surfaceId = "pdf-page-map-test";
    const onSelectPage = vi.fn();
    const fakePdfDoc = {
      getOutline: vi.fn(async () => [
        { title: "1. Parties", dest: [0], items: [{ title: "1.1 Scope", dest: [1], items: [] }] },
        { title: "2. Delivery", dest: [2], items: [] },
      ]),
      getDestination: vi.fn(async () => null),
      getPageIndex: vi.fn(async () => 0),
    } as unknown as Parameters<typeof PdfWholeScreenSlots>[0]["pdfDoc"];

    const marks: Parameters<typeof PdfWholeScreenSlots>[0]["marks"] = [
      {
        number: 1,
        version: 1,
        page: 2,
        rect: [0.1, 0.2, 0.3, 0.05],
        quote: "Scope clause",
        key: "k1",
        sent: true,
        working: false,
        resend: false,
        addressed_version: null,
        kept_version: null,
        agent: null,
        thread: {
          id: "th_map_1",
          ref: "C-1",
          subject_kind: "file",
          subject_key: "/fixture/agreement.pdf",
          subject: {},
          subject_ref: null,
          project_id: "proj_1",
          title: null,
          state: "open",
          created_at: 1000,
          closed_at: null,
          entry_count: 1,
        },
        entries: [
          {
            id: "e1",
            ref: "C-1.1",
            thread_id: "th_map_1",
            number: 1,
            kind: "note",
            author: { type: "user", id: "user-self", label: "Self" },
            source: "local_user",
            relay: null,
            body: "Check scope.",
            created_at: 1000,
            recipients: [],
          },
        ],
      },
    ];

    const renderWith = (
      pages: Parameters<typeof PdfWholeScreenSlots>[0]["pages"],
      activePageIdx: number,
    ) => (
      <WholeScreenSlotsProvider>
        <div style={{ display: "flex" }}>
          <TestLeftRail surfaceId={surfaceId} wholeScreen />
          <WholeScreenOwnerContext.Provider
            value={{
              surfaceId,
              wholeScreen: true,
              ownsLeftRail: true,
              ownsRightDrawer: true,
            }}
          >
            <PdfWholeScreenSlots
              pdfDoc={fakePdfDoc}
              pages={pages}
              activePageIdx={activePageIdx}
              findQuery=""
              onFindQueryChange={() => {}}
              searchHitCount={0}
              currentHitIdx={0}
              onStepSearch={() => {}}
              editable={false}
              canMutate={false}
              onInsertBlankPage={() => {}}
              onTriggerInsertPdf={() => {}}
              renderPageThumb={() => null}
              marks={marks}
              comments={(
                <PdfCommentsColumn marks={marks} pages={pages} version={1} activeId={null} onSelect={() => {}}
                  onLeave={() => {}} writing={null} draft={false} send={null} />
              )}
              annotations={[]}
              onSelectPage={onSelectPage}
            />
          </WholeScreenOwnerContext.Provider>
          <TestRightRailHost owner={surfaceId} />
        </div>
      </WholeScreenSlotsProvider>
    );

    // 1. Insert a blank page before source page 2 (sourceIndex 1 moves to display index 2).
    const insertedPages = [
      { id: "p1", origin: "source" as const, sourceIndex: 0, rotationDelta: 0 as const },
      { id: "blank-1", origin: "blank" as const, sourceIndex: -1, rotationDelta: 0 as const },
      { id: "p2", origin: "source" as const, sourceIndex: 1, rotationDelta: 0 as const },
      { id: "p3", origin: "source" as const, sourceIndex: 2, rotationDelta: 0 as const },
    ];
    const { container, rerender } = render(renderWith(insertedPages, 1));
    await act(async () => {
      await Promise.resolve();
    });

    // On display index 1 (the blank page), "1. Parties" (display 0) stays active, not "1.1 Scope" (display 2).
    expect(
      container.querySelector<HTMLButtonElement>('.pdf-ws-outline-item[data-active="true"]')?.textContent,
    ).toContain("1. Parties");
    const scopeBtn = screen.getByRole("listitem", { name: /1\.1 Scope/i }) as HTMLButtonElement;
    expect(scopeBtn.textContent).toContain("3");
    fireEvent.click(scopeBtn);
    expect(onSelectPage).toHaveBeenLastCalledWith(2);

    // Regular right-rail Comments tab: comment on source page 2 shows displayed "Page 3".
    const commentsPanel = container.querySelector<HTMLElement>('[data-whole-screen-right-tab="comments"]')!;
    expect(within(commentsPanel).getByText("Page 3")).toBeTruthy();

    // 2. Reorder source page 3 (sourceIndex 2) to the front -> display index 0.
    const reorderedPages = [
      { id: "p3", origin: "source" as const, sourceIndex: 2, rotationDelta: 0 as const },
      { id: "p1", origin: "source" as const, sourceIndex: 0, rotationDelta: 0 as const },
      { id: "p2", origin: "source" as const, sourceIndex: 1, rotationDelta: 0 as const },
    ];
    rerender(renderWith(reorderedPages, 0));
    expect(
      container.querySelector<HTMLButtonElement>('.pdf-ws-outline-item[data-active="true"]')?.textContent,
    ).toContain("2. Delivery");
    const deliveryBtn = screen.getByRole("listitem", { name: /2\. Delivery/i }) as HTMLButtonElement;
    expect(deliveryBtn.textContent).toContain("1");
    fireEvent.click(deliveryBtn);
    expect(onSelectPage).toHaveBeenLastCalledWith(0);

    // 3. Delete source page 2 (sourceIndex 1): outline entry is disabled, never jumps, comment says "Page removed".
    onSelectPage.mockClear();
    const deletedPages = [
      { id: "p1", origin: "source" as const, sourceIndex: 0, rotationDelta: 0 as const },
      { id: "p3", origin: "source" as const, sourceIndex: 2, rotationDelta: 0 as const },
    ];
    rerender(renderWith(deletedPages, 0));
    const removedScopeBtn = screen.getByRole("listitem", { name: /1\.1 Scope/i }) as HTMLButtonElement;
    expect(removedScopeBtn.disabled).toBe(true);
    expect(removedScopeBtn.textContent).toContain("—");
    fireEvent.click(removedScopeBtn);
    expect(onSelectPage).not.toHaveBeenCalled();
    expect(within(commentsPanel).getByText("Page removed")).toBeTruthy();
  });

  it("caps long Contents lists to 6 entries with the active heading always shown and expands on Show all", async () => {
    const surfaceId = "pdf-long-outline-test";
    const headings = Array.from({ length: 20 }, (_, i) => ({
      title: `Section ${i + 1}`,
      dest: [i],
      items: [],
    }));
    const fakePdfDoc = {
      getOutline: vi.fn(async () => headings),
      getDestination: vi.fn(async () => null),
      getPageIndex: vi.fn(async () => 0),
    } as unknown as Parameters<typeof PdfWholeScreenSlots>[0]["pdfDoc"];
    const pages = Array.from({ length: 20 }, (_, i) => ({
      id: `p${i + 1}`,
      origin: "source" as const,
      sourceIndex: i,
      rotationDelta: 0 as const,
    }));

    const { container } = render(
      <WholeScreenSlotsProvider>
        <div style={{ display: "flex" }}>
          <TestLeftRail surfaceId={surfaceId} wholeScreen />
          <WholeScreenOwnerContext.Provider
            value={{
              surfaceId,
              wholeScreen: true,
              ownsLeftRail: true,
              ownsRightDrawer: true,
            }}
          >
            <PdfWholeScreenSlots
              pdfDoc={fakePdfDoc}
              pages={pages}
              activePageIdx={14}
              findQuery=""
              onFindQueryChange={() => {}}
              searchHitCount={0}
              currentHitIdx={0}
              onStepSearch={() => {}}
              editable={false}
              canMutate={false}
              onInsertBlankPage={() => {}}
              onTriggerInsertPdf={() => {}}
              renderPageThumb={() => null}
              marks={[]}
              comments={null}
              annotations={[]}
              onSelectPage={() => {}}
            />
          </WholeScreenOwnerContext.Provider>
        </div>
      </WholeScreenSlotsProvider>,
    );

    await act(async () => {
      await Promise.resolve();
    });
    const collapsedItems = container.querySelectorAll(".pdf-ws-outline-item");
    expect(collapsedItems.length).toBe(6);
    expect(screen.getByText("Section 15")).toBeTruthy();
    expect(
      container.querySelector<HTMLButtonElement>('.pdf-ws-outline-item[data-active="true"]')?.textContent,
    ).toContain("Section 15");

    const showAllBtn = screen.getByRole("button", { name: "Show all 20" });
    fireEvent.click(showAllBtn);
    expect(container.querySelectorAll(".pdf-ws-outline-item").length).toBe(20);
    expect(screen.getByRole("button", { name: "Show fewer" })).toBeTruthy();
  });

  it("reveals and focuses the PDF left-rail Find input through real LeftRailHost from Files, Workspace, and a folded rail", () => {
    const surfaceId = "pdf-find-reveal-host";
    let triggerFind: (() => void) | null = null;
    const filesSurface = {
      id: surfaceId,
      kind: "files" as const,
      title: "Files",
      closePolicy: "close-leaf" as const,
      regionAffinity: "right" as const,
      detachable: true,
    };

    function RealRailHostWrapper() {
      const railShell = useRailShell();
      return (
        <LeftRailHost
          folded={railShell.mode === "spine"}
          toggle={() => setRailShellMode(railShell.mode === "spine" ? "expanded" : "spine")}
          search={() => {}}
          limits={null}
          surface={filesSurface}
          wholeScreen={true}
          conversation={false}
          own={{}}
          surfaces={[]}
          openSurface={() => {}}
          openSettings={() => {}}
          plugins={new Map()}
          project={{ id: "proj-alpha", name: "Alpha" }}
          pluginsPage={false}
          chats={null}
          blocks={[]}
          projects={[]}
          projectsLoading={false}
          openProject={() => {}}
          createProject={() => {}}
        />
      );
    }

    function PdfFindHarness() {
      const findInputRef = useRef<HTMLInputElement | null>(null);
      const [findRequested, setFindRequested] = useState(false);
      const pdfLeftRailMounted = useWholeScreenLeftRailMounted();
      const pdfLeftTabActive = useWholeScreenLeftTabActive("pdf");
      const revealLeftTab = useWholeScreenLeftReveal();

      triggerFind = () => {
        revealLeftTab("pdf");
        setFindRequested(true);
      };

      useLayoutEffect(() => {
        if (!findRequested) return;
        if (pdfLeftRailMounted && !pdfLeftTabActive) return;
        const input = findInputRef.current;
        if (!input || input.closest("[inert]")) return;
        input.focus();
        input.select();
        setFindRequested(false);
      }, [findRequested, pdfLeftRailMounted, pdfLeftTabActive]);

      return (
        <>
          <WholeScreenLeftTab id="files" label="Files" order={0}>
            <div>Files tree</div>
          </WholeScreenLeftTab>
          <PdfWholeScreenSlots
            pdfDoc={null}
            pages={[{ id: "p1", origin: "source", sourceIndex: 0, rotationDelta: 0 }]}
            activePageIdx={0}
            findQuery=""
            onFindQueryChange={() => {}}
            findInputRef={findInputRef}
            searchHitCount={0}
            currentHitIdx={0}
            onStepSearch={() => {}}
            editable={false}
            canMutate={false}
            onInsertBlankPage={() => {}}
            onTriggerInsertPdf={() => {}}
            renderPageThumb={() => null}
            marks={[]}
            comments={null}
            annotations={[]}
            onSelectPage={() => {}}
          />
        </>
      );
    }

    render(
      <WholeScreenSlotsProvider>
        <div style={{ display: "flex" }}>
          <RealRailHostWrapper />
          <WholeScreenOwnerContext.Provider
            value={{
              surfaceId,
              wholeScreen: true,
              ownsLeftRail: true,
              ownsRightDrawer: true,
            }}
          >
            <PdfFindHarness />
          </WholeScreenOwnerContext.Provider>
        </div>
      </WholeScreenSlotsProvider>,
    );

    // 1. Starting on the Files tab (PDF tab is inert) via real LeftRailHost with composite windowId:
    expect(screen.getByRole("button", { name: "Files" }).getAttribute("aria-pressed")).toBe("true");
    act(() => {
      triggerFind?.();
    });
    expect(screen.getByRole("button", { name: "PDF" }).getAttribute("aria-pressed")).toBe("true");
    expect(document.activeElement).toBe(screen.getByRole("searchbox", { name: "Find in PDF" }));

    // 2. From Workspace tab: triggering Find switches back to PDF and focuses input.
    fireEvent.click(screen.getByRole("button", { name: "Workspace" }));
    (document.activeElement as HTMLElement | null)?.blur();
    act(() => {
      triggerFind?.();
    });
    expect(screen.getByRole("button", { name: "PDF" }).getAttribute("aria-pressed")).toBe("true");
    expect(document.activeElement).toBe(screen.getByRole("searchbox", { name: "Find in PDF" }));

    // 3. From a folded rail (PDF panel unmounted): triggering Find unfolds the rail, selects PDF, and focuses input.
    vi.useFakeTimers();
    try {
      act(() => {
        setRailShellMode("spine");
      });
      act(() => {
        vi.advanceTimersByTime(120);
      });
      expect(screen.queryByRole("searchbox", { name: "Find in PDF" })).toBeNull();
      act(() => {
        triggerFind?.();
      });
      act(() => {
        vi.advanceTimersByTime(120);
      });
      expect(screen.getByTestId("merged-rail")).toBeTruthy();
      expect(screen.getByRole("button", { name: "PDF" }).getAttribute("aria-pressed")).toBe("true");
      expect(document.activeElement).toBe(screen.getByRole("searchbox", { name: "Find in PDF" }));
    } finally {
      vi.useRealTimers();
    }
  });

  it("reconciles right-rail activeTabId back to the fallback own tab when a docked surface closes", () => {
    const ownerId = "files-pane";
    let observedActiveTabId: string | null = null;
    let storeRef: ReturnType<typeof useWholeScreenSlotsStore> = null;

    function CommentsHost() {
      const rightControls = useWholeScreenRightControls();
      observedActiveTabId = rightControls.activeTabId;
      const showEmpty = rightControls.open && rightControls.activeTabId === "comments";
      return (
        <WholeScreenRightTab id="comments" label="Comments" order={0}>
          {showEmpty ? <p>No comments yet.</p> : null}
        </WholeScreenRightTab>
      );
    }

    function RightRailHarness({ dockedIds }: { dockedIds: readonly string[] }) {
      const store = useWholeScreenSlotsStore();
      storeRef = store;
      const ownTabs = useSurfaceRightTabs(ownerId);
      const state = useSurfaceRightState(ownerId);
      const selection = resolveWholeScreenRightSelection(ownTabs, state, dockedIds);
      return (
        <>
          {state.open && ownTabs.map((tab) => (
            <WholeScreenRightTarget
              key={tab.id}
              owner={ownerId}
              tabId={tab.id}
              shown={selection.kind === "own" && selection.tabId === tab.id}
            />
          ))}
        </>
      );
    }

    function Harness({ dockedIds }: { dockedIds: readonly string[] }) {
      return (
        <WholeScreenSlotsProvider>
          <WholeScreenOwnerContext.Provider
            value={{ surfaceId: ownerId, wholeScreen: true, ownsLeftRail: true, ownsRightDrawer: true }}
          >
            <CommentsHost />
          </WholeScreenOwnerContext.Provider>
          <RightRailHarness dockedIds={dockedIds} />
        </WholeScreenSlotsProvider>
      );
    }

    const { rerender } = render(<Harness dockedIds={["docked-pane"]} />);

    act(() => {
      storeRef?.openRightSurface(ownerId, "docked-pane");
    });
    expect(observedActiveTabId).toBe("surface:docked-pane");
    expect(screen.queryByText("No comments yet.")).toBeNull();

    // Closing the docked surface falls back visually to Comments; activeTabId must
    // match the shown fallback so the hosted empty state renders instead of blank.
    rerender(<Harness dockedIds={[]} />);
    expect(observedActiveTabId).toBe("comments");
    expect(screen.getByText("No comments yet.")).toBeTruthy();
  });

  it.each(["mockups", "files", "pdf", "clips"] as const)(
    "keeps %s left and right tabs owned by closed rails in whole-screen while falling back inline outside whole-screen",
    (tabId) => {
      const ownerId = `ws-${tabId}`;
      const rightTabId = "notes";
      function HostRegistrar({ owner }: { owner: string }) {
        const store = useWholeScreenSlotsStore();
        useLayoutEffect(() => {
          if (!store) return undefined;
          return store.registerLeftRailHost(owner);
        }, [store, owner]);
        return null;
      }
      function Surface() {
        const leftHosted = useWholeScreenLeftHosted(tabId);
        const rightHosted = useWholeScreenRightHosted(rightTabId);
        return (
          <div
            data-testid="surface-state"
            data-left-hosted={String(leftHosted)}
            data-right-hosted={String(rightHosted)}
          >
            <WholeScreenLeftTab id={tabId} label={tabId} Icon={LayoutGrid}>
              <div data-testid="rail-list">{tabId} list</div>
            </WholeScreenLeftTab>
            <WholeScreenRightTab id={rightTabId} label="Notes">
              <div data-testid="right-rail-list">notes list</div>
            </WholeScreenRightTab>
            {leftHosted ? null : <div data-testid="inline-fallback">{tabId} inline</div>}
            {rightHosted ? null : <div data-testid="inline-right-fallback">notes inline</div>}
          </div>
        );
      }
      function Harness({
        hasHost,
        railOpen,
        rightRailOpen = railOpen,
        wholeScreen,
        ownsLeftRail,
      }: {
        hasHost: boolean;
        railOpen: boolean;
        rightRailOpen?: boolean;
        wholeScreen: boolean;
        ownsLeftRail: boolean;
      }) {
        return (
          <WholeScreenSlotsProvider>
            {hasHost ? <HostRegistrar owner={ownerId} /> : null}
            <WholeScreenOwnerContext.Provider
              value={{ surfaceId: ownerId, wholeScreen, ownsLeftRail, ownsRightDrawer: wholeScreen }}
            >
              <Surface />
            </WholeScreenOwnerContext.Provider>
            {hasHost && railOpen ? <WholeScreenLeftTarget owner={ownerId} tabId={tabId} /> : null}
            {hasHost && rightRailOpen ? (
              <WholeScreenRightTarget owner={ownerId} tabId={rightTabId} shown />
            ) : null}
          </WholeScreenSlotsProvider>
        );
      }

      // Quiet desktop with open rail host: hosted in rail, no inline fallback.
      const { rerender } = render(<Harness hasHost railOpen wholeScreen ownsLeftRail />);
      expect(screen.getByTestId("surface-state").dataset.leftHosted).toBe("true");
      expect(screen.getByTestId("surface-state").dataset.rightHosted).toBe("true");
      expect(screen.getByTestId("rail-list")).toBeTruthy();
      expect(screen.getByTestId("right-rail-list")).toBeTruthy();
      expect(screen.queryByTestId("inline-fallback")).toBeNull();
      expect(screen.queryByTestId("inline-right-fallback")).toBeNull();

      // Folding the capable rail host unmounts the target, yet keeps ownership with the rail.
      rerender(<Harness hasHost railOpen={false} rightRailOpen={false} wholeScreen ownsLeftRail />);
      expect(screen.getByTestId("surface-state").dataset.leftHosted).toBe("true");
      expect(screen.getByTestId("surface-state").dataset.rightHosted).toBe("true");
      expect(screen.queryByTestId("rail-list")).toBeNull();
      expect(screen.queryByTestId("right-rail-list")).toBeNull();
      expect(screen.queryByTestId("inline-fallback")).toBeNull();
      expect(screen.queryByTestId("inline-right-fallback")).toBeNull();

      // Closing/unmounting the rail completely in whole-screen mode keeps ownership with the rail (no inline duplicate).
      rerender(<Harness hasHost={false} railOpen={false} rightRailOpen={false} wholeScreen ownsLeftRail />);
      expect(screen.getByTestId("surface-state").dataset.leftHosted).toBe("true");
      expect(screen.getByTestId("surface-state").dataset.rightHosted).toBe("true");
      expect(screen.queryByTestId("rail-list")).toBeNull();
      expect(screen.queryByTestId("right-rail-list")).toBeNull();
      expect(screen.queryByTestId("inline-fallback")).toBeNull();
      expect(screen.queryByTestId("inline-right-fallback")).toBeNull();

      // Reopening the rail restores the portaled list.
      rerender(<Harness hasHost railOpen rightRailOpen wholeScreen ownsLeftRail />);
      expect(screen.getByTestId("rail-list")).toBeTruthy();
      expect(screen.getByTestId("right-rail-list")).toBeTruthy();
      expect(screen.queryByTestId("inline-fallback")).toBeNull();
      expect(screen.queryByTestId("inline-right-fallback")).toBeNull();

      // Classic main-region (wholeScreen=false, ownsLeftRail=true) with no host keeps inline fallback.
      rerender(<Harness hasHost={false} railOpen={false} wholeScreen={false} ownsLeftRail />);
      expect(screen.getByTestId("surface-state").dataset.leftHosted).toBe("false");
      expect(screen.getByTestId("surface-state").dataset.rightHosted).toBe("false");
      expect(screen.getByTestId("inline-fallback")).toBeTruthy();
      expect(screen.getByTestId("inline-right-fallback")).toBeTruthy();

      // Non-owning surface (narrow/phone/non-main) keeps inline fallback.
      rerender(<Harness hasHost={false} railOpen={false} wholeScreen={false} ownsLeftRail={false} />);
      expect(screen.getByTestId("surface-state").dataset.leftHosted).toBe("false");
      expect(screen.getByTestId("surface-state").dataset.rightHosted).toBe("false");
      expect(screen.getByTestId("inline-fallback")).toBeTruthy();
      expect(screen.getByTestId("inline-right-fallback")).toBeTruthy();
    },
  );
});
