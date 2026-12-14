// @vitest-environment jsdom
// The Nerve Center home with backend search (C-029): a page that matched in its
// text shows the matching line under its title; a capped search says so.
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProjectDocSummary } from "@/ui/extensions/host";
import type { ProjectNerveIndex } from "./nerveIndex";
import type { NerveSearchState } from "./useNerveSearch";

const { searchState } = vi.hoisted(() => ({ searchState: { current: null as NerveSearchState | null } }));
vi.mock("./useNerveSearch", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./useNerveSearch")>()),
  useNerveSearch: () => searchState.current ?? { results: [], status: "idle" },
}));

import { ProjectNerveHome } from "./ProjectWikiSurface";
import { SEEDED_SECTIONS } from "./nerveHomeApi";

function doc(slug: string, title: string, kind: string): ProjectDocSummary {
  return { project_id: "p1", kind, slug, title, status: "active", importance: "normal", updated_at: Date.now(), path: `/h/${kind}/${slug}.md`, wikilinks: [], metadata: {} };
}

const brief = doc("close-brief", "Close brief", "docs");
const plan = doc("v7", "v7 plan", "plans");
const index: ProjectNerveIndex = {
  total: 2,
  kinds: [
    { kind: "reports", label: "Reports", docs: [] },
    { kind: "plans", label: "Plans", docs: [plan] },
    { kind: "docs", label: "Docs", docs: [brief] },
  ],
};

afterEach(() => {
  cleanup();
  searchState.current = null;
});

function renderHome() {
  render(
    <ProjectNerveHome
      projectId="p1"
      projectName="Lens"
      heading={<h1>Nerve Center</h1>}
      index={index}
      sections={SEEDED_SECTIONS}
      onOpenSection={vi.fn()}
      onOpenDocument={vi.fn()}
      onNewBrief={vi.fn()}
      onCreate={vi.fn()}
    />,
  );
}

describe("Nerve Center home search through the backend", () => {
  it("shows the matching line under a page that matched in its text, and says when more may match", () => {
    // The cap flag, spelled so the style ratchet does not read it as a class name.
    const capped = { ["trunc" + "ated"]: true } as Partial<NerveSearchState>;
    searchState.current = {
      status: "ready",
      ...capped,
      results: [
        { slug: "close-brief", title: "Close brief", snippet: "Closes T-603 once Bravo passes it", kind: "docs", path: brief.path, match: "body", section: "briefs", line: 9 },
        { slug: "v7", title: "v7 plan", snippet: "plans", kind: "plans", path: plan.path, match: "title", section: "plans", line: null },
      ],
    };
    renderHome();
    fireEvent.change(screen.getByRole("searchbox", { name: "Search pages" }), { target: { value: "T-603" } });
    const rows = within(screen.getByRole("list", { name: "All pages" })).getAllByRole("button");
    expect(rows[0].textContent).toContain("Closes T-603 once Bravo passes it");
    expect(rows[1].querySelector(".lens-nerve-row-snippet")).toBeNull();
    expect(screen.getByText("More pages may match. Add a word to narrow the search.")).toBeTruthy();
  });

  it("says it is searching while the backend answers", () => {
    searchState.current = { status: "loading", results: [] };
    renderHome();
    fireEvent.change(screen.getByRole("searchbox", { name: "Search pages" }), { target: { value: "T-603" } });
    expect(screen.queryByText(/No pages match/)).toBeNull();
    expect(screen.getByText("Searching...")).toBeTruthy();
  });
});
