// @vitest-environment jsdom
// Bounded tab keep-warm (window-and-panel-management Rules 4, 7 & 8; memory bounds).
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useEffect, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestRuntime, LensRuntimeProvider } from "@/runtime";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { LayoutStoreProvider, useLayoutPort } from "@/stores/workbench/layout";
import {
  createDefaultLayout,
  createIdFactory,
  openSurface,
  openTab,
  type SurfaceInstance,
  type SurfaceKind,
  type SurfaceOpenInput,
} from "@/ui/workbench/protocol";
import {
  publishSurfaceHeader,
  resetSurfaceHeadersForTest,
  useSurfaceHeader,
  useSurfaceHeaderDeclaration,
} from "@/ui/workbench/frame/surfaceHeader";
import { TiledLayout } from "../TiledLayout";
import {
  createWarmTabRegistry,
  defaultWarmTabLimits,
  isChatSurface,
  MAX_WARM_BROWSER_TABS_GLOBAL,
  MAX_WARM_TABS_GLOBAL_DESKTOP,
  MAX_WARM_TABS_GLOBAL_PHONE,
  MAX_WARM_TABS_PER_LEAF_DESKTOP,
  MAX_WARM_TERMINAL_TABS_GLOBAL,
  WarmTabRegistryProvider,
} from "../warmTabs";

const pageInput = (id: string, title: string): SurfaceOpenInput => ({
  kind: "page",
  title,
  params: { contributionId: id },
});

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
    left: 0,
    top: 0,
    width: 800,
    height: 600,
    right: 800,
    bottom: 600,
    x: 0,
    y: 0,
    toJSON() {},
  } as DOMRect);
});

afterEach(() => {
  cleanup();
  delete document.documentElement.dataset.lensMobile;
  resetSurfaceHeadersForTest();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("WarmTabRegistry bounded LRU & heavy-surface policy", () => {
  it("never eagerly mounts unvisited tabs, preserves insertion order, and evicts per-leaf LRU", () => {
    const reg = createWarmTabRegistry();
    const limits = defaultWarmTabLimits(false); // maxPerLeaf=4, maxGlobal=6
    const all = ["t1", "t2", "t3", "t4", "t5"];
    const kindOf = () => "page" as SurfaceKind;

    // Initial read only mounts the active tab (never eagerly mounts unvisited siblings).
    expect(reg.readLeaf("leaf-a", "t1", all)).toEqual(["t1"]);
    reg.commitLeafVisit("leaf-a", "t1", all, kindOf, limits);
    expect(reg.stats().warmHiddenCount).toBe(0);

    // Visit t2, t3, t4 -> all 4 stay mounted in stable insertion order.
    for (const id of ["t2", "t3", "t4"]) {
      reg.commitLeafVisit("leaf-a", id, all, kindOf, limits);
    }
    expect(reg.readLeaf("leaf-a", "t4", all)).toEqual(["t1", "t2", "t3", "t4"]);

    // Touch t1 again so t2 becomes least-recently-used; DOM insertion order MUST NOT change!
    reg.commitLeafVisit("leaf-a", "t1", all, kindOf, limits);
    expect(reg.readLeaf("leaf-a", "t1", all)).toEqual(["t1", "t2", "t3", "t4"]);

    // Visit t5 -> exceeds maxPerLeaf (4) -> evicts t2 (LRU), keeping [t1, t3, t4, t5].
    reg.commitLeafVisit("leaf-a", "t5", all, kindOf, limits);
    expect(reg.readLeaf("leaf-a", "t5", all)).toEqual(["t1", "t3", "t4", "t5"]);
    expect(reg.readLeaf("leaf-a", "t5", all)).toHaveLength(MAX_WARM_TABS_PER_LEAF_DESKTOP);
  });

  it("enforces global warm cap across multiple leaves and phone limits", () => {
    const reg = createWarmTabRegistry();
    const desktop = defaultWarmTabLimits(false);
    const kindOf = () => "page" as SurfaceKind;

    const leaf1Tabs = ["a1", "a2", "a3", "a4"];
    const leaf2Tabs = ["b1", "b2", "b3", "b4"];
    const leaf3Tabs = ["c1", "c2", "c3"];

    for (const id of leaf1Tabs) reg.commitLeafVisit("leaf-1", id, leaf1Tabs, kindOf, desktop);
    for (const id of leaf2Tabs) reg.commitLeafVisit("leaf-2", id, leaf2Tabs, kindOf, desktop);
    // 3 hidden warm in leaf-1 + 3 hidden warm in leaf-2 = 6 (at global cap).
    expect(reg.stats().warmHiddenCount).toBe(MAX_WARM_TABS_GLOBAL_DESKTOP);

    // Visiting c1 then c2 in leaf-3 adds 1 hidden warm -> evicts oldest globally (a1 in leaf-1)!
    const leaf1Notified = vi.fn();
    const unsub = reg.subscribeLeaf("leaf-1", leaf1Notified);
    reg.commitLeafVisit("leaf-3", "c1", leaf3Tabs, kindOf, desktop);
    reg.commitLeafVisit("leaf-3", "c2", leaf3Tabs, kindOf, desktop);
    expect(reg.stats().warmHiddenCount).toBe(MAX_WARM_TABS_GLOBAL_DESKTOP);
    expect(reg.readLeaf("leaf-1", "a4", leaf1Tabs)).toEqual(["a2", "a3", "a4"]);
    expect(leaf1Notified).toHaveBeenCalledTimes(1);
    unsub();

    // Phone limits cap global hidden warm tabs to 2.
    const phoneReg = createWarmTabRegistry();
    const phoneLimits = defaultWarmTabLimits(true);
    for (const id of ["p1", "p2", "p3"]) {
      phoneReg.commitLeafVisit("phone-main", id, ["p1", "p2", "p3"], kindOf, phoneLimits);
    }
    expect(phoneReg.stats().warmHiddenCount).toBeLessThanOrEqual(MAX_WARM_TABS_GLOBAL_PHONE);
    expect(phoneReg.readLeaf("phone-main", "p3", ["p1", "p2", "p3"])).toEqual(["p2", "p3"]);
  });

  it("caps heavy browser and terminal warm tabs and never keeps stateless pickers warm", () => {
    const reg = createWarmTabRegistry();
    const limits = defaultWarmTabLimits(false);
    const kinds: Record<string, SurfaceKind> = {
      br1: "browser",
      br2: "browser",
      term1: "terminal",
      term2: "shell",
      term3: "terminal",
      pick1: "picker",
      page1: "page",
    };
    const all = Object.keys(kinds);
    const kindOf = (id: string) => kinds[id];

    // Visit picker then page -> picker is evicted immediately.
    reg.commitLeafVisit("leaf-a", "pick1", all, kindOf, limits);
    reg.commitLeafVisit("leaf-a", "page1", all, kindOf, limits);
    expect(reg.readLeaf("leaf-a", "page1", all)).toEqual(["page1"]);

    // Visit two browsers across leaves -> at most 1 hidden warm browser globally.
    reg.commitLeafVisit("leaf-b", "br1", ["br1", "page1"], kindOf, limits);
    reg.commitLeafVisit("leaf-b", "page1", ["br1", "page1"], kindOf, limits);
    reg.commitLeafVisit("leaf-c", "br2", ["br2", "page1"], kindOf, limits);
    reg.commitLeafVisit("leaf-c", "page1", ["br2", "page1"], kindOf, limits);
    expect(reg.stats().warmByKind.browser ?? 0).toBeLessThanOrEqual(MAX_WARM_BROWSER_TABS_GLOBAL);

    // Visit 3 terminals then switch away -> at most 2 hidden warm terminal/shell tabs globally.
    const tTabs = ["term1", "term2", "term3", "page1"];
    for (const id of tTabs) {
      reg.commitLeafVisit("leaf-d", id, tTabs, kindOf, limits);
    }
    const warmTerminals = (reg.stats().warmByKind.terminal ?? 0) + (reg.stats().warmByKind.shell ?? 0);
    expect(warmTerminals).toBeLessThanOrEqual(MAX_WARM_TERMINAL_TABS_GLOBAL);
  });

  it("immediately evicts closed tabs and releases unmounted leaves", () => {
    const reg = createWarmTabRegistry();
    const limits = defaultWarmTabLimits(false);
    const kindOf = () => "page" as SurfaceKind;

    reg.commitLeafVisit("leaf-a", "t1", ["t1", "t2"], kindOf, limits);
    reg.commitLeafVisit("leaf-a", "t2", ["t1", "t2"], kindOf, limits);
    expect(reg.readLeaf("leaf-a", "t2", ["t1", "t2"])).toEqual(["t1", "t2"]);

    // Close t1 -> readLeaf drops it synchronously before commitLeafVisit even runs.
    expect(reg.readLeaf("leaf-a", "t2", ["t2"])).toEqual(["t2"]);
    reg.commitLeafVisit("leaf-a", "t2", ["t2"], kindOf, limits);
    expect(reg.stats().warmHiddenCount).toBe(0);

    reg.releaseLeaf("leaf-a");
    expect(reg.stats().totalMounted).toBe(0);
  });

  it("never keeps chat tabs warm on desktop while keeping browsers, terminals, and phone chats warm", () => {
    const desktopReg = createWarmTabRegistry();
    const desktop = defaultWarmTabLimits(false);
    const surfaces: Record<string, Pick<SurfaceInstance, "kind" | "presentation" | "extensionSurfaceId">> = {
      chatA: { kind: "chat" },
      chatExt: { kind: "extension", presentation: "chat", extensionSurfaceId: "nexus-conversation" },
      br1: { kind: "browser" },
      term1: { kind: "terminal" },
      page1: { kind: "page" },
    };
    const all = Object.keys(surfaces);
    const kindOf = (id: string) => surfaces[id]?.kind;
    const neverWarm = (id: string) => !desktop.warmChats && isChatSurface(surfaces[id]);

    expect(desktop.warmChats).toBe(false);
    desktopReg.commitLeafVisit("leaf-a", "chatA", all, kindOf, desktop, neverWarm);
    desktopReg.commitLeafVisit("leaf-a", "chatExt", all, kindOf, desktop, neverWarm);
    expect(desktopReg.readLeaf("leaf-a", "chatExt", all, neverWarm)).toEqual(["chatExt"]);
    expect(desktopReg.stats().warmHiddenCount).toBe(0);

    desktopReg.commitLeafVisit("leaf-a", "br1", all, kindOf, desktop, neverWarm);
    desktopReg.commitLeafVisit("leaf-a", "term1", all, kindOf, desktop, neverWarm);
    desktopReg.commitLeafVisit("leaf-a", "page1", all, kindOf, desktop, neverWarm);
    expect(desktopReg.readLeaf("leaf-a", "page1", all, neverWarm)).toEqual(["br1", "term1", "page1"]);

    // Phone keeps its bounded chat copy warm.
    const phoneReg = createWarmTabRegistry();
    const phone = defaultWarmTabLimits(true);
    const phoneNeverWarm = (id: string) => !phone.warmChats && isChatSurface(surfaces[id]);
    expect(phone.warmChats).toBe(true);
    phoneReg.commitLeafVisit("phone-main", "chatA", all, kindOf, phone, phoneNeverWarm);
    phoneReg.commitLeafVisit("phone-main", "chatExt", all, kindOf, phone, phoneNeverWarm);
    expect(phoneReg.readLeaf("phone-main", "chatExt", all, phoneNeverWarm)).toEqual(["chatA", "chatExt"]);
  });

  it("keeps side-by-side, floating, and docked visible chats mounted; covering one unmounts only that leaf", () => {
    const reg = createWarmTabRegistry();
    const desktop = defaultWarmTabLimits(false);
    const surfaces: Record<string, Pick<SurfaceInstance, "kind" | "presentation" | "extensionSurfaceId">> = {
      leftChat: { kind: "extension", presentation: "chat", extensionSurfaceId: "nexus-conversation" },
      rightChat: { kind: "extension", presentation: "chat", extensionSurfaceId: "nexus-conversation" },
      dockedChat: { kind: "extension", presentation: "chat", extensionSurfaceId: "nexus-conversation" },
      floatingChat: { kind: "extension", presentation: "chat", extensionSurfaceId: "nexus-conversation" },
      coverPage: { kind: "page" },
    };
    const kindOf = (id: string) => surfaces[id]?.kind;
    const neverWarm = (id: string) => !desktop.warmChats && isChatSurface(surfaces[id]);

    // All 4 visible chats live in separate leaves and stay mounted simultaneously.
    reg.commitLeafVisit("main-left", "leftChat", ["leftChat", "coverPage"], kindOf, desktop, neverWarm);
    reg.commitLeafVisit("main-right", "rightChat", ["rightChat"], kindOf, desktop, neverWarm);
    reg.commitLeafVisit("dock-right", "dockedChat", ["dockedChat"], kindOf, desktop, neverWarm);
    reg.commitLeafVisit("float-1", "floatingChat", ["floatingChat"], kindOf, desktop, neverWarm);
    expect(reg.stats().activeCount).toBe(4);
    expect(reg.stats().warmHiddenCount).toBe(0);

    // Putting a tab over main-left unmounts only leftChat; the other 3 remain mounted.
    reg.commitLeafVisit("main-left", "coverPage", ["leftChat", "coverPage"], kindOf, desktop, neverWarm);
    expect(reg.readLeaf("main-left", "coverPage", ["leftChat", "coverPage"], neverWarm)).toEqual(["coverPage"]);
    expect(reg.readLeaf("main-right", "rightChat", ["rightChat"], neverWarm)).toEqual(["rightChat"]);
    expect(reg.readLeaf("dock-right", "dockedChat", ["dockedChat"], neverWarm)).toEqual(["dockedChat"]);
    expect(reg.readLeaf("float-1", "floatingChat", ["floatingChat"], neverWarm)).toEqual(["floatingChat"]);

    // Returning to leftChat mounts it back without touching the others.
    reg.commitLeafVisit("main-left", "leftChat", ["leftChat", "coverPage"], kindOf, desktop, neverWarm);
    expect(reg.readLeaf("main-left", "leftChat", ["leftChat", "coverPage"], neverWarm)).toEqual(["coverPage", "leftChat"]);
  });
});

describe("TiledLayout keep-warm integration (Rules 4, 7 & 8)", () => {
  it("preserves React state, unsent draft, scroll position, and DOM identity across tab switches with zero refetch (Rules 4 & 8)", () => {
    const ids = createIdFactory();
    let state = createDefaultLayout(ids);
    const tabA = openTab(state, pageInput("alpha", "Alpha"), ids, { target: "current" });
    state = tabA.state;
    const tabB = openTab(state, pageInput("beta", "Beta"), ids, { target: "current" });
    state = tabB.state;
    // Start with Alpha active.
    state = {
      ...state,
      activeSurfaceId: tabA.surfaceId,
      regions: { ...state.regions, main: { ...state.regions.main, activeSurfaceId: tabA.surfaceId } },
    };

    const fetchCounts = new Map<string, number>();
    const mountCounts = new Map<string, number>();

    function StatefulSurface({ surface }: { surface: SurfaceInstance }) {
      const [draft, setDraft] = useState("");
      useSurfaceHeader({ identity: { title: `Header:${surface.title}` } });
      useEffect(() => {
        mountCounts.set(surface.id, (mountCounts.get(surface.id) ?? 0) + 1);
        fetchCounts.set(surface.id, (fetchCounts.get(surface.id) ?? 0) + 1);
      }, [surface.id]);
      return (
        <div data-testid={`surface-${surface.title}`}>
          <div data-testid={`scroller-${surface.title}`} style={{ overflow: "auto", height: 100 }}>
            <div style={{ height: 1000 }}>{surface.title} content</div>
          </div>
          <textarea
            aria-label={`Draft ${surface.title}`}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
          />
        </div>
      );
    }

    let layout!: ReturnType<typeof useLayoutPort>;
    let headerAlpha: string | undefined;
    let headerBeta: string | undefined;
    function HeaderProbe() {
      headerAlpha = useSurfaceHeaderDeclaration(tabA.surfaceId)?.identity?.title;
      headerBeta = useSurfaceHeaderDeclaration(tabB.surfaceId)?.identity?.title;
      return null;
    }
    function Host() {
      layout = useLayoutPort();
      return (
        <>
          <HeaderProbe />
          <TiledLayout
            port={layout}
            renderSurface={(surface) => <StatefulSurface key={surface.id} surface={surface} />}
          />
        </>
      );
    }

    const view = render(
      <LensRuntimeProvider runtime={createTestRuntime()}>
        <WorkbenchEngineProvider>
          <LayoutStoreProvider ephemeral initialLayout={state}>
            <Host />
          </LayoutStoreProvider>
        </WorkbenchEngineProvider>
      </LensRuntimeProvider>,
    );

    // Only Alpha mounted initially (Beta unvisited -> not mounted yet).
    expect(mountCounts.get(tabA.surfaceId)).toBe(1);
    expect(mountCounts.get(tabB.surfaceId)).toBeUndefined();

    // Type an unsent draft and scroll inside Alpha.
    const alphaDraft = screen.getByLabelText("Draft Alpha") as HTMLTextAreaElement;
    fireEvent.change(alphaDraft, { target: { value: "unsent alpha note" } });
    alphaDraft.focus();
    const alphaScroller = screen.getByTestId("scroller-Alpha");
    alphaScroller.scrollTop = 260;
    fireEvent.scroll(alphaScroller);
    const alphaNode = screen.getByTestId("surface-Alpha");

    // Switch Alpha -> Beta.
    act(() => {
      layout.focusSurface(tabB.surfaceId);
    });
    expect(mountCounts.get(tabB.surfaceId)).toBe(1);
    // Focus blurred out of hidden Alpha panel; Alpha panel is hidden, aria-hidden, and inert.
    expect(document.activeElement).not.toBe(alphaDraft);
    const alphaPanel = view.container.querySelector<HTMLElement>(`[data-surface-panel-id="${tabA.surfaceId}"]`)!;
    expect(alphaPanel.dataset.warmPanel).toBe("warm");
    expect(alphaPanel.hidden).toBe(true);
    expect(alphaPanel.getAttribute("aria-hidden")).toBe("true");
    expect(alphaPanel.inert).toBe(true);
    // Both tabs retain their own SurfaceFrameContext header declarations without clobbering.
    expect(headerAlpha).toBe("Header:Alpha");
    expect(headerBeta).toBe("Header:Beta");

    // Simulate Chromium zeroing scrollTop on display:none while hidden.
    alphaScroller.scrollTop = 0;

    // Switch Beta -> Alpha (measure switch time; must be well under Rule 8's 100 ms!).
    const t0 = performance.now();
    act(() => {
      layout.focusSurface(tabA.surfaceId);
    });
    const switchMs = performance.now() - t0;
    expect(switchMs).toBeLessThan(100);

    // Exact same DOM node, zero remount, zero refetch, draft + scrollTop 100% preserved!
    expect(screen.getByTestId("surface-Alpha")).toBe(alphaNode);
    expect(mountCounts.get(tabA.surfaceId)).toBe(1);
    expect(fetchCounts.get(tabA.surfaceId)).toBe(1);
    expect((screen.getByLabelText("Draft Alpha") as HTMLTextAreaElement).value).toBe("unsent alpha note");
    expect(alphaScroller.scrollTop).toBe(260);

    // Closing Beta unmounts Beta immediately.
    act(() => {
      layout.closeSurface(tabB.surfaceId);
    });
    expect(view.container.querySelector(`[data-surface-panel-id="${tabB.surfaceId}"]`)).toBeNull();
  });

  it("contains a render crash to the crashing tab while keeping warm sibling tabs intact (Rule 7)", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const ids = createIdFactory();
    let state = createDefaultLayout(ids);
    const tabOk = openTab(state, pageInput("ok", "Healthy"), ids, { target: "current" });
    state = tabOk.state;
    const tabBad = openTab(state, pageInput("bad", "Crashing"), ids, { target: "current" });
    state = tabBad.state;
    state = {
      ...state,
      activeSurfaceId: tabOk.surfaceId,
      regions: { ...state.regions, main: { ...state.regions.main, activeSurfaceId: tabOk.surfaceId } },
    };

    let layout!: ReturnType<typeof useLayoutPort>;
    function RenderBody({ surface }: { surface: SurfaceInstance }) {
      const [note, setNote] = useState("safe-state");
      if (surface.id === tabBad.surfaceId) {
        throw new Error("boom in bad tab");
      }
      return (
        <div>
          <input aria-label="Healthy note" value={note} onChange={(e) => setNote(e.target.value)} />
        </div>
      );
    }

    function Host() {
      layout = useLayoutPort();
      return (
        <WarmTabRegistryProvider>
          <TiledLayout
            port={layout}
            renderSurface={(surface) => <RenderBody key={surface.id} surface={surface} />}
          />
        </WarmTabRegistryProvider>
      );
    }

    render(
      <LensRuntimeProvider runtime={createTestRuntime()}>
        <WorkbenchEngineProvider>
          <LayoutStoreProvider ephemeral initialLayout={state}>
            <Host />
          </LayoutStoreProvider>
        </WorkbenchEngineProvider>
      </LensRuntimeProvider>,
    );

    fireEvent.change(screen.getByLabelText("Healthy note"), { target: { value: "preserved across crash" } });

    // Switch to crashing tab -> shows its own error card with Retry.
    act(() => {
      layout.focusSurface(tabBad.surfaceId);
    });
    expect(screen.getByText("This panel ran into a problem.")).toBeTruthy();

    // Switch back to Healthy -> intact and kept its edited state!
    act(() => {
      layout.focusSurface(tabOk.surfaceId);
    });
    expect((screen.getByLabelText("Healthy note") as HTMLInputElement).value).toBe("preserved across crash");
    errSpy.mockRestore();
  });

  it("also keeps right-rail tabs warm across right-rail switches without breaking main", async () => {
    const ids = createIdFactory();
    let state = createDefaultLayout(ids);
    const files = openSurface(state, { kind: "files", title: "Files", regionAffinity: "right", placement: "tab" }, ids);
    state = files.state;
    const browser = openSurface(state, { kind: "browser", title: "Browser", regionAffinity: "right", placement: "tab" }, ids);
    state = browser.state;
    state = {
      ...state,
      regions: {
        ...state.regions,
        right: { ...state.regions.right, mode: "open", activeSurfaceId: files.surfaceId },
      },
    };

    const mounts = new Map<string, number>();
    function Tracked({ surface }: { surface: SurfaceInstance }) {
      useEffect(() => {
        mounts.set(surface.id, (mounts.get(surface.id) ?? 0) + 1);
      }, [surface.id]);
      return <div>panel:{surface.title}</div>;
    }

    let layout!: ReturnType<typeof useLayoutPort>;
    function Host() {
      layout = useLayoutPort();
      return <TiledLayout port={layout} renderSurface={(s) => <Tracked key={s.id} surface={s} />} />;
    }

    render(
      <LensRuntimeProvider runtime={createTestRuntime()}>
        <WorkbenchEngineProvider>
          <LayoutStoreProvider ephemeral initialLayout={state}>
            <Host />
          </LayoutStoreProvider>
        </WorkbenchEngineProvider>
      </LensRuntimeProvider>,
    );

    expect(mounts.get(files.surfaceId)).toBe(1);
    expect(mounts.get(browser.surfaceId)).toBeUndefined();

    // Switch right rail: Files -> Browser -> Files.
    act(() => {
      layout.focusSurface(browser.surfaceId);
    });
    expect(mounts.get(browser.surfaceId)).toBe(1);
    act(() => {
      layout.focusSurface(files.surfaceId);
    });
    expect(mounts.get(files.surfaceId)).toBe(1);
    expect(mounts.get(browser.surfaceId)).toBe(1);

    // If an external aria-hidden manager (e.g. a closing Radix context menu)
    // strips aria-hidden from an inactive warm panel, SurfaceWarmPanel restores it.
    const hiddenBrowserPanel = document.querySelector<HTMLElement>(
      `[data-surface-panel-id="${browser.surfaceId}"]`,
    )!;
    expect(hiddenBrowserPanel.hasAttribute("data-lens-opening-pane")).toBe(false);
    expect(document.querySelector(`[data-surface-panel-id="${files.surfaceId}"][data-lens-opening-pane]`)).toBeTruthy();
    expect(hiddenBrowserPanel.dataset.warmPanel).toBe("warm");
    expect(hiddenBrowserPanel.getAttribute("aria-hidden")).toBe("true");
    await act(async () => {
      hiddenBrowserPanel.removeAttribute("aria-hidden");
      await Promise.resolve();
    });
    expect(hiddenBrowserPanel.getAttribute("aria-hidden")).toBe("true");
  });

  it("draws a chat once when its tab is opened", async () => {
    const ids = createIdFactory();
    const chat = (title: string): SurfaceOpenInput => ({ kind: "extension", extensionId: "lens.nexus", extensionSurfaceId: "nexus-conversation", presentation: "chat", title, params: { title } });
    let state = openTab(createDefaultLayout(ids), chat("One"), ids, { target: "current" }).state;
    state = openTab(state, chat("Two"), ids, { target: "current" }).state;
    const drawn: string[] = [];
    const Chat = ({ title }: { title: string }) => { drawn.push(title); return <p>{title} is open</p>; };
    let layout: ReturnType<typeof useLayoutPort>;
    const Host = () => {
      layout = useLayoutPort();
      return <TiledLayout port={layout} renderSurface={(surface) => <Chat title={surface.title} />} />;
    };
    render(
      <LensRuntimeProvider runtime={createTestRuntime()}>
        <WorkbenchEngineProvider><LayoutStoreProvider ephemeral initialLayout={state}><Host /></LayoutStoreProvider></WorkbenchEngineProvider>
      </LensRuntimeProvider>,
    );
    const one = Object.values(layout!.state.surfaces).find((surface) => surface.title === "One")!;
    drawn.length = 0;
    await act(async () => layout.focusSurface(one.id));
    expect(screen.getByText("One is open")).toBeTruthy();
    expect(drawn).toEqual(["One"]);
  });

  it("draws nothing of a pane when another one changes its header", () => {
    let drawn = 0;
    const Reader = () => { drawn += 1; return <p>{useSurfaceHeaderDeclaration("one")?.identity?.title}</p>; };
    render(<Reader />);
    const publish = (key: string, title: string) => {
      let header!: ReturnType<typeof publishSurfaceHeader>;
      act(() => { header = publishSurfaceHeader(key, { identity: { title } }); });
      return header;
    };
    const one = publish("one", "Harbour");
    const two = publish("two", "Pier");
    const before = drawn;
    act(() => two.update({ identity: { title: "Lamp" } }));
    expect(drawn).toBe(before);
    act(() => one.update({ identity: { title: "Crane" } }));
    expect(screen.getByText("Crane")).toBeTruthy();
  });
});
