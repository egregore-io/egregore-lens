// @vitest-environment jsdom
// story 1: every work-area pane wears a tab strip (main design): its tabs in
// order, the active one raised, close, the jump flash (jump design), "⋯ n more"
// when narrow (narrow design), and drops (strip = tab, pane edge = split).
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestRuntime, LensRuntimeProvider } from "@/runtime";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { deserializeLayout, LayoutStoreProvider, serializeLayout, useLayoutPort } from "@/stores/workbench/layout";
import {
  createDefaultLayout,
  createIdFactory,
  leafTabIds,
  openTab,
  treeLeaves,
  type SurfaceOpenInput,
} from "@/ui/workbench/protocol";
import { publishSurfaceHeader, resetSurfaceHeadersForTest } from "@/ui/workbench/frame/surfaceHeader";
import { TiledLayout } from "../TiledLayout";

const page = (contributionId: string, title = contributionId): SurfaceOpenInput => ({
  kind: "page",
  title,
  params: { contributionId },
});

let rects: (element: Element) => Partial<DOMRect> | null = () => null;

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  rects = () => null;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const rect = rects(this) ?? {};
    const left = rect.left ?? 0;
    const top = rect.top ?? 0;
    const width = rect.width ?? 0;
    const height = rect.height ?? 0;
    return { left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON() {} } as DOMRect;
  });
});
afterEach(() => {
  cleanup();
  delete document.documentElement.dataset.lensMobile;
  resetSurfaceHeadersForTest();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function mount(titles: string[]) {
  const ids = createIdFactory();
  let state = createDefaultLayout(ids);
  const opened: string[] = [];
  // a plain open replaces main's one thing; these strips hold
  // several tabs, so each is tabbed in deliberately (a named pane).
  for (const title of titles) {
    const result = openTab(state, page(title.toLowerCase(), title), ids, { target: "current" });
    state = result.state;
    opened.push(result.surfaceId);
  }
  let layout!: ReturnType<typeof useLayoutPort>;
  function Workbench() {
    layout = useLayoutPort();
    return <TiledLayout port={layout} renderSurface={(surface) => <div>body:{surface.title}</div>} />;
  }
  const view = render(
    <LensRuntimeProvider runtime={createTestRuntime()}>
      <WorkbenchEngineProvider>
        <LayoutStoreProvider ephemeral initialLayout={state}>
          <Workbench />
        </LayoutStoreProvider>
      </WorkbenchEngineProvider>
    </LensRuntimeProvider>,
  );
  return { view, opened, get layout() { return layout; } };
}

it("phone tab changes show the chat body without a desktop tab strip", () => {
  document.documentElement.dataset.lensMobile = "1";
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  const { view, layout } = mount(["A", "B"]);
  const root = Object.values(layout.state.surfaces).find(s => s.kind === "chat")!;
  act(() => layout.focusSurface(root.id));
  expect(view.getByText("body:New conversation")).toBeTruthy();
  expect(view.container.querySelector(".lens-pane-tabs")).toBeNull();
});

const strips = (container: HTMLElement) =>
  Array.from(container.querySelectorAll<HTMLElement>("[data-pane-tabs]"));
const tabsIn = (strip: HTMLElement) =>
  Array.from(strip.querySelectorAll<HTMLElement>('[role="tab"]'));

describe("the pane tab strip", () => {
  it("shows the pane's tabs in order inside its row, with the shown tab selected", () => {
    const harness = mount(["Agents", "Board"]);
    const [strip] = strips(harness.view.container);
    expect(strip).toBeDefined();
    const tabs = tabsIn(strip!);
    expect(tabs.map((tab) => tab.textContent)).toEqual(["New conversation", "Agents", "Board"]);
    expect(tabs.map((tab) => tab.getAttribute("aria-selected"))).toEqual(["false", "false", "true"]);
    const frame = strip!.closest("[data-surface-frame]")!;
    const row = strip!.closest("[data-surface-frame-row]")!;
    expect(frame.firstElementChild).toBe(row);
    expect(row.querySelector("[data-frame-identity]")).toBeNull();
    expect(row.querySelector("[data-frame-general]")).not.toBeNull();
    expect(row.nextElementSibling?.matches(".lens-surface-frame-body")).toBe(true);
    // The lone main pane's row is no longer seated in the app header.
    expect(frame.getAttribute("data-frame-seat")).toBe("tile");
  });

  it("a click shows that tab; × closes it; the locked root chat has no ×", () => {
    const harness = mount(["Agents", "Board"]);
    const [agents, board] = harness.opened;
    act(() => {
      fireEvent.click(screen.getByRole("tab", { name: /Agents/ }));
    });
    expect(harness.layout.state.regions.main.activeSurfaceId).toBe(agents);
    expect(screen.getByText("body:Agents")).toBeTruthy();

    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "Close Board" }));
    });
    expect(harness.layout.state.surfaces[board!]).toBeUndefined();
    expect(screen.queryByRole("button", { name: "Close New conversation" })).toBeNull();
  });

  it("re-opening an open thing focuses its tab and flashes it, with no second tab (jump-v3)", () => {
    const harness = mount(["Agents", "Board"]);
    const [agents] = harness.opened;
    act(() => {
      harness.layout.openTab!(page("agents", "Agents"));
    });
    const [strip] = strips(harness.view.container);
    const tabs = tabsIn(strip!);
    expect(tabs).toHaveLength(3);
    const flashing = tabs.filter((tab) => tab.dataset.flash === "true");
    expect(flashing.map((tab) => tab.dataset.surfaceTab)).toEqual([agents]);
    expect(harness.layout.state.regions.main.activeSurfaceId).toBe(agents);
  });

  it("folds tabs that do not fit into '⋯ n more', keeping the shown tab visible (narrow-v3)", () => {
    rects = (element) => {
      if (element.classList.contains("lens-pane-tabs")) return { width: 330 };
      if (element.classList.contains("lens-pane-tab")) return { width: 100 };
      return null;
    };
    const harness = mount(["Agents", "Board", "Files page", "Mockups page"]);
    const [strip] = strips(harness.view.container);
    const shown = tabsIn(strip!).map((tab) => tab.textContent);
    expect(shown).toContain("Mockups page");
    const more = within(strip!).getByRole("button", { name: /more tabs/ });
    expect(more.textContent).toMatch(/\d more/);
    expect(shown.length + Number(/(\d+) more/.exec(more.textContent ?? "")?.[1])).toBe(5);
  });
});




describe("a chat tab shows its agent's presence", () => {
  it("draws the chat's own state dot after the tab title, with its tone and name, and follows it", () => {
    const harness = mount(["Tech"]);
    const [tech] = harness.opened;
    let publication!: ReturnType<typeof publishSurfaceHeader>;
    act(() => {
      publication = publishSurfaceHeader(tech!, {
        identity: { title: "Tech" },
        items: [
          { id: "harness", label: "claude", display: "icon", fold: "always" },
          {
            id: "state",
            label: "working",
            display: "icon",
            tone: "positive",
            tab: true,
            icon: <span className="nx-lane-state-dot" data-testid="tech-dot" />,
          },
        ],
      });
    });
    const tab = screen.getByRole("tab", { name: /Tech/ });
    const dot = within(tab).getByTestId("tech-dot").closest("[data-frame-item]") as HTMLElement;
    expect(dot.getAttribute("data-frame-item")).toBe("state");
    expect(dot.getAttribute("data-tone")).toBe("positive");
    expect(dot.getAttribute("title")).toBe("working");
    // Only items the chat marks for its tab are drawn there.
    expect(tab.querySelector('[data-frame-item="harness"]')).toBeNull();

    act(() => {
      publication.update({
        identity: { title: "Tech" },
        items: [{ id: "state", label: "idle", display: "icon", tone: "neutral", tab: true, icon: <span className="nx-lane-state-dot" /> }],
      });
    });
    const idle = within(screen.getByRole("tab", { name: /Tech/ })).getByTitle("idle");
    expect(idle.getAttribute("data-tone")).toBe("neutral");
  });

  it("lists a surface's tabMenu items (a Shell tab's End shell) on the tab's right-click menu, and runs them", async () => {
    const harness = mount(["Tech · Shell"]);
    const [shell] = harness.opened;
    const end = vi.fn();
    act(() => {
      publishSurfaceHeader(shell!, {
        items: [
          { id: "end-shell", label: "End shell", kind: "tool", fold: "always", tabMenu: true, onSelect: end },
          { id: "folded-only", label: "Folded only", kind: "tool", fold: "always", onSelect: vi.fn() },
        ],
      });
    });
    fireEvent.contextMenu(screen.getByRole("tab", { name: /Tech · Shell/ }));
    const menu = await screen.findByRole("menu");
    expect(within(menu).queryByText("Folded only")).toBeNull();
    fireEvent.click(within(menu).getByText("End shell"));
    expect(end).toHaveBeenCalledOnce();
  });

  it("a tab whose surface declares no tab item draws no dot", () => {
    mount(["Board"]);
    const tab = screen.getByRole("tab", { name: /Board/ });
    expect(tab.querySelector("[data-frame-item]")).toBeNull();
  });
});

// (Operator, 134eb14b3: "I should always be able to open something in
// the rail too"): every tab's menu has "Move to right rail" (disabled only
// in the rail), and its header and move items read placement from ONE
// lookup. A main-pane tab's menu said "· in the right rail" while its Move
// to center read "already in main".
describe("a main-pane tab's menu", () => {
  it("says the tab is in main, offers Move to right rail, and Move to center is disabled; Move to right rail moves it", async () => {
    const harness = mount(["Agents", "Board"]);
    const [, board] = harness.opened;
    fireEvent.contextMenu(screen.getByRole("tab", { name: /Board/ }));
    const menu = await screen.findByRole("menu");
    expect(menu.textContent).toMatch(/Board\s*·\s*in main/i);
    expect(menu.textContent).not.toMatch(/in the right rail/i);
    const toCenter = menu.querySelector<HTMLElement>('[data-frame-action="move-to-main"]')!;
    const toRail = menu.querySelector<HTMLElement>('[data-frame-action="move-to-right"]')!;
    expect(toCenter).not.toBeNull();
    expect(toCenter.getAttribute("data-frame-enabled")).toBe("false");
    expect(toRail.getAttribute("data-frame-enabled")).toBe("true");
    act(() => {
      toRail.focus();
      fireEvent.keyDown(document.activeElement!, { key: "Enter" });
    });
    expect(harness.layout.state.regions.right.tree).not.toBeNull();
    expect(leafTabIds(treeLeaves(harness.layout.state.regions.right.tree!)[0]!)).toContain(board);
  });
});

// (Operator, 134eb14b3): "by default tabs don't show on main" and
// "tabbing in the center panel should have intent, and it shouldn't be by
// default". The main pane shows its one thing: a plain open replaces it (the
// replaced chat keeps its draft and queue in their registries), and a second
// tab, with the strip, comes only from a deliberate tab-in.
describe("the main pane shows its one thing", () => {
  const mainTabs = (harness: ReturnType<typeof mount>) =>
    leafTabIds(treeLeaves(harness.layout.state.regions.main.tree)[0]!);
  const mainStrip = (harness: ReturnType<typeof mount>) => {
    const leafId = treeLeaves(harness.layout.state.regions.main.tree)[0]!.id;
    return harness.view.container.querySelector(`[data-pane-leaf="${leafId}"] [data-pane-tabs]`);
  };

  it("by default main has no tab strip", () => {
    const harness = mount([]);
    expect(mainTabs(harness)).toHaveLength(1);
    expect(mainStrip(harness)).toBeNull();
  });

  it("opening B while A is in main gives main = [B] with no strip; reopening A gives main = [A]", () => {
    const harness = mount([]);
    let a = "";
    let b = "";
    act(() => {
      a = harness.layout.openTab!(page("agent-a", "A"));
    });
    act(() => {
      b = harness.layout.openTab!(page("agent-b", "B"));
    });
    expect(mainTabs(harness)).toEqual([b]);
    expect(harness.layout.state.surfaces[a]).toBeUndefined();
    expect(mainStrip(harness)).toBeNull();
    let again = "";
    act(() => {
      again = harness.layout.openTab!(page("agent-a", "A"));
    });
    expect(mainTabs(harness)).toEqual([again]);
    expect(harness.layout.state.surfaces[again]?.title).toBe("A");
    expect(mainStrip(harness)).toBeNull();
  });

  it("a tab put down on main gives main = [A, B] with the strip; closing back to one hides it", () => {
    const harness = mount([]);
    let a = "";
    let b = "";
    act(() => {
      a = harness.layout.openTab!(page("agent-a", "A"));
    });
    act(() => {
      b = harness.layout.openTab!(page("agent-b", "B"), { target: "below" });
    });
    expect(mainTabs(harness)).toEqual([a]);
    act(() => harness.layout.placeTab!(b, { region: "main" }));
    expect(mainTabs(harness)).toEqual([a, b]);
    expect(mainStrip(harness)).not.toBeNull();
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "Close B" }));
    });
    expect(mainTabs(harness)).toEqual([a]);
    expect(mainStrip(harness)).toBeNull();
  });

  it("other panes keep their strips with one tab", () => {
    const harness = mount([]);
    let b = "";
    act(() => {
      harness.layout.openTab!(page("agent-a", "A"));
    });
    act(() => {
      b = harness.layout.openTab!(page("agent-b", "B"), { target: "below" });
    });
    const leaf = treeLeaves(harness.layout.state.regions.main.tree).find((candidate) => leafTabIds(candidate).includes(b))!;
    expect(harness.view.container.querySelector(`[data-pane-leaf="${leaf.id}"] [data-pane-tabs]`)).not.toBeNull();
  });
});

// (item 6, the repro: Sender plus 13 tabbed-in agents came back
// without Sender): the first deliberate tab-in to main keeps main's base item
// too, so a restart restores the whole set the user built.
describe("main's base item survives a restore once a tab is dropped in deliberately", () => {
  function aInMainBBelow() {
    const harness = mount([]);
    let a = "";
    let b = "";
    act(() => {
      a = harness.layout.openTab!(page("agent-a", "A"));
    });
    act(() => {
      b = harness.layout.openTab!(page("agent-b", "B"), { target: "below" });
    });
    return { harness, a, b };
  }
  const restoredMain = (harness: ReturnType<typeof mount>) => {
    const restored = deserializeLayout(serializeLayout(harness.layout.state))!;
    return leafTabIds(treeLeaves(restored.regions.main.tree)[0]!);
  };
  it("B put down on main, B shown, restore keeps [A, B]", () => {
    const { harness, a, b } = aInMainBBelow();
    act(() => harness.layout.placeTab!(b, { region: "main" }));
    expect(leafTabIds(treeLeaves(harness.layout.state.regions.main.tree)[0]!)).toEqual([a, b]);
    expect(restoredMain(harness)).toEqual([a, b]);
  });
});
