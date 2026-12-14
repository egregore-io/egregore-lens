// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EMPTY_DRAFT, type ActionItem } from "./actionBoardModel";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { KanbanBoard, TickTickActionList, TriageRow } from "./ActionBoardViews";

let restoreOverlay: (() => boolean) | undefined;
vi.mock("@/lib/phoneHistory", () => ({
  usePhonePreview() {},
  usePhoneOverlay(open: boolean, restore: () => boolean) {
    if (open) restoreOverlay = restore;
  },
}));

const item = {
  ...EMPTY_DRAFT,
  id: "a1",
  ref: "T-7",
  title: "Write the notes",
  createdAt: 1,
  updatedAt: 1,
} as ActionItem;

afterEach(() => {
  restoreOverlay = undefined;
  cleanup();
  vi.restoreAllMocks();
});

describe("task aliases in rows", () => {
  it("opens the original close action on hold while a nested status control stays direct", () => {
    document.documentElement.dataset.lensMobile = "true";
    vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
    vi.useFakeTimers();
    try {
      const onMove = vi.fn();
      const onSelect = vi.fn();
      const onCloseTicket = vi.fn();
      const unnumbered = { ...item, ref: null };
      render(<TriageRow phone selected={false} item={unnumbered} projectColor={null} onMove={onMove}
        onSelect={onSelect} onCloseTicket={onCloseTicket} onReopenTicket={vi.fn()} />);
      fireEvent.click(screen.getByRole("button", { name: "Close Write the notes…" }));
      expect(onCloseTicket).toHaveBeenCalledOnce();
      expect(onMove).not.toHaveBeenCalled();
      const title = screen.getByText(item.title);
      const row = title.closest("[role=button]");
      fireEvent(title, new MouseEvent("pointerdown", { bubbles: true, button: 0 }));
      act(() => vi.advanceTimersByTime(560));
      const menu = screen.getByRole("dialog");
      expect(within(menu).getByText(item.title)).toBeTruthy();
      expect(restoreOverlay).toBeUndefined();
      fireEvent.click(within(menu).getByRole("button", { name: "Close…" }));
      expect(onCloseTicket).toHaveBeenCalledWith(unnumbered, row);
      expect(onSelect).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      delete document.documentElement.dataset.lensMobile;
      vi.unstubAllGlobals();
    }
  });

  it("keeps the phone toolbar focused and its status filter when ranked matches replace rows", () => {
    document.documentElement.dataset.lensMobile = "true";
    vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
    try {
      const done: ActionItem = { ...item, id: "d", ref: "T-8", title: "Published", status: "done" };
      const props = { items: [item, done], selectedId: null, onMove: vi.fn(), onSelect: vi.fn() };
      const toolbar = { searching: false, render: (statuses: React.ReactNode) => <div>{statuses}<input type="search" /></div> };
      const { rerender } = render(<TickTickActionList {...props} phoneToolbar={toolbar} />);
      fireEvent.click(screen.getByRole("button", { name: "Done 1" }));
      const input = screen.getByRole("searchbox");
      input.focus();
      const results = vi.fn((_matches: ActionItem[]) => <div>Matches</div>);
      rerender(<TickTickActionList {...props} phoneToolbar={{ ...toolbar, searching: true, results }} />);
      expect(document.activeElement).toBe(input);
      expect(results).toHaveBeenLastCalledWith([done]);
      fireEvent.click(screen.getByRole("button", { name: "All 2" }));
      expect(results).toHaveBeenLastCalledWith([item, done]);
    } finally {
      delete document.documentElement.dataset.lensMobile;
      vi.unstubAllGlobals();
    }
  });

  it("filters the phone list, previews a tap and opens the original ticket on a double tap", async () => {
    document.documentElement.dataset.lensMobile = "true";
    vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: true, addEventListener() {}, removeEventListener() {} })));
    try {
      const onSelect = vi.fn();
      const done: ActionItem = { ...item, id: "d", ref: "T-8", title: "Published", status: "done", description: "**Ready** for review.",
        priority: "high", assignee: { type: "profile", id: "mika" } };
      render(<TickTickActionList items={[item, done]} selectedId={null} onMove={vi.fn()} onSelect={onSelect} />);
      const all = screen.getByRole("button", { name: "All 2" });
      expect(all.getAttribute("aria-pressed")).toBe("true");
      fireEvent.click(screen.getByRole("button", { name: "Done 1" }));
      expect(screen.queryByText(item.title)).toBeNull();
      expect(document.querySelector(".lens-board-mobile-owner .lens-abl-own")).toBeTruthy();
      expect(screen.getByText("High")).toBeTruthy();
      const title = screen.getByText(done.title);
      fireEvent.click(title);
      expect(onSelect).not.toHaveBeenCalled();
      const preview = screen.getByRole("dialog");
      expect(within(preview).getByText(done.title)).toBeTruthy();
      expect(within(preview).getByText("Ready for review.")).toBeTruthy();
      expect(within(preview).queryByText("Priority · High")).toBeNull();
      expect(onSelect).not.toHaveBeenCalled();
      fireEvent.click(within(preview).getByRole("button", { name: "Close" }));
      fireEvent.click(title, { detail: 1 });
      fireEvent.click(title, { detail: 2 });
      expect(onSelect).toHaveBeenCalledWith(done.id);
      expect(onSelect).toHaveBeenCalledTimes(1);
      expect(restoreOverlay).toBeUndefined();
      expect(screen.queryByRole("dialog")).toBeNull();
      fireEvent.contextMenu(title);
      const menu = screen.getByRole("dialog");
      expect(within(menu).getByText("Reopen")).toBeTruthy();
      expect(within(menu).getByText("Move to Ideas")).toBeTruthy();
      expect(onSelect).toHaveBeenCalledTimes(1);
      fireEvent.click(within(menu).getByRole("button", { name: "Close" }));
      expect(restoreOverlay).toBeUndefined();
      fireEvent.click(all);
      expect(screen.getByText(item.title)).toBeTruthy();
    } finally {
      delete document.documentElement.dataset.lensMobile;
      vi.unstubAllGlobals();
    }
  });

  it("shows the alias in a list row and copies it without opening the row", async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const onSelect = vi.fn();
    render(<TickTickActionList items={[item]} selectedId={null} onMove={vi.fn()} onSelect={onSelect} />);
    const copy = screen.getByRole("button", { name: "Copy task alias T-7" });
    expect(copy.textContent).toBe("T-7");
    fireEvent.keyDown(copy, { key: "Enter" });
    fireEvent.click(copy);
    expect(writeText).toHaveBeenCalledWith("T-7");
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("shows the alias on a board card", () => {
    const onOpenDetail = vi.fn();
    render(
      <KanbanBoard
        items={[item]}
        selectedId={null}
        onMove={vi.fn()}
        onSelect={vi.fn()}
        onOpenDetail={onOpenDetail}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Copy task alias T-7" }));
    expect(onOpenDetail).not.toHaveBeenCalled();
  });

  it("shows no alias control before the store has served one", () => {
    render(
      <TickTickActionList items={[{ ...item, ref: null }]} selectedId={null} onMove={vi.fn()} onSelect={vi.fn()} />,
    );
    expect(screen.queryByRole("button", { name: /Copy task alias/ })).toBeNull();
  });
});

describe("board card face", () => {
  const title = "Keep the entire recording buffer available for the review";
  const task = { ...item, title, description: "Check the buffer before closing the review." };

  function board(overrides: Partial<ActionItem> = {}) {
    const onMove = vi.fn();
    const onSelect = vi.fn();
    const onOpenDetail = vi.fn();
    render(<KanbanBoard items={[{ ...task, ...overrides }]} selectedId={null}
      onMove={onMove} onSelect={onSelect} onOpenDetail={onOpenDetail} />);
    const card = document.querySelector<HTMLElement>(".lens-board-kanban-card")!;
    return { card, onMove, onSelect, onOpenDetail };
  }

  it("uses one named dot-only status chip and a keyboard-opened menu, independent of the card disclosure", () => {
    const { card, onMove, onOpenDetail } = board();
    expect(card.querySelectorAll("button[title^='Move to']")).toHaveLength(0);
    const status = screen.getByRole("button", { name: `Change status of ${title}: Todo` });
    expect(status.getAttribute("title")).toContain("Todo");
    expect(status.textContent).toBe("");
    expect(status.querySelector(".lens-project-action-dot")).toBeTruthy();
    expect(card.querySelector("select")).toBeNull();
    fireEvent.keyDown(status, { key: "Enter" });
    expect(screen.getByRole("menuitem", { name: "Cancelled" })).toBeTruthy();
    fireEvent.click(screen.getByRole("menuitem", { name: "In Review" }));
    expect(onMove).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("menuitem", { name: "Backlog" }));
    expect(onMove).toHaveBeenCalledWith(item.id, "backlog", expect.objectContaining({ target: item.id }));
    expect(onOpenDetail).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: `Open ${title}` }));
    expect(onOpenDetail).toHaveBeenCalledWith(item.id);
  });

  it("keeps the full title and description with one meta row and no placeholder marks", () => {
    const { card } = board({ description: "" });
    const heading = card.querySelector(".lens-board-kanban-card-title");
    expect(heading?.getAttribute("title")).toBe(title);
    expect(heading?.textContent).toBe(title);
    expect(card.querySelector(".lens-board-kanban-card-desc")).toBeNull();
    expect(card.querySelectorAll(".lens-project-action-card-meta")).toHaveLength(1);
    expect(card.querySelector(".lens-project-action-card-meta .lens-project-action-age")).toBeTruthy();
    expect(card.querySelector(".lens-board-priority, .lens-project-action-avatar")).toBeNull();
  });

  it("shows the assignee's identicon and non-default priority with the age below the description", () => {
    const { card } = board({ assignee: { type: "profile", id: "prism" }, priority: "high" });
    expect(card.querySelector(".lens-board-kanban-card-desc")?.textContent).toBe(task.description);
    const meta = card.querySelector(".lens-project-action-card-meta");
    expect(meta?.querySelector("[title='prism'] svg.lens-project-action-avatar-mark")).toBeTruthy();
    expect(meta?.querySelector(".lens-board-card-owner")?.textContent).toBe("prism");
    expect(meta?.querySelector("[data-priority='high']")).toBeTruthy();
    expect(meta?.lastElementChild?.className).toBe("lens-project-action-age");
  });

  it("folds a Markdown description to clean text on the card face", () => {
    const { card } = board({ description: "**Now:** Built.\n\n**Left:**\n- prism checks `r9`\n- Owner installs" });
    expect(card.querySelector(".lens-board-kanban-card-desc")?.textContent).toBe("Now: Built. Left: prism checks r9 Owner installs");
  });

  it("wraps the title to two lines and truncates the description to one", () => {
    const css = readFileSync(resolve(__dirname, "action-board.css"), "utf8");
    const titleRule = css.match(/\.lens-board-kanban-card-title\s*\{([^}]*)}/)?.[1];
    const descriptionRule = css.match(/\.lens-board-kanban-card-desc\s*\{([^}]*)}/)?.[1];
    expect(titleRule).toMatch(/-webkit-line-clamp:\s*2/);
    expect(titleRule).not.toMatch(/white-space:\s*nowrap/);
    expect(descriptionRule).toMatch(/white-space:\s*nowrap/);
    expect(descriptionRule).toMatch(/text-overflow:\s*ellipsis/);
  });

  it("keeps the open task out of an accent outline in both board views", () => {
    const css = readFileSync(resolve(__dirname, "action-board.css"), "utf8");
    for (const selector of [".lens-board-kanban-card", ".lens-project-action-column-cards > article"]) {
      const selected = css.split(selector + '[data-selected="true"] {')[1]?.split("}")[0];
      expect(selected).toContain("background:");
      expect(selected).not.toContain("var(--lens-accent)");
    }
  });

  it("keeps dragging the task id to a destination column", () => {
    const { card, onMove, onSelect } = board();
    const transfer = new Map<string, string>([["text/plain", "other-project-id"]]);
    const dataTransfer = { effectAllowed: "", setData: vi.fn(transfer.set.bind(transfer)), getData: transfer.get.bind(transfer) };
    fireEvent.drop(screen.getByRole("heading", { name: "Done" }).closest("section")!, { dataTransfer });
    expect(onMove).not.toHaveBeenCalled();
    fireEvent.dragStart(card.querySelector("[draggable=true]")!, { dataTransfer });
    expect(dataTransfer.setData).toHaveBeenCalledWith("text/plain", item.id);
    fireEvent.drop(screen.getByRole("heading", { name: "Done" }).closest("section")!, { dataTransfer });
    expect(onMove).toHaveBeenCalledWith(item.id, "done", expect.objectContaining({ target: item.id })); // adapted: the drop carries its displayed intent
    expect(onSelect).toHaveBeenCalledWith(item.id);
  });
});
