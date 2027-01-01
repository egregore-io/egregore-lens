// @vitest-environment jsdom
/**
 * railfix (batch 8 regression): a file link clicked in a
 * chat, and the Browser, open in the RIGHT RAIL by default, as they did before
 * story 1 routed them to the work area (Files → main, Browser → bottom).
 * The real click path runs: the chat's Markdown link, the pane-activation door,
 * the Files/Browser routing and the layout store. Explicit choices stay: "Open
 * as tab in main" puts the Files tab in Center, and a later open reuses it
 * where the user put it.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestRuntime, installLensRuntime, LensRuntimeProvider } from "@/runtime";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { LayoutStoreProvider, setActiveViewSlotLocks, useLayoutPort } from "@/stores/workbench/layout";
import { WindowStoreProvider } from "@/stores/workbench/windows";
import {
  useExplorerFileOpenRequest,
  type ExplorerFileOpenRequest,
} from "@/stores/workbench/explorer/explorerOpenRequests";
import { browserSurfaceState } from "@/ui/features/browser/browserSurfaceState";
import { mockupsSurfaceState } from "@/ui/features/mockups/mockupsSurfaceState";
import { filesSurfaceState } from "@/ui/features/files/filesSurfaceState";
import { resetReferenceDataForTests } from "@/ui/features/references/chips/referenceData";
import StreamdownMarkdown from "@/ui/features/chat/rendering/StreamdownMarkdown";
import { surfaceFrameActions } from "@/ui/workbench/frame/surfaceFrameActions";
import { placementOfTiledSurface, surfaceFramePolicyFor } from "@/ui/workbench/frame/surfaceFrameLayout";
import {
  leafTabIds,
  mainPaneLeaf,
  registerPaneContribution,
  surfaceIdsInTree,
  type WorkbenchLayoutState,
} from "@/ui/workbench/protocol";
import { markNavDriven } from "@/ui/workbench/contracts/conformanceGate";
import { ChatFileOpenContext } from "./openChatFile";
import { requestPaneActivation, usePaneActivationEvents } from "./paneActivation";

vi.mock("@/stores/workbench/layout/layoutStatePortAdapter", () => ({
  useLayoutStatePort: () => ({
    persistSessionLayout: vi.fn(),
    sessionId: null,
    sessionLayout: null,
    sessionLayoutHydrated: true,
  }),
}));

const firstPath = "/repo/first.md";
const secondPath = "/repo/second.md";
const htmlPath = "/repo/home.html";
const files = new Set([firstPath, secondPath, htmlPath]);
const readFile = vi.fn(async (path: string) => {
  if (!files.has(path)) throw new Error(`ENOENT: ${path}`);
  return { path, contents: "", lines: 1, size_bytes: 1, binary: false };
});

beforeAll(() => {
  for (const [id, instanceState] of [
    ["files", filesSurfaceState],
    ["browser", browserSurfaceState],
    ["mockups", mockupsSurfaceState],
  ] as const) {
    registerPaneContribution({ id, title: id, kind: "native", cardinality: 1, instanceState, Render: () => null });
  }
});

beforeEach(() => {
  window.localStorage.clear();
  setActiveViewSlotLocks({});
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
});

afterEach(() => {
  cleanup();
  resetReferenceDataForTests();
  setActiveViewSlotLocks({});
  vi.unstubAllGlobals();
});

function kindIn(state: WorkbenchLayoutState, region: "main" | "right" | "bottom", kind: string): string[] {
  return surfaceIdsInTree(state.regions[region].tree ?? null).filter((id) => state.surfaces[id]?.kind === kind);
}

function all(state: WorkbenchLayoutState, kind: string): string[] {
  return Object.values(state.surfaces).filter((surface) => surface.kind === kind).map((surface) => surface.id);
}

function mountChat(markdown: string, readTree?: () => Promise<unknown>) {
  const runtime = createTestRuntime({ workspace: { readFile, ...(readTree && { readTree }) } } as never);
  installLensRuntime(runtime);
  let layout!: ReturnType<typeof useLayoutPort>;
  let request: ExplorerFileOpenRequest | null = null;
  function Controller() {
    layout = useLayoutPort();
    usePaneActivationEvents();
    request = useExplorerFileOpenRequest();
    return null;
  }
  render(
    <LensRuntimeProvider runtime={runtime}>
      <WorkbenchEngineProvider>
        <WindowStoreProvider>
          <LayoutStoreProvider ephemeral>
            <Controller />
            <ChatFileOpenContext.Provider value={true}>
              <StreamdownMarkdown content={markdown} />
            </ChatFileOpenContext.Provider>
          </LayoutStoreProvider>
        </WindowStoreProvider>
      </WorkbenchEngineProvider>
    </LensRuntimeProvider>,
  );
  return {
    get layout() { return layout; },
    get request() { return request; },
  };
}

async function clickFileLink(path: string) {
  const link = await screen.findByRole("link", { name: path });
  await waitFor(() => expect(link.getAttribute("href")).toBe(path));
  fireEvent.click(link);
}

describe("railfix: chat file links and the Browser open in the right rail", () => {
  it("keeps the chat and opens a main tab when a delayed owner marker identifies a mock-up", async () => {
    let finish!: (result: unknown) => void;
    const marker = new Promise(resolve => { finish = resolve; });
    const harness = mountChat(`See [example](${htmlPath}).`, () => marker);
    const chat = harness.layout.state.regions.main.activeSurfaceId!;
    const link = await screen.findByRole("link", { name: "example" });
    await waitFor(() => expect(link.getAttribute("href")).toBe(htmlPath));
    fireEvent.contextMenu(link);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Open tab" }));
    expect(all(harness.layout.state, "mockups")).toHaveLength(0);
    await act(async () => finish({ root: { name: ".mockup-owner", is_dir: false } }));
    const state = harness.layout.state;
    const mockups = kindIn(state, "main", "mockups");
    expect(mockups).toHaveLength(1);
    expect(leafTabIds(mainPaneLeaf(state)!)).toEqual([chat, ...mockups]);
    expect(state.regions.main.activeSurfaceId).toBe(mockups[0]);
    expect(kindIn(state, "right", "mockups")).toHaveLength(0);
    expect(all(state, "files")).toHaveLength(0);
  });

  it.each(["Open", "Open tab"])("a file menu %s chooses whether to keep the front tab", async (action) => {
    const harness = mountChat(`See ${firstPath}.`);
    const previous = harness.layout.state.regions.main.activeSurfaceId!;
    const link = await screen.findByRole("link", { name: firstPath });
    await waitFor(() => expect(link.getAttribute("href")).toBe(firstPath));
    fireEvent.contextMenu(link);
    fireEvent.click(await screen.findByRole("menuitem", { name: action }));
    const state = harness.layout.state;
    const files = kindIn(state, "main", "files");
    expect(files).toHaveLength(1);
    expect(leafTabIds(mainPaneLeaf(state)!)).toEqual(action === "Open" ? files : [previous, ...files]);
    expect(harness.request?.targetSurfaceId).toBe(files[0]);
  });

  it("a file link clicked in a chat opens the right rail's Files tab, and a second link reuses it", async () => {
    const harness = mountChat(`See ${firstPath} and ${secondPath}.`);
    const mainBefore = surfaceIdsInTree(harness.layout.state.regions.main.tree);

    await clickFileLink(firstPath);
    const state = harness.layout.state;
    expect(state.regions.right.mode).toBe("open");
    const railFiles = kindIn(state, "right", "files");
    expect(railFiles).toHaveLength(1);
    expect(kindIn(state, "main", "files")).toHaveLength(0);
    expect(state.floating).toHaveLength(0);
    expect(state.regions.right.activeSurfaceId).toBe(railFiles[0]);
    // The open addresses that exact Files tab (it becomes a sub-tab there).
    expect(harness.request?.path).toBe(firstPath);
    expect(harness.request?.targetSurfaceId).toBe(railFiles[0]);
    // Center is untouched: no Files tab, no new pane tab.
    expect(surfaceIdsInTree(state.regions.main.tree)).toEqual(mainBefore);

    await clickFileLink(secondPath);
    const after = harness.layout.state;
    expect(all(after, "files")).toEqual(railFiles);
    expect(kindIn(after, "right", "files")).toEqual(railFiles);
    expect(surfaceIdsInTree(after.regions.main.tree)).toEqual(mainBefore);
    expect(harness.request?.path).toBe(secondPath);
    expect(harness.request?.targetSurfaceId).toBe(railFiles[0]);
  });

  it("a web link clicked in a chat opens the Browser in the right rail, and the pane door keeps it there", async () => {
    const harness = mountChat("Docs at [the site](https://example.com/docs).");
    const mainBefore = surfaceIdsInTree(harness.layout.state.regions.main.tree);
    fireEvent.click(await screen.findByRole("link", { name: /the site/ }));
    const state = harness.layout.state;
    const railBrowser = kindIn(state, "right", "browser");
    expect(railBrowser).toHaveLength(1);
    expect(kindIn(state, "main", "browser")).toHaveLength(0);
    expect(state.regions.right.mode).toBe("open");
    expect(surfaceIdsInTree(state.regions.main.tree)).toEqual(mainBefore);
    // Opening the Browser again (the rail button's door) focuses the same one.
    act(() => { requestPaneActivation("browser", { reveal: true }); });
    expect(all(harness.layout.state, "browser")).toEqual(railBrowser);
    expect(kindIn(harness.layout.state, "right", "browser")).toEqual(railBrowser);
  });

  it("opening the Browser with no seat asked for lands in the right rail", () => {
    const harness = mountChat("");
    act(() => { requestPaneActivation("browser", {}); });
    const state = harness.layout.state;
    expect(kindIn(state, "right", "browser")).toHaveLength(1);
    expect(kindIn(state, "main", "browser")).toHaveLength(0);
    expect(state.regions.bottom.tree ? kindIn(state, "bottom", "browser") : []).toHaveLength(0);
  });

  it("review (researcher, 424cf38e): a first chat web link reveals the right-rail Browser over maximized Center", async () => {
    const harness = mountChat("Docs at [the site](https://example.com/docs).");
    const mainId = harness.layout.state.regions.main.activeSurfaceId!;
    expect(all(harness.layout.state, "browser")).toHaveLength(0);
    act(() => harness.layout.maximizeSurface(mainId));
    expect(harness.layout.state.maximized?.surfaceId).toBe(mainId);

    fireEvent.click(await screen.findByRole("link", { name: /the site/ }));

    const after = harness.layout.state;
    expect(kindIn(after, "right", "browser")).toHaveLength(1);
    expect(after.regions.right.mode).toBe("open");
    // TiledLayout's full-content maximized layer covers the new right rail until it is restored.
    expect(after.maximized).toBeNull();
  });

  // railfix r2 (maintainer HOLD on a130f00bd, repro 424cf38e): one rule for every admitted
  // open into the right rail while another surface is maximized (Focus): the maximize is
  // restored, so the opened surface is visible. Reopening the maximized surface itself keeps it.
  it("a first chat file link reveals the right-rail Files tab over maximized Center", async () => {
    const harness = mountChat(`See ${firstPath}.`);
    const mainId = harness.layout.state.regions.main.activeSurfaceId!;
    act(() => harness.layout.maximizeSurface(mainId));
    await clickFileLink(firstPath);
    expect(kindIn(harness.layout.state, "right", "files")).toHaveLength(1);
    expect(harness.layout.state.maximized).toBeNull();
  });

  it("a first Browser open with no reveal is visible over maximized Center", () => {
    const harness = mountChat("");
    const mainId = harness.layout.state.regions.main.activeSurfaceId!;
    act(() => harness.layout.maximizeSurface(mainId));
    act(() => { requestPaneActivation("browser", {}); });
    expect(kindIn(harness.layout.state, "right", "browser")).toHaveLength(1);
    expect(harness.layout.state.maximized).toBeNull();
  });

  it("an untargeted openTab of the Browser is visible over maximized Center", () => {
    const harness = mountChat("");
    const mainId = harness.layout.state.regions.main.activeSurfaceId!;
    act(() => harness.layout.maximizeSurface(mainId));
    act(() => { harness.layout.openTab!({ kind: "browser", title: "Browser" }); });
    expect(kindIn(harness.layout.state, "right", "browser")).toHaveLength(1);
    expect(harness.layout.state.maximized).toBeNull();
  });

  it("an untargeted openTab preserves the exclusive Coding rail and floats Browser", () => {
    const harness = mountChat("");
    const surfaceId = "extension:lens.projects:project-coding-panels:right";
    act(() => {
      harness.layout.openSurface({
        kind: "extension",
        regionAffinity: "right",
        regionClaim: "exclusive",
        extensionId: "lens.projects",
        extensionSurfaceId: "project-coding-panels",
        surfaceId,
        exit: { kind: "close-surface", surfaceId },
        title: "Changes and Tasks",
      });
    });
    expect(harness.layout.state.regions.right.activeSurfaceId).toBe(surfaceId);
    act(() => { harness.layout.openTab!({ kind: "browser", title: "Browser" }); });
    const state = harness.layout.state;
    expect(state.regions.right.activeSurfaceId).toBe(surfaceId);
    expect(state.floating.map(({ ref }) => state.surfaces[ref.surfaceId]?.kind)).toEqual(["browser"]);
    expect(all(state, "browser")).toHaveLength(1);
  });

  it("a chat link reveals the same parked Browser without opening a locked rail", async () => {
    const harness = mountChat("Docs at [the site](https://example.com/docs).");
    act(() => { requestPaneActivation("browser", { reveal: true }); });
    const browserId = kindIn(harness.layout.state, "right", "browser")[0]!;
    expect(browserId).toBeTruthy();
    act(() => {
      setActiveViewSlotLocks({ right: { mode: "locked-closed" } });
      harness.layout.closeRegion("right");
    });
    const before = harness.layout.state;
    expect(before.regions.right.mode).toBe("closed");
    expect(surfaceIdsInTree(before.regions.right.previousTree ?? null)).toContain(browserId);
    expect(before.floating).toHaveLength(0);

    fireEvent.click(await screen.findByRole("link", { name: /the site/ }));

    const state = harness.layout.state;
    expect(state.regions.right.mode).toBe("closed");
    expect(all(state, "browser")).toEqual([browserId]);
    expect(state.floating.map(({ ref }) => ref.surfaceId)).toContain(browserId);
  });

  it("reopening a maximized rail Browser keeps it maximized", () => {
    const harness = mountChat("");
    act(() => { requestPaneActivation("browser", { reveal: true }); });
    const browserId = kindIn(harness.layout.state, "right", "browser")[0]!;
    act(() => harness.layout.maximizeSurface(browserId));
    act(() => { requestPaneActivation("browser", {}); });
    expect(all(harness.layout.state, "browser")).toEqual([browserId]);
    expect(harness.layout.state.maximized?.surfaceId).toBe(browserId);
  });

  it.each(["browser", "files"] as const)(
    "direct untargeted openTab reveals the same parked %s while Right stays locked closed",
    (kind) => {
      const harness = mountChat("");
      act(() => { harness.layout.openTab!({ kind, title: kind }); });
      const id = kindIn(harness.layout.state, "right", kind)[0]!;
      expect(id).toBeTruthy();
      act(() => {
        setActiveViewSlotLocks({ right: { mode: "locked-closed" } });
        harness.layout.closeRegion("right");
      });
      expect(surfaceIdsInTree(harness.layout.state.regions.right.previousTree ?? null)).toContain(id);
      expect(harness.layout.state.floating).toHaveLength(0);

      let opened = "";
      act(() => { opened = harness.layout.openTab!({ kind, title: kind }); });
      const state = harness.layout.state;
      expect(opened).toBe(id);
      expect(all(state, kind)).toEqual([id]);
      expect(state.regions.right.mode).toBe("closed");
      expect(state.floating.map(({ ref }) => ref.surfaceId)).toContain(id);
    },
  );

  it("review: a direct Browser reopen behind locked Right clears the prior opener's context", () => {
    const harness = mountChat("");
    const context = { mode: "fixed", target: { kind: "egregore.session", id: "session-a" } } as const;
    let original = "";
    act(() => {
      original = harness.layout.openTab!({ kind: "browser", contextScopeBinding: context });
    });
    expect(harness.layout.state.surfaces[original]?.contextScopeBinding).toEqual(context);
    act(() => {
      setActiveViewSlotLocks({ right: { mode: "locked-closed" } });
      harness.layout.closeRegion("right");
    });
    expect(surfaceIdsInTree(harness.layout.state.regions.right.previousTree ?? null)).toContain(original);
    let reopened = "";
    act(() => { reopened = harness.layout.openTab!({ kind: "browser" }); });
    const state = harness.layout.state;
    expect(reopened).toBe(original);
    expect(state.regions.right.mode).toBe("closed");
    expect(state.floating.map(({ ref }) => ref.surfaceId)).toContain(original);
    expect(state.surfaces[original]?.contextScopeBinding).toBeUndefined();
  });

  it("a visibility-only pane-door reveal of a parked Browser behind locked Right preserves its context", () => {
    const harness = mountChat("");
    const context = { mode: "fixed", target: { kind: "egregore.session", id: "session-a" } } as const;
    let original = "";
    act(() => {
      original = harness.layout.openTab!({ kind: "browser", contextScopeBinding: context });
    });
    expect(harness.layout.state.surfaces[original]?.contextScopeBinding).toEqual(context);
    act(() => {
      setActiveViewSlotLocks({ right: { mode: "locked-closed" } });
      harness.layout.closeRegion("right");
    });
    let revealed: string | undefined;
    act(() => {
      revealed = requestPaneActivation("browser", { reveal: true });
    });
    const state = harness.layout.state;
    expect(revealed).toBe(original);
    expect(state.regions.right.mode).toBe("closed");
    expect(state.floating.map(({ ref }) => ref.surfaceId)).toContain(original);
    expect(state.surfaces[original]?.contextScopeBinding).toEqual(context);
  });

  // r4 (real-app recheck, Settings view): with Center held by a takeover and Right locked
  // closed, a direct openTab of the parked Files or Browser still floats that same instance;
  // the takeover keeps Center (it reached the Center takeover path first and threw the
  // navigation gate).
  it.each(["browser", "files"] as const)(
    "direct openTab floats the parked %s while a takeover holds Center and Right is locked",
    (kind) => {
      const harness = mountChat("");
      act(() => { harness.layout.openTab!({ kind, title: kind }); });
      const id = kindIn(harness.layout.state, "right", kind)[0]!;
      let takeoverId = "";
      act(() => {
        takeoverId = harness.layout.replaceRegionSurface("main", {
          kind: "settings",
          surfaceId: "settings",
          title: "Settings",
          regionClaim: "exclusive",
          exit: { kind: "close-surface", surfaceId: "settings" },
          navProvenance: markNavDriven("to"),
        });
        setActiveViewSlotLocks({ right: { mode: "locked-closed" } });
        harness.layout.closeRegion("right");
      });
      expect(harness.layout.state.regions.main.activeSurfaceId).toBe(takeoverId);
      expect(surfaceIdsInTree(harness.layout.state.regions.right.previousTree ?? null)).toContain(id);

      let opened = "";
      act(() => { opened = harness.layout.openTab!({ kind, title: kind }); });
      const state = harness.layout.state;
      expect(opened).toBe(id);
      expect(all(state, kind)).toEqual([id]);
      expect(state.regions.main.activeSurfaceId).toBe(takeoverId);
      expect(state.regions.right.mode).toBe("closed");
      expect(state.floating.map(({ ref }) => ref.surfaceId)).toContain(id);
    },
  );

  it("an untargeted Browser open without reveal reuses a Browser moved to Center (C8 I5)", () => {
    const harness = mountChat("");
    act(() => { requestPaneActivation("browser", { reveal: true }); });
    const browserId = kindIn(harness.layout.state, "right", "browser")[0]!;
    act(() => harness.layout.moveSurface(browserId, "main"));
    act(() => { requestPaneActivation("browser", {}); });
    expect(all(harness.layout.state, "browser")).toEqual([browserId]);
    expect(kindIn(harness.layout.state, "main", "browser")).toEqual([browserId]);
    expect(kindIn(harness.layout.state, "right", "browser")).toHaveLength(0);
  });

  it("a first chat web link keeps an exclusive right-rail owner and floats the Browser, as Files does", async () => {
    const harness = mountChat("Docs at [the site](https://example.com/docs).");
    let ownerId = "";
    act(() => {
      ownerId = harness.layout.openSurface({
        kind: "extension",
        regionAffinity: "right",
        regionClaim: "exclusive",
        extensionId: "lens.projects",
        extensionSurfaceId: "project-coding-panels",
        surfaceId: "extension:lens.projects:project-coding-panels:right",
        exit: { kind: "close-surface", surfaceId: "extension:lens.projects:project-coding-panels:right" },
        title: "Changes and Tasks",
      });
    });
    expect(harness.layout.state.regions.right.activeSurfaceId).toBe(ownerId);
    fireEvent.click(await screen.findByRole("link", { name: /the site/ }));
    const state = harness.layout.state;
    expect(state.regions.right.activeSurfaceId).toBe(ownerId);
    expect(state.surfaces[ownerId]).toBeDefined();
    expect(kindIn(state, "right", "browser")).toHaveLength(0);
    expect(kindIn(state, "main", "browser")).toHaveLength(0);
    const floating = state.floating.map((overlay) => state.surfaces[overlay.ref.surfaceId]?.kind);
    expect(floating).toEqual(["browser"]);
  });

  it('"Open as tab in main" still puts the Files tab in Center, and the next file link reuses it there', async () => {
    const harness = mountChat(`See ${firstPath} and ${secondPath}.`);
    await clickFileLink(firstPath);
    const filesId = kindIn(harness.layout.state, "right", "files")[0]!;
    const placement = placementOfTiledSurface(harness.layout, filesId)!;
    const action = surfaceFrameActions(
      surfaceFramePolicyFor({ port: harness.layout, surface: harness.layout.state.surfaces[filesId]!, placement, decl: null }),
    ).find((candidate) => candidate.id === "open-as-tab-in-main")!;
    expect(action.enabled).toBe(true);
    act(() => action.run());
    const main = mainPaneLeaf(harness.layout.state)!;
    expect(leafTabIds(main)).toContain(filesId);
    expect(kindIn(harness.layout.state, "right", "files")).toHaveLength(0);

    // The user's choice stands: the next chat file link opens in that same Files tab in Center.
    await clickFileLink(secondPath);
    expect(all(harness.layout.state, "files")).toEqual([filesId]);
    expect(leafTabIds(mainPaneLeaf(harness.layout.state)!)).toContain(filesId);
    expect(harness.request?.targetSurfaceId).toBe(filesId);
  });

  it('"Move to center" and back to the right rail still work for the rail Browser', async () => {
    const harness = mountChat("");
    act(() => { requestPaneActivation("browser", { reveal: true }); });
    const browserId = kindIn(harness.layout.state, "right", "browser")[0]!;
    act(() => harness.layout.moveSurface(browserId, "main"));
    expect(kindIn(harness.layout.state, "main", "browser")).toEqual([browserId]);
    act(() => harness.layout.moveSurface(browserId, "right"));
    expect(kindIn(harness.layout.state, "right", "browser")).toEqual([browserId]);
  });
});
