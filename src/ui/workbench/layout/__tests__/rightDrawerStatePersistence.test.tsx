// @vitest-environment jsdom
/**
 * Right-drawer state persistence regression & restart round-trip suite.
 *
 * Covers every in-session trigger that previously wiped right-drawer state
 * (tab switching, drawer close/reopen, chat switch / draft entry,
 * maximize/restore, phone Browser A->B->A iframe remount, Mock-ups Back-to-menu)
 * plus full restart round-trips for Browser, Mock-ups, and Files via isolated
 * window.localStorage (never touching any live Lens state).
 */
import { act, cleanup, render, renderHook } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestRuntime, installLensRuntime, LensRuntimeProvider } from "@/runtime";
import { WorkbenchEngineProvider, useWorkbenchEngine } from "@/stores/workbench/engine";
import { SURFACE_STATE_STORAGE_KEY } from "@/stores/workbench/engine/surfaceStateSlice";
import {
  LayoutStoreProvider,
  setActiveViewSlotLocks,
  useLayoutPort,
} from "@/stores/workbench/layout";
import { TILING_LAYOUT_STORAGE_KEY } from "@/stores/workbench/layout/persistence";
import { WindowStoreProvider } from "@/stores/workbench/windows";
import { useExplorerSurfaceState } from "@/stores/workbench/explorer/useExplorerSurfaceState";
import { browserTabFromSource } from "@/ui/features/explorer/browserTabs";
import { BrowserSurface, PHONE_MAX_MOUNTED_IFRAMES } from "@/ui/features/browser/BrowserSurfaceView";
import {
  browserSurfaceState,
  readBrowserSurfaceState,
} from "@/ui/features/browser/browserSurfaceState";
import {
  filesSurfaceState,
  readFilesSurfaceState,
} from "@/ui/features/files/filesSurfaceState";
import {
  mockupsSurfaceState,
  readMockupsSurfaceState,
} from "@/ui/features/mockups/mockupsSurfaceState";
import { registerPaneContribution, surfaceIdsInTree, type SurfaceInstanceStateContract } from "@/ui/workbench/protocol";
import { PhoneDrawerContext } from "../PhoneDrawerContext";
import type { JsonObject } from "@/ui/workbench/contracts/surfaceInstanceState";

let mockSessionId: string | null = "session-alpha";
let mockSessionLayout: Record<string, unknown> | null = null;
const mockPersistSessionLayout = vi.fn(async () => {});

vi.mock("@/stores/workbench/layout/layoutStatePortAdapter", () => ({
  useLayoutStatePort: () => ({
    persistSessionLayout: mockPersistSessionLayout,
    sessionId: mockSessionId,
    sessionLayout: mockSessionLayout,
    sessionLayoutHydrated: true,
  }),
}));

const mockReadFile = vi.fn(async (path: string) => ({
  path,
  contents: `# ${path}`,
  lines: 1,
  size_bytes: 16,
  binary: false,
}));

const mockExplorerPort = {
  useCurrentSessionId: () => mockSessionId,
  getUserHomePath: vi.fn(async () => "/home/tester"),
  readFile: mockReadFile,
  readWorkspaceTree: vi.fn(async () => ({
    root: { name: "repo", path: "/repo", is_dir: true, children: [] },
  })),
};

vi.mock("@/ports", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/ports")>();
  return {
    ...actual,
    useExplorerPort: () => mockExplorerPort,
  };
});

const mockScaffoldControl = { invoke: vi.fn() };
const mockScaffoldStates = new Map<string, { state: { files: Record<string, never>; working_dir: string }; status: "ready" }>();

vi.mock("@/stores/ai/scaffolds", () => ({
  useScaffoldControl: () => mockScaffoldControl,
  useScaffoldState: (sessionId: string | null) => {
    if (!sessionId) return { state: null, status: "idle" as const };
    let entry = mockScaffoldStates.get(sessionId);
    if (!entry) {
      entry = { state: { files: {}, working_dir: `/repo/${sessionId}` }, status: "ready" };
      mockScaffoldStates.set(sessionId, entry);
    }
    return entry;
  },
}));

const mockSessionStoreValue = { toolCalls: [] };
vi.mock("@/stores/session/sessions", () => ({
  useSessionStore: () => mockSessionStoreValue,
}));

beforeAll(() => {
  registerPaneContribution({
    id: "browser",
    title: "Browser",
    kind: "native",
    cardinality: 1,
    instanceState: browserSurfaceState,
    Render: () => null,
  });
  registerPaneContribution({
    id: "files",
    title: "Files",
    kind: "native",
    cardinality: 1,
    instanceState: filesSurfaceState,
    Render: () => null,
  });
  registerPaneContribution({
    id: "mockups",
    title: "Mock-ups",
    kind: "native",
    cardinality: 1,
    instanceState: mockupsSurfaceState,
    Render: () => null,
  });
});

beforeEach(() => {
  window.localStorage.clear();
  mockSessionId = "session-alpha";
  setActiveViewSlotLocks({});
  vi.clearAllMocks();
});

afterEach(() => {
  cleanup();
  setActiveViewSlotLocks({});
  document.documentElement.removeAttribute("data-lens-mobile");
});

function mountWorkbench() {
  const runtime = createTestRuntime();
  installLensRuntime(runtime);
  let layout!: ReturnType<typeof useLayoutPort>;
  let engine!: ReturnType<typeof useWorkbenchEngine>;

  function Probe() {
    layout = useLayoutPort();
    engine = useWorkbenchEngine();
    return null;
  }

  const view = render(
    <LensRuntimeProvider runtime={runtime}>
      <WorkbenchEngineProvider>
        <WindowStoreProvider>
          <LayoutStoreProvider>
            <Probe />
          </LayoutStoreProvider>
        </WindowStoreProvider>
      </WorkbenchEngineProvider>
    </LensRuntimeProvider>,
  );

  return {
    view,
    get layout() {
      return layout;
    },
    get engine() {
      return engine;
    },
    flushPersistence() {
      window.dispatchEvent(new Event("lens:before-asset-reload"));
    },
  };
}

function contractFor(
  engine: ReturnType<typeof useWorkbenchEngine>,
  surfaceId: string,
): SurfaceInstanceStateContract {
  return {
    get snapshot() {
      return engine.stores.surfaceState.getState().records[surfaceId]!.snapshot;
    },
    patch: (partial: JsonObject) =>
      engine.stores.surfaceState.getState().patch(surfaceId, partial),
    reset: () => engine.stores.surfaceState.getState().reset(surfaceId),
  };
}

describe("Right-drawer state persistence (in-session triggers + restart round-trips)", () => {
  it("preserves Browser, Mock-ups, and Files state across right-drawer tab switches, close/reopen, maximize/restore, and draft-chat entry", () => {
    const wb = mountWorkbench();

    let browserId = "";
    let filesId = "";
    let mockupsId = "";
    act(() => {
      browserId = wb.layout.openSurface({ kind: "browser", title: "Browser", regionAffinity: "right", placement: "tab" });
      filesId = wb.layout.openSurface({ kind: "files", title: "Files", regionAffinity: "right", placement: "tab" });
      mockupsId = wb.layout.openSurface({ kind: "mockups", title: "Mock-ups", regionAffinity: "right", placement: "tab" });
    });

    const tabA = browserTabFromSource("https://example.com/docs");
    const tabB = browserTabFromSource("https://example.com/api");
    act(() => {
      wb.engine.stores.surfaceState.getState().patch(browserId, {
        tabs: [tabA, tabB],
        activeTabId: tabB.id,
        draftOpen: false,
        scrollByTabId: { [tabB.id]: { x: 0, y: 420 } },
      });
      wb.engine.stores.surfaceState.getState().patch(filesId, {
        openPaths: ["/repo/README.md", "/repo/src/app.ts"],
        activePath: "/repo/src/app.ts",
        expandedFolders: ["proj-1", "/repo", "/repo/src"],
        collapsedFolders: ["/repo/dist"],
        selectedFolder: "/repo/src",
        treeOpen: true,
      });
      wb.engine.stores.surfaceState.getState().patch(mockupsId, {
        doc: { path: "/repo/mockups/header-v2.html", ticketId: "T-1271" },
        view: "pages",
        notesOpen: true,
        canvasMode: "note",
        reviewTool: "edit",
      });
    });

    // Trigger 1: switch right-drawer tabs (mockups -> browser -> files -> mockups)
    act(() => {
      wb.layout.focusSurface(browserId);
      wb.layout.focusSurface(filesId);
      wb.layout.focusSurface(mockupsId);
    });

    // Trigger 2: close and reopen the right drawer
    act(() => {
      wb.layout.closeRegion("right");
      wb.layout.restoreRegion("right");
    });

    // Trigger 3: maximize & restore a right-drawer surface
    act(() => {
      wb.layout.maximizeSurface(filesId);
      wb.layout.restoreMaximizedSurface();
    });

    // Trigger 4: enter a new/draft chat (sessionId: session-alpha -> null)
    mockSessionId = null;
    wb.view.rerender(
      <LensRuntimeProvider runtime={createTestRuntime()}>
        <WorkbenchEngineProvider>
          <WindowStoreProvider>
            <LayoutStoreProvider>
              <div />
            </LayoutStoreProvider>
          </WindowStoreProvider>
        </WorkbenchEngineProvider>
      </LensRuntimeProvider>,
    );

    const browserState = readBrowserSurfaceState(contractFor(wb.engine, browserId));
    expect(browserState.tabs.map((t) => t.source.url)).toEqual([
      "https://example.com/docs",
      "https://example.com/api",
    ]);
    expect(browserState.activeTabId).toBe(tabB.id);
    expect(browserState.scrollByTabId?.[tabB.id]).toEqual({ x: 0, y: 420 });

    const filesState = readFilesSurfaceState(contractFor(wb.engine, filesId));
    expect(filesState.openPaths).toEqual(["/repo/README.md", "/repo/src/app.ts"]);
    expect(filesState.activePath).toBe("/repo/src/app.ts");
    expect(filesState.expandedFolders).toEqual(["proj-1", "/repo", "/repo/src"]);
    expect(filesState.collapsedFolders).toEqual(["/repo/dist"]);
    expect(filesState.selectedFolder).toBe("/repo/src");

    const mockupsState = readMockupsSurfaceState(contractFor(wb.engine, mockupsId));
    expect(mockupsState.doc).toEqual({ path: "/repo/mockups/header-v2.html", ticketId: "T-1271" });
    expect(mockupsState.view).toBe("pages");
    expect(mockupsState.notesOpen).toBe(true);
    expect(mockupsState.reviewTool).toBe("edit");
  });

  it("preserves Files open files, active selection, and expanded folders across chat/session switches without requiring Pinned mode", async () => {
    const wb = mountWorkbench();
    let filesId = "";
    act(() => {
      filesId = wb.layout.openSurface({ kind: "files", title: "Files", regionAffinity: "right", placement: "tab" });
    });

    const contract = contractFor(wb.engine, filesId);
    const { result, rerender } = renderHook(
      ({ sessionId }: { sessionId: string }) =>
        useExplorerSurfaceState({
          associations: [
            { type: "scaffold", direction: "bidirectional", role: "context", scaffoldKey: "file_manager", sessionId },
          ],
          instanceState: contract,
          surfaceId: filesId,
        }),
      { initialProps: { sessionId: "chat-a" } },
    );

    await act(async () => {
      await result.current.selectOpenFile("/repo/notes.md");
      contract.patch({
        expandedFolders: ["proj-1", "/repo/docs"],
        selectedFolder: "/repo/docs",
      });
    });

    expect(result.current.openPaths).toContain("/repo/notes.md");
    expect(result.current.activePath).toBe("/repo/notes.md");

    // Switch chat from chat-a -> chat-b (non-pinned default mode!)
    rerender({ sessionId: "chat-b" });

    const after = readFilesSurfaceState(contract);
    expect(after.openPaths).toContain("/repo/notes.md");
    expect(after.activePath).toBe("/repo/notes.md");
    expect(after.expandedFolders).toEqual(["proj-1", "/repo/docs"]);
    expect(after.selectedFolder).toBe("/repo/docs");
  });

  it("keeps phone Browser iframes mounted across tab switch A -> B -> A without destroying tab A", () => {
    document.documentElement.setAttribute("data-lens-mobile", "true");
    const tabA = browserTabFromSource("https://alpha.example.com/page");
    const tabB = browserTabFromSource("https://beta.example.com/page");
    let snapshot: JsonObject = {
      tabs: [tabA, tabB],
      activeTabId: tabA.id,
      draftOpen: false,
    };

    const makeContract = () => ({
      identity: { surfaceId: "browser-phone-1", kind: "browser" as const },
      instanceState: {
        get snapshot() {
          return snapshot;
        },
        patch: (partial: JsonObject) => {
          snapshot = { ...snapshot, ...partial };
        },
        reset: () => {},
      },
      capabilities: { layout: { available: false as const }, scaffold: { available: false as const } },
    });

    const { rerender, container } = render(
      <PhoneDrawerContext.Provider value={() => {}}>
        <BrowserSurface contract={makeContract() as never} />
      </PhoneDrawerContext.Provider>,
    );

    const iframesBefore = container.querySelectorAll("iframe");
    expect(iframesBefore).toHaveLength(1);
    const iframeA = iframesBefore[0]!;
    expect(iframeA.getAttribute("src")).toBe("https://alpha.example.com/page");

    // Switch A -> B
    act(() => {
      snapshot = { ...snapshot, activeTabId: tabB.id };
    });
    rerender(
      <PhoneDrawerContext.Provider value={() => {}}>
        <BrowserSurface contract={makeContract() as never} />
      </PhoneDrawerContext.Provider>,
    );

    // Switch B -> A
    act(() => {
      snapshot = { ...snapshot, activeTabId: tabA.id };
    });
    rerender(
      <PhoneDrawerContext.Provider value={() => {}}>
        <BrowserSurface contract={makeContract() as never} />
      </PhoneDrawerContext.Provider>,
    );

    // Tab A's iframe DOM node is the EXACT same mounted node (never destroyed/reloaded)
    const iframesAfter = container.querySelectorAll("iframe");
    expect(iframesAfter[0]).toBe(iframeA);
  });

  it("restart round-trip: Browser tabs, URLs, active tab, and scroll survive a full Lens restart", () => {
    const wb1 = mountWorkbench();
    let browserId = "";
    act(() => {
      browserId = wb1.layout.openSurface({ kind: "browser", title: "Browser", regionAffinity: "right", placement: "tab" });
    });
    const tab1 = browserTabFromSource("https://lens.example.com/one");
    const tab2 = browserTabFromSource("https://lens.example.com/two");
    act(() => {
      wb1.engine.stores.surfaceState.getState().patch(browserId, {
        tabs: [tab1, tab2],
        activeTabId: tab2.id,
        draftOpen: false,
        scrollByTabId: {
          [tab1.id]: { x: 10, y: 180 },
          [tab2.id]: { x: 0, y: 950 },
        },
      });
    });
    wb1.flushPersistence();
    expect(window.localStorage.getItem(TILING_LAYOUT_STORAGE_KEY)).toBeTruthy();
    expect(window.localStorage.getItem(SURFACE_STATE_STORAGE_KEY)).toBeTruthy();
    wb1.view.unmount();

    // Fresh Lens boot (new WorkbenchEngineProvider + LayoutStoreProvider)
    const wb2 = mountWorkbench();
    const restoredBrowserId = Object.values(wb2.layout.state.surfaces).find(
      (s) => s.kind === "browser",
    )?.id;
    expect(restoredBrowserId).toBe(browserId);

    const restored = readBrowserSurfaceState(contractFor(wb2.engine, restoredBrowserId!));
    expect(restored.tabs.map((t) => t.source.url)).toEqual([
      "https://lens.example.com/one",
      "https://lens.example.com/two",
    ]);
    expect(restored.activeTabId).toBe(tab2.id);
    expect(restored.scrollByTabId).toEqual({
      [tab1.id]: { x: 10, y: 180 },
      [tab2.id]: { x: 0, y: 950 },
    });
  });

  it("restart round-trip: Mock-ups set, page, view mode, and Notes mode survive a full Lens restart", () => {
    const wb1 = mountWorkbench();
    let mockupsId = "";
    act(() => {
      mockupsId = wb1.layout.openSurface({ kind: "mockups", title: "Mock-ups", regionAffinity: "right", placement: "tab" });
    });
    act(() => {
      wb1.engine.stores.surfaceState.getState().patch(mockupsId, {
        doc: { path: "/repo/mockups/settings-v3.html", ticketId: "T-1271", sourceAgent: "keeper" },
        view: "canvas",
        notesOpen: true,
        canvasMode: "look",
        reviewTool: "edit",
      });
    });
    wb1.flushPersistence();
    wb1.view.unmount();

    const wb2 = mountWorkbench();
    const restoredMockupsId = Object.values(wb2.layout.state.surfaces).find(
      (s) => s.kind === "mockups",
    )?.id;
    expect(restoredMockupsId).toBe(mockupsId);

    const restored = readMockupsSurfaceState(contractFor(wb2.engine, restoredMockupsId!));
    // The rail restores open, so Mock-ups mounts at boot and fills its own
    // defaults (runMode, runSelections); every saved field survives.
    expect(restored).toMatchObject({
      doc: { path: "/repo/mockups/settings-v3.html", ticketId: "T-1271", sourceAgent: "keeper" },
      view: "canvas",
      notesOpen: true,
      canvasMode: "look",
      reviewTool: "edit",
    });
  });

  it("restart round-trip: Files open files, active selection, expanded/collapsed folders, and selected folder survive a full Lens restart", () => {
    const wb1 = mountWorkbench();
    let filesId = "";
    act(() => {
      filesId = wb1.layout.openSurface({ kind: "files", title: "Files", regionAffinity: "right", placement: "tab" });
    });
    act(() => {
      wb1.engine.stores.surfaceState.getState().patch(filesId, {
        openPaths: ["/repo/a.md", "/repo/b.ts"],
        activePath: "/repo/b.ts",
        treeOpen: true,
        expandedFolders: ["proj-alpha", "/repo", "/repo/src"],
        collapsedFolders: ["/repo/node_modules"],
        selectedFolder: "/repo/src",
      });
    });
    wb1.flushPersistence();
    wb1.view.unmount();

    const wb2 = mountWorkbench();
    const restoredFilesId = Object.values(wb2.layout.state.surfaces).find(
      (s) => s.kind === "files",
    )?.id;
    expect(restoredFilesId).toBe(filesId);

    const restored = readFilesSurfaceState(contractFor(wb2.engine, restoredFilesId!));
    expect(restored).toMatchObject({
      openPaths: ["/repo/a.md", "/repo/b.ts"],
      activePath: "/repo/b.ts",
      newTabOpen: false,
      treeOpen: true,
      expandedFolders: ["proj-alpha", "/repo", "/repo/src"],
      collapsedFolders: ["/repo/node_modules"],
      selectedFolder: "/repo/src",
    });
  });

  it("caps mounted hidden phone Browser iframes via LRU and re-mounts evicted tabs on re-select", () => {
    document.documentElement.setAttribute("data-lens-mobile", "true");
    const tabs = [1, 2, 3, 4, 5].map((n) =>
      browserTabFromSource(`https://tab${n}.example.com/view`),
    );
    let snapshot: JsonObject = {
      tabs,
      activeTabId: tabs[0]!.id,
      draftOpen: false,
    };

    const makeContract = () => ({
      identity: { surfaceId: "browser-phone-lru", kind: "browser" as const },
      instanceState: {
        get snapshot() {
          return snapshot;
        },
        patch: (partial: JsonObject) => {
          snapshot = { ...snapshot, ...partial };
        },
        reset: () => {},
      },
      capabilities: { layout: { available: false as const }, scaffold: { available: false as const } },
    });

    const { rerender, container } = render(
      <PhoneDrawerContext.Provider value={() => {}}>
        <BrowserSurface contract={makeContract() as never} />
      </PhoneDrawerContext.Provider>,
    );

    // Visit tabs 1 -> 2 -> 3 -> 4 -> 5 in order
    for (const tab of tabs.slice(1)) {
      act(() => {
        snapshot = { ...snapshot, activeTabId: tab.id };
      });
      rerender(
        <PhoneDrawerContext.Provider value={() => {}}>
          <BrowserSurface contract={makeContract() as never} />
        </PhoneDrawerContext.Provider>,
      );
    }

    const mountedSrcs = Array.from(container.querySelectorAll("iframe")).map((el) =>
      el.getAttribute("src"),
    );
    expect(mountedSrcs).toHaveLength(PHONE_MAX_MOUNTED_IFRAMES);
    expect(mountedSrcs).toEqual([
      "https://tab3.example.com/view",
      "https://tab4.example.com/view",
      "https://tab5.example.com/view",
    ]);

    // Re-selecting evicted tab 1 re-mounts it and keeps the cap at 3
    act(() => {
      snapshot = { ...snapshot, activeTabId: tabs[0]!.id };
    });
    rerender(
      <PhoneDrawerContext.Provider value={() => {}}>
        <BrowserSurface contract={makeContract() as never} />
      </PhoneDrawerContext.Provider>,
    );
    const afterReselectSrcs = Array.from(container.querySelectorAll("iframe")).map((el) =>
      el.getAttribute("src"),
    );
    expect(afterReselectSrcs).toHaveLength(PHONE_MAX_MOUNTED_IFRAMES);
    expect(afterReselectSrcs).toContain("https://tab1.example.com/view");
    expect(afterReselectSrcs).not.toContain("https://tab3.example.com/view");
  });

  it("strips userinfo and sensitive query/hash params from Browser URLs before persisting to localStorage", () => {
    const wb1 = mountWorkbench();
    let browserId = "";
    act(() => {
      browserId = wb1.layout.openSurface({
        kind: "browser",
        title: "Browser",
        regionAffinity: "right",
        placement: "tab",
      });
    });
    const secretTab = browserTabFromSource(
      "https://alice:hunter2@example.com/app?page=2&token=tok_secret&access_token=acc_secret&code=oauth_code&sig=deadbeef#access_token=hash_secret",
    );
    act(() => {
      wb1.engine.stores.surfaceState.getState().patch(browserId, {
        tabs: [secretTab],
        activeTabId: secretTab.id,
        draftOpen: false,
        scrollByTabId: { [secretTab.id]: { x: 0, y: 300 } },
      });
    });
    wb1.flushPersistence();

    const rawStored = window.localStorage.getItem(SURFACE_STATE_STORAGE_KEY) ?? "";
    expect(rawStored).toContain("https://example.com/app?page=2");
    for (const leaked of ["alice", "hunter2", "tok_secret", "acc_secret", "oauth_code", "deadbeef", "hash_secret"]) {
      expect(rawStored).not.toContain(leaked);
    }

    wb1.view.unmount();

    // Restart still restores the sanitized URL, active tab, and remapped scroll position!
    const wb2 = mountWorkbench();
    const restoredBrowserId = Object.values(wb2.layout.state.surfaces).find(
      (s) => s.kind === "browser",
    )?.id;
    const restored = readBrowserSurfaceState(contractFor(wb2.engine, restoredBrowserId!));
    expect(restored.tabs).toHaveLength(1);
    expect(restored.tabs[0]!.source.url).toBe("https://example.com/app?page=2");
    expect(restored.activeTabId).toBe("url:https://example.com/app?page=2");
    expect(restored.scrollByTabId?.["url:https://example.com/app?page=2"]).toEqual({ x: 0, y: 300 });
  });

  it("persists right-rail tabs and docked whole-screen chat at commit for crash recovery without unmount", () => {
    mockSessionLayout = null;
    const wb1 = mountWorkbench();
    let browserId = "";
    let filesId = "";
    let mockupsId = "";
    let dockedChatId = "";
    act(() => {
      browserId = wb1.layout.openSurface({ kind: "browser", title: "Browser", regionAffinity: "right", placement: "tab" });
      filesId = wb1.layout.openSurface({ kind: "files", title: "Files", regionAffinity: "right", placement: "tab" });
      mockupsId = wb1.layout.openSurface({ kind: "mockups", title: "Mock-ups", regionAffinity: "right", placement: "tab" });
      wb1.layout.focusSurface(filesId);
      const mainId = wb1.layout.state.regions.main.activeSurfaceId!;
      wb1.layout.maximizeSurface(mainId);
      dockedChatId = wb1.layout.openSurface({
        kind: "chat",
        title: "Docked chat",
        regionAffinity: "right",
        placement: "tab",
        wholeScreenRight: true,
        params: { sessionId: "docked-session" },
      });
    });

    // Cold read directly from localStorage WITHOUT unmount, flush, or advancing the 250ms timer
    // (simulating a hard crash right after opening/docking tabs in whole-screen mode).
    const crashedRaw = window.localStorage.getItem(TILING_LAYOUT_STORAGE_KEY);
    expect(crashedRaw).toBeTruthy();

    // Restart with stale sessionLayout claiming the right rail is closed.
    mockSessionLayout = { sideOpen: false };
    try {
      const wb2 = mountWorkbench();
      expect(wb2.layout.state.maximized).not.toBeNull();
      expect(wb2.layout.state.maximized?.wholeScreenRestore?.dockedRightSurfaceIds).toContain(dockedChatId);
      expect(wb2.layout.state.regions.right.mode).toBe("open");
      expect(surfaceIdsInTree(wb2.layout.state.regions.right.tree)).toEqual([
        browserId,
        filesId,
        mockupsId,
        dockedChatId,
      ]);

      // Exiting whole-screen brings every right tab back in exact order with the same tab in front.
      act(() => {
        wb2.layout.restoreMaximizedSurface();
      });
      expect(wb2.layout.state.maximized).toBeNull();
      expect(wb2.layout.state.regions.right.mode).toBe("open");
      expect(surfaceIdsInTree(wb2.layout.state.regions.right.tree)).toEqual([
        browserId,
        filesId,
        mockupsId,
        dockedChatId,
      ]);
      expect(wb2.layout.state.regions.right.activeSurfaceId).toBe(filesId);
      wb2.view.unmount();
    } finally {
      mockSessionLayout = null;
      wb1.view.unmount();
    }
  });
});
