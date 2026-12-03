// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createTestRuntime, LensRuntimeProvider } from "@/runtime";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { LayoutStoreProvider, useLayoutPort } from "@/stores/workbench/layout";
import { resetRailShellForTests, setRailShellNarrowForTests } from "@/stores/workbench/railShell";
import { createDefaultLayout, createIdFactory, openSurface } from "@/ui/workbench/protocol";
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

it("R2 review: Ctrl+W after narrowing cannot close a stashed right pane", () => {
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

it("R2 review: a hidden rail does not reserve its former in-flow header width", () => {
  const rect = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this.matches(".lens-tiled-root")) return new DOMRect(0, 0, 736, 500);
    if (this.matches(".lens-tiled-side") && !this.hidden) return new DOMRect(520, 0, 216, 500);
    return new DOMRect();
  });
  const width = () => document.documentElement.style.getPropertyValue("--side-panel-width-px");
  try {
    const harness = mount();
    expect(parseInt(width(), 10)).toBeGreaterThanOrEqual(216);
    act(() => setRailShellNarrowForTests(true));
    expect(harness.stashed()).not.toBeNull();
    expect(width()).toBe("0px");
  } finally {
    rect.mockRestore();
    document.documentElement.style.removeProperty("--side-panel-width-px");
  }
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
  // Real Chromium hit-testing is in Bob's gate repro; this pins the order the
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
