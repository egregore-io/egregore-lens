// @vitest-environment jsdom
// (shared window handling): pop-outs are real OS windows. A tab moves to another window as data (its
// own surface id, its state) and the source lets go only once the destination has it;
// each window keeps its own layout; one instance per thing holds across windows.
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LayoutPort } from "@/ports";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import { WorkbenchEngineProvider, useWorkbenchEngine } from "@/stores/workbench/engine";
import { LayoutStoreProvider, useLayoutPort } from "@/stores/workbench/layout";
import { TILING_LAYOUT_STORAGE_KEY, serializeLayout } from "@/stores/workbench/layout/persistence";
import {
  clearRelocatedTextEditSnapshot,
  isSurfaceSuspended,
  peekRelocatedTextEditSnapshot,
  saveRelocatedTextEditSnapshot,
} from "@/stores/workbench/explorer/previewPlacement";
import { useFileEditing } from "@/stores/workbench/explorer/useFileEditing";
import { browserTabFromSource } from "@/ui/features/explorer/browserTabs";
import { browserSurfaceState, readBrowserSurfaceState } from "@/ui/features/browser/browserSurfaceState";
import { filesSurfaceState, readFilesSurfaceState } from "@/ui/features/files/filesSurfaceState";
import { mockupsSurfaceState, readMockupsSurfaceState } from "@/ui/features/mockups/mockupsSurfaceState";
import {
  resetOsWindowsForTests,
  setOsWindows,
  windowLayoutStorageKey,
} from "@/stores/workbench/windows/osWindows";
import { registerTabStateCarrier } from "@/stores/workbench/windows/tabStateCarriers";
import {
  createIdFactory,
  createPopoutLayout,
  openTab,
  registerPaneContribution,
  surfaceIdsInTree,
  windowTabIds,
  type SurfaceOpenInput,
} from "@/ui/workbench/protocol";
import { EXEMPT_PANE_TAB_OPEN } from "@/ui/workbench/contracts/conformanceGate";
import { localShellOpenInput, sessionShellOpenInput } from "@/ui/terminal/localShell";
import { hasStartedOperatorShell } from "@/ui/terminal/shellTabs";
import { moveTabsToWindow, popOutTab, receiveTabs, tabTransferFor } from "./tabTransfer";

const architectInput: SurfaceOpenInput = { kind: "chat", sessionId: "s-tech", title: "Tech", navProvenance: EXEMPT_PANE_TAB_OPEN };
const POPOUT = "popout-11111111-2222-3333-4444-555555555555";

function mountLayout(windowId?: string) {
  installLensRuntime(createTestRuntime());
  let port!: LayoutPort;
  function Capture() {
    port = useLayoutPort();
    return null;
  }
  render(
    <WorkbenchEngineProvider>
      <LayoutStoreProvider {...(windowId ? { windowId } : { ephemeral: true })}>
        <Capture />
      </LayoutStoreProvider>
    </WorkbenchEngineProvider>,
  );
  return () => port;
}

function surfaceBySession(port: LayoutPort, sessionId: string) {
  return Object.values(port.state.surfaces).find((surface) => surface.sessionId === sessionId);
}

let unregister: (() => void) | null = null;
const carrier = {
  id: "test-carrier",
  export: vi.fn((surface: { id: string }) => ({ draft: `draft of ${surface.id}` })),
  import: vi.fn(),
  release: vi.fn(),
};

beforeEach(() => {
  window.localStorage.clear();
  unregister = registerTabStateCarrier(carrier);
});

afterEach(() => {
  cleanup();
  unregister?.();
  carrier.export.mockClear();
  carrier.import.mockClear();
  carrier.release.mockClear();
  resetOsWindowsForTests();
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

describe("moving tabs between OS windows", () => {
  it("Pop out sends the tab with its own id and its state to a new OS window, then lets go of it", async () => {
    const port = mountLayout();
    act(() => { port().openTab!(architectInput); });
    const architect = surfaceBySession(port(), "s-tech")!;
    const moveTabsToWindowApi = vi.fn(async () => ({ ok: true as const, windowId: POPOUT, surfaceIds: [architect.id] }));
    vi.stubGlobal("lensElectron", { moveTabsToWindow: moveTabsToWindowApi });

    let result!: Awaited<ReturnType<typeof popOutTab>>;
    await act(async () => { result = await popOutTab(port(), architect.id); });

    expect(result).toEqual({ ok: true, windowId: POPOUT });
    expect(moveTabsToWindowApi).toHaveBeenCalledTimes(1);
    const payload = (moveTabsToWindowApi.mock.calls[0] as unknown as [{
      target: unknown;
      tabs: Array<{ surfaceId: string; input: Record<string, unknown>; state: Record<string, unknown> }>;
    }])[0];
    expect(payload.target).toEqual({ kind: "new" });
    expect(payload.tabs).toHaveLength(1);
    expect(payload.tabs[0]!.surfaceId).toBe(architect.id);
    expect(payload.tabs[0]!.input.surfaceId).toBe(architect.id);
    expect(payload.tabs[0]!.input.sessionId).toBe("s-tech");
    expect(payload.tabs[0]!.state["test-carrier"]).toEqual({ draft: `draft of ${architect.id}` });
    // Not an in-window float: the tab has left this window.
    expect(port().state.floating).toEqual([]);
    expect(port().state.surfaces[architect.id]).toBeUndefined();
    expect(carrier.release).toHaveBeenCalledWith(expect.objectContaining({ id: architect.id }));
  });

  it("a refused move keeps the tab and its state where they are (the source lease)", async () => {
    const port = mountLayout();
    act(() => { port().openTab!(architectInput); });
    const architect = surfaceBySession(port(), "s-tech")!;
    vi.stubGlobal("lensElectron", {
      moveTabsToWindow: vi.fn(async () => { throw new Error("The window did not take the tabs in time."); }),
    });
    let result!: Awaited<ReturnType<typeof moveTabsToWindow>>;
    await act(async () => { result = await moveTabsToWindow(port(), [architect.id], { kind: "window", windowId: "main" }); });
    expect(result.ok).toBe(false);
    expect(port().state.surfaces[architect.id]).toBeDefined();
    expect(carrier.release).not.toHaveBeenCalled();
  });

  it("a local Shell tab names its endpoint, so Lens main can hand its PTY to the new window", () => {
    const port = mountLayout();
    act(() => { port().openTab!(localShellOpenInput({ cwd: "/repo", title: "Shell /repo" })); });
    const shell = Object.values(port().state.surfaces).find((surface) => surface.kind === "terminal")!;
    const transfer = tabTransferFor(port().state, shell.id)!;
    expect(transfer.terminalEndpointId).toBe(shell.terminalBinding!.endpoint.endpointId);
  });

  it("an arriving tab keeps its id and state; a handed-off session Shell is started in the new window", () => {
    const port = mountLayout(POPOUT);
    const sessionKey = encodeURIComponent(JSON.stringify(["native", "s-tech"]));
    const shellInput = { ...sessionShellOpenInput(sessionKey, "Tech · Shell"), surfaceId: "surface-tech-shell" };
    let adopted: string[] = [];
    act(() => {
      adopted = receiveTabs(port(), {
        requestId: "tabs-1",
        tabs: [
          { surfaceId: "surface-tech", input: { ...architectInput, surfaceId: "surface-tech" }, state: { "test-carrier": { draft: "hello" } } },
          {
            surfaceId: "surface-tech-shell",
            input: shellInput as unknown as Record<string, unknown>,
            state: {},
            terminalEndpointId: `local-session-shell:${sessionKey}`,
            handedOff: true,
          },
        ],
      });
    });
    expect(adopted).toEqual(["surface-tech", "surface-tech-shell"]);
    expect(windowTabIds(port().state)).toEqual(["surface-tech", "surface-tech-shell"]);
    expect(carrier.import).toHaveBeenCalledWith(expect.objectContaining({ id: "surface-tech" }), { draft: "hello" });
    expect(hasStartedOperatorShell(port(), sessionKey)).toBe(true);
  });

  it("a closed pop-out's saved tabs come back to the main window, and its saved layout is dropped", () => {
    const ids = createIdFactory();
    const saved = openTab(createPopoutLayout(ids), { ...architectInput, surfaceId: "surface-tech" }, ids).state;
    window.localStorage.setItem(windowLayoutStorageKey(POPOUT), serializeLayout(saved));
    const port = mountLayout();
    act(() => {
      receiveTabs(port(), { requestId: "tabs-2", tabs: [], adoptWindowId: POPOUT, forgetWindowId: POPOUT });
    });
    expect(port().state.surfaces["surface-tech"]?.sessionId).toBe("s-tech");
    expect(window.localStorage.getItem(windowLayoutStorageKey(POPOUT))).toBeNull();
  });

  it("one instance per thing across windows: opening a chat another window holds brings that window forward", () => {
    const port = mountLayout("main");
    const focusWindowTab = vi.fn(async () => true);
    vi.stubGlobal("lensElectron", { moveTabsToWindow: vi.fn(), focusWindowTab });
    setOsWindows([
      { windowId: "main", kind: "main", title: "Lens", surfaces: [] },
      {
        windowId: POPOUT,
        kind: "popout",
        title: "Tech",
        surfaces: [{ id: "surface-tech", kind: "chat", title: "Tech", sessionId: "s-tech", closePolicy: "close-leaf", regionAffinity: "main" }],
      },
    ]);
    const before = Object.keys(port().state.surfaces).length;
    let opened = "x";
    act(() => { opened = port().openTab!(architectInput); });
    expect(opened).toBe("");
    expect(focusWindowTab).toHaveBeenCalledWith({ windowId: POPOUT, surfaceId: "surface-tech" });
    expect(Object.keys(port().state.surfaces)).toHaveLength(before);
    // Something no window holds opens here as usual.
    act(() => { opened = port().openTab!({ ...architectInput, sessionId: "s-bot", title: "Bot" }); });
    expect(opened).not.toBe("");
  });
});

describe("each OS window has its own saved layout", () => {
  it("a pop-out saves only under its own key; the main window's saved layout is untouched", async () => {
    vi.useFakeTimers();
    try {
      window.localStorage.setItem(TILING_LAYOUT_STORAGE_KEY, "main-layout-unchanged");
      const port = mountLayout(POPOUT);
      act(() => { port().adoptTabs!([{ ...architectInput, surfaceId: "surface-tech" }]); });
      await act(async () => { vi.advanceTimersByTime(400); });
      expect(window.localStorage.getItem(TILING_LAYOUT_STORAGE_KEY)).toBe("main-layout-unchanged");
      const savedRaw = window.localStorage.getItem(windowLayoutStorageKey(POPOUT));
      expect(savedRaw).toBeTruthy();
      const saved = JSON.parse(savedRaw!);
      expect(saved.schemaVersion).toBe(2);
      expect(saved.surfaces["surface-tech"].sessionId).toBe("s-tech");
    } finally {
      vi.useRealTimers();
    }
  });

  it("rollback safety: the main window reads only its own key, whatever pop-out keys exist", () => {
    const ids = createIdFactory();
    const popoutState = openTab(createPopoutLayout(ids), { ...architectInput, surfaceId: "surface-tech" }, ids).state;
    window.localStorage.setItem(windowLayoutStorageKey(POPOUT), serializeLayout(popoutState));
    expect(windowLayoutStorageKey("main")).toBe(TILING_LAYOUT_STORAGE_KEY);
    const port = mountLayout("main");
    expect(port().state.surfaces["surface-tech"]).toBeUndefined();
    expect(port().state.regions.left.mode).not.toBe("closed");
    const ids2 = Object.values(port().state.regions).flatMap((region) => surfaceIdsInTree(region.tree));
    expect(ids2).not.toContain("surface-tech");
  });

  it("closing a pop-out with more than 24 tabs batches transfers and resumes persistence on failure", async () => {
    const port = mountLayout(POPOUT);
    const tabInputs = Array.from({ length: 26 }, (_, idx) => ({
      ...architectInput,
      sessionId: `s-batch-${idx}`,
      title: `Chat ${idx}`,
      surfaceId: `surface-batch-${idx}`,
    }));
    act(() => { port().adoptTabs!(tabInputs); });
    const receivedBatches: Array<{ count: number; closeSource: boolean }> = [];
    const moveMock = vi.fn(async (payload: { tabs: unknown[]; closeSource?: boolean }) => {
      receivedBatches.push({ count: payload.tabs.length, closeSource: Boolean(payload.closeSource) });
      return { ok: true, windowId: "main", surfaceIds: (payload.tabs as Array<{ surfaceId: string }>).map((t) => t.surfaceId) };
    });
    vi.stubGlobal("lensElectron", { moveTabsToWindow: moveMock });
    const { moveTabsToWindow, allMovableTabIds } = await import("./tabTransfer");
    let res!: Awaited<ReturnType<typeof moveTabsToWindow>>;
    await act(async () => {
      res = await moveTabsToWindow(port(), allMovableTabIds(port().state), { kind: "window", windowId: "main" }, { closeSource: true });
    });
    expect(res).toEqual({ ok: true, windowId: "main" });
    expect(receivedBatches).toEqual([
      { count: 24, closeSource: false },
      { count: 2, closeSource: true },
    ]);

    vi.useFakeTimers();
    try {
      const port2 = mountLayout(POPOUT);
      act(() => { port2().adoptTabs!([{ ...architectInput, surfaceId: "surface-keep" }]); });
      vi.stubGlobal("lensElectron", {
        moveTabsToWindow: vi.fn(async () => { throw new Error("A tab transfer exceeds 262144 bytes."); }),
      });
      const failed = await moveTabsToWindow(port2(), ["surface-keep"], { kind: "window", windowId: "main" }, { closeSource: true });
      expect(failed.ok).toBe(false);
      act(() => { port2().adoptTabs!([{ ...architectInput, sessionId: "s-after", title: "After", surfaceId: "surface-after" }]); });
      await act(async () => { vi.advanceTimersByTime(400); });
      const savedAfter = window.localStorage.getItem(windowLayoutStorageKey(POPOUT));
      expect(savedAfter).toContain("surface-after");
    } finally {
      vi.useRealTimers();
    }
  });

  it("closing a pop-out while a tab is mid-transfer awaits settlement and rescues it if the move rejects", async () => {
    const port = mountLayout(POPOUT);
    act(() => {
      port().adoptTabs!([
        { ...architectInput, sessionId: "s-leased", title: "Leased", surfaceId: "surface-leased" },
        { ...architectInput, sessionId: "s-other", title: "Other", surfaceId: "surface-other" },
      ]);
    });
    let rejectFirst!: (err: Error) => void;
    const sentCloseBatches: string[][] = [];
    const moveMock = vi.fn((payload: { tabs: Array<{ surfaceId: string }>; closeSource?: boolean }) => {
      if (!payload.closeSource) {
        return new Promise<never>((_resolve, reject) => { rejectFirst = reject; });
      }
      sentCloseBatches.push(payload.tabs.map((t) => t.surfaceId));
      return Promise.resolve({ ok: true, windowId: "main", surfaceIds: payload.tabs.map((t) => t.surfaceId) });
    });
    vi.stubGlobal("lensElectron", { moveTabsToWindow: moveMock });
    const { moveTabsToWindow, allMovableTabIds } = await import("./tabTransfer");

    const firstPromise = moveTabsToWindow(port(), ["surface-leased"], { kind: "new" });
    const closePromise = moveTabsToWindow(port(), allMovableTabIds(port().state), { kind: "window", windowId: "main" }, { closeSource: true });
    expect(sentCloseBatches).toEqual([]);
    rejectFirst(new Error("destination refused"));
    const [firstRes, closeRes] = await Promise.all([firstPromise, closePromise]);
    expect(firstRes.ok).toBe(false);
    expect(closeRes).toEqual({ ok: true, windowId: "main" });
    expect(sentCloseBatches).toEqual([["surface-leased", "surface-other"]]);
  });

  it("persistedTransfers prefers a fresher mirrored layout over stale localStorage after a quota failure", async () => {
    const { writeWindowLayout, resetOsWindowsForTests } = await import("@/stores/workbench/windows/osWindows");
    const ids = createIdFactory();
    const older = openTab(createPopoutLayout(ids), { ...architectInput, sessionId: "s-old", title: "Old", surfaceId: "surface-old" }, ids).state;
    const newer = openTab(older, { ...architectInput, sessionId: "s-new", title: "New", surfaceId: "surface-new" }, ids, { asTab: true }).state;
    let mirrored = "";
    vi.stubGlobal("lensElectron", {
      saveWindowLayout: vi.fn(async (raw: string) => { mirrored = raw; return true; }),
    });
    writeWindowLayout(POPOUT, serializeLayout(older));
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("quota"); });
    writeWindowLayout(POPOUT, serializeLayout(newer));
    vi.restoreAllMocks();
    resetOsWindowsForTests();
    const port = mountLayout("main");
    act(() => {
      receiveTabs(port(), {
        requestId: "tabs-fresh-mirror",
        tabs: [],
        adoptWindowId: POPOUT,
        adoptLayout: mirrored,
        forgetWindowId: POPOUT,
      });
    });
    expect(port().state.surfaces["surface-old"]).toBeDefined();
    expect(port().state.surfaces["surface-new"]).toBeDefined();
  });

  it("deserializeLayout opens a savedAt-stamped pop-out layout without losing any surface", async () => {
    const { writeWindowLayout, readLayoutSavedAt, readWindowLayout } = await import(
      "@/stores/workbench/windows/osWindows"
    );
    const { deserializeLayout } = await import("@/stores/workbench/layout/persistence");
    const ids = createIdFactory();
    const layout = openTab(
      createPopoutLayout(ids),
      { ...architectInput, sessionId: "s-compat", title: "Compat chat", surfaceId: "surface-compat" },
      ids,
    ).state;
    writeWindowLayout(POPOUT, serializeLayout(layout));
    const stampedRaw = readWindowLayout(POPOUT);
    expect(stampedRaw).toBeTruthy();
    expect(readLayoutSavedAt(stampedRaw)).toBeGreaterThan(0);

    const restored = deserializeLayout(stampedRaw);
    expect(restored).not.toBeNull();
    expect(restored?.surfaces["surface-compat"]?.title).toBe("Compat chat");
  });

  it("flushes remaining tabs on resumePersistence when a later batch of a closing transfer fails", async () => {
    const { readWindowLayout } = await import("@/stores/workbench/windows/osWindows");
    const { deserializeLayout } = await import("@/stores/workbench/layout/persistence");
    const port = mountLayout(POPOUT);
    const tabInputs = Array.from({ length: 26 }, (_, idx) => ({
      ...architectInput,
      sessionId: `s-partial-${idx}`,
      title: `Partial ${idx}`,
      surfaceId: `surface-partial-${idx}`,
    }));
    act(() => { port().adoptTabs!(tabInputs); });

    let callCount = 0;
    const moveMock = vi.fn(async (payload: { tabs: Array<{ surfaceId: string }> }) => {
      callCount += 1;
      if (callCount === 2) throw new Error("second batch failed");
      return { ok: true, windowId: "main", surfaceIds: payload.tabs.map((t) => t.surfaceId) };
    });
    vi.stubGlobal("lensElectron", { moveTabsToWindow: moveMock });
    const { moveTabsToWindow, allMovableTabIds } = await import("./tabTransfer");

    let res!: Awaited<ReturnType<typeof moveTabsToWindow>>;
    await act(async () => {
      res = await moveTabsToWindow(
        port(),
        allMovableTabIds(port().state),
        { kind: "window", windowId: "main" },
        { closeSource: true },
      );
    });
    expect(res.ok).toBe(false);
    // Batch 0 (24 tabs) was released and transferred; resumePersistence must flush the remaining
    // 2 tabs to storage so a later fallback close never duplicates the 24 already-transferred tabs.
    const savedAfterFailure = deserializeLayout(readWindowLayout(POPOUT));
    expect(savedAfterFailure).not.toBeNull();
    expect(allMovableTabIds(savedAfterFailure!)).toEqual([
      "surface-partial-24",
      "surface-partial-25",
    ]);
  });
});

describe("moving a Files, Browser, or Mock-ups tab into a window that already holds one", () => {
  function mountMainWithEngine() {
    registerPaneContribution({
      id: "files",
      title: "Files",
      kind: "native",
      cardinality: 1,
      instanceState: filesSurfaceState,
      Render: () => null,
    });
    registerPaneContribution({
      id: "browser",
      title: "Browser",
      kind: "native",
      cardinality: 1,
      instanceState: browserSurfaceState,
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
    installLensRuntime(createTestRuntime());
    let port!: LayoutPort;
    let engine!: ReturnType<typeof useWorkbenchEngine>;
    function Capture() {
      port = useLayoutPort();
      engine = useWorkbenchEngine();
      return null;
    }
    render(
      <WorkbenchEngineProvider>
        <LayoutStoreProvider windowId="main">
          <Capture />
        </LayoutStoreProvider>
      </WorkbenchEngineProvider>,
    );
    return { port: () => port, engine: () => engine };
  }

  it("merges open files and keeps unsaved edits when a moved Files tab lands on an existing Files tab", () => {
    const { port, engine } = mountMainWithEngine();
    let existingId = "";
    act(() => {
      existingId = port().openTab!({
        kind: "files",
        title: "Files",
        navProvenance: EXEMPT_PANE_TAB_OPEN,
      });
    });
    expect(existingId).toBeTruthy();

    act(() => {
      engine().stores.surfaceState.getState().patch(existingId, {
        openPaths: ["/repo/existing.ts"],
        activePath: "/repo/existing.ts",
        expandedFolders: ["/repo"],
        collapsedFolders: [],
        selectedFolder: "/repo",
        newTabOpen: false,
        treeOpen: true,
      });
    });
    saveRelocatedTextEditSnapshot(existingId, {
      editingPath: "/repo/existing.ts",
      binding: { baseContents: "old" },
      draft: "existing unsaved draft",
      confirmingSave: false,
      error: null,
      actionId: null,
      keptDrafts: [],
    });

    try {
      act(() => {
        receiveTabs(port(), {
          requestId: "files-merge-1",
          tabs: [
            {
              surfaceId: "files-from-popout",
              input: { kind: "files", title: "Files", surfaceId: "files-from-popout" },
              state: {
                "surface-state": {
                  openPaths: ["/repo/moved.ts"],
                  activePath: "/repo/moved.ts",
                  expandedFolders: ["/repo/src"],
                  collapsedFolders: [],
                  selectedFolder: "/repo/src",
                  newTabOpen: false,
                  treeOpen: true,
                },
                "file-edits": [
                  { path: "/repo/moved.ts", name: "moved.ts", text: "popout unsaved edit" },
                ],
              },
            },
          ],
        });
      });

      const snapshot = engine().stores.surfaceState.getState().records[existingId]?.snapshot;
      expect(snapshot).toBeDefined();
      const filesState = readFilesSurfaceState({
        snapshot: snapshot!,
        patch: () => undefined,
        reset: () => undefined,
      });
      expect(filesState.openPaths).toEqual(["/repo/existing.ts", "/repo/moved.ts"]);
      expect(filesState.activePath).toBe("/repo/moved.ts");
      expect(filesState.expandedFolders).toEqual(["/repo", "/repo/src"]);

      const edits = peekRelocatedTextEditSnapshot(existingId);
      expect(edits?.draft).toBe("existing unsaved draft");
      expect(edits?.keptDrafts.map((entry) => ({ path: entry.path, text: entry.text }))).toEqual([
        { path: "/repo/moved.ts", text: "popout unsaved edit" },
      ]);
    } finally {
      clearRelocatedTextEditSnapshot(existingId);
    }
  });

  it("merges browser pages and scroll positions without colliding tab ids when a moved Browser tab lands on an existing one", () => {
    const { port, engine } = mountMainWithEngine();
    let existingId = "";
    act(() => {
      existingId = port().openTab!({
        kind: "browser",
        title: "Browser",
        navProvenance: EXEMPT_PANE_TAB_OPEN,
      });
    });
    expect(existingId).toBeTruthy();

    const mainTab = {
      ...browserTabFromSource("https://main.example/"),
      id: "shared-browser-tab-id",
      title: "Main Page",
    };
    const movedTab = {
      ...browserTabFromSource("https://moved.example/"),
      id: "shared-browser-tab-id",
      title: "Moved Page",
    };

    act(() => {
      engine().stores.surfaceState.getState().patch(existingId, {
        tabs: [mainTab],
        activeTabId: mainTab.id,
        scrollByTabId: { [mainTab.id]: { x: 0, y: 120 } },
      });
    });

    act(() => {
      receiveTabs(port(), {
        requestId: "browser-merge-1",
        tabs: [
          {
            surfaceId: "browser-from-popout",
            input: { kind: "browser", title: "Browser", surfaceId: "browser-from-popout" },
            state: {
              "surface-state": {
                tabs: [movedTab],
                activeTabId: movedTab.id,
                scrollByTabId: { [movedTab.id]: { x: 10, y: 340 } },
              },
            },
          },
        ],
      });
    });

    const snapshot = engine().stores.surfaceState.getState().records[existingId]?.snapshot;
    expect(snapshot).toBeDefined();
    const browserState = readBrowserSurfaceState({
      snapshot: snapshot!,
      patch: () => undefined,
      reset: () => undefined,
    });
    expect(browserState.tabs.map((tab) => tab.source.url)).toEqual([
      "https://main.example/",
      "https://moved.example/",
    ]);
    const [keptMain, keptMoved] = browserState.tabs;
    expect(keptMain!.id).not.toBe(keptMoved!.id);
    expect(browserState.activeTabId).toBe(keptMoved!.id);
    expect(browserState.scrollByTabId?.[keptMain!.id]).toEqual({ x: 0, y: 120 });
    expect(browserState.scrollByTabId?.[keptMoved!.id]).toEqual({ x: 10, y: 340 });
  });

  it("preserves design-run selections and opens the moved mockup when a moved Mock-ups tab lands on an existing one", () => {
    const { port, engine } = mountMainWithEngine();
    let existingId = "";
    act(() => {
      existingId = port().openTab!({
        kind: "mockups",
        title: "Mock-ups",
        navProvenance: EXEMPT_PANE_TAB_OPEN,
      });
    });
    expect(existingId).toBeTruthy();

    act(() => {
      engine().stores.surfaceState.getState().patch(existingId, {
        doc: { path: "/repo/main.html" },
        view: "canvas",
        notesOpen: false,
        canvasMode: "look",
        reviewTool: "note",
        runSelections: {
          "run-main": { revision: "rev-a", screen: "home", state: "idle", viewport: "wide" },
        },
        runMode: "canvas",
      });
    });

    act(() => {
      receiveTabs(port(), {
        requestId: "mockups-merge-1",
        tabs: [
          {
            surfaceId: "mockups-from-popout",
            input: { kind: "mockups", title: "Mock-ups", surfaceId: "mockups-from-popout" },
            state: {
              "surface-state": {
                doc: { path: "/repo/moved.html" },
                view: "canvas",
                notesOpen: true,
                canvasMode: "note",
                reviewTool: "edit",
                runSelections: {
                  "run-moved": { revision: "rev-b", screen: "detail", state: "open", viewport: "phone" },
                },
                runMode: "structured",
              },
            },
          },
        ],
      });
    });

    const snapshot = engine().stores.surfaceState.getState().records[existingId]?.snapshot;
    expect(snapshot).toBeDefined();
    const mockupsState = readMockupsSurfaceState({
      snapshot: snapshot!,
      patch: () => undefined,
      reset: () => undefined,
    });
    expect(mockupsState.doc?.path).toBe("/repo/moved.html");
    expect(mockupsState.notesOpen).toBe(true);
    expect(mockupsState.reviewTool).toBe("edit");
    expect(mockupsState.runMode).toBe("structured");
    expect(mockupsState.runSelections["run-main"]).toEqual({
      revision: "rev-a",
      screen: "home",
      state: "idle",
      viewport: "wide",
    });
    expect(mockupsState.runSelections["run-moved"]).toEqual({
      revision: "rev-b",
      screen: "detail",
      state: "open",
      viewport: "phone",
    });
  });

  it("delivers moved unsaved edits into a mounted useFileEditing without wiping them on the next key press or suspending close", async () => {
    const { port } = mountMainWithEngine();
    let existingId = "";
    act(() => {
      existingId = port().openTab!({
        kind: "files",
        title: "Files",
        navProvenance: EXEMPT_PANE_TAB_OPEN,
      });
    });
    expect(existingId).toBeTruthy();

    const activeFile = {
      path: "/repo/existing.ts",
      contents: "base text",
      lines: 1,
      size_bytes: 9,
      tokens: 2,
      truncated: false,
      binary: false,
    };
    let editorApi!: ReturnType<typeof useFileEditing>;
    function MountedEditor() {
      editorApi = useFileEditing({
        surfaceId: existingId,
        sessionId: "sess-main",
        canEdit: true,
        file: activeFile,
        openEdit: async () => ({
          writer: "workspace",
          path: activeFile.path,
          grantId: "g-1",
          baseContents: activeFile.contents,
        }),
        saveFile: async () => activeFile,
        visit: 1,
        owner: "owner-1",
      });
      return null;
    }

    const editorView = render(<MountedEditor />);
    try {
      await act(async () => {
        await editorApi.begin();
      });
      act(() => {
        editorApi.setDraft("local unsaved typing");
      });
      expect(editorApi.editing).toBe(true);
      expect(editorApi.draft).toBe("local unsaved typing");

      // Move another Files tab carrying unsaved edits into this window while the editor is mounted.
      act(() => {
        receiveTabs(port(), {
          requestId: "files-mounted-merge",
          tabs: [
            {
              surfaceId: "files-from-popout-live",
              input: { kind: "files", title: "Files", surfaceId: "files-from-popout-live" },
              state: {
                "file-edits": [
                  { path: "/repo/moved.ts", name: "moved.ts", text: "moved unsaved edit" },
                ],
              },
            },
          ],
        });
      });

      // The moved draft must appear immediately for Copy / Discard without a remount.
      expect(editorApi.retiredDrafts.map((entry) => ({ path: entry.path, text: entry.text }))).toEqual([
        { path: "/repo/moved.ts", text: "moved unsaved edit" },
      ]);
      expect(isSurfaceSuspended(existingId)).toBe(false);

      // Next key press in the live editor must keep BOTH the live draft and the moved draft.
      act(() => {
        editorApi.setDraft("local unsaved typing + more");
      });
      expect(editorApi.draft).toBe("local unsaved typing + more");
      expect(editorApi.retiredDrafts.map((entry) => ({ path: entry.path, text: entry.text }))).toEqual([
        { path: "/repo/moved.ts", text: "moved unsaved edit" },
      ]);
      const snapshot = peekRelocatedTextEditSnapshot(existingId);
      expect(snapshot?.draft).toBe("local unsaved typing + more");
      expect(snapshot?.keptDrafts.map((entry) => entry.text)).toEqual(["moved unsaved edit"]);

      // Closing/unmounting the mounted editor clears its snapshot normally (not stuck suspended).
      editorView.unmount();
      expect(peekRelocatedTextEditSnapshot(existingId)).toBeNull();
    } finally {
      clearRelocatedTextEditSnapshot(existingId);
    }
  });

  it("merges when two Files tabs in the same delivery land on the same surface", () => {
    const { port, engine } = mountMainWithEngine();
    let adoptedIds: string[] = [];
    act(() => {
      adoptedIds = receiveTabs(port(), {
        requestId: "files-same-batch-merge",
        tabs: [
          {
            surfaceId: "files-batch-a",
            input: { kind: "files", title: "Files", surfaceId: "files-batch-a" },
            state: {
              "surface-state": {
                openPaths: ["/repo/a.ts"],
                activePath: "/repo/a.ts",
                expandedFolders: ["/repo/a"],
                collapsedFolders: [],
                selectedFolder: "/repo/a",
                newTabOpen: false,
                treeOpen: true,
              },
            },
          },
          {
            surfaceId: "files-batch-b",
            input: { kind: "files", title: "Files", surfaceId: "files-batch-b" },
            state: {
              "surface-state": {
                openPaths: ["/repo/b.ts"],
                activePath: "/repo/b.ts",
                expandedFolders: ["/repo/b"],
                collapsedFolders: [],
                selectedFolder: "/repo/b",
                newTabOpen: false,
                treeOpen: true,
              },
            },
          },
        ],
      });
    });

    const targetId = adoptedIds[0]!;
    expect(adoptedIds).toEqual([targetId, targetId]);
    const snapshot = engine().stores.surfaceState.getState().records[targetId]?.snapshot;
    expect(snapshot).toBeDefined();
    const filesState = readFilesSurfaceState({
      snapshot: snapshot!,
      patch: () => undefined,
      reset: () => undefined,
    });
    expect(filesState.openPaths).toEqual(["/repo/a.ts", "/repo/b.ts"]);
    expect(filesState.activePath).toBe("/repo/b.ts");
  });

  it("fails the delivery instead of silently dropping state when a transferred tab has no adopted surface", () => {
    const { port } = mountMainWithEngine();
    window.localStorage.setItem(windowLayoutStorageKey(POPOUT), "keep-popout-layout");
    const brokenPort: LayoutPort = {
      ...port(),
      adoptTabTransfers: () => [],
      adoptTabs: () => [],
    };
    expect(() =>
      receiveTabs(brokenPort, {
        requestId: "missing-surface-delivery",
        forgetWindowId: POPOUT,
        tabs: [
          {
            surfaceId: "surface-missing",
            input: { kind: "files", title: "Files", surfaceId: "surface-missing" },
            state: {
              "file-edits": [{ path: "/repo/lost.ts", name: "lost.ts", text: "do not lose" }],
            },
          },
        ],
      }),
    ).toThrow();
    expect(window.localStorage.getItem(windowLayoutStorageKey(POPOUT))).toBe("keep-popout-layout");
  });
});
