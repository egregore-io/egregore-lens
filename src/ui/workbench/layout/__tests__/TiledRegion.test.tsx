import { test } from "vitest";
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import type { LayoutPort } from "@/ports";
import {
  buildChromeContract,
  DEFAULT_HEADER_CHROME,
  regionChromeForWorkbenchChrome,
} from "@/ui/workbench/contracts";
import {
  createDefaultLayout,
  createIdFactory,
  focusSurface,
  openSurface,
  restoreRegion,
  splitSurface,
  type WorkbenchLayoutState,
} from "@/ui/workbench/protocol";
import { RailStripSeat } from "@/ui/workbench/frame/SurfaceFrameRailSeat";
import { TiledRegion } from "../TiledRegion";
import { RegionFrame } from "../RegionFrame";
import { FloatingSurfaceLayer } from "../FloatingSurfaceLayer";

const renderContext = {
  frame: "tile" as const,
  header: DEFAULT_HEADER_CHROME,
  regionId: "main" as const,
  safeAreaClassName: DEFAULT_HEADER_CHROME.safeAreaClassName,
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
  };
}

test("TiledRegion renders every leaf surface and a split handle for a split", () => {
  const ids = createIdFactory();
  let state = createDefaultLayout(ids);
  state = splitSurface(
    state,
    state.activeSurfaceId,
    "row",
    { kind: "chat", sessionId: "s2", title: "Second Chat" },
    ids,
  ).state;
  const port = mockPort(state);

  const markup = renderToStaticMarkup(
    <TiledRegion
      renderContext={renderContext}
      node={state.regions.main.tree!}
      port={port}
      renderSurface={(s) => <div data-body={s.id}>{s.title}</div>}
      activeSurfaceId={state.activeSurfaceId}
    />,
  );

  assert.ok(markup.includes("New conversation"), "root chat surface rendered");
  assert.ok(markup.includes("Second Chat"), "secondary chat surface rendered");
  assert.ok(markup.includes('role="separator"'), "split handle rendered");
  assert.ok(markup.includes("lens-tile-split-row"), "row split direction applied");
});

test("locked root chat draws no close (the frame's menu greys it with why)", () => {
  const ids = createIdFactory();
  const state = createDefaultLayout(ids);
  const port = mockPort(state);
  const markup = renderToStaticMarkup(
    <TiledRegion
      renderContext={renderContext}
      node={state.regions.main.tree!}
      port={port}
      renderSurface={(s) => s.title}
      activeSurfaceId={state.activeSurfaceId}
    />,
  );
  assert.ok(!markup.includes('data-frame-action="close"'), "no close affordance for locked surface");
});

test("RegionFrame renders nothing for a closed region", () => {
  const ids = createIdFactory();
  const state = createDefaultLayout(ids);
  const closed: WorkbenchLayoutState = {
    ...state,
    regions: {
      ...state.regions,
      bottom: { ...state.regions.bottom, mode: "closed", tree: null },
    },
  };
  const markup = renderToStaticMarkup(
    <RegionFrame
      header={DEFAULT_HEADER_CHROME}
      region={closed.regions.bottom}
      port={mockPort(closed)}
      renderSurface={(s) => s.title}
    />,
  );
  assert.equal(markup, "", "closed region renders empty");
});

test("a lone right-rail tile leaves its row to the tab strip seat (v23: no second row)", () => {
  const ids = createIdFactory();
  const state = restoreRegion(createDefaultLayout(ids), "right", ids);
  const chrome = buildChromeContract({ layout: state });
  const markup = renderToStaticMarkup(
    <RegionFrame
      chrome={regionChromeForWorkbenchChrome(chrome, "right", "tile-frame")}
      header={chrome.header}
      region={state.regions.right}
      port={mockPort(state)}
      renderSurface={(s) => <div>{s.title} body</div>}
    />,
  );

  assert.ok(!markup.includes('data-surface-frame-row="rail"'));
  assert.ok(markup.includes('data-frame-seat="header"'));
  assert.ok(markup.includes("lens-region-header-offset"));
  assert.ok(!markup.includes("data-frame-title"));
  assert.ok(markup.includes("Files body"));
});

test("tabbed right region renders the active tab surface", () => {
  const ids = createIdFactory();
  let state = restoreRegion(createDefaultLayout(ids), "right", ids);
  // Context is no longer in the default stack; join it as a tab the way
  // the context-cycle chip does.
  const opened = openSurface(
    state,
    { kind: "context", title: "Context", placement: "tab", regionAffinity: "right" },
    ids,
  );
  state = opened.state;
  const contextId = opened.surfaceId;
  assert.ok(contextId);
  state = focusSurface(state, contextId);

  const markup = renderToStaticMarkup(
    <RegionFrame
      header={DEFAULT_HEADER_CHROME}
      region={state.regions.right}
      port={mockPort(state)}
      renderSurface={(s) => <div>{s.title} body</div>}
    />,
  );

  assert.ok(markup.includes("Context body"));
  assert.ok(!markup.includes("Files body"));
  // The active tab's controls are seated in the tab strip (app header), not the tile.
  assert.ok(!markup.includes('aria-label="Expand"'));
});

// (replaces "a lone main surface seats its row in the app header"):
// every work-area pane, alone or split, draws its own tab strip and then its
// row in the tile (main design); nothing is seated in the app header any more.
// (Operator: "by default tabs don't show on main"): a lone main pane
// draws its own row in the tile and no tab strip.
test("a lone main pane draws its own row in the tile, and no tab strip", () => {
  const ids = createIdFactory();
  const state = createDefaultLayout(ids);
  const markup = renderToStaticMarkup(
    <RegionFrame
      header={DEFAULT_HEADER_CHROME}
      region={state.regions.main}
      port={mockPort(state)}
      renderSurface={(s) => <div>{s.title} body</div>}
    />,
  );

  assert.ok(markup.includes('data-frame-seat="tile"'));
  assert.ok(!markup.includes('data-frame-seat="header"'));
  assert.ok(!markup.includes("data-pane-tabs="));
  assert.ok(!markup.includes('role="tablist"'));
  assert.ok(markup.includes("data-surface-frame-row"));
  assert.ok(markup.includes("New conversation body"));
});

test("right expanded surface wears the same frame, offering Restore", () => {
  const ids = createIdFactory();
  const state = createDefaultLayout(ids);
  const files = openSurface(
    state,
    {
      kind: "files",
      title: "Files",
      closePolicy: "close-region-if-last",
      regionAffinity: "right",
      placement: "tab",
    },
    ids,
  );
  const restoredRight = restoreRegion(files.state, "right", ids);
  const maximized: WorkbenchLayoutState = {
    ...restoredRight,
    maximized: {
      surfaceId: files.surfaceId,
      regionId: "right",
      restore: {
        tree: restoredRight.regions.right.tree,
        activeSurfaceId: files.surfaceId,
      },
    },
  };
  const chrome = buildChromeContract({ layout: maximized });

  const pane = renderToStaticMarkup(
    <RegionFrame
      chrome={regionChromeForWorkbenchChrome(chrome, "right", "tile-frame")}
      header={chrome.header}
      region={maximized.regions.right}
      port={mockPort(maximized)}
      renderSurface={() => <div>Files body</div>}
    />,
  );
  // Its one row is at the end of the rail's tab strip.
  assert.ok(pane.includes("lens-tile-maximized-layer"));
  assert.ok(!pane.includes("data-surface-frame-row"));
  const strip = renderToStaticMarkup(<RailStripSeat port={mockPort(maximized)} />);
  assert.ok(strip.includes('data-surface-frame-row="rail"'));
  assert.ok(strip.includes('aria-label="Restore"'));
  assert.ok(pane.includes("Files body"));
});

test("floating surface layer passes floating frame render context", () => {
  const ids = createIdFactory();
  const state = createDefaultLayout(ids);
  const surfaceId = state.activeSurfaceId;
  const floating: WorkbenchLayoutState = {
    ...state,
    floating: [
      {
        id: "float-chat",
        ref: { type: "surface", surfaceId },
        bounds: { x: 0, y: 0, width: 320, height: 240 },
        state: "normal",
        zIndex: 10,
      },
    ],
  };
  const chrome = buildChromeContract({ layout: floating });

  const markup = renderToStaticMarkup(
    <FloatingSurfaceLayer
      chrome={chrome}
      port={mockPort(floating)}
      renderSurface={(_surface, context) => (
        <div data-frame={context.frame}>{context.regionId}</div>
      )}
    />,
  );

  assert.ok(markup.includes('data-frame="floating"'));
  assert.ok(markup.includes("main"));
});
