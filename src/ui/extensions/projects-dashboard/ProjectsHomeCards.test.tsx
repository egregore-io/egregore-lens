// @vitest-environment jsdom
import { useState } from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectMeta } from "@/ui/extensions/host";
import { ProjectsHomeCards, ProjectsHomeCardStyles, useProjectsHomeCardStyle, type ProjectsHomeCardRow } from "./ProjectsHomeCards";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const cardsCSS = readFileSync(resolve(__dirname, "ProjectsHomeCards.css"), "utf8");

const projects: ProjectMeta[] = ["Aster", "Birch", "Clover"].map(name => ({ id: name, name, session_count: 0, updated_at: 0, created_at: 0 }));
const chat = vi.fn(), go = vi.fn(), restore = vi.fn();
const rows = projects.map(project => ({ project, working: 2, needs: 3, blocked: 1, review: 4,
  manager: <button onClick={() => chat(project.id)}>Chat with {project.name} PM</button>,
  activityTimes: [Date.now() - 1000],
}));

function Home({ cards = rows, editing = false }: { cards?: ProjectsHomeCardRow[]; editing?: boolean } = {}) {
  const [style, change] = useProjectsHomeCardStyle();
  const [expandedId, onExpand] = useState<string | null>(null);
  return <>
    <ProjectsHomeCardStyles style={style} onChange={change} />
    <ProjectsHomeCards style={style} rows={cards} archived={[{ ...projects[0], id: "old", name: "Archived project" }]}
      expandedId={expandedId} onExpand={onExpand} onGo={go} onRestore={restore}
      renderNeeds={id => editing ? <input aria-label={`Answer for ${id}`} /> : <span>{id} work</span>} />
  </>;
}
beforeEach(() => { window.localStorage.clear(); vi.clearAllMocks(); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe("Projects Center cards", () => {
  it("exposes shared theme targets for cards, counts, style choices and expanded controls", () => {
    render(<Home />);
    const styles = screen.getByRole("group", { name: "Card style" });
    expect(styles.classList.contains("lens-pill-group")).toBe(true);
    expect(within(styles).getByRole("button", { name: /Card style A/ }).closest('.lens-pill[data-active="true"]')).toBeTruthy();
    const card = screen.getByRole("button", { name: "Aster" });
    expect(card.closest(".lens-surface")).toBeTruthy();
    expect(within(card).getByLabelText("1 blocked").classList.contains("lens-chip")).toBe(true);
    fireEvent.click(card);
    const detail = screen.getByRole("region", { name: "Aster details" });
    expect(detail.classList.contains("lens-panel-surface")).toBe(true);
    expect(within(detail).getByRole("button", { name: "Close" }).classList.contains("lens-icon-button")).toBe(true);
  });
  it("defaults to A, remembers the choice and renders real C activity", () => {
    const { unmount } = render(<Home />);
    expect(screen.getByRole("button", { name: /Card style A/ }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: /Card style C/ }));
    unmount();
    render(<Home />);
    expect(screen.getByRole("button", { name: /Card style C/ }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getAllByRole("img", { name: /activity.*24 hours/i })).toHaveLength(3);
  });
  it("keeps a saved B preference when returning to Projects Center", () => {
    const view = render(<Home />);
    fireEvent.click(screen.getByRole("button", { name: /Card style B/ }));
    view.unmount();
    render(<Home />);
    expect(screen.getByRole("button", { name: /Card style B/ }).getAttribute("aria-pressed")).toBe("true");
  });
  it("shows saved project icons and opens the project to manage its unassigned PM", () => {
    const project = { ...projects[0], icon: "database" };
    render(<Home cards={[{ ...rows[0], project, manager: null }]} />);
    const card = screen.getByRole("button", { name: project.name });
    expect(card.querySelector(".lucide-database")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Open Aster to assign a project manager" }));
    expect(go).toHaveBeenCalledWith(project.id);
    expect(card.getAttribute("aria-expanded")).toBe("false");
  });
  it("keeps unavailable activity distinct from measured zero", () => {
    render(<Home cards={[{ ...rows[0], activityTimes: undefined }, { ...rows[1], activityTimes: [] }]} />);
    fireEvent.click(screen.getByRole("button", { name: /Card style C/ }));
    expect(screen.getAllByRole("img", { name: /activity.*24 hours/i })).toHaveLength(1);
    expect(screen.getByText("Activity unavailable")).toBeTruthy();
  });
  it("renders four accessible metrics and independent PM and project navigation buttons", () => {
    render(<Home />);
    for (const label of ["2 agents working", "3 need action", "1 blocked", "4 in review"])
      expect(screen.getAllByLabelText(label)).toHaveLength(3);
    fireEvent.click(screen.getByRole("button", { name: "Chat with Aster PM" }));
    fireEvent.click(screen.getByRole("button", { name: "Go to Aster" }));
    expect(chat).toHaveBeenCalledWith("Aster");
    expect(go).toHaveBeenCalledWith("Aster");
    expect(screen.getByRole("button", { name: "Aster" }).getAttribute("aria-expanded")).toBe("false");
  });
  it("inserts the selected project under its row, exposes only that panel and returns focus on close", () => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
    render(<Home />);
    fireEvent.click(screen.getByRole("button", { name: /Card style A/ }));
    const a = screen.getByRole("button", { name: "Aster" });
    fireEvent.click(a);
    const panel = screen.getByRole("region", { name: "Aster details" });
    const birch = screen.getByRole("button", { name: "Birch" });
    const clover = screen.getByRole("button", { name: "Clover" });
    expect(birch.compareDocumentPosition(panel) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(panel.compareDocumentPosition(clover) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(clover);
    expect(screen.queryByRole("region", { name: "Aster details" })).toBeNull();
    const next = screen.getByRole("region", { name: "Clover details" });
    expect(within(next).getByText("Clover work")).toBeTruthy();
    fireEvent.click(within(next).getByRole("button", { name: "Close" }));
    expect(document.activeElement).toBe(clover);
  });
  it.each([[522, "1"], [800, "2"]])("reserves enough room for four flat-card metrics at %i px", (width, columns) => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(Number(width));
    const { container } = render(<Home />);
    const cardGrid = container.querySelector<HTMLElement>(".ph-cards-grid");
    expect(cardGrid?.style.getPropertyValue("--ph-columns")).toBe(columns);
  });
  it.each(["resize", "reorder"])("keeps the focused answer and selection through a card %s", reason => {
    let width = 800;
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(() => width);
    let resize = () => {};
    vi.stubGlobal("ResizeObserver", class {
      constructor(fn: () => void) { resize = fn; }
      observe() {}
      disconnect() {}
    });
    try {
      const view = render(<Home editing />);
      fireEvent.click(screen.getByRole("button", { name: "Birch" }));
      const input = screen.getByRole("textbox", { name: "Answer for Birch" }) as HTMLInputElement;
      input.focus();
      fireEvent.change(input, { target: { value: "Wait for review" } });
      input.setSelectionRange(4, 8);
      if (reason === "resize") {
        width = 500;
        act(resize);
      } else {
        view.rerender(<Home editing cards={[rows[2], rows[0], rows[1]]} />);
      }
      const after = screen.getByRole("textbox", { name: "Answer for Birch" }) as HTMLInputElement;
      expect(after.value).toBe("Wait for review");
      expect(document.activeElement).toBe(after);
      expect([after.selectionStart, after.selectionEnd]).toEqual([4, 8]);
    } finally { vi.unstubAllGlobals(); }
  });
  it("restores an archived project without opening a live card", () => {
    render(<Home />);
    fireEvent.click(screen.getByRole("button", { name: "Archived (1)" }));
    fireEvent.click(screen.getByRole("button", { name: "Restore Archived project" }));
    expect(restore).toHaveBeenCalledWith(expect.objectContaining({ id: "old" }));
  });
  it("animates both directions over 200ms and honors reduced motion", () => {
    expect(cardsCSS).toMatch(/grid-template-rows:\s*0fr/);
    expect(cardsCSS).toMatch(/grid-template-rows:\s*1fr/);
    expect(cardsCSS).toMatch(/transition:[^}]*grid-template-rows 200ms/);
    expect(cardsCSS).toMatch(/prefers-reduced-motion: reduce[^}]+transition: none/);
  });
});
