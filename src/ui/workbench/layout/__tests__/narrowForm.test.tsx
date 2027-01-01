// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createTestRuntime, LensRuntimeProvider } from "@/runtime";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { LayoutStoreProvider, useLayoutPort } from "@/stores/workbench/layout";
import { getRailShellState, resetRailShellForTests, setRailShellMode, setRailShellNarrowForTests } from "@/stores/workbench/railShell";
import { requestNarrowRightRailHide } from "@/stores/workbench/layout/narrowRightRail";
import { markNavDriven } from "@/ui/workbench/contracts/conformanceGate";
import { notifySurfaceOpenRequested } from "@/stores/workbench/layout/surfaceReveal";
import { setActiveViewSlotLocks } from "@/stores/workbench/layout/viewSlotLocks";
import { getPhoneFilesDrawer, closePhoneFilesDrawer, reopenPhoneFilesDrawer } from "@/stores/workbench/layout/phoneFilesDrawer";
import { openChatFileInRail } from "@/ui/workbench/routing/openChatFile";
import { usePaneActivationEvents } from "@/ui/workbench/routing/paneActivation";
import { revealPhoneFiles } from "@/ui/workbench/routing/openWorkspaceFilesPane";
import { createDefaultLayout, createIdFactory, openSurface, registerPaneContribution } from "@/ui/workbench/protocol";
import { useSurfaceFrameHotkeys } from "@/ui/workbench/frame/useSurfaceFrameHotkeys";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { TiledLayout } from "../TiledLayout";
import {
  buildChromeContract,
  buildRailContract,
  createUnavailableCapabilities,
} from "@/ui/workbench/contracts";

// X-001: a narrow window must collapse the rails instead of clipping them.
// The right rail steps aside while narrow and only comes back (as an overlay)
// when something new is opened into it; the saved layout is never changed.

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  resetRailShellForTests();
});
afterEach(() => {
  cleanup();
  setActiveViewSlotLocks({});
  delete document.documentElement.dataset.lensMobile;
  resetRailShellForTests();
  vi.unstubAllGlobals();
});

function mount(hotkeys = false) {
  const ids = createIdFactory();
  const logs = openSurface(createDefaultLayout(ids), {
    kind: "logs", title: "Logs A", regionAffinity: "right", placement: "tab",
  }, ids);
  let layout!: ReturnType<typeof useLayoutPort>;
  function Hotkeys() {
    useSurfaceFrameHotkeys(useLayoutPort());
    return null;
  }
  function Workbench() {
    layout = useLayoutPort();
    usePaneActivationEvents();
    return <>
      {hotkeys ? <Hotkeys /> : null}
      <TiledLayout port={layout} renderSurface={(surface) => <div>{surface.title}</div>} />
    </>;
  }
  const view = render(
    <LensRuntimeProvider runtime={createTestRuntime()}>
      <WorkbenchEngineProvider>
        <LayoutStoreProvider ephemeral initialLayout={logs.state}>
          <Workbench />
        </LayoutStoreProvider>
      </WorkbenchEngineProvider>
    </LensRuntimeProvider>,
  );
  return {
    view,
    get layout() { return layout; },
    // The right rail as shown: a stepped-aside rail stays mounted, hidden.
    side: () => view.container.querySelector<HTMLElement>(".lens-tiled-side:not([hidden])"),
    stashed: () => view.container.querySelector<HTMLElement>(".lens-tiled-side[hidden]"),
  };
}

it("a phone shows Files full screen and returns to chat without a right rail or tab strip", () => {
  document.documentElement.dataset.lensMobile = "1";
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  setRailShellNarrowForTests(true);
  const harness = mount();
  const root = harness.view.container;
  const chat = harness.layout.state.regions.main.activeSurfaceId!;
  act(() => {
    harness.layout.openSurface({ kind: "files", title: "Files", regionAffinity: "right", placement: "tab" });
  });
  const files = harness.layout.state.regions.right.activeSurfaceId!;
  const pages = () => root.querySelectorAll(".lens-tiled-main:not([hidden])");
  expect(harness.side()).toBeNull();
  expect(pages()).toHaveLength(1);
  expect(pages()[0]?.textContent).toContain("Files");
  expect(root.querySelector(".lens-narrow-rail-header")).toBeNull();
  act(() => harness.layout.focusSurface(chat));
  expect(pages()).toHaveLength(1);
  expect(pages()[0]?.textContent).toContain("New conversation");
  expect(harness.layout.state.surfaces[files]).toBeDefined();
  expect(root.querySelector(".lens-pane-tabs")).toBeNull();
  expect(root.querySelector("[data-frame-general]")).toBeNull();
  // Re-selecting this exact chat from the roster does not change the main ID.
  act(() => setRailShellMode("expanded"));
  expect(getRailShellState().peek).toBe(true);
  act(() => notifySurfaceOpenRequested({ surfaceId: chat }));
  expect(getRailShellState().peek).toBe(false);
});

it.each(["floating", "bottom"])("an existing %s Files pane fills the phone without window controls or a chat underneath", (seat) => {
  document.documentElement.dataset.lensMobile = "1";
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  const harness = mount(true);
  const root = harness.view.container;
  const chat = harness.layout.state.regions.main.activeSurfaceId!;
  let id = "";
  act(() => {
    id = seat === "floating"
      ? harness.layout.openFloatingSurface({ kind: "files", title: "Files", regionAffinity: "right" })
      : harness.layout.openSurface({ kind: "files", title: "Files", regionAffinity: "bottom" });
  });
  const page = () => root.querySelectorAll(".lens-tiled-main:not([hidden])");
  expect(root.querySelector("[data-floating-overlay], .lens-tiled-dock, [data-frame-general]")).toBeNull();
  expect(page()).toHaveLength(1);
  expect(page()[0]?.textContent).toContain("Files");
  expect(page()[0]?.textContent).not.toContain("New conversation");
  act(() => harness.layout.focusSurface(chat));
  expect(page()[0]?.textContent).toContain("New conversation");
  act(() => revealPhoneFiles(harness.layout));
  expect(harness.layout.state.activeSurfaceId).toBe(id);
  expect(harness.layout.state.regions.right.activeSurfaceId).toBe(id);
  expect(page()).toHaveLength(1);
  expect(page()[0]?.textContent).toContain("Files");
  fireEvent.keyDown(window, { key: "k", ctrlKey: true });
  fireEvent.keyDown(window, { key: "f", ctrlKey: true });
  expect(harness.layout.state.floating).toHaveLength(0);
});

it("the Files button shows a full page when the right rail is locked closed", () => {
  document.documentElement.dataset.lensMobile = "1";
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  const harness = mount();
  setActiveViewSlotLocks({ right: { mode: "locked-closed" } });
  act(() => harness.layout.closeRegion("right"));
  act(() => revealPhoneFiles(harness.layout));
  const root = harness.view.container;
  expect(harness.layout.state.regions.right.mode).toBe("closed");
  expect(harness.layout.state.floating).toHaveLength(0);
  expect(root.querySelector("[data-floating-overlay], [data-frame-general]")).toBeNull();
  expect(root.querySelector(".lens-tiled-main:not([hidden])")?.textContent).toContain("Files");
});

it("a chat file redirects into the right Files drawer, while the Files tab fills the phone", () => {
  registerPaneContribution({ id: "files", title: "Files", kind: "native", cardinality: 1, Render: () => null });
  document.documentElement.dataset.lensMobile = "1";
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  const harness = mount();
  const root = harness.view.container;
  const chat = root.querySelector<HTMLElement>(".lens-tiled-main")!;
  act(() => { expect(openChatFileInRail("/repo/README.md")).toBe(true); });
  const id = harness.layout.state.regions.right.activeSurfaceId!;
  const files = root.querySelector<HTMLElement>('[data-region="right-wrap"]')!;
  expect(harness.layout.state.surfaces[id]?.params?.filesMode).toBe("edit");
  expect(files.hasAttribute("data-phone-files-drawer")).toBe(true);
  expect(files.querySelector(".lens-surface-frame-row")).toBeNull();
  expect(files.querySelector("[data-frame-general]")).toBeNull();
  expect(chat.hidden).toBe(false);
  expect(files.hidden).toBe(false);
  expect(getPhoneFilesDrawer()).toBe(id);
  const editor = files.querySelector(".lens-tile-slot");
  expect(editor).toBeTruthy();
  act(() => closePhoneFilesDrawer());
  expect(getPhoneFilesDrawer()).toBeNull();
  expect(files.hidden).toBe(true);
  expect(harness.layout.state.activeSurfaceId).toBe(harness.layout.state.regions.main.activeSurfaceId);
  expect(reopenPhoneFilesDrawer(harness.layout, "retired")).toBe(false);
  act(() => { expect(reopenPhoneFilesDrawer(harness.layout, id)).toBe(true); });
  expect(getPhoneFilesDrawer()).toBe(id);
  expect(files.hidden).toBe(false);
  expect(chat.hidden).toBe(false);
  expect(files.querySelector(".lens-tile-slot")).toBe(editor);
  act(() => revealPhoneFiles(harness.layout));
  expect(files.hasAttribute("data-phone-files-drawer")).toBe(false);
  // A page has neither the head of the drawer nor a row of its own: its name stands in the head of the phone.
  expect(files.querySelector(".lens-files-drawer-head, .lens-surface-frame-row")).toBeNull();
  expect(chat.hidden).toBe(true);
  expect(files.hidden).toBe(false);
  expect(harness.layout.state.regions.right.activeSurfaceId).toBe(id);
  expect(files.querySelector(".lens-tile-slot")).toBe(editor);
  expect(getPhoneFilesDrawer()).toBeNull();
  act(() => harness.layout.focusSurface(harness.layout.state.regions.main.activeSurfaceId!));
  act(() => { expect(openChatFileInRail("/repo/second.md")).toBe(true); });
  expect(getPhoneFilesDrawer()).toBe(id);
  expect(chat.hidden).toBe(false);
  fireEvent.keyDown(window, { key: "Escape" });
  expect(files.hidden).toBe(true);
  expect(getPhoneFilesDrawer()).toBeNull();
});

it("the Files grip expands on a left drag, ignores a cancelled drag and dismisses to the right", () => {
  registerPaneContribution({ id: "files", title: "Files", kind: "native", cardinality: 1, Render: () => null });
  document.documentElement.dataset.lensMobile = "1";
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("PointerEvent", MouseEvent);
  const { view } = mount();
  act(() => { expect(openChatFileInRail("/repo/README.md")).toBe(true); });
  const grip = view.getByRole("button", { name: "Expand Files drawer" });
  fireEvent.pointerDown(grip, { clientX: 80 });
  fireEvent.pointerMove(grip, { clientX: 15 });
  fireEvent.pointerUp(grip, { clientX: 15 });
  expect(grip.getAttribute("aria-expanded")).toBe("true");
  fireEvent.pointerDown(grip, { clientX: 10 });
  fireEvent.pointerMove(grip, { clientX: 95 });
  fireEvent.pointerCancel(grip);
  expect(getPhoneFilesDrawer()).toBeTruthy();
  fireEvent.pointerDown(grip, { clientX: 10 });
  fireEvent.pointerMove(grip, { clientX: 95 });
  fireEvent.pointerUp(grip, { clientX: 95 });
  expect(getPhoneFilesDrawer()).toBeNull();
  expect(grip.isConnected).toBe(false);
});

it("the Files header and grip dismiss after 25% width or a flick, with Close and scrim alternatives", () => {
  registerPaneContribution({ id: "files", title: "Files", kind: "native", cardinality: 1, Render: () => null });
  document.documentElement.dataset.lensMobile = "1";
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("PointerEvent", MouseEvent);
  const { view } = mount();
  const open = () => act(() => { expect(openChatFileInRail("/repo/README.md")).toBe(true); });
  open();
  const drawer = view.getByRole("region", { name: "Files drawer" });
  vi.spyOn(drawer, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 400, 720));
  const drag = (element: HTMLElement, dx: number, ms: number) => {
    const pointer = (type: string, x: number, t: number) => {
      const event = new MouseEvent(type, { bubbles: true, clientX: x });
      Object.defineProperty(event, "timeStamp", { value: t });
      fireEvent(element, event);
    };
    pointer("pointerdown", 80, 1000);
    pointer("pointermove", 80 + dx, 1000 + ms);
    pointer("pointerup", 80 + dx, 1000 + ms);
  };
  const header = () => drawer.querySelector<HTMLElement>(".lens-files-drawer-head")!;
  const grip = view.getByRole("button", { name: "Expand Files drawer" });
  drag(grip, 99, 500);
  expect(getPhoneFilesDrawer()).toBeTruthy();
  drag(header(), -55, 250);
  expect(grip.getAttribute("aria-expanded")).toBe("true");
  drag(header(), 100, 500);
  expect(getPhoneFilesDrawer()).toBeNull();
  open();
  drag(header(), 40, 40);
  expect(getPhoneFilesDrawer()).toBeNull();
  open();
  fireEvent.click(view.getByRole("button", { name: "Close Files drawer" }));
  expect(getPhoneFilesDrawer()).toBeNull();
  open();
  fireEvent.click(view.container.querySelector(".lens-files-scrim")!);
  expect(getPhoneFilesDrawer()).toBeNull();
});

it("shows the right rail in flow when the window is wide", () => {
  const { side } = mount();
  expect(side()).not.toBeNull();
  expect(side()?.dataset.narrowOverlay).toBeUndefined();
});

it("steps the right rail aside when the window turns narrow, and restores it after", () => {
  const harness = mount();
  act(() => setRailShellNarrowForTests(true));
  expect(harness.side()).toBeNull();
  expect(harness.layout.state.regions.right.mode).toBe("open");
  act(() => setRailShellNarrowForTests(false));
  expect(harness.side()).not.toBeNull();
  expect(harness.side()?.dataset.narrowOverlay).toBeUndefined();
});

it("brings the right rail back as an overlay when a pane is opened into it while narrow", () => {
  const harness = mount();
  act(() => setRailShellNarrowForTests(true));
  expect(harness.side()).toBeNull();
  act(() => {
    harness.layout.openSurface({ kind: "terminal", title: "Terminal B", regionAffinity: "right", placement: "tab" });
  });
  expect(harness.side()?.dataset.narrowOverlay).toBe("true");

  // Esc puts it aside again without closing the region.
  act(() => { fireEvent.keyDown(window, { key: "Escape" }); });
  expect(harness.side()).toBeNull();
  expect(harness.layout.state.regions.right.mode).toBe("open");
});

it("Ctrl+W after narrowing cannot close a stashed right pane", () => {
  const harness = mount(true);
  const right = harness.layout.state.regions.right.activeSurfaceId!;
  act(() => harness.layout.focusSurface(right));
  expect(harness.layout.state.activeSurfaceId).toBe(right);
  act(() => setRailShellNarrowForTests(true));
  expect(harness.stashed()).not.toBeNull();

  // A hidden and inert pane cannot own DOM focus; the body is the keyboard's fallback.
  fireEvent.keyDown(document.body, { key: "w", ctrlKey: true });
  expect(harness.layout.state.surfaces[right]).toBeDefined();
});

it("a hidden rail does not reserve its former in-flow header width", async () => {
  const rect = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this.matches(".lens-tiled-root")) return new DOMRect(0, 0, 736, 500);
    if (this.matches(".lens-tiled-side") && !this.hidden) return new DOMRect(520, 0, 216, 500);
    return new DOMRect();
  });
  const width = () =>
    harnessRef?.view.container.querySelector<HTMLElement>(".lens-app-header")?.style.getPropertyValue("--side-panel-width-px")
    || harnessRef?.side()?.style.getPropertyValue("--side-panel-width-px")
    || "";
  let harnessRef: ReturnType<typeof mount> | null = null;
  try {
    harnessRef = mount();
    await waitFor(() => expect(parseInt(width(), 10)).toBeGreaterThanOrEqual(216));
    act(() => setRailShellNarrowForTests(true));
    expect(harnessRef.stashed()).not.toBeNull();
    await waitFor(() => expect(width() || "0px").toBe("0px"));
    expect(document.documentElement.style.getPropertyValue("--side-panel-width-px")).toBe("");
  } finally {
    rect.mockRestore();
  }
});

it("a pane that was large when the window turned narrow is still on screen once it is small", () => {
  const harness = mount();
  act(() => harness.layout.maximizeSurface(harness.layout.state.regions.right.activeSurfaceId!));
  act(() => setRailShellNarrowForTests(true));
  act(() => harness.layout.restoreMaximizedSurface());
  expect(harness.side()?.dataset.narrowOverlay).toBe("true");
});

it("dismisses the right overlay on a press outside it", () => {
  const harness = mount();
  act(() => setRailShellNarrowForTests(true));
  act(() => {
    harness.layout.openSurface({ kind: "terminal", title: "Terminal B", regionAffinity: "right", placement: "tab" });
  });
  const overlay = harness.side();
  expect(overlay?.dataset.narrowOverlay).toBe("true");
  act(() => { fireEvent.pointerDown(overlay!); });
  expect(harness.side()?.dataset.narrowOverlay).toBe("true");
  act(() => { fireEvent.pointerDown(document.body); });
  expect(harness.side()).toBeNull();
});

it("reveals the same right pane again on an explicit open after Escape", () => {
  const harness = mount();
  act(() => setRailShellNarrowForTests(true));
  const input = { kind: "terminal", title: "Terminal B", regionAffinity: "right", placement: "tab" } as const;
  let surfaceId = "";
  act(() => { surfaceId = harness.layout.openSurface(input); });
  expect(harness.side()?.dataset.narrowOverlay).toBe("true");
  fireEvent.keyDown(window, { key: "Escape" });
  expect(harness.side()).toBeNull();
  act(() => { harness.layout.openSurface({ ...input, surfaceId }); });
  expect(harness.layout.state.regions.right.activeSurfaceId).toBe(surfaceId);
  expect(harness.side()?.dataset.narrowOverlay).toBe("true");
});

it("keeps a stepped-aside rail mounted (hidden, inert) and hands the active pane back to main on dismissal", () => {
  const harness = mount();
  act(() => setRailShellNarrowForTests(true));
  let surfaceId = "";
  act(() => {
    surfaceId = harness.layout.openSurface({ kind: "terminal", title: "Terminal B", regionAffinity: "right", placement: "tab" });
  });
  act(() => harness.layout.focusSurface(surfaceId));
  expect(harness.layout.state.activeSurfaceId).toBe(surfaceId);
  fireEvent.keyDown(window, { key: "Escape" });
  const stashed = harness.stashed();
  expect(stashed).not.toBeNull();
  expect(stashed!.inert).toBe(true);
  expect(stashed!.textContent).toContain("Terminal B");
  expect(harness.layout.state.activeSurfaceId).toBe(harness.layout.state.regions.main.activeSurfaceId);
});

it("leaves Escape to a dialog that owns the keyboard while a narrow overlay is open", () => {
  const harness = mount();
  act(() => setRailShellNarrowForTests(true));
  act(() => {
    harness.layout.openSurface({ kind: "terminal", title: "Terminal B", regionAffinity: "right", placement: "tab" });
  });
  const dialog = document.createElement("div");
  dialog.setAttribute("role", "dialog");
  dialog.setAttribute("aria-modal", "true");
  const button = document.createElement("button");
  dialog.appendChild(button);
  document.body.appendChild(dialog);
  try {
    button.focus();
    fireEvent.keyDown(button, { key: "Escape" });
    expect(harness.side()?.dataset.narrowOverlay).toBe("true");
  } finally {
    dialog.remove();
  }
});

it("does not dismiss a narrow overlay on an Escape used by an IME composition", () => {
  const harness = mount();
  act(() => setRailShellNarrowForTests(true));
  act(() => {
    harness.layout.openSurface({ kind: "terminal", title: "Terminal B", regionAffinity: "right", placement: "tab" });
  });
  expect(harness.side()?.dataset.narrowOverlay).toBe("true");
  fireEvent.keyDown(window, { key: "Escape", isComposing: true });
  expect(harness.side()?.dataset.narrowOverlay).toBe("true");
});

it("widens the right rail while two of its panes sit side by side, and only then", () => {
  const harness = mount();
  const sideFlex = () => harness.side()?.style.flex ?? "";
  const base = sideFlex();
  const right = harness.layout.state.regions.right;
  expect(base).toBe(`0 0 ${right.size * 100}%`);
  act(() => {
    harness.layout.splitSurface(right.activeSurfaceId!, "row", { kind: "terminal", title: "Terminal B", regionAffinity: "right" });
  });
  expect(harness.side()?.dataset.railPair).toBe("row");
  expect(sideFlex()).toBe(`0 0 ${Math.min(right.size * 1.75, 0.58) * 100}%`);
  // The saved size is unchanged.
  expect(harness.layout.state.regions.right.size).toBe(right.size);
});

it("does not widen the right rail for panes stacked one above the other", () => {
  const harness = mount();
  const right = harness.layout.state.regions.right;
  act(() => {
    harness.layout.splitSurface(right.activeSurfaceId!, "column", { kind: "terminal", title: "Terminal B", regionAffinity: "right" });
  });
  expect(harness.side()?.dataset.railPair).toBeUndefined();
  expect(harness.side()?.style.flex).toBe(`0 0 ${right.size * 100}%`);
});

it("stacks both narrow overlays above the app header and below tooltips, toasts, floating panes, dialogs and popovers", () => {
  // Real Chromium hit-testing is in Reviewer's gate repro; this pins the order the
  // fix relies on: header 50 < overlay < tooltip 60 (and so the rest).
  const plates = readFileSync(resolve(__dirname, "../plates.css"), "utf8");
  const shell = readFileSync(resolve(__dirname, "../../../../app/styles/shell-base.css"), "utf8");
  const tokens = readFileSync(resolve(__dirname, "../../../design/foundations/tokens.css"), "utf8");
  const zOf = (css: string, selector: string) => {
    const at = css.indexOf(selector);
    expect(at, selector).toBeGreaterThanOrEqual(0);
    const rule = css.slice(at, css.indexOf("}", at));
    return Number(/z-index:\s*(\d+)/.exec(rule)?.[1]);
  };
  const header = zOf(shell, "--lens-header-side-width: var(--side-panel-width-px, 0px);");
  const token = (name: string) => Number(new RegExp(`${name}:\\s*(\\d+)`).exec(tokens + shell)?.[1]);
  for (const selector of [
    '.lens-tiled-root > .lens-tiled-rail[data-narrow-overlay="true"]',
    '.lens-tiled-content-row > .lens-tiled-side[data-narrow-overlay="true"]',
  ]) {
    const z = zOf(plates, selector);
    expect(z, selector).toBeGreaterThan(header);
    for (const above of ["--lens-z-tooltip", "--lens-z-toast", "--lens-z-floating", "--lens-z-modal", "--lens-z-popover"]) {
      expect(z, `${selector} below ${above}`).toBeLessThan(token(above));
    }
  }
});

it("lets presses through the app header's empty edge slots (hotfix: the left rail's Projects button was covered)", () => {
  // The edge slots keep a rail-wide box over the top of the left rail while
  // their controls live in the title bar; only content still in them takes
  // presses. Pinned on the stylesheet (jsdom has no hit-testing).
  const plates = readFileSync(resolve(__dirname, "../plates.css"), "utf8");
  const rule = (selector: string) => {
    const at = plates.indexOf(`${selector} {`);
    expect(at, selector).toBeGreaterThanOrEqual(0);
    return plates.slice(at, plates.indexOf("}", at));
  };
  expect(rule(".lens-app-shell .lens-app-header .lens-header-edge-slot")).toMatch(/pointer-events:\s*none/);
  expect(rule(".lens-app-shell .lens-app-header .lens-header-edge-slot > *")).toMatch(/pointer-events:\s*auto/);
});

it("keeps settings_nav in-flow from 900px up and hides the rail under 900px so the top switcher takes over", () => {
  let compact = false;
  const matchMediaMock = vi.fn().mockImplementation((query: string) => ({
    matches: query === "(max-width: 899px)" ? compact : false,
    media: query,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  vi.stubGlobal("matchMedia", matchMediaMock);

  const ids = createIdFactory();
  const base = createDefaultLayout(ids);
  const withSettingsLeft = {
    ...base,
    regions: {
      ...base.regions,
      left: { ...base.regions.left, mode: "open" as const },
    },
  };
  const chrome = buildChromeContract({ layout: withSettingsLeft });
  const settingsRailContract = buildRailContract({
    id: "left",
    label: "Settings",
    header: chrome.header,
    controls: "none",
    capabilities: createUnavailableCapabilities(),
    composition: {
      kind: "single",
      pane: {
        surfaceId: "settings_nav",
        contributionId: "settings_nav",
        kind: "settings",
        title: "Settings",
      },
      paneChrome: "none",
      backdrop: "full-rail",
    },
  });

  function Harness() {
    const layout = useLayoutPort();
    return (
      <TiledLayout
        port={layout}
        railContract={settingsRailContract}
        renderRailPane={() => <div>Settings Nav</div>}
        renderSurface={(surface) => <div>{surface.title}</div>}
      />
    );
  }

  // At 900px..999px: railShell.narrow is true, but settings_nav stays in-flow (no narrow overlay).
  act(() => setRailShellNarrowForTests(true));
  const wide900 = render(
    <LensRuntimeProvider runtime={createTestRuntime()}>
      <WorkbenchEngineProvider>
        <LayoutStoreProvider ephemeral initialLayout={withSettingsLeft}>
          <Harness />
        </LayoutStoreProvider>
      </WorkbenchEngineProvider>
    </LensRuntimeProvider>,
  );
  const rail900 = wide900.container.querySelector<HTMLElement>(".lens-tiled-rail");
  expect(rail900).not.toBeNull();
  expect(rail900?.dataset.narrowOverlay).toBeUndefined();
  wide900.unmount();

  // Below 900px: settings_nav left rail and spacer are omitted completely.
  compact = true;
  const under900 = render(
    <LensRuntimeProvider runtime={createTestRuntime()}>
      <WorkbenchEngineProvider>
        <LayoutStoreProvider ephemeral initialLayout={withSettingsLeft}>
          <Harness />
        </LayoutStoreProvider>
      </WorkbenchEngineProvider>
    </LensRuntimeProvider>,
  );
  expect(under900.container.querySelector(".lens-tiled-rail")).toBeNull();
  expect(under900.container.querySelector(".lens-tiled-rail-spacer")).toBeNull();
});

it("Settings has the centre alone, opens a rail of its own, and gives the other tabs theirs back", () => {
  const harness = mount();
  const chat = harness.layout.state.regions.main.activeSurfaceId!;
  const logs = harness.layout.state.regions.right.activeSurfaceId!;
  const openSettings = () => act(() => { harness.layout.openTab!({ kind: "settings", title: "Settings", regionAffinity: "main", navProvenance: markNavDriven("to") }, { target: "main", asTab: true }); });
  const openPicker = () => act(() => {
    harness.layout.openSurface({ kind: "picker", title: "New pane", regionAffinity: "right", placement: "tab" });
    notifySurfaceOpenRequested({ regionId: "right" });
  });
  openSettings();
  expect(harness.side()).toBeNull();
  expect(harness.layout.state.regions.right.mode).toBe("open");
  openPicker();
  expect(harness.side()?.textContent).toContain("New pane");
  act(() => requestNarrowRightRailHide());
  expect(harness.side()).toBeNull();
  openPicker();
  act(() => harness.layout.focusSurface(chat));
  expect(harness.side()?.textContent).toContain("Logs A");
  expect(harness.layout.state.regions.right.activeSurfaceId).toBe(logs);
  expect(Object.values(harness.layout.state.surfaces).some(({ kind }) => kind === "picker")).toBe(false);
  // A rail that was shut is shut again.
  act(() => harness.layout.closeRegion("right"));
  openSettings();
  openPicker();
  expect(harness.side()?.textContent).toContain("New pane");
  act(() => harness.layout.focusSurface(chat));
  expect(harness.layout.state.regions.right.mode).toBe("closed");
});
