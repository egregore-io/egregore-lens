/**
 * Guard: workbench frames render NO exit control.
 *
 * The user leaves a takeover / exclusively-claimed region via the nav Back
 * button (the single canonical exit). Frames must NEVER draw their own exit
 * affordance, even when the composition contract carries an `exit`. This guards
 * against the stray per-region "Exit" buttons regressing back in. The `exit`
 * still lives on the contract (the conformance gate requires it and nav Back
 * resolves it to deactivate) — it is simply never rendered as a button.
 */

import { test, describe, vi } from "vitest";
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import {
  buildRailContract,
  createUnavailableCapabilities,
  type RailCompositionMode,
  resolveRegionExit,
  type RegionExit,
  type RegionExitPorts,
  buildChromeContract,
  regionChromeForWorkbenchChrome,
} from "@/ui/workbench/contracts";
import {
  createDefaultLayout,
  createIdFactory,
  type WorkbenchLayoutState,
} from "@/ui/workbench/protocol";
import type { LayoutPort } from "@/ports";
import { RegionFrame } from "../RegionFrame";
import { RailFrame } from "../RailFrame";

const capabilities = createUnavailableCapabilities("test");

const header = {
  mode: "overlay" as const,
  insetBlockStart: "48px",
  safeAreaClassName: "lens-header-offset",
};

function mockPort(state: WorkbenchLayoutState): LayoutPort {
  const noop = () => {};
  return {
    state,
    focusSurface: noop,
    restoreLayout: noop,
    openSurface: () => "",
    updateSurfaceParams: noop,
    convertSurface: () => "",
    replaceRegionSurface: () => "",
    splitSurface: () => "",
    closeSurface: noop,
    moveSurface: noop,
    resizeSplit: noop,
    maximizeSurface: noop,
    restoreMaximizedSurface: noop,
    openRegion: noop,
    closeRegion: noop,
    cleanTransientRegions: noop,
    collapseRegion: noop,
    restoreRegion: noop,
    resizeRegion: noop,
    floatSurface: noop,
    openFloatingSurface: () => "",
    focusFloatingSurface: noop,
    moveFloatingOverlay: noop,
    closeFloatingSurface: noop,
    dockFloatingSurface: noop,
    snapSurface: noop,
    openNativeSurfaceWindow: async () => {},
  };
}

const deactivateExit: RegionExit = {
  kind: "deactivate-view",
  viewId: "coding",
};

const noExitControl = (markup: string) =>
  !markup.includes("region-exit") && !markup.includes('aria-label="Exit"');

describe("frames render no exit control", () => {
  test("RailFrame renders NO exit button even when the contract carries an exit", () => {
    const composition: RailCompositionMode = {
      kind: "single",
      pane: { surfaceId: "project-files", title: "Files" },
      paneChrome: "none",
      backdrop: "full-rail",
    };
    const contract = buildRailContract({
      id: "left",
      label: "Rail",
      composition,
      header,
      capabilities,
      exit: deactivateExit,
    });

    const markup = renderToStaticMarkup(
      <RailFrame contract={contract}>
        <div>rail body</div>
      </RailFrame>,
    );

    assert.ok(
      noExitControl(markup),
      `RailFrame must not render an exit control. Snippet: ${markup.slice(0, 300)}`,
    );
  });

  test("RegionFrame renders NO exit button", () => {
    const ids = createIdFactory();
    const state = createDefaultLayout(ids);
    const port = mockPort(state);
    const chrome = buildChromeContract({ layout: state });
    const mainChrome = regionChromeForWorkbenchChrome(chrome, "main", "tile-frame");

    const markup = renderToStaticMarkup(
      <RegionFrame
        chrome={mainChrome}
        header={header}
        region={state.regions.main}
        port={port}
        renderSurface={() => <div>body</div>}
      />,
    );

    assert.ok(noExitControl(markup), "RegionFrame must not render an exit control");
  });
});

describe("exit contract resolver (used by nav Back, not by any rendered button)", () => {
  test("resolveRegionExit dispatches the deactivate-view port when invoked", () => {
    const deactivateView = vi.fn();
    const ports: RegionExitPorts = {
      deactivateView,
      closeSurface: vi.fn(),
      replaceRegionSurface: vi.fn(),
      openSurface: vi.fn(),
    };
    resolveRegionExit(deactivateExit, ports)();
    assert.equal(deactivateView.mock.calls.length, 1);
    assert.equal(deactivateView.mock.calls[0]?.[0], "coding");
  });
});
