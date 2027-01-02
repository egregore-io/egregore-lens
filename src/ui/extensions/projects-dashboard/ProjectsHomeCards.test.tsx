// @vitest-environment jsdom
import { useState } from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectMeta } from "@/ui/extensions/host";
import { CardCounts, ProjectsHomeCards, type ProjectsHomeCardRow } from "./ProjectsHomeCards";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const cardsCSS = readFileSync(resolve(__dirname, "ProjectsHomeCards.css"), "utf8");

const projects: ProjectMeta[] = ["Aster", "Birch", "Clover"].map(name => ({ id: name, name, session_count: 0, updated_at: 0, created_at: 0 }));
const chat = vi.fn(), go = vi.fn(), restore = vi.fn();
const rows = projects.map(project => ({ project, working: 2, needs: 3, blocked: 1, review: 4,
  manager: <button onClick={() => chat(project.id)}>Chat with {project.name} PM</button>,
}));

function Home({ cards = rows, editing = false }: { cards?: ProjectsHomeCardRow[]; editing?: boolean } = {}) {
  const [expandedId, onExpand] = useState<string | null>(null);
  return <>
    <ProjectsHomeCards rows={cards} archived={[{ ...projects[0], id: "old", name: "Archived project" }]}
      expandedId={expandedId} onExpand={onExpand} onGo={go} onRestore={restore}
      renderNeeds={id => editing ? <input aria-label={`Answer for ${id}`} /> : <span>{id} work</span>} />
  </>;
}
beforeEach(() => { window.localStorage.clear(); vi.clearAllMocks(); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe("Projects Center cards", () => {
  it("groups the PM label with its manager and omits it for unassigned projects", () => {
    render(<Home cards={[{ ...rows[0], togglePin: vi.fn() }, { ...rows[1], manager: null }]} />);
    expect(screen.getByText("PM ·").nextElementSibling).toBe(screen.getByRole("button", { name: "Chat with Aster PM" }));
    expect(screen.getByRole("button", { name: "Open Birch to assign a project manager" })).toBeTruthy();
  });
  it("renders the approved cards without prototype style controls", () => {
    render(<Home />);
    expect(screen.queryByRole("group", { name: "Card style" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Card style [ABC]/ })).toBeNull();
  });
  it("exposes shared theme targets for cards, counts and expanded controls", () => {
    render(<Home />);
    const card = screen.getByRole("button", { name: "Preview Aster" });
    expect(card.closest(".lens-card-surface")).toBeTruthy();
    expect(within(card).getByLabelText("1 blocked").classList.contains("lens-chip")).toBe(true);
    fireEvent.click(card);
    const detail = screen.getByRole("region", { name: "Aster details" });
    expect(detail.classList.contains("lens-panel-surface")).toBe(true);
    expect(within(detail).getByRole("button", { name: "Close" }).classList.contains("lens-icon-button")).toBe(true);
  });
  it("shows saved project icons and opens the project to manage its unassigned PM", () => {
    const project = { ...projects[0], icon: "database" };
    render(<Home cards={[{ ...rows[0], project, manager: null }]} />);
    const card = screen.getByRole("button", { name: project.name });
    expect(card.querySelector(".lucide-database")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Open Aster to assign a project manager" }));
    expect(go).toHaveBeenCalledWith(project.id);
    expect(screen.getByRole("button", { name: "Preview Aster" }).getAttribute("aria-expanded")).toBe("false");
  });
  it("renders ticket metrics and independent PM and project navigation buttons", () => {
    render(<Home />);
    expect(screen.queryByLabelText("2 agents working")).toBeNull();
    expect(screen.queryByLabelText("3 need action")).toBeNull();
    for (const label of ["1 blocked", "4 in review"])
      expect(screen.getAllByLabelText(label)).toHaveLength(3);
    fireEvent.click(screen.getByRole("button", { name: "Chat with Aster PM" }));
    fireEvent.click(screen.getByRole("button", { name: "Go to Aster" }));
    expect(chat).toHaveBeenCalledWith("Aster");
    expect(go).toHaveBeenCalledWith("Aster");
    expect(screen.getByRole("button", { name: "Preview Aster" }).getAttribute("aria-expanded")).toBe("false");
  });
  it("inserts the selected project under its row, exposes only that panel and returns focus on close", () => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
    render(<Home />);
    const a = screen.getByRole("button", { name: "Preview Aster" });
    fireEvent.click(a);
    const panel = screen.getByRole("region", { name: "Aster details" });
    const birch = screen.getByRole("button", { name: "Preview Birch" });
    const clover = screen.getByRole("button", { name: "Preview Clover" });
    expect(a.compareDocumentPosition(panel) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(panel.compareDocumentPosition(birch) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(clover);
    expect(screen.queryByRole("region", { name: "Aster details" })).toBeNull();
    const next = screen.getByRole("region", { name: "Clover details" });
    expect(within(next).getByText("Clover work")).toBeTruthy();
    fireEvent.click(within(next).getByRole("button", { name: "Close" }));
    expect(document.activeElement).toBe(clover);
  });
  it("uses one full-width column, with the preview immediately under the selected project", () => {
    const { container } = render(<Home />);
    fireEvent.click(screen.getByRole("button", { name: "Preview Birch" }));
    const panel = container.querySelector(".ph-card-panel-wrap");
    expect(panel?.previousElementSibling?.textContent).toContain("Birch");
    expect(cardsCSS).toMatch(/\.ph-cards-grid\s*\{[^}]*grid-template-columns:\s*minmax\(0, 1fr\)/);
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
      fireEvent.click(screen.getByRole("button", { name: "Preview Birch" }));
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
    fireEvent.click(screen.getByRole("button", { name: "Archived · 1" }));
    fireEvent.click(screen.getByRole("button", { name: "Restore Archived project" }));
    expect(restore).toHaveBeenCalledWith(expect.objectContaining({ id: "old" }));
  });
  it("takes the details away at once when they close, and opens them anew", () => {
    const { container } = render(<Home />);
    const preview = screen.getByRole("button", { name: "Preview Birch" });
    fireEvent.click(preview);
    const first = container.querySelector(".ph-card-panel-wrap");
    fireEvent.click(preview);
    expect(container.querySelector(".ph-card-panel-wrap")).toBeNull();
    fireEvent.click(preview);
    expect(container.querySelector(".ph-card-panel-wrap")).not.toBe(first);
  });

  // Gate 2 fix 8: only counters above zero, each named on hover; one "–" for none.
  it("separates ticket progress, review, Ready and open decisions from agent activity", () => {
    render(<CardCounts working={1} needs={0} blocked={0} review={2} progress={3} ready={4} decisions={5} />);
    for (const label of ["1 agent working", "2 in review", "3 in progress", "4 need oversight", "5 open decisions"])
      expect(screen.getByTitle(label)).toBeTruthy();
  });

  it("shows only counters above zero, each with a tooltip naming it", () => {
    render(<CardCounts working={2} needs={0} blocked={null} review={1} />);
    expect(screen.getByTitle("2 agents working")).toBeTruthy();
    expect(screen.getByTitle("1 in review")).toBeTruthy();
    expect(screen.queryByLabelText(/need action/)).toBeNull();
    expect(screen.queryByLabelText(/blocked/)).toBeNull();
    expect(screen.queryByText("0")).toBeNull();
    expect(screen.queryByText("–")).toBeNull();
  });
  it("uses one quiet sign for none, whether the counts are zero or not known yet", () => {
    const { unmount } = render(<CardCounts working={0} needs={0} blocked={0} review={0} />);
    expect(screen.getByText("–").getAttribute("title")).toBe("Nothing working, waiting, blocked or in review");
    unmount();
    render(<CardCounts working={null} needs={0} blocked={null} review={0} />);
    expect(screen.getAllByText("–")).toHaveLength(1);
    expect(screen.getByText("–").getAttribute("title")).toBe("Not all counts are known yet");
    expect(screen.queryByText("0")).toBeNull();
  });
});
it("opens the project by its cover or name without requiring a preview", () => {
  render(<Home />);
  fireEvent.click(screen.getByRole("button", { name: "Aster" }));
  expect(go).toHaveBeenCalledWith("Aster");
  expect(screen.queryByRole("region", { name: "Aster details" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Preview Aster" }));
  expect(screen.getByRole("region", { name: "Aster details" })).toBeTruthy();
  expect(go).toHaveBeenCalledTimes(1);
});

it("shares out fallback illustrations independently of order and preserves explicit covers", async () => {
  const { portfolioCovers, COVERS } = await import("../../design/ProjectLandscape");
  const projects = COVERS.map((_, i) => ({ id: String(i * 6), cover: i === 2 ? "Sail" : undefined }));
  const covers = portfolioCovers(projects);
  expect(new Set(covers.values()).size).toBe(COVERS.length);
  expect(covers.get("12")).toBe("Sail");
  expect(portfolioCovers([...projects].reverse())).toEqual(covers);
});
