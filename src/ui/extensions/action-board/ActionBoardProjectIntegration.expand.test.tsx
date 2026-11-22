// @vitest-environment jsdom
// The Overview's Action Board panel opens a task IN PLACE: under the row (or
// card) that was clicked, as part of that row's own item, the row the header
// of the expanded block, later rows pushed down. Never after the list, never
// in a portal or an overlay. The block animates its height open and closed,
// except under reduced motion, and the row stays in view.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import { ActionBoardProjectIntegrationView } from "./ActionBoardProjectIntegration";
import { EXPAND_MS, revealScrollDelta } from "./ActionBoardExpand";
import { EMPTY_DRAFT, type ActionItem } from "./actionBoardModel";
import { resetProjectTabBoardScopesForTest } from "./actionBoardStore";

const PANEL_VIEW_KEY = "lens:extension:action-board:overview-panel:view:v1";

const ITEMS: ActionItem[] = [
  task("a1", "Wire it", "todo", 5),
  task("a2", "Ship it", "todo", 4),
  task("a3", "Test it", "todo", 3),
  task("a4", "Doing it", "in_progress", 2),
];

const realMatchMedia = window.matchMedia;

beforeEach(() => installLensRuntime(createTestRuntime()));

afterEach(() => {
  cleanup();
  resetProjectTabBoardScopesForTest();
  window.localStorage.clear();
  vi.useRealTimers();
  Object.defineProperty(window, "matchMedia", { configurable: true, writable: true, value: realMatchMedia });
});

function panel(view: "list" | "kanban", mode: "summary" | "expanded" = "expanded", items = ITEMS) {
  if (view === "list") window.localStorage.setItem(PANEL_VIEW_KEY, "list");
  return (
    <ActionBoardProjectIntegrationView
      items={items}
      mode={mode}
      projectId="project-7"
      runtimeLinks={[]}
      selectedId={null}
      onSelect={() => undefined}
    />
  );
}

/** A row's (or card's) disclosure button, open or closed. */
const row = (title: string) => screen.getByRole("button", { name: new RegExp(`^(Open|Close) ${title}$`) });
/** The region a row's button controls (present while the row is open). */
const controlled = (button: HTMLElement) => document.getElementById(button.getAttribute("aria-controls") ?? "");
const follows = (a: Node, b: Node) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);

/** prefers-reduced-motion as the window reports it. */
function mockMotion(reduce: boolean) {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: vi.fn((query: string) => ({
      matches: reduce && query.includes("prefers-reduced-motion: reduce"),
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
}

describe("Overview Action Board panel: a list row expands in place", () => {
  it.each([
    ["List view", "list", "expanded"],
    ["collapsed rows", "kanban", "summary"],
  ] as const)("mounts the task right under the clicked row, in that row's own item (%s)", (_name, view, mode) => {
    const { container } = render(panel(view, mode));
    const ship = row("Ship it");
    const item = ship.parentElement!;
    fireEvent.click(ship);

    const detail = controlled(ship)!;
    expect(detail).toBeTruthy();
    // The row is the block's header; the detail is the element right after it, in the same item.
    expect(item.firstElementChild).toBe(ship);
    expect(ship.nextElementSibling).toBe(detail);
    expect(detail.parentElement).toBe(item);
    // In the rows, before the later rows (pushed down), never after them.
    const rows = ship.closest(".lens-project-action-rows")!;
    expect(rows.contains(detail)).toBe(true);
    expect(follows(detail, row("Test it"))).toBe(true);
    // Nothing is mounted after the rows, nor outside the panel (no portal).
    const root = container.querySelector(".lens-project-action-panel")!;
    expect(root.children).toHaveLength(1);
    expect(root.contains(detail)).toBe(true);
    expect(container.querySelectorAll(".lens-project-action-detail")).toHaveLength(1);
  });

  it("names the region by its row, toggles aria-expanded and marks the row open with a turning caret", () => {
    render(panel("list"));
    const ship = row("Ship it");
    const caret = ship.querySelector("svg.lens-project-action-caret");
    expect(caret?.getAttribute("aria-hidden")).toBe("true");
    expect(ship.firstElementChild).toBe(caret);
    expect(ship.getAttribute("aria-expanded")).toBe("false");
    expect(ship.parentElement!.hasAttribute("data-open")).toBe(false);

    fireEvent.click(ship);
    expect(ship.getAttribute("aria-expanded")).toBe("true");
    expect(ship.parentElement!.getAttribute("data-open")).toBe("true");
    const detail = screen.getByRole("region", { name: "Ship it" });
    expect(ship.getAttribute("aria-controls")).toBe(detail.id);
    // Labelled by the row: its label lives inside the row's button.
    const label = document.getElementById(detail.getAttribute("aria-labelledby") ?? "");
    expect(label).toBeTruthy();
    expect(ship.contains(label)).toBe(true);
    // Focus moves into the block.
    expect(detail.contains(document.activeElement)).toBe(true);
  });

  it("closes on Escape and on a second click with focus back on the row; opening another row closes the first", () => {
    render(panel("list"));
    const ship = row("Ship it") as HTMLButtonElement;
    // A real button: Enter and Space toggle it natively.
    expect(ship.tagName).toBe("BUTTON");
    expect(ship.type).toBe("button");

    fireEvent.click(ship);
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(screen.queryByRole("region", { name: "Ship it" })).toBeNull();
    expect(ship.nextElementSibling).toBeNull();
    expect(ship.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(ship);

    fireEvent.click(ship);
    const test = row("Test it");
    fireEvent.click(test);
    expect(ship.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("region", { name: "Ship it" })).toBeNull();
    expect(test.getAttribute("aria-expanded")).toBe("true");
    expect(test.nextElementSibling).toBe(screen.getByRole("region", { name: "Test it" }));
    expect(screen.getAllByRole("region")).toHaveLength(1);

    fireEvent.click(test);
    expect(screen.queryAllByRole("region")).toHaveLength(0);
    expect(document.activeElement).toBe(test);
  });

  it("keeps the open task under its row across a re-render of the list and when the panel returns", () => {
    const view = render(panel("list"));
    fireEvent.click(row("Ship it"));
    // A new read of the same tasks.
    view.rerender(panel("list", "expanded", ITEMS.map((item) => ({ ...item }))));
    const ship = row("Ship it");
    expect(ship.getAttribute("aria-expanded")).toBe("true");
    expect(ship.nextElementSibling).toBe(controlled(ship));
    view.unmount();

    render(panel("list"));
    const again = row("Ship it");
    expect(again.getAttribute("aria-expanded")).toBe("true");
    expect(again.nextElementSibling).toBe(screen.getByRole("region", { name: "Ship it" }));
  });
});

describe("Overview Action Board panel: a board card expands in place", () => {
  it("mounts the task inside the clicked card, under the card's head, in its column", () => {
    const { container } = render(panel("kanban"));
    const ship = row("Ship it");
    const card = ship.closest("article")!;
    const column = ship.closest(".lens-project-action-column")!;
    expect(ship.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(ship);

    const detail = screen.getByRole("region", { name: "Ship it" });
    expect(controlled(ship)).toBe(detail);
    expect(ship.getAttribute("aria-expanded")).toBe("true");
    expect(detail.parentElement).toBe(card);
    expect(card.lastElementChild).toBe(detail);
    expect(detail.previousElementSibling?.contains(ship)).toBe(true);
    expect(column.contains(detail)).toBe(true);
    expect(column.getAttribute("data-open")).toBe("true");
    // The later card of the column is pushed down below it.
    expect(follows(detail, row("Test it"))).toBe(true);
    expect(container.querySelector(".lens-project-action-panel")!.children).toHaveLength(1);
  });
});

describe("Overview Action Board panel: the block animates open and closed", () => {
  it("lays the block out closed, then opens it, and collapses it in place before removing it", async () => {
    mockMotion(false);
    vi.useFakeTimers();
    render(panel("list"));
    const ship = row("Ship it");
    const changes: (string | null)[] = [];
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        if (record.attributeName === "data-open" && (record.target as Element).matches("section")) changes.push(record.oldValue);
      }
    });
    observer.observe(ship.parentElement!, { subtree: true, attributes: true, attributeOldValue: true });

    fireEvent.click(ship);
    const detail = controlled(ship)!;
    expect(detail.classList.contains("lens-project-action-expand-animated")).toBe(true);
    expect(detail.getAttribute("data-open")).toBe("true");
    await act(async () => undefined);
    // It was committed closed first, so the change of rows animates.
    expect(changes).toEqual(["false"]);

    fireEvent.click(ship);
    // Collapsing: still under the row, out of the accessibility tree.
    expect(ship.nextElementSibling).toBe(detail);
    expect(detail.getAttribute("data-open")).toBe("false");
    expect(detail.getAttribute("aria-hidden")).toBe("true");
    expect(screen.queryByRole("region", { name: "Ship it" })).toBeNull();
    expect(document.activeElement).toBe(ship);
    act(() => {
      vi.advanceTimersByTime(EXPAND_MS + 100);
    });
    expect(ship.nextElementSibling).toBeNull();
    observer.disconnect();
  });

  it("keeps a collapsing block on its own task while the next row opens", () => {
    mockMotion(false);
    vi.useFakeTimers();
    render(panel("list"));
    const ship = row("Ship it");
    fireEvent.click(ship);
    const closing = controlled(ship)!;
    fireEvent.click(row("Test it"));
    // Both blocks under their own rows; only the open one is in the tree.
    expect(ship.nextElementSibling).toBe(closing);
    expect(closing.getAttribute("aria-hidden")).toBe("true");
    expect(row("Test it").nextElementSibling).toBe(screen.getByRole("region", { name: "Test it" }));
    expect(screen.getAllByRole("region")).toHaveLength(1);
    act(() => {
      vi.advanceTimersByTime(EXPAND_MS + 100);
    });
    expect(ship.nextElementSibling).toBeNull();
  });

  it.each([
    ["prefers reduced motion", () => mockMotion(true)],
    ["has no media queries", () => Object.defineProperty(window, "matchMedia", { configurable: true, writable: true, value: undefined })],
  ] as const)("applies no transition when the window %s", (_name, setUp) => {
    setUp();
    render(panel("list"));
    const ship = row("Ship it");
    fireEvent.click(ship);
    const detail = controlled(ship)!;
    expect(detail.classList.contains("lens-project-action-expand-animated")).toBe(false);
    expect(detail.getAttribute("style") ?? "").not.toMatch(/transition/);
    expect(detail.getAttribute("data-open")).toBe("true");
    fireEvent.click(ship);
    // Gone at once: nothing animates out.
    expect(ship.nextElementSibling).toBeNull();
  });

  it("opens at once, without animating, when the panel returns with a task open", () => {
    mockMotion(false);
    const view = render(panel("list"));
    fireEvent.click(row("Ship it"));
    view.unmount();
    const changes: (string | null)[] = [];
    const observer = new MutationObserver((records) => records.forEach((record) => changes.push(record.oldValue)));
    observer.observe(document.body, { subtree: true, attributes: true, attributeFilter: ["data-open"], attributeOldValue: true });
    render(panel("list"));
    expect(controlled(row("Ship it"))!.getAttribute("data-open")).toBe("true");
    observer.disconnect();
    expect(changes.filter((value) => value === "false")).toEqual([]);
  });

  describe("its stylesheet", () => {
    const css = readFileSync(resolve(__dirname, "action-board.css"), "utf8");
    const rule = (selector: string) => {
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`, "s"))?.[1] ?? "";
    };

    it("sizes the open task to its content, with page scrolling and sticky edit actions", () => {
      expect(rule(".lens-board-detail-inline")).not.toMatch(/(?:^|;)\s*(max-)?height:/);
      expect(rule(".lens-board-detail-inline .lens-board-detail-body")).toMatch(/overflow:\s*visible/);
      expect(rule(".lens-board-detail-inline .lens-board-detail-footer")).toMatch(/position:\s*sticky/);
      expect(rule(".lens-board-detail-inline .lens-board-detail-footer")).toMatch(/bottom:\s*var\(--board-visible-bottom, 0px\)/);
      expect(rule(".lens-project-action-detail:focus-visible")).not.toMatch(/outline:\s*\d+px/);
    });

    it("wraps editor tabs and stacks field pairs in a narrow column", () => {
      expect(rule(".lens-board-detail-tabs")).toMatch(/flex-wrap:\s*wrap/);
      expect(rule(".lens-board-detail-field-pair")).toMatch(/grid-template-columns:\s*repeat\(auto-fit,\s*minmax\(min\(100%,/);
    });

    it("animates the block's rows from 0fr to 1fr, attached in the flow, and not at all under reduced motion", () => {
      expect(rule(".lens-project-action-expand")).toMatch(/grid-template-rows:\s*0fr/);
      expect(rule('.lens-project-action-expand[data-open="true"]')).toMatch(/grid-template-rows:\s*1fr/);
      expect(rule(".lens-project-action-expand-animated")).toMatch(/transition:[^;]*grid-template-rows/);
      expect(rule(".lens-project-action-expand-inner")).toMatch(/overflow:\s*clip/);
      expect(css).toMatch(
        /@media \(prefers-reduced-motion: reduce\)\s*\{[^}]*\.lens-project-action-expand-animated[^{]*\{[^}]*transition:\s*none/,
      );
      for (const selector of [".lens-project-action-expand", ".lens-project-action-detail"]) {
        expect(rule(selector)).not.toMatch(/position:\s*(fixed|absolute)|box-shadow/);
      }
    });
  });
});

describe("Overview Action Board panel: the open row stays in view", () => {
  const rect = (top: number, bottom: number) => ({ top, bottom, left: 0, right: 100, width: 100, height: bottom - top, x: 0, y: top, toJSON: () => ({}) });

  it("scrolls the project page just enough to show both the row and as much of its detail as fits", () => {
    mockMotion(true);
    render(<div data-testid="project-page" style={{ overflowY: "auto" }}>{panel("list")}</div>);
    const page = screen.getByTestId("project-page");
    Object.defineProperty(page, "scrollHeight", { configurable: true, value: 900 });
    Object.defineProperty(page, "clientHeight", { configurable: true, value: 300 });
    page.getBoundingClientRect = () => rect(100, 400) as DOMRect;
    const scrollBy = vi.fn();
    page.scrollBy = scrollBy;

    // The row starts near the bottom of the page and its detail exceeds the viewport.
    const ship = row("Ship it");
    ship.getBoundingClientRect = () => rect(330, 366) as DOMRect;
    ship.parentElement!.getBoundingClientRect = () => rect(330, 800) as DOMRect;
    fireEvent.click(ship);
    expect(scrollBy).toHaveBeenCalledWith({ top: 230, behavior: "auto" });

    // A row whose block fits where it is: nothing scrolls.
    scrollBy.mockClear();
    const wire = row("Wire it");
    wire.getBoundingClientRect = () => rect(120, 156) as DOMRect;
    wire.parentElement!.getBoundingClientRect = () => rect(120, 380) as DOMRect;
    fireEvent.click(wire);
    expect(scrollBy).not.toHaveBeenCalled();
  });

  it.each([
    ["fits where it is", { top: 120, bottom: 380 }, 0],
    ["runs past the bottom", { top: 200, bottom: 450 }, 50],
    ["is taller than the view (the row header goes to the top, never past it)", { top: 330, bottom: 800 }, 230],
    ["has its row above the view", { top: 60, bottom: 300 }, -40],
    ["has its row below the view", { top: 420, bottom: 500 }, 100],
  ])("reveals a block that %s", (_name, block, delta) => {
    expect(revealScrollDelta(block, { top: 100, bottom: 400 })).toBe(delta);
  });
});

function task(id: string, title: string, status: ActionItem["status"], updatedAt: number): ActionItem {
  return {
    ...EMPTY_DRAFT,
    id,
    title,
    status,
    egregoreProjectId: "project-7",
    createdAt: 1,
    updatedAt,
    metadata: {},
  };
}
