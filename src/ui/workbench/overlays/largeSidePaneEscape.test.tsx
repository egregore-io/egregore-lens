// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { flushSync } from "react-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createTestRuntime, LensRuntimeProvider } from "@/runtime";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { LayoutStoreProvider, useLayoutPort } from "@/stores/workbench/layout";
import { getRailShellState, resetRailShellForTests, setRailShellMode, setRailShellNarrowForTests } from "@/stores/workbench/railShell";
import { buildChromeContract, buildRailContract, createUnavailableCapabilities } from "@/ui/workbench/contracts";
import { createDefaultLayout, createIdFactory, openSurface } from "@/ui/workbench/protocol";
import { TiledLayout } from "@/ui/workbench/layout/TiledLayout";
import { OverlayHost } from "./OverlayHost";
import { registerFloatingEscapeDismissal } from "./escapeCoordinator";

beforeEach(() => vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} }));
afterEach(() => { cleanup(); resetRailShellForTests(); vi.unstubAllGlobals(); });

function Pane() {
  const [naming, setNaming] = useState(true);
  return <>
    <input aria-label="Plain field" />
    <input aria-label="Field that uses it" onKeyDown={(event) => { if (event.key === "Escape") event.preventDefault(); }} />
    {naming ? <input aria-label="Field that goes away" onKeyDown={(event) => { if (event.key === "Escape") flushSync(() => setNaming(false)); }} /> : null}
    <div data-lens-terminal-input=""><textarea aria-label="Terminal" /></div>
    <div role="dialog" aria-label="Small dialog"><button type="button">In a dialog</button></div>
  </>;
}

function mount(large: "side" | "main") {
  const ids = createIdFactory();
  const side = openSurface(createDefaultLayout(ids), {
    kind: "files", title: "Files", regionAffinity: "right", placement: "tab", cardinality: 1,
  }, ids);
  const rail = buildRailContract({
    id: "left", label: "Workspace", header: buildChromeContract({ layout: side.state }).header, controls: "none",
    capabilities: createUnavailableCapabilities(),
    composition: {
      kind: "single", paneChrome: "none", backdrop: "full-rail",
      pane: { surfaceId: "projects", contributionId: "projects", kind: "projects", title: "Workspace" },
    },
  });
  let layout!: ReturnType<typeof useLayoutPort>;
  function Workbench() {
    layout = useLayoutPort();
    return <>
      <TiledLayout port={layout} railContract={rail} renderRailPane={() => <input aria-label="Field in the left rail" />} renderSurface={(surface) => surface.id === side.surfaceId ? <Pane /> : <div />} />
      <OverlayHost />
      <input aria-label="Field beside the pane" />
    </>;
  }
  render(
    <LensRuntimeProvider runtime={createTestRuntime()}>
      <WorkbenchEngineProvider>
        <LayoutStoreProvider ephemeral initialLayout={side.state}><Workbench /></LayoutStoreProvider>
      </WorkbenchEngineProvider>
    </LensRuntimeProvider>,
  );
  act(() => layout.maximizeSurface(large === "side" ? side.surfaceId : layout.state.regions.main.activeSurfaceId!));
  return { isLarge: () => layout.state.maximized !== null, layout: () => layout };
}
const press = (target: Element = document.body, init = {}) => fireEvent.keyDown(target, { key: "Escape", ...init });
const field = (name: string) => screen.getByLabelText(name);

it("goes back to the small size", () => {
  const pane = mount("side");
  press();
  expect(pane.isLarge()).toBe(false);
});

it("goes back from a field that has no use for Escape", () => {
  const pane = mount("side");
  press(field("Plain field"));
  expect(pane.isLarge()).toBe(false);
});

it.each(["Field that uses it", "Field that goes away", "Terminal", "Field beside the pane"])("leaves Escape to its user: %s", (name) => {
  const pane = mount("side");
  press(field(name));
  expect(pane.isLarge()).toBe(true);
});

it("leaves Escape to a dialog, to an input method, and to a floating pane above", () => {
  const pane = mount("side");
  press(screen.getByText("In a dialog"));
  press(document.body, { isComposing: true });
  const close = vi.fn();
  const release = registerFloatingEscapeDismissal(close);
  press();
  release();
  expect(close).toHaveBeenCalledOnce();
  expect(pane.isLarge()).toBe(true);
});

it("does nothing for a pane of the centre", () => {
  const pane = mount("main");
  press();
  expect(pane.isLarge()).toBe(true);
});

it("goes back from such a field also in a narrow window, and with the side panel closed around it", () => {
  let pane = mount("side");
  act(() => setRailShellNarrowForTests(true));
  press(field("Field that uses it"));
  press(field("Field that goes away"));
  press(field("Field beside the pane"));
  expect(pane.isLarge()).toBe(true);
  press(field("Plain field"));
  expect(pane.isLarge()).toBe(false);
  cleanup();
  resetRailShellForTests();
  pane = mount("side");
  act(() => pane.layout().closeRegion("right"));
  expect(pane.isLarge()).toBe(true);
  press(field("Plain field"));
  expect(pane.isLarge()).toBe(false);
});

it("closes the left rail that lies over it first, then goes back to the small size", () => {
  const pane = mount("side");
  act(() => setRailShellNarrowForTests(true));
  act(() => setRailShellMode("expanded"));
  expect(getRailShellState().peek).toBe(true);
  press(field("Terminal"));
  expect(getRailShellState().peek).toBe(true);
  press();
  expect(getRailShellState().peek).toBe(false);
  expect(pane.isLarge()).toBe(true);
  press();
  expect(pane.isLarge()).toBe(false);
});
