// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProjectDocSummary } from "@/ui/extensions/host";
import { parsePage } from "./pageFormat/parse";
import { DirectoryCover } from "./DirectoryCover";

afterEach(cleanup);

const doc: ProjectDocSummary = {
  project_id: "project-1", kind: "plans", slug: "roadmap", title: "Roadmap · 14 December 2026",
  status: "draft", importance: "", updated_at: 0, path: "/plans/roadmap.md", wikilinks: [], metadata: {},
};

describe("Directory reader cover", () => {
  it("uses the page byline, calendar date and ticket even when the index header is absent", () => {
    const open = vi.fn();
    const { page } = parsePage("---\nauthor: triage\ndate: 14 December 2026\nticket: T-909\n---\n# Roadmap");
    render(<DirectoryCover doc={doc} section="plans" frontmatter={page.frontmatter} onOpenTicket={open} />);
    expect(screen.getByRole("heading", { name: "Roadmap" })).toBeTruthy();
    expect(screen.getByText("triage").querySelector("svg path")).toBeTruthy();
    expect(screen.getByText("14 Dec 2026")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "T-909" }));
    expect(open).toHaveBeenCalledWith("T-909");
  });

  it("uses the recorded writer over a stale owner and preserves the UTC day of a written date", () => {
    render(<DirectoryCover doc={{ ...doc, date: "2026-12-14", owner: "reporter", last_author: "verifier" }}
      section="reports" frontmatter={parsePage("").page.frontmatter} onOpenTicket={vi.fn()} />);
    expect(screen.getByText("verifier")).toBeTruthy();
    expect(screen.queryByText("reporter")).toBeNull();
    expect(screen.getByText("14 Dec 2026")).toBeTruthy();
  });

  it("shows no invented metadata, empty separator or false ticket action on sparse pages", () => {
    const { container } = render(<DirectoryCover doc={{ ...doc, title: "Launch", last_author: null }}
      section="specs" frontmatter={parsePage("").page.frontmatter} onOpenTicket={vi.fn()} />);
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.queryByText("/")).toBeNull();
    expect(screen.getByText("Author unlisted").querySelector("svg")).toBeNull();
    expect(container.querySelector(".nd-cover-meta")?.textContent).toBe("Author unlisted");
    expect(container.querySelector(".lens-nerve-art rect")).toBeTruthy();
  });
});
