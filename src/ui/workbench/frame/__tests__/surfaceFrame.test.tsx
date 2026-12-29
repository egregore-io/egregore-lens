// @vitest-environment jsdom
/**
 * The ONE surface frame (docs/contracts/surface-frame.md): the general header
 * is the same in every placement by policy, hidden at rest and shown on hover
 * or keyboard focus; the individual items a surface declares render in every
 * placement; a popped-out surface closes back to where it came from; no dock
 * control exists; the left rail is not framed.
 *
 * jsdom cannot compute :hover, so the reveal rules are pinned on the shipped
 * stylesheet; tests/browser/surface-frame-layout.mjs proves them in Chromium.
 */
import { RailStripSeat } from "@/ui/workbench/frame/SurfaceFrameRailSeat";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { X } from "lucide-react";
import postcss, { type Rule } from "postcss";
import { useMemo } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { LayoutPort } from "@/ports";
import {
  createDefaultLayout,
  createIdFactory,
  floatSurface,
  openSurface,
  restoreRegion,
  splitSurface,
  type WorkbenchLayoutState,
} from "@/ui/workbench/protocol";
import { ContextMenu, ContextMenuTrigger } from "@/ui/design/primitives";
import { DEFAULT_HEADER_CHROME, buildChromeContract } from "@/ui/workbench/contracts";
import { TiledRegion } from "@/ui/workbench/layout/TiledRegion";
import { FloatingSurfaceLayer } from "@/ui/workbench/layout/FloatingSurfaceLayer";
import { RailRegion } from "@/ui/workbench/layout/RailRegion";
import { SurfaceFrameRailSeat } from "../SurfaceFrameRailSeat";
import { SurfaceFrame } from "../SurfaceFrame";
import { SurfaceFrameContextMenuContent, SurfaceFrameRow } from "../SurfaceFrameRow";
import type { SurfaceFrameAction } from "../surfaceFrameActions";
import { TileRowExtrasContext } from "../tileRowExtras";
import { buildEscapeCoordinator } from "@/ui/workbench/overlays/escapeCoordinator";
import {
  resetSurfaceHeadersForTest,
  useSurfaceHeader,
  type SurfaceHeaderDeclaration,
  type SurfaceHeaderItem,
} from "../surfaceHeader";

afterEach(() => {
  cleanup();
  resetSurfaceHeadersForTest();
});

function mockPort(state: WorkbenchLayoutState): LayoutPort {
  const noop = () => {};
  return {
    state,
    focusSurface: vi.fn(),
    restoreLayout: noop,
    openSurface: () => "",
    updateSurfaceParams: noop,
    convertSurface: () => "",
    replaceRegionSurface: () => "",
    splitSurface: vi.fn(() => ""),
    closeSurface: vi.fn(),
    moveSurface: vi.fn(),
    resizeSplit: noop,
    maximizeSurface: vi.fn(),
    restoreMaximizedSurface: vi.fn(),
    openRegion: noop,
    closeRegion: noop,
    cleanTransientRegions: noop,
    collapseRegion: noop,
    restoreRegion: noop,
    resizeRegion: noop,
    floatSurface: vi.fn(),
    openFloatingSurface: () => "",
    focusFloatingSurface: noop,
    moveFloatingOverlay: noop,
    closeFloatingSurface: vi.fn(),
    dockFloatingSurface: vi.fn(),
    snapSurface: vi.fn(),
  };
}

const renderContext = (regionId: "main" | "right") => ({
  frame: "tile" as const,
  header: DEFAULT_HEADER_CHROME,
  regionId,
  safeAreaClassName: "",
});

/** A surface that declares its own items through the API. */
function DeclaringSurface({ id }: { id: string }) {
  const decl = useMemo<SurfaceHeaderDeclaration>(
    () => ({
      identity: { title: `Declared ${id}` },
      items: [
        { id: "state", label: "working", state: "2m", tone: "positive" },
        { id: "edit", label: "Edit", kind: "tool", display: "icon", onSelect: () => {} },
      ],
      link: `link-${id}`,
    }),
    [id],
  );
  useSurfaceHeader(decl);
  return <div data-body={id}>body {id}</div>;
}

function layoutWith(): { state: WorkbenchLayoutState; ids: ReturnType<typeof createIdFactory> } {
  const ids = createIdFactory();
  return { state: createDefaultLayout(ids), ids };
}

function general(row: HTMLElement) {
  return row.querySelector<HTMLElement>("[data-frame-general]");
}

function generalLabels(row: HTMLElement): string[] {
  const zone = general(row);
  return zone ? [...zone.querySelectorAll("button")].map((b) => b.getAttribute("data-frame-action") ?? "") : [];
}

describe("the general header: same controls in every placement, by policy", () => {
  it("a split pane in main draws its own row: split right, expand, pop out, more, close", () => {
    const { ids } = layoutWith();
    let { state } = layoutWith();
    state = splitSurface(state, state.activeSurfaceId, "row", { kind: "chat", sessionId: "s2", title: "Second" }, ids).state;
    const port = mockPort(state);
    render(
      <TiledRegion
        renderContext={renderContext("main")}
        node={state.regions.main.tree!}
        port={port}
        renderSurface={(s) => <DeclaringSurface id={s.id} />}
        activeSurfaceId={state.activeSurfaceId}
      />,
    );
    const rows = [...document.querySelectorAll<HTMLElement>('[data-surface-frame-row="split"]')];
    expect(rows).toHaveLength(2);
    // The root chat is locked (no close in the menu, none drawn); its copy closes.
    // capsule order: split right, expand, pop out, ⋯, close.
    // The locked main lane cannot float (no Pop out) and has no Close.
    expect(rows.map(generalLabels)).toEqual([["split-right", "expand", "more"], ["split-right", "expand", "pop-out", "more", "close"]]);
  });

  // (main design; replaces "alone in main, the tile draws no row: the app header seat
  // draws it"): every work-area pane draws its own tab strip and then its own row, alone
  // or split. The general controls stay the same by policy.
  // (Operator: "by default tabs don't show on main"): alone in main the
  // pane shows its one thing: no tab strip, its own row first.
  it("alone in main, the tile draws no tab strip, only its own row, with the same general controls", () => {
    const { state } = layoutWith();
    const port = mockPort(state);
    const { container } = render(
      <TiledRegion
        renderContext={renderContext("main")}
        node={state.regions.main.tree!}
        port={port}
        renderSurface={(s) => <DeclaringSurface id={s.id} />}
        activeSurfaceId={state.activeSurfaceId}
      />,
    );
    expect(container.querySelector('[data-frame-seat="header"]')).toBeNull();
    const strip = container.querySelector<HTMLElement>("[data-pane-tabs]");
    const row = container.querySelector<HTMLElement>("[data-surface-frame-row]");
    expect(strip).toBeNull();
    expect(row).not.toBeNull();
    expect(row!.dataset.surfaceFrameRow).toBe("main");
    // The main lane is locked: close is neither drawn nor in the menu.
    // The last centre tile cannot float, so Pop out is left out of its capsule.
    expect(generalLabels(row!)).toEqual(["split-right", "expand", "more"]);
  });

  it("a right-rail tab draws split right, expand, pop out, more, close", () => {
    const ids = createIdFactory();
    let state = createDefaultLayout(ids);
    state = openSurface(state, { kind: "files", title: "Files", regionAffinity: "right", placement: "tab" }, ids).state;
    state = restoreRegion(state, "right", ids);
    const port = mockPort(state);
    const railSurface = state.surfaces[state.regions.right.activeSurfaceId!]!;
    render(
      <>
        <TiledRegion
          renderContext={renderContext("right")}
          node={state.regions.right.tree!}
          port={port}
          renderSurface={(s) => <DeclaringSurface id={s.id} />}
          activeSurfaceId={state.regions.right.activeSurfaceId}
        />
        {/* The app header seats a lone rail pane's row at the end of the tab strip. */}
        <SurfaceFrameRailSeat surface={railSurface} port={port} />
      </>,
    );
    // B-074: the tab strip is the rail's header; the pane draws no second row.
    expect(document.querySelector('[data-surface-frame="rail"] [data-surface-frame-row]')).toBeNull();
    const row = document.querySelector<HTMLElement>('[data-seat="rail-strip"]')!;
    expect(row.dataset.surfaceFrameRow).toBe("rail");
    expect(row.querySelector("[data-frame-identity]")).toBeNull();
    expect(generalLabels(row)).toEqual(["split-right", "expand", "pop-out", "more", "close"]);
  });

  it("remounts the scrollable body when switching surfaces in the same leaf so scrollTop never leaks", () => {
    const ids = createIdFactory();
    let state = createDefaultLayout(ids);
    const first = openSurface(state, { kind: "files", title: "Files", regionAffinity: "right", placement: "tab" }, ids);
    const second = openSurface(first.state, { kind: "picker", title: "New pane", regionAffinity: "right", placement: "tab" }, ids);
    state = restoreRegion(second.state, "right", ids);
    const port = mockPort(state);
    const view = render(
      <TiledRegion
        renderContext={renderContext("right")}
        node={state.regions.right.tree!}
        port={port}
        renderSurface={(s) => <DeclaringSurface id={s.id} />}
        activeSurfaceId={first.surfaceId}
      />,
    );
    const firstBody = view.container.querySelector<HTMLElement>(".lens-surface-frame-body")!;
    firstBody.scrollTop = 140;

    view.rerender(
      <TiledRegion
        renderContext={renderContext("right")}
        node={state.regions.right.tree!}
        port={port}
        renderSurface={(s) => <DeclaringSurface id={s.id} />}
        activeSurfaceId={second.surfaceId}
      />,
    );
    const secondBody = view.container.querySelector<HTMLElement>(".lens-surface-frame-body")!;
    expect(secondBody).not.toBe(firstBody);
    expect(secondBody.scrollTop).toBe(0);
  });

  it("expanded, the same frame offers Restore", () => {
    const ids = createIdFactory();
    let state = createDefaultLayout(ids);
    state = openSurface(state, { kind: "files", title: "Files", regionAffinity: "right", placement: "tab" }, ids).state;
    state = restoreRegion(state, "right", ids);
    const filesId = state.regions.right.activeSurfaceId!;
    state = { ...state, maximized: { surfaceId: filesId, regionId: "right", restore: null } as never };
    const port = mockPort(state);
    render(
      <>
        <RailStripSeat port={port} />
        <TiledRegion
          renderContext={renderContext("right")}
          node={state.regions.right.tree!}
          port={port}
          renderSurface={(s) => <DeclaringSurface id={s.id} />}
          activeSurfaceId={filesId}
        />
      </>,
    );
    const restore = screen.getByRole("button", { name: "Restore" });
    fireEvent.click(restore);
    expect(port.restoreMaximizedSurface).toHaveBeenCalled();
  });

  it("popped out: offers More (dock menu) and Close, and closing (or Esc) puts it back where it came from", async () => {
    const ids = createIdFactory();
    let state = createDefaultLayout(ids);
    state = openSurface(state, { kind: "files", title: "Files", regionAffinity: "right", placement: "tab" }, ids).state;
    state = restoreRegion(state, "right", ids);
    const filesId = state.regions.right.activeSurfaceId!;
    state = floatSurface(state, filesId, ids);
    const overlay = state.floating[0]!;
    const port = mockPort(state);
    render(
      <FloatingSurfaceLayer
        chrome={buildChromeContract({ layout: state })}
        port={port}
        renderSurface={(s) => <DeclaringSurface id={s.id} />}
      />,
    );
    const row = document.querySelector<HTMLElement>('[data-surface-frame-row="overlay"]')!;
    expect(generalLabels(row)).toEqual(["more", "close"]);
    expect(row.dataset.generalVisible).toBe("true");
    fireEvent.click(within(row).getByRole("button", { name: /close/i }));
    expect(port.dockFloatingSurface).toHaveBeenCalledWith(overlay.id, "right");
    fireEvent.keyDown(screen.getByText(`body ${filesId}`), { key: "Escape" });
    expect(port.dockFloatingSurface).toHaveBeenCalledTimes(2);
    expect(port.closeFloatingSurface).not.toHaveBeenCalled();
  });

  it("its own window: identity and items, no general controls", () => {
    render(
      <SurfaceFrame frameKey="w1" placement="window" title="T-156" policy={() => ({ placement: "window", title: "T-156", handlers: {} })}>
        <DeclaringSurface id="w1" />
      </SurfaceFrame>,
    );
    const row = document.querySelector<HTMLElement>('[data-surface-frame-row="window"]')!;
    expect(general(row)).toBeNull();
    expect(within(row).getByText("Declared w1")).toBeTruthy();
  });

  it("floating overlays expose Dock left/right/center/bottom in More menu while modal overlays stay Close-only", async () => {
    const ids = createIdFactory();
    let state = createDefaultLayout(ids);
    state = openSurface(state, { kind: "files", title: "Files", regionAffinity: "right", placement: "tab" }, ids).state;
    state = restoreRegion(state, "right", ids);
    const floated = floatSurface(state, state.regions.right.activeSurfaceId!, ids);
    const floatPort = mockPort(floated);
    render(
      <>
        <FloatingSurfaceLayer
          chrome={buildChromeContract({ layout: floated })}
          port={floatPort}
          renderSurface={(s) => <DeclaringSurface id={`${s.id}-float`} />}
        />
        <SurfaceFrame
          frameKey="modal-popup"
          placement="overlay"
          title="Ticket modal"
          generalAlwaysVisible
          policy={() => ({ placement: "overlay", title: "Ticket modal", handlers: { close: vi.fn() } })}
        >
          <div>modal body</div>
        </SurfaceFrame>
      </>,
    );
    const modalRow = document.querySelector<HTMLElement>('[data-frame-shortcut-owner="modal-popup"] [data-surface-frame-row="overlay"]')!;
    expect(generalLabels(modalRow)).toEqual(["close"]);

    const floatRow = document.querySelector<HTMLElement>('[data-floating-overlay] [data-surface-frame-row="overlay"]')!;
    const more = within(floatRow).getByRole("button", { name: /^More for/ });
    fireEvent.keyDown(more, { key: "Enter" });
    const menu = await screen.findByRole("menu");
    for (const label of ["Dock left", "Dock right", "Move to center", "Dock bottom"]) {
      expect(within(menu).getByRole("menuitem", { name: new RegExp(label) })).toBeTruthy();
    }
  });
});

describe("the individual part: declared items render in every placement", () => {
  it("in a split pane, a rail tab, an overlay and a window", () => {
    const ids = createIdFactory();
    let state = createDefaultLayout(ids);
    state = openSurface(state, { kind: "files", title: "Files", regionAffinity: "right", placement: "tab" }, ids).state;
    state = restoreRegion(state, "right", ids);
    const railId = state.regions.right.activeSurfaceId!;
    let split = splitSurface(state, state.regions.main.activeSurfaceId!, "row", { kind: "chat", sessionId: "s2", title: "Second" }, ids).state;
    const floated = floatSurface(split, railId, ids);
    render(
      <>
        <TiledRegion renderContext={renderContext("main")} node={split.regions.main.tree!} port={mockPort(split)}
          renderSurface={(s) => <DeclaringSurface id={s.id} />} activeSurfaceId={split.activeSurfaceId} />
        <TiledRegion renderContext={renderContext("right")} node={state.regions.right.tree!} port={mockPort(state)}
          renderSurface={(s) => <DeclaringSurface id={s.id} />} activeSurfaceId={railId} />
        <SurfaceFrameRailSeat surface={state.surfaces[railId]!} port={mockPort(state)} />
        <FloatingSurfaceLayer chrome={buildChromeContract({ layout: floated })} port={mockPort(floated)}
          renderSurface={(s) => <DeclaringSurface id={s.id} />} />
        <SurfaceFrame frameKey="win" placement="window" title="Win" policy={() => ({ placement: "window", title: "Win", handlers: {} })}>
          <DeclaringSurface id="win" />
        </SurfaceFrame>
      </>,
    );
    split = split;
    const rows = [...document.querySelectorAll<HTMLElement>("[data-surface-frame-row]")];
    const placements = new Set(rows.map((row) => row.dataset.surfaceFrameRow));
    expect(placements).toEqual(new Set(["split", "rail", "overlay", "window"]));
    expect(rows.some(row => row.hasAttribute("data-frame-tabbed"))).toBe(true);
    for (const row of rows) {
      const state = row.querySelector<HTMLElement>('[data-frame-item="state"]');
      expect(state, row.dataset.surfaceFrameRow).not.toBeNull();
      expect(state!.textContent).toContain("working");
      expect(row.querySelector('[data-frame-item="edit"][data-kind="tool"]')).not.toBeNull();
      // A tabbed pane uses the selected tab as its only title.
      if (row.hasAttribute("data-frame-tabbed")) {
        expect(row.querySelector('[data-surface-tab][data-active="true"]')).toBeTruthy();
        expect(row.querySelector("[data-frame-title]")).toBeNull();
      } else if (row.dataset.seat !== "rail-strip") {
        expect(row.querySelector("[data-frame-title]")!.textContent).toMatch(/^Declared /);
      }
    }
  });

  // story 1 retired the app header seat (SurfaceFrameHeaderSeat): the
  // pane draws its own row, and the shell's row extras (identity fallback,
  // right-zone controls) reach it through TileRowExtrasContext. Same two
  // properties, re-targeted to the pane row.
  it("a declaration wins over the shell's identity fallback in the pane row", () => {
    const { state } = layoutWith();
    const port = mockPort(state);
    render(
      <TileRowExtrasContext.Provider value={{ identityFallback: () => <span>fallback</span> }}>
        <TiledRegion renderContext={renderContext("main")} node={state.regions.main.tree!} port={port}
          renderSurface={(s) => <DeclaringSurface id={s.id} />} activeSurfaceId={state.activeSurfaceId} />
      </TileRowExtrasContext.Provider>,
    );
    const row = document.querySelector<HTMLElement>("[data-surface-frame-row]")!;
    expect(within(row).getByText(`Declared ${state.activeSurfaceId}`)).toBeTruthy();
    expect(within(row).queryByText("fallback")).toBeNull();
    expect(row.querySelector('[data-frame-item="state"]')).not.toBeNull();
  });

  it("without a declaration the pane row keeps the shell's title seat and right-zone controls", () => {
    const { state } = layoutWith();
    render(
      <TileRowExtrasContext.Provider
        value={{
          identityFallback: () => <span>legacy title</span>,
          extraTools: () => <span>legacy controls</span>,
        }}
      >
        <TiledRegion renderContext={renderContext("main")} node={state.regions.main.tree!} port={mockPort(state)}
          renderSurface={(s) => <div data-body={s.id}>body</div>} activeSurfaceId={state.activeSurfaceId} />
      </TileRowExtrasContext.Provider>,
    );
    const row = document.querySelector<HTMLElement>("[data-surface-frame-row]")!;
    expect(within(row).getByText("legacy title")).toBeTruthy();
    expect(within(row).getByText("legacy controls")).toBeTruthy();
  });
});

describe("keyboard reachability", () => {
  it("general controls are real buttons with names, and the menu lists the available shortcuts", async () => {
    const ids = createIdFactory();
    let state = createDefaultLayout(ids);
    state = openSurface(state, { kind: "files", title: "Files", regionAffinity: "right", placement: "tab" }, ids).state;
    state = restoreRegion(state, "right", ids);
    const port = mockPort(state);
    render(
      <>
        <TiledRegion renderContext={renderContext("right")} node={state.regions.right.tree!} port={port}
          renderSurface={(s) => <DeclaringSurface id={s.id} />} activeSurfaceId={state.regions.right.activeSurfaceId} />
        <SurfaceFrameRailSeat surface={state.surfaces[state.regions.right.activeSurfaceId!]!} port={port} />
      </>,
    );
    const row = document.querySelector<HTMLElement>('[data-surface-frame-row="rail"]')!;
    for (const button of general(row)!.querySelectorAll("button")) {
      expect(button.tabIndex).not.toBe(-1);
      expect(button.getAttribute("aria-label")).toBeTruthy();
    }
    expect(within(row).getByRole("button", { name: "Expand" }).title).toContain("Ctrl+K Ctrl+M");
    const more = within(row).getByRole("button", { name: /^More for/ });
    fireEvent.keyDown(more, { key: "Enter" });
    const menu = await screen.findByRole("menu");
    const text = menu.textContent ?? "";
    for (const key of ["Ctrl+K Ctrl+M", "Ctrl+\\", "Ctrl+Shift+\\", "Ctrl+K Ctrl+T", "Ctrl+K Ctrl+F", "Ctrl+K Ctrl+L", "Ctrl+W"]) {
      expect(text, key).toContain(key);
    }
    expect(within(menu).getByRole("menuitem", { name: /Open in its own window/ })).toBeTruthy();
    expect(text).not.toMatch(/dock/i);
    // The button, which holds the title, names the menu; no row of it repeats the title.
    expect(screen.getByRole("menu", { name: /^More for Declared / })).toBe(menu);
    expect(text).not.toContain("Declared");
  });
});

describe("the menu says only what can be done now", () => {
  const action = (id: SurfaceFrameAction["id"], group: SurfaceFrameAction["group"], enabled: boolean): SurfaceFrameAction => ({
    id, key: id, label: `Do ${id}`, icon: X, enabled, inRow: false, group, run: vi.fn(),
    ...(enabled ? {} : { reason: `why not ${id}` }),
  });
  const openMenu = async (actions: SurfaceFrameAction[], items: SurfaceHeaderItem[] = []) => {
    render(
      <ContextMenu>
        <ContextMenuTrigger>the tab</ContextMenuTrigger>
        <SurfaceFrameContextMenuContent surfaceId="s1" title="Harbour" actions={actions} items={items} />
      </ContextMenu>,
    );
    fireEvent.contextMenu(screen.getByText("the tab"));
    return screen.queryByRole("menu");
  };
  /** The rows in order, a separator as "-". */
  const rowsOf = (menu: HTMLElement) =>
    [...menu.querySelectorAll('[role="menuitem"], [role="separator"]')].map((row) =>
      row.getAttribute("role") === "separator" ? "-" : row.getAttribute("data-frame-action") ?? row.getAttribute("data-frame-menu-item"));

  it("leaves out an action that is not enabled, and its reason", async () => {
    const menu = (await openMenu([action("expand", 0, true), action("copy-link", 2, false), action("close", 3, true)]))!;
    expect(rowsOf(menu)).toEqual(["expand", "-", "close"]);
    expect(menu.textContent).not.toMatch(/why not/);
    expect(menu.getAttribute("aria-label")).toBe("Harbour");
  });

  it("draws no separator first, last or twice, whichever groups are left out", async () => {
    const groups = [action("expand", 0, true), action("move-to-main", 1, true), action("copy-link", 2, true), action("close", 3, true)];
    for (let mask = 1; mask < 16; mask += 1) {
      const menu = (await openMenu(groups.map((one, at) => ({ ...one, enabled: Boolean(mask & (1 << at)) }))))!;
      const rows = rowsOf(menu);
      const kept = groups.filter((_, at) => mask & (1 << at)).map((one) => one.id);
      expect(rows, String(mask)).toEqual(kept.flatMap((id, at) => (at ? ["-", id] : [id])));
      cleanup();
    }
  });

  it("leaves out the surface's own item that cannot be used now, without a separator in its place", async () => {
    const item = (id: string, disabled?: string): SurfaceHeaderItem => ({ id, label: id, tabMenu: true, onSelect: () => {}, disabled });
    const menu = (await openMenu([action("close", 3, true)], [item("rename", "not yours")]))!;
    expect(rowsOf(menu)).toEqual(["close"]);
    cleanup();
    expect(rowsOf((await openMenu([action("close", 3, true)], [item("rename")]))!)).toEqual(["rename", "-", "close"]);
  });

  it("opens no empty plate when nothing can be done", async () => {
    expect(await openMenu([action("close", 3, false)])).toBeNull();
  });

  const drawRow = (actions: SurfaceFrameAction[]) => {
    render(<SurfaceFrameRow surfaceId="s1" placement="main" title="Harbour" decl={null} actions={actions} menuActions={actions} />);
    return screen.queryByRole("button", { name: "More for Harbour" });
  };

  it("shows no More when the menu would be empty", () => {
    expect(drawRow([action("expand", 0, false), action("close", 3, false)])).toBeNull();
  });

  it("gives the focus back to More after Escape", async () => {
    const more = drawRow([action("expand", 0, false), action("close", 3, true)])!;
    more.focus();
    fireEvent.keyDown(more, { key: "Enter" });
    expect(rowsOf(await screen.findByRole("menu"))).toEqual(["close"]);
    expect(more.getAttribute("aria-expanded")).toBe("true");
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => expect(document.activeElement).toBe(more));
    expect(screen.queryByRole("menu")).toBeNull();
    expect(more.getAttribute("aria-expanded")).toBe("false");
  });
});

describe("the left rail is not framed", () => {
  it("rail panes render with no frame row and no general controls", () => {
    const { container } = render(
      <RailRegion
        contract={{
          id: "left-rail",
          chrome: { safeAreaClassName: "", controls: "none", region: { styleVars: {} } },
          composition: { kind: "single", pane: { id: "projects", contributionId: "projects" }, paneChrome: "none" },
        } as never}
        renderPane={() => <div>left rail</div>}
      />,
    );
    expect(container.textContent).toContain("left rail");
    expect(container.querySelector("[data-surface-frame-row]")).toBeNull();
    expect(container.querySelector("[data-frame-general]")).toBeNull();
  });
});

// --- The stylesheet: hidden at rest, shown on hover or keyboard focus -------

const css = readFileSync(resolve(__dirname, "../surfaceFrame.css"), "utf8");
const root = postcss.parse(css);
type FoundRule = { selectors: string[]; decls: Map<string, string>; media: string | null };
function rules(): FoundRule[] {
  const found: FoundRule[] = [];
  root.walkRules((rule: Rule) => {
    const parent = rule.parent as { type?: string; name?: string; params?: string } | undefined;
    const media = parent?.type === "atrule" && parent.name === "media" ? String(parent.params) : null;
    const decls = new Map<string, string>();
    rule.walkDecls((decl) => void decls.set(decl.prop, decl.value));
    found.push({ selectors: rule.selectors.map((s) => s.replace(/\s+/g, " ").trim()), decls, media });
  });
  return found;
}
const GENERAL = ".lens-surface-frame-general";
const reveal = (media: RegExp | null = null) =>
  rules()
    .filter((r) => (media ? r.media !== null && media.test(r.media) : r.media === null))
    .filter((r) => r.decls.get("opacity") === "1")
    .flatMap((r) => r.selectors)
    .filter((s) => s.includes(GENERAL));

describe("general controls: the v23 corner capsule (folded dots at rest, opened at the corner)", () => {
  it("folds to the three dots at rest, keeping the controls in the layout (no display or visibility tricks)", () => {
    const base = rules().find((r) => r.media === null && r.selectors.includes(GENERAL))!;
    expect(base.decls.get("max-width")).toBe("22px");
    expect(Number(base.decls.get("opacity"))).toBeGreaterThan(0);
    expect(Number(base.decls.get("opacity"))).toBeLessThan(1);
    const morph = [...base.decls.entries()].find(([prop]) => prop.startsWith("trans"))?.[1] ?? "";
    expect(morph).toMatch(/max-width\s+420ms\s+cubic-bezier/);
    const dots = rules().find((r) => r.media === null && r.selectors.includes(`${GENERAL}::before`))!;
    expect(dots.decls.get("background")).toMatch(/radial-gradient/);
    const icons = rules().find((r) => r.media === null && r.selectors.includes(`${GENERAL} > *`))!;
    expect(icons.decls.get("opacity")).toBe("0");
    for (const r of rules()) {
      if (!r.selectors.some((s) => s.endsWith(GENERAL))) continue;
      expect(r.decls.get("display") ?? "").not.toBe("none");
      expect(r.decls.get("visibility")).toBeUndefined();
    }
  });

  it("opens only for the pointer at the corner, keyboard focus inside it, or its open menu", () => {
    // Each open state is written for the capsule and for its icons (` > *`).
    const selectors = [...new Set(reveal().map((selector) => selector.replace(/ > \*$/, "")))];
    expect(selectors.filter((selector) => selector.includes("hover"))).toEqual([`${GENERAL}:hover`]);
    expect(selectors).not.toContain(".lens-surface-frame-row:hover > .lens-surface-frame-general");
    expect(selectors).toContain(`${GENERAL}:focus-within`);
    expect(selectors).toContain('.lens-surface-frame-general[data-menu-open="true"]');
  });

  it("drops the morph for reduced motion", () => {
    const reduced = rules().filter((r) => /prefers-reduced-motion/.test(r.media ?? ""));
    expect(reduced.some((r) => r.selectors.includes(GENERAL) && r.decls.get("transition") === "none")).toBe(true);
  });

  it("never revealed just because the pane is active", () => {
    for (const selector of reveal()) expect(selector).not.toMatch(/active/);
  });

  it("always shown on touch", () => {
    expect(reveal(/hover:\s*none|pointer:\s*coarse/)).toContain(GENERAL);
  });

  it("the surface's own items are not hidden at rest (always shown, muted)", () => {
    for (const r of rules()) {
      if (!r.selectors.some((s) => /\.lens-surface-frame-item\b|\.lens-surface-frame-switch\b/.test(s))) continue;
      expect(r.decls.get("opacity") ?? "1", r.selectors.join(",")).not.toBe("0");
    }
  });

  it("menu layout keeps fixed action labels legible while ellipsising dynamic folded items, with keys in the normal font", () => {
    const menu = rules().find((r) => r.media === null && r.selectors.includes(".lens-surface-frame-menu"))!;
    const text = rules().find((r) => r.media === null && r.selectors.includes(".lens-surface-frame-menu-text"))!;
    const actionText = rules().find((r) => r.media === null && r.selectors.includes("[data-frame-action] > .lens-surface-frame-menu-text"))!;
    const key = rules().find((r) => r.media === null && r.selectors.includes(".lens-surface-frame-menu-key"))!;
    expect(menu.decls.get("max-width")).toBe("min(30rem, calc(100vw - 16px))");
    expect(text.decls.get("flex")).toBe("1 1 auto");
    expect(text.decls.get("text-overflow")).toBe("ellipsis");
    expect(text.decls.get("overflow")).toBe("hidden");
    expect(actionText.decls.get("flex")).toBe("1 0 auto");
    expect(key.decls.get("flex")).toBe("0 1 auto");
    expect(key.decls.get("text-overflow")).toBe("ellipsis");
    expect(key.decls.has("font-family")).toBe(false);
  });
});

// --- every pop-out keeps a visible × (desktop, narrow, phone, centre zone)

/** A surface that declares a centre zone (the row wraps its right side). */
function CenterSurface({ id }: { id: string }) {
  const decl = useMemo<SurfaceHeaderDeclaration>(
    () => ({
      identity: { title: `Centred ${id}` },
      items: [{ id: "mode", label: "Mode", kind: "center", onSelect: () => {} }],
    }),
    [id],
  );
  useSurfaceHeader(decl);
  return <div data-body={id}>body {id}</div>;
}

function floatedFiles() {
  const ids = createIdFactory();
  let state = createDefaultLayout(ids);
  state = openSurface(state, { kind: "files", title: "Files", regionAffinity: "right", placement: "tab" }, ids).state;
  state = restoreRegion(state, "right", ids);
  state = floatSurface(state, state.regions.right.activeSurfaceId!, ids);
  return { state, overlay: state.floating[0]!, port: mockPort(state) };
}

function renderFloating(center: boolean) {
  const { state, overlay, port } = floatedFiles();
  render(
    <FloatingSurfaceLayer
      chrome={buildChromeContract({ layout: state })}
      port={port}
      renderSurface={(s) => (center ? <CenterSurface id={s.id} /> : <DeclaringSurface id={s.id} />)}
    />,
  );
  const row = document.querySelector<HTMLElement>('[data-floating-overlay] [data-surface-frame-row="overlay"]')!;
  return { row, overlay, port };
}

function renderModalPopup(center: boolean) {
  const close = vi.fn();
  render(
    <SurfaceFrame
      frameKey="modal-popup"
      placement="overlay"
      title="T-1799"
      generalAlwaysVisible
      policy={() => ({ placement: "overlay", title: "T-1799", handlers: { close } })}
    >
      {center ? <CenterSurface id="modal-popup" /> : <DeclaringSurface id="modal-popup" />}
    </SurfaceFrame>,
  );
  const row = document.querySelector<HTMLElement>('[data-frame-shortcut-owner="modal-popup"] [data-surface-frame-row="overlay"]')!;
  return { row, close };
}

function expectVisibleClose(row: HTMLElement) {
  const zone = general(row)!;
  expect(zone).toBeTruthy();
  // Marked on the capsule itself: the centre zone's wrapper cannot hide it.
  expect(zone.dataset.alwaysVisible).toBe("true");
  const close = within(zone).getByRole("button", { name: "Close" });
  expect(close.tagName).toBe("BUTTON");
  return close;
}

function setRowWidth(width: number) {
  return vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    () => ({ width, height: 36, x: 0, y: 0, top: 0, left: 0, right: width, bottom: 36, toJSON: () => ({}) }) as DOMRect,
  );
}

describe("every pop-out shows a visible × and closes with × and Esc", () => {
  for (const center of [false, true]) {
    const zone = center ? "with a centre zone" : "without a centre zone";

    it(`desktop floating pop-out ${zone}: More and ×, shown at rest`, () => {
      const { row, overlay, port } = renderFloating(center);
      expect(Boolean(row.querySelector(".lens-surface-frame-zone-right [data-frame-general]"))).toBe(center);
      expect(generalLabels(row)).toEqual(["more", "close"]);
      fireEvent.click(expectVisibleClose(row));
      expect(port.dockFloatingSurface).toHaveBeenCalledWith(overlay.id, "right");
    });

    it(`desktop modal pop-up (the ticket) ${zone}: × only, shown at rest`, () => {
      const { row, close } = renderModalPopup(center);
      expect(generalLabels(row)).toEqual(["close"]);
      fireEvent.click(expectVisibleClose(row));
      expect(close).toHaveBeenCalledOnce();
    });
  }

  it("a narrow floating pop-out (≤440) folds its row tools into More but keeps ×", () => {
    const spy = setRowWidth(400);
    try {
      const { row, overlay, port } = renderFloating(true);
      expect(row.dataset.foldLevel).toBe("3");
      expect(generalLabels(row)).toEqual(["more", "close"]);
      fireEvent.click(expectVisibleClose(row));
      expect(port.dockFloatingSurface).toHaveBeenCalledWith(overlay.id, "right");
    } finally {
      spy.mockRestore();
    }
  });

  it("a narrow docked pane still folds × into More (only pop-outs pin it)", () => {
    const spy = setRowWidth(400);
    try {
      const { ids } = layoutWith();
      let { state } = layoutWith();
      state = splitSurface(state, state.activeSurfaceId, "row", { kind: "chat", sessionId: "s2", title: "Second" }, ids).state;
      render(
        <TiledRegion
          renderContext={renderContext("main")}
          node={state.regions.main.tree!}
          port={mockPort(state)}
          renderSurface={(s) => <DeclaringSurface id={s.id} />}
          activeSurfaceId={state.activeSurfaceId}
        />,
      );
      const rows = [...document.querySelectorAll<HTMLElement>('[data-surface-frame-row="split"]')];
      expect(rows).toHaveLength(2);
      expect(rows.map(generalLabels)).toEqual([["more"], ["more"]]);
    } finally {
      spy.mockRestore();
    }
  });

  describe("phone layout", () => {
    let restoreMatchMedia: (() => void) | null = null;
    beforeEach(() => {
      const original = window.matchMedia;
      window.matchMedia = ((query: string) => ({
        matches: true, media: query, onchange: null,
        addEventListener: () => {}, removeEventListener: () => {},
        addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false,
      })) as typeof window.matchMedia;
      document.documentElement.setAttribute("data-lens-mobile", "");
      document.documentElement.setAttribute("data-lens-phone", "");
      restoreMatchMedia = () => {
        window.matchMedia = original;
        document.documentElement.removeAttribute("data-lens-mobile");
        document.documentElement.removeAttribute("data-lens-phone");
      };
    });
    afterEach(() => {
      restoreMatchMedia?.();
      restoreMatchMedia = null;
    });

    for (const center of [false, true]) {
      const zone = center ? "with a centre zone" : "without a centre zone";
      it(`floating pop-out ${zone}: no window menu, but × stays`, () => {
        const { row, overlay, port } = renderFloating(center);
        expect(generalLabels(row)).toEqual(["close"]);
        fireEvent.click(expectVisibleClose(row));
        expect(port.dockFloatingSurface).toHaveBeenCalledWith(overlay.id, "right");
      });

      it(`modal pop-up (the ticket) ${zone}: ×`, () => {
        const { row, close } = renderModalPopup(center);
        expect(generalLabels(row)).toEqual(["close"]);
        fireEvent.click(expectVisibleClose(row));
        expect(close).toHaveBeenCalledOnce();
      });
    }
  });

  it("Esc closes the topmost pop-out, after an open More menu has taken the first Esc", async () => {
    const stop = buildEscapeCoordinator(window);
    try {
      const { row, overlay, port } = renderFloating(true);
      const more = within(row).getByRole("button", { name: /^More for/ });
      fireEvent.keyDown(more, { key: "Enter" });
      const menu = await screen.findByRole("menu");
      fireEvent.keyDown(menu, { key: "Escape" });
      expect(screen.queryByRole("menu")).toBeNull();
      expect(port.dockFloatingSurface).not.toHaveBeenCalled();
      fireEvent.keyDown(window, { key: "Escape" });
      expect(port.dockFloatingSurface).toHaveBeenCalledWith(overlay.id, "right");
    } finally {
      stop();
    }
  });

  it("Esc consumed by an inner control (an editor, a dialog) leaves the pop-out open", () => {
    const stop = buildEscapeCoordinator(window);
    try {
      const { port } = renderFloating(false);
      const consumed = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
      consumed.preventDefault();
      window.dispatchEvent(consumed);
      expect(port.dockFloatingSurface).not.toHaveBeenCalled();
    } finally {
      stop();
    }
  });

  it("the stylesheet shows a pop-out's capsule at rest by its own mark, and gives phone × a 44 px target", () => {
    const shown = '.lens-surface-frame-general[data-always-visible="true"]';
    expect(reveal()).toContain(shown);
    expect(reveal()).toContain(`${shown} > *`);
    // No reveal rule depends on the capsule being the row's direct child.
    for (const selector of reveal()) expect(selector).not.toMatch(/data-general-visible[^ ]*\] > \.lens-surface-frame-general/);
    const phoneAction = rules().find((r) => r.selectors.includes(`html[data-lens-phone] ${shown} > .lens-surface-frame-action`))!;
    expect(phoneAction.decls.get("width")).toBe("44px");
    expect(phoneAction.decls.get("height")).toBe("44px");
    const phoneCapsule = rules().find((r) => r.selectors.includes(`html[data-lens-phone] ${shown}`))!;
    expect(phoneCapsule.decls.get("position")).toMatch(/^sticky$/);
  });
});

describe("a pane that has the focus", () => {
  const bare = (html: string) => {
    document.body.innerHTML = html;
    const without: string[] = [];
    root.walkRules((rule) => {
      if (rule.nodes.some((node) => node.type === "decl" && node.prop === "outline" && node.value === "none")) {
        without.push(...rule.selectors.filter((one) => one.endsWith(":focus-visible")).map((one) => one.replace(/:focus-visible$/, "")));
      }
    });
    return without.some((selector) => document.querySelector("[data-it]")!.matches(selector));
  };

  it.each([
    ["a pane of the work area or the side, small or large", '<div data-surface-frame="rail" tabindex="-1" class="lens-tile-frame" data-it></div>'],
    ["a floating pane", '<div data-surface-frame="overlay" tabindex="-1" class="lens-floating-surface" data-it></div>'],
    ["the Browser in it", '<div data-surface-frame="rail"><section tabindex="-1" class="browser-surface" data-it></section></div>'],
    ["the Files body in it", '<div data-surface-frame="rail"><div role="region" tabindex="-1" data-it></div></div>'],
  ])("draws no ring around %s", (_name, html) => expect(bare(html)).toBe(true));

  it.each([
    ["a button", "<button data-it></button>"], ["a field", "<input data-it>"], ["a link", '<a href="#" data-it></a>'],
    ["a row walked with the arrows", '<div role="option" tabindex="-1" data-it></div>'], ["a button that Tab skips", '<button tabindex="-1" data-it></button>'],
  ])("leaves the mark of %s inside", (_name, html) => expect(bare(`<div data-surface-frame="rail">${html}</div>`)).toBe(false));
});
