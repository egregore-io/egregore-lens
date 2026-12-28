// @vitest-environment jsdom
// Right-rail tab context menu targeting, pointer-hit / clipped-tab
// guards, "Move to center" label, and single-surface move behavior.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ComponentType, ReactNode } from "react";
import type { RegisteredExtension } from "@/ports";
import { registerBundledExtension } from "@/stores/extensions/extensionHost";
import "@/stores/extensions/extensionPaneContributions";
import { buildExtensionSurfaceOpenInputs } from "@/stores/extensions/extensionStore";
import { LayoutStoreProvider, useLayoutPort } from "@/stores/workbench/layout";
import { NavigationProvider } from "@/stores/workbench/navigation/NavigationProvider";
import { SessionStoreProvider } from "@/stores/session/sessions";
import { SettingsProvider } from "@/stores/workbench/appChrome";
import { WindowStoreProvider } from "@/stores/workbench/windows";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { createTestRuntime, LensRuntimeProvider } from "@/runtime";
import { surfaceIdsInTree } from "@/ui/workbench/protocol";
import { useSurfaceFrameHotkeys } from "@/ui/workbench/frame/useSurfaceFrameHotkeys";
import { resetRailShellForTests, setRailShellNarrowForTests } from "@/stores/workbench/railShell";
import { markNavDriven } from "@/ui/workbench/contracts/conformanceGate";
import { TiledLayout } from "../layout/TiledLayout";
import { AppHeader } from "./AppHeader";
import { registerTitlebarSlot } from "./titlebarSlots";

const EXTENSION = "lens.t598.tab-menu";
const runtime = createTestRuntime();
const registered: RegisteredExtension[] = [];

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
});

afterEach(async () => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  while (registered.length > 0) await registered.pop()?.dispose();
});

type Layout = ReturnType<typeof useLayoutPort>;

function Shell({ children, onLayout }: { children: ReactNode; onLayout: (layout: Layout) => void }) {
  function LayoutReader() {
    const layout = useLayoutPort();
    useSurfaceFrameHotkeys(layout);
    onLayout(layout);
    return null;
  }
  return (
    <LensRuntimeProvider runtime={runtime}>
      <WorkbenchEngineProvider>
        <WindowStoreProvider>
          <SessionStoreProvider>
            <LayoutStoreProvider ephemeral>
              <SettingsProvider>
                <NavigationProvider>
                  <LayoutReader />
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

const Icon: ComponentType<{ className?: string }> = ({ className }) => (
  <svg data-icon="ext-logo" className={className} />
);

it("clicking the selected native rail tab reveals a stashed rail", () => {
  let layout!: Layout;
  function PaneLayout() {
    return <TiledLayout port={useLayoutPort()} renderSurface={(surface) => <div>{surface.title} pane</div>} />;
  }
  const view = render(
    <Shell onLayout={(current) => { layout = current; }}>
      <PaneLayout />
      <AppHeader />
    </Shell>,
  );
  try {
    act(() => {
      layout.openSurface({ kind: "logs", title: "Review Logs", regionAffinity: "right", placement: "tab" });
    });
    act(() => setRailShellNarrowForTests(true));
    const rail = () => view.container.querySelector<HTMLElement>(".lens-tiled-side");
    expect(rail()?.hidden).toBe(true);
    const tab = view.getByText("Review Logs");
    fireEvent.click(tab);
    expect(rail()?.dataset.narrowOverlay).toBe("true");
    expect(rail()?.hidden).toBe(false);
  } finally {
    act(() => resetRailShellForTests());
  }
});

it("reads a stepped-aside narrow rail as closed: Show side panel reveals it without closing or reopening the region", () => {
  let layout!: Layout;
  function PaneLayout() {
    return <TiledLayout port={useLayoutPort()} renderSurface={(surface) => <div>{surface.title} pane</div>} />;
  }
  const view = render(
    <Shell onLayout={(current) => { layout = current; }}>
      <PaneLayout />
      <AppHeader />
    </Shell>,
  );
  try {
    act(() => {
      layout.openSurface({ kind: "logs", title: "Toggle Logs", regionAffinity: "right", placement: "tab" });
    });
    act(() => setRailShellNarrowForTests(true));
    const rail = () => view.container.querySelector<HTMLElement>(".lens-tiled-side");
    expect(rail()?.hidden).toBe(true);
    expect(view.queryByTitle("Hide side panel")).toBeNull();
    // Nothing of the stepped-aside rail is drawn in the header (gate 1 N1): its
    // tab strip, Brief tile and + sit in a hidden tab area, with no seat and no
    // reserved width.
    const tabArea = view.container.querySelector<HTMLElement>(".lens-header-side-tab-area");
    expect(tabArea?.dataset.visible).toBe("false");
    expect(view.container.querySelector(".lens-header-rail-seat")).toBeNull();
    expect(view.container.querySelector<HTMLElement>(".lens-app-header")?.style.getPropertyValue("--side-panel-width-px") || "0px").toBe("0px");
    fireEvent.click(view.getByTitle("Show side panel"));
    expect(rail()?.dataset.narrowOverlay).toBe("true");
    expect(layout.state.regions.right.mode).toBe("open");
  } finally {
    act(() => resetRailShellForTests());
  }
});

function mountNarrowRail() {
  let layout!: Layout;
  function PaneLayout() {
    return <TiledLayout port={useLayoutPort()} renderSurface={(surface) => <div>{surface.title} pane</div>} />;
  }
  const view = render(
    <Shell onLayout={(current) => { layout = current; }}>
      <div data-test-titlebar-end ref={(node) => registerTitlebarSlot("end", node)} />
      <PaneLayout />
      <AppHeader />
    </Shell>,
  );
  act(() => {
    layout.openSurface({ kind: "logs", title: "Pointer Logs", regionAffinity: "right", placement: "tab" });
  });
  act(() => setRailShellNarrowForTests(true));
  const rail = () => view.container.querySelector<HTMLElement>(".lens-tiled-side");
  const titlebar = within(view.container.querySelector<HTMLElement>("[data-test-titlebar-end]")!);
  const click = (button: HTMLElement) => {
    fireEvent.pointerDown(button, { button: 0 });
    fireEvent.pointerUp(button, { button: 0 });
    fireEvent.click(button);
  };
  return { view, layout: () => layout, rail, titlebar, click };
}

it("clicking the real titlebar Hide action stashes the narrow overlay", () => {
  const harness = mountNarrowRail();
  try {
    harness.click(harness.titlebar.getByTitle("Show side panel"));
    expect(harness.rail()?.dataset.narrowOverlay).toBe("true");
    harness.click(harness.titlebar.getByTitle("Hide side panel"));
    expect(harness.rail()?.hidden).toBe(true);
    expect(harness.titlebar.getByTitle("Show side panel")).toBeTruthy();
    expect(harness.layout().state.regions.right.mode).toBe("open");
  } finally {
    harness.view.unmount();
    act(() => resetRailShellForTests());
  }
});

it("the visible narrow overlay has a usable frame row without reserving main inset", async () => {
  const harness = mountNarrowRail();
  try {
    harness.click(harness.titlebar.getByTitle("Show side panel"));
    const rail = harness.rail()!;
    expect(rail.dataset.narrowOverlay).toBe("true");
    await waitFor(() => {
      expect(harness.view.container.querySelector<HTMLElement>(".lens-app-header")?.style.getPropertyValue("--side-panel-width-px")).toBe("0px");
    });
    const seat = harness.view.container.querySelector(".lens-header-rail-seat");
    const outerWidth = seat?.closest<HTMLElement>(".lens-app-header")?.style.getPropertyValue("--lens-header-side-width");
    // A tile-local row is fine; an external row is fine only if it does not
    // depend solely on the intentionally zero in-flow inset.
    expect(
      Boolean(rail.querySelector(".lens-surface-frame-row")) ||
      Boolean(seat && outerWidth && !outerWidth.includes("--side-panel-width-px")),
    ).toBe(true);
  } finally {
    harness.view.unmount();
    act(() => resetRailShellForTests());
  }
});

it("seats the rail's tab strip at the top of the narrow overlay while it shows, and back in the header after", () => {
  const harness = mountNarrowRail();
  try {
    harness.click(harness.titlebar.getByTitle("Show side panel"));
    const rail = harness.rail()!;
    const strip = rail.querySelector(".lens-narrow-rail-header .lens-header-side-tab-area");
    expect(strip).not.toBeNull();
    expect(within(strip as HTMLElement).getByText("Pointer Logs")).toBeTruthy();
    harness.click(harness.titlebar.getByTitle("Hide side panel"));
    expect(harness.rail()?.querySelector(".lens-narrow-rail-header")).toBeNull();
    act(() => setRailShellNarrowForTests(false));
    expect(harness.view.container.querySelector(".lens-header-side-slot .lens-header-side-tab-area")).not.toBeNull();
  } finally {
    harness.view.unmount();
    act(() => resetRailShellForTests());
  }
});

it("names an extension chat in main by its own surface in the inspect gesture, so its plugin can open the brief (hotfix: Nexus Brief did not open)", () => {
  let layout!: Layout;
  const view = render(
    <Shell onLayout={(current) => { layout = current; }}>
      <AppHeader />
    </Shell>,
  );
  act(() => {
    layout.openSurface({
      kind: "extension",
      extensionId: "lens.nexus",
      extensionSurfaceId: "nexus-conversation",
      presentation: "chat",
      regionAffinity: "main",
      title: "triage",
      params: { mode: "session", target: "triage" },
      navProvenance: markNavDriven("to"),
    });
  });
  type Detail = { mainContributionId?: string | null; mainSurfaceId?: string | null; mainSurfaceParams?: unknown };
  const seen: Detail[] = [];
  const listener = (event: Event) => {
    seen.push((event as CustomEvent<Detail>).detail);
    event.preventDefault();
  };
  window.addEventListener("lens:session-inspect", listener);
  try {
    // The rail toggle and the chat's ⓘ send the same gesture.
    fireEvent.click(view.getByTitle("Show side panel"));
  } finally {
    window.removeEventListener("lens:session-inspect", listener);
  }
  expect(seen).toHaveLength(1);
  expect(seen[0]!.mainContributionId).toBe("nexus-conversation");
  // And it names THIS main pane (id and params), so the brief is its own,
  // never a side chat's that happens to be the active one.
  const main = layout.state.surfaces[layout.state.regions.main.activeSurfaceId!]!;
  expect(seen[0]).toMatchObject({ mainSurfaceId: main.id, mainSurfaceParams: main.params ?? null });
});

function mountRightRailTabs(names: readonly string[]) {
  registered.push(
    registerBundledExtension(
      { id: EXTENSION, name: "T598", description: "d", status: "installed", Icon },
      (host) => {
        host.surfaces.register({
          id: "side-chat",
          label: "Side Chat",
          description: "d",
          preferredChrome: "inspector",
          preferredSlot: "right",
          Render: () => <div>side chat body</div>,
        });
      },
      { source: "manifest" },
    ),
  );
  let layout: Layout | null = null;
  const view = render(
    <Shell onLayout={(next) => { layout = next; }}>
      <AppHeader />
    </Shell>,
  );
  const current = () => {
    if (!layout) throw new Error("layout not mounted");
    return layout;
  };
  const idsByName: Record<string, string> = {};
  act(() => {
    for (const name of names) {
      const [input] = buildExtensionSurfaceOpenInputs({
        extensionId: EXTENSION,
        surfaceId: "side-chat",
        title: name,
        params: { target: name },
        chatBinding: { resolverId: `${EXTENSION}.conv`, target: { target: name } },
      });
      idsByName[name] = current().openSurface(input!);
    }
  });
  return { view, current, idsByName };
}

function mockRect(el: HTMLElement, rect: { left: number; top: number; width: number; height: number }) {
  const full = {
    x: rect.left,
    y: rect.top,
    left: rect.left,
    top: rect.top,
    width: rect.width,
    height: rect.height,
    right: rect.left + rect.width,
    bottom: rect.top + rect.height,
    toJSON: () => ({}),
  };
  vi.spyOn(el, "getBoundingClientRect").mockReturnValue(full as DOMRect);
}

describe("right-rail tab context menu targeting", () => {
  it("right-clicking nel opens nel's menu with Move to center and moves only nel to main", async () => {
    const names = ["Von", "Observer", "nel", "intern", "scout"] as const;
    const { current, idsByName } = mountRightRailTabs(names);

    const nelTab = screen.getByRole("tab", { name: /nel/i });
    fireEvent.contextMenu(nelTab);

    const menu = await screen.findByRole("menu");
    expect(menu.textContent).toMatch(/nel\s*·\s*in the right rail/i);
    expect(menu.textContent).not.toMatch(/Von\s*·\s*in the right rail/i);

    const moveItem = within(menu).getByText("Move to center").closest<HTMLElement>('[role="menuitem"]')!;
    expect(moveItem.textContent).toContain("Ctrl+K Ctrl+T");
    moveItem.focus();
    fireEvent.keyDown(document.activeElement!, { key: "Enter" });

    const state = current().state;
    expect(state.regions.main.tree?.type).toBe("leaf");
    expect(state.regions.main.activeSurfaceId).toBe(idsByName.nel);
    expect(surfaceIdsInTree(state.regions.main.tree)).toContain(idsByName.nel);
    expect(surfaceIdsInTree(state.regions.right.tree)).not.toContain(idsByName.nel);
    for (const survivor of ["Von", "Observer", "intern", "scout"] as const) {
      expect(surfaceIdsInTree(state.regions.right.tree)).toContain(idsByName[survivor]);
    }
    expect(surfaceIdsInTree(state.regions.main.tree)).not.toContain(idsByName.Von);
  });

  // (Operator, 134eb14b3): the menu's header and its move items read the
  // tab's placement from ONE lookup (the layout), and every tab menu has
  // both "Move to center" and "Move to right rail".
  it("a tab in the right rail: the header says right rail, Move to center is enabled, Move to right rail is disabled", async () => {
    const { current, idsByName } = mountRightRailTabs(["Von", "nel"]);
    fireEvent.contextMenu(screen.getByRole("tab", { name: /nel/i }));
    const menu = await screen.findByRole("menu");
    expect(menu.textContent).toMatch(/nel\s*·\s*in the right rail/i);
    const toCenter = menu.querySelector<HTMLElement>('[data-frame-action="move-to-main"]')!;
    const toRail = menu.querySelector<HTMLElement>('[data-frame-action="move-to-right"]')!;
    expect(toCenter.getAttribute("data-frame-enabled")).toBe("true");
    expect(toRail).not.toBeNull();
    expect(toRail.getAttribute("data-frame-enabled")).toBe("false");
    expect(toRail.textContent).toContain("Move to right rail");
    expect(surfaceIdsInTree(current().state.regions.right.tree)).toContain(idsByName.nel);
  });

  // (Operator, item 4): a tab elsewhere tabs into main deliberately,
  // beside main's one thing, from its own menu.
  it("a tab in the right rail: Open as tab in main adds it beside main's one thing", async () => {
    const { current, idsByName } = mountRightRailTabs(["Von", "nel"]);
    const mainBefore = current().state.regions.main.activeSurfaceId!;
    fireEvent.contextMenu(screen.getByRole("tab", { name: /nel/i }));
    const menu = await screen.findByRole("menu");
    const asTab = menu.querySelector<HTMLElement>('[data-frame-action="open-as-tab-in-main"]');
    expect(asTab).not.toBeNull();
    expect(asTab!.getAttribute("data-frame-enabled")).toBe("true");
    expect(asTab!.textContent).toContain("Open as tab in main");
    fireEvent.click(asTab!);
    const state = current().state;
    expect(surfaceIdsInTree(state.regions.right.tree)).not.toContain(idsByName.nel);
    expect(surfaceIdsInTree(state.regions.main.tree)).toEqual([mainBefore, idsByName.nel]);
    expect(state.surfaces[idsByName.nel!]?.tabbedIn).toBe(true);
  });

  it("never opens a menu for a clipped/scrolled-off tab, mismatched elementFromPoint, Session, +, or empty strip", () => {
    const names = ["Von", "Observer", "nel", "intern", "scout"] as const;
    mountRightRailTabs(names);

    const strip = document.querySelector<HTMLElement>(".lens-header-side-tabs")!;
    const vonTab = screen.getByRole("tab", { name: /Von/i });
    const integratorTab = screen.getByRole("tab", { name: /Observer/i });
    const nelTab = screen.getByRole("tab", { name: /nel/i });
    // The ⓘ Brief tab is only in the strip while a chat owns the main window.
    const sessionTab = screen.queryByRole("tab", { name: "Session" });
    const addButton = screen.getByRole("button", { name: "New pane" });

    mockRect(strip, { left: 200, top: 0, width: 220, height: 36 });
    mockRect(vonTab, { left: 100, top: 4, width: 70, height: 28 }); // clipped completely left of strip
    mockRect(integratorTab, { left: 175, top: 4, width: 70, height: 28 }); // partially clipped: visible [200..245]
    mockRect(nelTab, { left: 250, top: 4, width: 70, height: 28 }); // fully visible [250..320]

    // 1. Clipped Von coordinates -> must NOT open Von's menu.
    fireEvent.contextMenu(vonTab, { clientX: 140, clientY: 16 });
    expect(screen.queryByRole("menu")).toBeNull();

    // 2. Clipped left portion of partially scrolled Author (x=190 < strip.left=200) -> must NOT open.
    fireEvent.contextMenu(integratorTab, { clientX: 190, clientY: 16 });
    expect(screen.queryByRole("menu")).toBeNull();

    // 3. Ghost trigger: event dispatched on Von with coordinates inside nel -> must NOT open Von or nel.
    fireEvent.contextMenu(vonTab, { clientX: 280, clientY: 16 });
    expect(screen.queryByRole("menu")).toBeNull();

    // 4. Overlapping hit area: elementFromPoint at nel's coords returns Von instead -> must NOT open.
    Object.defineProperty(document, "elementFromPoint", {
      configurable: true,
      value: () => vonTab,
    });
    fireEvent.contextMenu(nelTab, { clientX: 280, clientY: 16 });
    expect(screen.queryByRole("menu")).toBeNull();

    // 5. Non-pane strip controls and empty strip space -> must NOT open.
    Object.defineProperty(document, "elementFromPoint", {
      configurable: true,
      value: () => strip,
    });
    if (sessionTab) fireEvent.contextMenu(sessionTab, { clientX: 210, clientY: 16 });
    expect(screen.queryByRole("menu")).toBeNull();
    fireEvent.contextMenu(addButton, { clientX: 405, clientY: 16 });
    expect(screen.queryByRole("menu")).toBeNull();
    fireEvent.contextMenu(strip, { clientX: 380, clientY: 16 });
    expect(screen.queryByRole("menu")).toBeNull();

    // 6. Valid hit on visible nel -> opens nel's menu (never Von's).
    Object.defineProperty(document, "elementFromPoint", {
      configurable: true,
      value: () => nelTab,
    });
    fireEvent.contextMenu(nelTab, { clientX: 280, clientY: 16 });
    const menu = screen.getByRole("menu");
    expect(menu.textContent).toMatch(/nel\s*·\s*in the right rail/i);
    expect(menu.textContent).not.toMatch(/Von/i);
  });

  it("keeps the + New pane button outside the scrollable tab strip as a pinned sibling", () => {
    mountRightRailTabs(["Von", "Observer", "nel", "intern"]);
    const tabArea = document.querySelector<HTMLElement>(".lens-header-side-tab-area")!;
    const strip = tabArea.querySelector<HTMLElement>(".lens-header-side-tabs")!;
    const addButton = screen.getByTestId("header-add-pane");
    expect(tabArea.contains(addButton)).toBe(true);
    expect(strip.contains(addButton)).toBe(false);
    expect(addButton.classList.contains("u-shrink-0")).toBe(true);
  });
});
