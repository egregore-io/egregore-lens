// @vitest-environment jsdom
// The Nerve Center tab's home, section pages and dialogs (iteration 6, C-028 to C-041).
import React, { useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectDocSummary } from "@/ui/extensions/host";

const { listProjectDocsMock, promoteProjectDocMock, searchProjectDocsMock } = vi.hoisted(() => ({
  listProjectDocsMock: vi.fn(),
  promoteProjectDocMock: vi.fn(),
  // The page-text search is the default; here it fails, so the home falls back to the title match.
  searchProjectDocsMock: vi.fn(async () => {
    throw new Error("no search backend in this test");
  }),
}));

vi.mock("@/ui/extensions/host", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/ui/extensions/host")>()),
  listProjectDocs: listProjectDocsMock,
  promoteProjectDoc: promoteProjectDocMock,
  searchProjectDocs: searchProjectDocsMock,
}));

vi.mock("../project-wiki/ProjectDocumentSurface", () => ({
  ProjectDocumentPane: ({
    documentRef,
    projectName,
    onOpenNerveHome,
    onOpenSection,
    onOpenInOwnTab,
  }: {
    documentRef: { slug: string };
    projectName?: string;
    onOpenNerveHome?: () => void;
    onOpenSection?: (id: string) => void;
    onOpenInOwnTab?: () => void;
  }) => (
    <div>
      <div data-testid="page">{documentRef.slug}</div>
      <button type="button" onClick={onOpenNerveHome}>{`${projectName} crumb home`}</button>
      <button type="button" onClick={() => onOpenSection?.("specs")}>crumb section</button>
      {onOpenInOwnTab ? <button type="button" onClick={onOpenInOwnTab}>header own tab</button> : null}
    </div>
  ),
}));

import { resetNerveIndexForTests } from "../project-wiki/nerveIndex";
import { ProjectNerveCenterTab, type NerveCenterPage, type NerveCenterTarget } from "./ProjectNerveCenterTab";
import {
  BUILT_IN_TEMPLATES,
  CREATE_UNAVAILABLE_REASON,
  NerveHomeApiProvider,
  createNerveHomeApi,
  type NerveHomeApi,
} from "../project-wiki/nerveHomeApi";

const ROOT = "/home/u/.local/state/lens/projects/p1";
const NOW = Date.now();

function doc(patch: Partial<ProjectDocSummary> & { slug: string; kind: string }): ProjectDocSummary {
  return {
    project_id: "p1",
    title: patch.slug,
    status: "active",
    importance: "normal",
    path: `${ROOT}/${patch.kind}/${patch.slug}.md`,
    wikilinks: [],
    metadata: {},
    updated_at: NOW - 60_000,
    ...patch,
  } as ProjectDocSummary;
}

const DOCS: Record<string, ProjectDocSummary[]> = {
  plans: [doc({ kind: "plans", slug: "v7-plan", title: "Nerve Center v7 build plan", owner: "triage", checklist_done: 3, checklist_total: 4, updated_at: NOW - 6 * 60_000 })],
  reports: [doc({ kind: "reports", slug: "report-24h", title: "24-hour report", owner: "triage", updated_at: NOW - 3 * 3_600_000 })],
  docs: [
    doc({ kind: "docs", slug: "close-brief", title: "Close brief · Lens r8h.3", header: { section: "briefs", author: "Planner" }, updated_at: NOW - 12 * 60_000 }),
    doc({ kind: "docs", slug: "glass", title: "Smoked glass token spec", section: "specs", owner: "scribe", updated_at: NOW - 4 * 60_000 }),
    doc({ kind: "docs", slug: "c45", title: "C45 Agent identity claims", repo: "egregore-lens", owner: "Planner", updated_at: NOW - 5 * 86_400_000 }),
  ],
  inbox: [],
};

function Harness({
  layout,
  initialTarget = {},
  api,
  onPageSpy,
  onTargetSpy,
  nerveRoot = ROOT,
}: {
  layout?: React.ComponentProps<typeof ProjectNerveCenterTab>["layout"];
  initialTarget?: NerveCenterTarget;
  api?: NerveHomeApi;
  onPageSpy?: (page: NerveCenterPage | null) => void;
  onTargetSpy?: (target: NerveCenterTarget) => void;
  nerveRoot?: string;
}) {
  const [target, setTarget] = useState<NerveCenterTarget>(initialTarget);
  const [page, setPage] = useState<NerveCenterPage | null>(null);
  const tab = (
    <ProjectNerveCenterTab
      layout={layout}
      projectId="p1"
      projectName="Lens"
      nerveRoot={nerveRoot}
      target={target}
      page={page}
      onTarget={(next) => {
        onTargetSpy?.(next);
        setTarget(next);
      }}
      onPage={(next) => {
        onPageSpy?.(next);
        setPage(next);
      }}
      onOpenDocumentTab={vi.fn()}
      onOpenFolder={vi.fn()}
      trackers={null}
    />
  );
  return api ? <NerveHomeApiProvider api={api}>{tab}</NerveHomeApiProvider> : tab;
}

async function renderHome(props: React.ComponentProps<typeof Harness> = {}) {
  const view = render(<Harness {...props} />);
  // Wait for the pages: the home's list, or a section's count.
  if (props.initialTarget?.section) await screen.findByText(/^\d+ pages?(?: · |$)/);
  else await screen.findByRole("list", { name: "All pages" });
  return view;
}

beforeEach(() => {
  resetNerveIndexForTests();
  listProjectDocsMock.mockImplementation(async (_projectId: string, kind: string) => ({ project_id: "p1", kind, docs: DOCS[kind] ?? [] }));
  promoteProjectDocMock.mockReset();
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("Nerve Center home header (C-028, C-037)", () => {
  it("shows the title, one Open folder as an icon, Sections and templates and Create, and never the folder's path", async () => {
    const { container } = await renderHome();
    expect(screen.getByRole("heading", { level: 1, name: "Nerve Center" })).toBeTruthy();
    expect(screen.getAllByRole("button", { name: /Open folder/ })).toHaveLength(1);
    expect(within(screen.getByRole("group", { name: "Nerve center folder" })).getByRole("button", { name: "Open folder" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Sections and templates" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Create a page" })).toBeTruthy();
    expect(container.textContent).not.toContain(ROOT);
    expect(container.textContent).not.toMatch(/\.md\b/);
    expect(screen.queryByRole("button", { name: /Copy/ })).toBeNull();
  });
});

describe("Nerve Center home widgets (C-029 to C-036)", () => {
  it("lists pages by title with section pills and their counts", async () => {
    await renderHome();
    const pills = within(screen.getByRole("group", { name: "Filter pages by section" }));
    expect(pills.getAllByRole("button").map((pill) => pill.textContent)).toEqual([
      "All 5", "Plans 1", "Specs 1", "Briefs 1", "Reports 1", "Documents 1", "Decisions 0", "RCAs 0",
    ]);
    const list = screen.getByRole("list", { name: "All pages" });
    expect(within(list).getAllByRole("button").map((row) => row.querySelector(".lens-nerve-row-title")?.textContent)).toEqual([
      "Smoked glass token spec",
      "Nerve Center v7 build plan",
      "Close brief · Lens r8h.3",
      "24-hour report",
      "C45 Agent identity claims",
    ]);
    fireEvent.click(pills.getByRole("button", { name: /Specs/ }));
    expect(pills.getByRole("button", { name: /Specs/ }).getAttribute("aria-pressed")).toBe("true");
    const designs = screen.getByRole("list", { name: "Specs pages" });
    expect(within(designs).getAllByRole("button")).toHaveLength(1);
  });

  it("searches pages and works with the pills; a miss says so and offers the way back", async () => {
    await renderHome();
    const search = screen.getByRole("searchbox", { name: "Search pages" });
    fireEvent.change(search, { target: { value: "brief" } });
    // The widgets step aside while searching; results come straight below.
    expect(screen.queryByRole("region", { name: "Recently updated" })).toBeNull();
    const pills = within(screen.getByRole("group", { name: "Filter pages by section" }));
    await waitFor(() => expect(pills.getByRole("button", { name: /^All/ }).textContent).toBe("All 1"));
    expect(searchProjectDocsMock).toHaveBeenCalledWith("p1", "brief", { limit: 50, mode: "passages", ranking: "bm25" });
    expect(within(screen.getByRole("list", { name: "All pages" })).getByText("Close brief · Lens r8h.3")).toBeTruthy();
    fireEvent.click(pills.getByRole("button", { name: /Plans/ }));
    expect(screen.getByText("No pages match “brief”")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Show all pages" }));
    expect((search as HTMLInputElement).value).toBe("");
    expect(screen.getByRole("list", { name: "All pages" })).toBeTruthy();
    fireEvent.change(search, { target: { value: "glass" } });
    fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
    expect((search as HTMLInputElement).value).toBe("");
  });

  it("says who writes here from owners, with the author header as the fallback", async () => {
    await renderHome();
    expect(screen.getByLabelText("Who writes here").title).toBe("scribe, triage and 1 other write here");
  });

  it("names each page's file owner from the backend, the author only while no owner was set, nobody once cleared", async () => {
    const docs: Record<string, ProjectDocSummary[]> = {
      ...DOCS,
      docs: [
        // File owner partner wins over the header author.
        doc({ kind: "docs", slug: "close-brief", title: "Close brief", header: { section: "briefs", author: "Planner" }, page_owner: "pilot", page_owner_source: "record", updated_at: NOW - 60_000 }),
        // Owner cleared: the header owner and author name nobody.
        doc({ kind: "docs", slug: "glass", title: "Smoked glass", owner: "scribe", header: { author: "scribe" }, page_owner: null, page_owner_source: "none", updated_at: NOW - 2 * 60_000 }),
        // Never set: the author stands in.
        doc({ kind: "docs", slug: "c45", title: "C45", repo: "egregore-lens", page_owner: "Planner", page_owner_source: "page_author", updated_at: NOW - 3 * 60_000 }),
      ],
    };
    listProjectDocsMock.mockImplementation(async (_projectId: string, kind: string) => ({ project_id: "p1", kind, docs: docs[kind] ?? [] }));
    await renderHome();
    expect(screen.getByLabelText("Who writes here").title).toBe("pilot, Planner and 1 other write here");
    const list = screen.getByRole("list", { name: "All pages" });
    const ownerOf = (title: string) =>
      within(list).getByText(title).closest("button")?.querySelector(".lens-nerve-owner")?.textContent ?? "";
    expect(ownerOf("Close brief")).toBe("pilot");
    expect(ownerOf("Smoked glass")).toBe("");
    expect(ownerOf("C45")).toBe("Planner");
  });

  it("shows Recently updated newest first, with section and age, and opens a page from it", async () => {
    const onPageSpy = vi.fn();
    await renderHome({ onPageSpy });
    const recent = screen.getByRole("region", { name: "Recently updated" });
    const rows = within(recent).getAllByRole("button");
    expect(rows[0].textContent).toContain("Smoked glass token spec");
    expect(rows[0].textContent).toContain("Specs · 4m");
    fireEvent.click(rows[0]);
    expect(onPageSpy).toHaveBeenLastCalledWith({ kind: "docs", slug: "glass", title: "Smoked glass token spec" });
  });

  it("opens Horizon by default and links the landscape to the featured plan", async () => {
    const onPageSpy = vi.fn();
    const { container } = await renderHome({ onPageSpy });
    expect(container.querySelector('[data-style="horizon"] .lens-nerve-feature svg.sky')).toBeTruthy();
    expect(screen.getByText(/Reports show audit indexes/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "View details" }));
    expect(onPageSpy).toHaveBeenLastCalledWith({ kind: "plans", slug: "v7-plan", title: "Nerve Center v7 build plan" });
  });

  it("has a tile for each section with its count; the spotlight opens the latest page", async () => {
    const onPageSpy = vi.fn();
    const onTargetSpy = vi.fn();
    await renderHome({ layout: "spotlight", onPageSpy, onTargetSpy });
    const tiles = within(screen.getByRole("region", { name: "Page collections" }));
    for (const name of ["Open Briefs, 1 page", "Open Reports, 1 page", "Open Plans, 1 page", "Open Specs, 1 page", "Open Decisions, 0 pages", "Open Documents, 1 page", "Open RCAs, 0 pages"]) {
      expect(tiles.getByRole("button", { name })).toBeTruthy();
    }
    expect(screen.queryByRole("region", { name: "Plans in progress" })).toBeNull();
    fireEvent.click(tiles.getByRole("button", {name: "Read Smoked glass token spec"}));
    expect(onPageSpy).toHaveBeenLastCalledWith({ kind: "docs", slug: "glass", title: "Smoked glass token spec" });
  });
});

describe("Section landing (C-038) and the narrow section strip", () => {
  it("opens a section tile as a Directory, then restores scroll, filters, sort and focus from the reader", async () => {
    const onPageSpy = vi.fn();
    const { container } = await renderHome({ onPageSpy });
    container.style.overflowY = "auto";
    fireEvent.click(screen.getByRole("button", { name: "Open Briefs, 1 page" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("region", { name: "Page collections" })).toBeNull();
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "close" } });
    fireEvent.change(screen.getByLabelText("Author"), { target: { value: "Planner" } });
    fireEvent.change(screen.getByLabelText("Sort pages"), { target: { value: "Title A–Z" } });
    container.scrollTop = 75;
    fireEvent.click(screen.getByRole("button", { name: /Close brief/ }));
    expect(onPageSpy).toHaveBeenCalledWith({ kind: "docs", slug: "close-brief", title: "Close brief · Lens r8h.3" });
    container.scrollTop = 0;
    fireEvent.click(screen.getByRole("button", { name: "Back to Briefs" }));
    const restored = await screen.findByRole("button", { name: /Close brief/ });
    expect(container.scrollTop).toBe(75);
    expect(document.activeElement).toBe(restored);
    expect((screen.getByRole("searchbox") as HTMLInputElement).value).toBe("close");
    expect((screen.getByLabelText("Author") as HTMLSelectElement).value).toBe("Planner");
    expect((screen.getByLabelText("Sort pages") as HTMLSelectElement).value).toBe("Title A–Z");
    fireEvent.click(screen.getByRole("button", { name: "Nerve Center" }));
    expect(screen.getByRole("region", { name: "Page collections" })).toBeTruthy();
  });

  it("lists all six collections, keeping Decisions separate and offering the empty RCA template", async () => {
    await renderHome({ initialTarget: { section: "plans" } });
    const choices = screen.getByLabelText("Section") as HTMLSelectElement;
    expect(Array.from(choices.options, option => option.value)).toEqual(["plans", "specs", "briefs", "reports", "documents", "rcas"]);
    for (const option of Array.from(choices.options)) {
      fireEvent.change(screen.getByLabelText("Section"), { target: { value: option.value } });
      expect(screen.getByRole("heading", { level: 1, name: option.text })).toBeTruthy();
    }
    expect(screen.getByText("No RCAs yet")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Use RCA template/ }));
    expect(await screen.findByRole("dialog")).toBeTruthy();
  });

  it("searches across ticket, author and cause, resets misses, sorts and pages in 24-row batches", async () => {
    const reports = Array.from({ length: 26 }, (_, idx) => doc({
      kind: "reports", section: "rcas", slug: String(idx), title: `Report ${String(idx).padStart(2, "0")}`,
      updated_at: NOW + idx, header: { author: idx % 2 ? "Tess" : "Milo", ticket: "T-" + (idx + 100), cause: "bad timing" },
    }));
    listProjectDocsMock.mockImplementation(async (_p: string, kind: string) => ({ docs: kind === "reports" ? reports : [] }));
    await renderHome({ initialTarget: { section: "rcas" } });
    const rows = () => within(screen.getByRole("list", { name: "RCAs pages" })).getAllByRole("button");
    expect(rows()).toHaveLength(24);
    fireEvent.click(screen.getByRole("button", { name: /Show more/ }));
    expect(rows()).toHaveLength(26);
    fireEvent.change(screen.getByLabelText("Sort pages"), { target: { value: "Oldest first" } });
    expect(rows()[0].textContent).toContain("Report 00");
    fireEvent.change(screen.getByLabelText("Author"), { target: { value: "Tess" } });
    expect(rows()).toHaveLength(13);
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "T-107 timing tess" } });
    expect(rows()).toHaveLength(1);
    expect(rows()[0].textContent).toContain("Report 07");
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "absent" } });
    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(rows()).toHaveLength(24);
    expect(rows()[0].textContent).toContain("Report 25");
  });

  it("opens the guides at their own address, and a section called Knowledge Base as the section it is", async () => {
    const onTargetSpy = vi.fn();
    await renderHome({ onTargetSpy });
    fireEvent.click(screen.getByRole("button", { name: "Knowledge Base" }));
    expect(onTargetSpy).toHaveBeenLastCalledWith({ section: "knowledge-base/" });
    expect(await screen.findByRole("searchbox", { name: "Search the guides" }, { timeout: 10_000 })).toBeTruthy();
    cleanup();
    await renderHome({ initialTarget: { section: "knowledge-base" } });
    expect(screen.queryByRole("searchbox", { name: "Search the guides" })).toBeNull();
  }, 15_000);

  it("preserves the section landing for deep links", async () => {
    const onPageSpy = vi.fn();
    await renderHome({ onPageSpy, initialTarget: { section: "briefs" } });
    expect(screen.getByRole("heading", { level: 1, name: "Briefs" })).toBeTruthy();
    expect(screen.getByText("1 page")).toBeTruthy();
    const rows = within(screen.getByRole("list", { name: "Briefs pages" })).getAllByRole("button");
    expect(rows[0].textContent).toContain("Close brief · Lens r8h.3");
    expect(rows[0].textContent).toContain("Planner");
    // No read state in this build: no read/new chip, never a guess.
    expect(rows[0].querySelector(".lens-nerve-read-chip")).toBeNull();
    fireEvent.click(rows[0]);
    expect(onPageSpy).toHaveBeenLastCalledWith({ kind: "docs", slug: "close-brief", title: "Close brief · Lens r8h.3" });
  });

  it("goes back home by the breadcrumb and by the section strip", async () => {
    await renderHome({ initialTarget: { section: "decisions" } });
    expect(screen.getByRole("heading", { level: 1, name: "Decisions" })).toBeTruthy();
    expect(screen.getByText("No decisions yet")).toBeTruthy();
    const strip = within(screen.getByRole("navigation", { name: "Nerve Center sections" }));
    expect(strip.getByRole("button", { name: /Decisions/ }).getAttribute("aria-current")).toBe("page");
    fireEvent.click(strip.getByRole("button", { name: /Documents/ }));
    expect(screen.getByRole("heading", { level: 1, name: "Documents" })).toBeTruthy();
    fireEvent.click(within(screen.getByRole("navigation", { name: "Breadcrumb" })).getByRole("button", { name: "Nerve Center" }));
    expect(screen.getByRole("heading", { level: 1, name: "Nerve Center" })).toBeTruthy();
    expect(screen.getByRole("region", { name: "Page collections" })).toBeTruthy();
  });

  it("shows read, changed and new when the build keeps read state", async () => {
    const extra = doc({ kind: "docs", slug: "second", title: "Second brief", header: { section: "briefs" } });
    const third = doc({ kind: "docs", slug: "third", title: "Third brief", header: { section: "briefs" } });
    listProjectDocsMock.mockImplementation(async (_p: string, kind: string) => ({ docs: kind === "docs" ? [...DOCS.docs, extra, third] : DOCS[kind] ?? [] }));
    const api = createNerveHomeApi({
      listProjectPageReads: async () => ({
        project_id: "p1",
        reads: [
          { path: DOCS.docs[0].path, read_at: 1, read_sha256: "a", changed_since_read: false },
          { path: extra.path, read_at: 1, read_sha256: "b", changed_since_read: true },
        ],
      }),
    });
    render(<Harness api={api} initialTarget={{ section: "briefs" }} />);
    const list = await screen.findByRole("list", { name: "Briefs pages" });
    await waitFor(() =>
      expect([...list.querySelectorAll(".lens-nerve-read-chip")].map((chip) => chip.textContent)).toEqual(["changed", "new", "read"]),
    );
  });

  it("moves an inbox arrival into Reports and opens it", async () => {
    const arrival = doc({ kind: "inbox", slug: "nightly", title: "Nightly audit" });
    listProjectDocsMock.mockImplementation(async (_p: string, kind: string) => ({ docs: kind === "inbox" ? [arrival] : DOCS[kind] ?? [] }));
    promoteProjectDocMock.mockResolvedValue({ slug: "nightly", title: "Nightly audit" });
    const onPageSpy = vi.fn();
    render(<Harness initialTarget={{ section: "reports" }} onPageSpy={onPageSpy} />);
    const arrivals = within(await screen.findByRole("region", { name: "New arrivals" }));
    await act(async () => {
      fireEvent.click(arrivals.getByRole("button", { name: "Move to Reports" }));
    });
    expect(promoteProjectDocMock).toHaveBeenCalledWith("p1", "nightly", "reports");
    expect(onPageSpy).toHaveBeenLastCalledWith({ kind: "reports", slug: "nightly", title: "Nightly audit" });
  });
});

describe("Sections and templates (C-039)", () => {
  it("lists each section's template, origin and storage; New section is off with its reason without a backend", async () => {
    await renderHome({ api: createNerveHomeApi() });
    fireEvent.click(screen.getByRole("button", { name: "Sections and templates" }));
    const dialog = within(screen.getByRole("dialog"));
    const sections = within(dialog.getByRole("list", { name: "Sections" }));
    const rows = sections.getAllByRole("button");
    expect(rows.map((row) => row.querySelector(".lens-nerve-catalogue-name")?.textContent)).toEqual([
      "Plans1", "Specs1", "Briefs1", "Reports1", "Documents1", "Decisions0", "RCAs0",
    ]);
    expect(rows[1].textContent).toContain("Design template");
    expect(rows[1].textContent).toContain("ships with Lens");
    expect(rows[1].textContent).toContain("kept in the Nerve Center");
    expect(within(dialog.getByRole("list", { name: "Templates" })).getAllByRole("listitem")).toHaveLength(BUILT_IN_TEMPLATES.length);
    expect(dialog.getByText("How to write a template")).toBeTruthy();
    const add = dialog.getByRole("button", { name: "New section" }) as HTMLButtonElement;
    expect(add.disabled).toBe(true);
    expect(dialog.getByText("Adding a section comes in a later update.")).toBeTruthy();
    fireEvent.click(rows[5]);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("heading", { level: 1, name: "Decisions" })).toBeTruthy();
  });

  it("closes on Escape", async () => {
    await renderHome();
    fireEvent.click(screen.getByRole("button", { name: "Sections and templates" }));
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });
});

describe("Create a page (C-040, C-041)", () => {
  it("is off with its reason when the build cannot create pages", async () => {
    await renderHome({ api: createNerveHomeApi() });
    fireEvent.click(screen.getByRole("button", { name: "Create a page" }));
    const dialog = within(screen.getByRole("dialog"));
    fireEvent.change(dialog.getByLabelText("Title"), { target: { value: "Q2 retention" } });
    expect((dialog.getByRole("button", { name: "Create" }) as HTMLButtonElement).disabled).toBe(true);
    expect(dialog.getByText(CREATE_UNAVAILABLE_REASON)).toBeTruthy();
  });

  it("creates from the chosen template into its section, then opens the new page", async () => {
    const createProjectPage = vi.fn(async () => ({
      project_id: "p1",
      section: "specs",
      template: "design",
      page: doc({ kind: "docs", slug: "q2-design", title: "Q2 design" }),
    }));
    const api = createNerveHomeApi({ createProjectPage });
    const onPageSpy = vi.fn();
    await renderHome({ api, onPageSpy });
    fireEvent.click(screen.getByRole("button", { name: "Create a page" }));
    const dialog = within(screen.getByRole("dialog"));
    const templates = within(dialog.getByRole("radiogroup", { name: "Template" }));
    expect(templates.getAllByRole("radio").map((tile) => tile.querySelector("b")?.textContent)).toEqual(BUILT_IN_TEMPLATES.map((t) => t.label));
    fireEvent.click(templates.getByRole("radio", { name: "Design" }));
    expect((dialog.getByLabelText("Goes in") as HTMLSelectElement).value).toBe("specs");
    const create = dialog.getByRole("button", { name: "Create" }) as HTMLButtonElement;
    expect(create.disabled).toBe(true);
    fireEvent.change(dialog.getByLabelText("Title"), { target: { value: "  Q2 design " } });
    await act(async () => {
      fireEvent.click(create);
    });
    expect(createProjectPage).toHaveBeenCalledWith({ projectId: "p1", section: "specs", template: "design", title: "Q2 design" });
    expect(createProjectPage.mock.calls[0]).toHaveLength(1);
    expect(onPageSpy).toHaveBeenLastCalledWith({ kind: "docs", slug: "q2-design", title: "Q2 design" });
    expect(screen.getByTestId("page").textContent).toBe("q2-design");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("keeps the section Operator picked when he changes template, and shows a refusal", async () => {
    const createProjectPage = vi.fn(async () => {
      throw new Error("A page with that title already exists in Briefs.");
    });
    await renderHome({ api: createNerveHomeApi({ createProjectPage }) });
    fireEvent.click(screen.getByRole("button", { name: "Create a page" }));
    const dialog = within(screen.getByRole("dialog"));
    fireEvent.change(dialog.getByLabelText("Goes in"), { target: { value: "decisions" } });
    fireEvent.click(dialog.getByRole("radio", { name: "Report" }));
    expect((dialog.getByLabelText("Goes in") as HTMLSelectElement).value).toBe("decisions");
    fireEvent.change(dialog.getByLabelText("Title"), { target: { value: "Restart" } });
    await act(async () => {
      fireEvent.click(dialog.getByRole("button", { name: "Create" }));
    });
    expect(dialog.getByRole("alert").textContent).toBe("A page with that title already exists in Briefs.");
    expect(screen.getByRole("dialog")).toBeTruthy();
  });

  it("New from a section starts on that section's template", async () => {
    listProjectDocsMock.mockResolvedValue({ docs: [] });
    await renderHome({ initialTarget: { section: "specs" } });
    fireEvent.click(screen.getAllByRole("button", { name: "New design" })[0]);
    const dialog = within(screen.getByRole("dialog"));
    expect(dialog.getByRole("radio", { name: "Design" }).getAttribute("aria-checked")).toBe("true");
    expect((dialog.getByLabelText("Goes in") as HTMLSelectElement).value).toBe("specs");
  });

  it("quick New brief opens Create on Brief, into Briefs", async () => {
    const createProjectPage = vi.fn(async () => ({ project_id: "p1", section: "briefs", template: "brief", page: doc({ kind: "docs", slug: "q2", title: "Q2" }) }));
    await renderHome({ api: createNerveHomeApi({ createProjectPage }) });
    fireEvent.click(screen.getByRole("button", { name: "New brief" }));
    const dialog = within(screen.getByRole("dialog"));
    expect(dialog.getByRole("radio", { name: "Brief" }).getAttribute("aria-checked")).toBe("true");
    expect((dialog.getByLabelText("Goes in") as HTMLSelectElement).value).toBe("briefs");
    fireEvent.change(dialog.getByLabelText("Title"), { target: { value: "Q2" } });
    await act(async () => {
      fireEvent.click(dialog.getByRole("button", { name: "Create" }));
    });
    expect(createProjectPage).toHaveBeenCalledWith({ projectId: "p1", section: "briefs", template: "brief", title: "Q2" });
    expect(screen.getByTestId("page").textContent).toBe("q2");
  });

  it("quick New brief takes a Ticket and a Bottom line and starts the brief with them (C-041)", async () => {
    const createProjectPage = vi.fn(async () => ({ project_id: "p1", section: "briefs", template: "brief", page: doc({ kind: "docs", slug: "q2", title: "Q2" }) }));
    await renderHome({ api: createNerveHomeApi({ createProjectPage }) });
    fireEvent.click(screen.getByRole("button", { name: "New brief" }));
    const dialog = within(screen.getByRole("dialog"));
    fireEvent.change(dialog.getByLabelText("Title"), { target: { value: "Q2" } });
    fireEvent.change(dialog.getByLabelText(/^Ticket/), { target: { value: "#T-526" } });
    fireEvent.change(dialog.getByLabelText(/^Bottom line/), { target: { value: "Keep 30 days of telemetry." } });
    await act(async () => {
      fireEvent.click(dialog.getByRole("button", { name: "Create" }));
    });
    expect(createProjectPage).toHaveBeenCalledWith({
      projectId: "p1",
      section: "briefs",
      template: "brief",
      title: "Q2",
      fields: { ticket: "T-526", bottom_line: "Keep 30 days of telemetry." },
    });
  });

  it("asks for a Ticket and a Bottom line only for a brief", async () => {
    await renderHome({ api: createNerveHomeApi({ createProjectPage: vi.fn() }) });
    fireEvent.click(screen.getByRole("button", { name: "Create a page" }));
    const dialog = within(screen.getByRole("dialog"));
    fireEvent.click(dialog.getByRole("radio", { name: "Report" }));
    expect(dialog.queryByLabelText(/^Ticket/)).toBeNull();
    expect(dialog.queryByLabelText(/^Bottom line/)).toBeNull();
    fireEvent.click(dialog.getByRole("radio", { name: "Brief" }));
    expect(dialog.getByLabelText(/^Ticket/)).toBeTruthy();
    expect(dialog.getByLabelText(/^Bottom line/)).toBeTruthy();
  });
});

describe("An opener that names a page", () => {
  it("opens that page in the tab", async () => {
    const onPageSpy = vi.fn();
    render(<Harness initialTarget={{ kind: "plans", slug: "V7 Plan" }} onPageSpy={onPageSpy} />);
    await waitFor(() => expect(onPageSpy).toHaveBeenCalledWith({ kind: "plans", slug: "v7-plan" }));
    expect(screen.getByTestId("page").textContent).toBe("v7-plan");
    expect(listProjectDocsMock).not.toHaveBeenCalled();
    // One way back, the page's breadcrumb: no "Nerve Center" button above it.
    expect(screen.queryByRole("button", { name: "Nerve Center" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Lens crumb home" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Nerve Center" })).toBeTruthy();
  });
});

describe("The page's breadcrumb", () => {
  it("goes home or to the page's section, leaving the page", async () => {
    const onTargetSpy = vi.fn();
    render(<Harness initialTarget={{ kind: "plans", slug: "V7 Plan", section: "plans" }} onTargetSpy={onTargetSpy} />);
    await waitFor(() => expect(screen.getByTestId("page").textContent).toBe("v7-plan"));
    fireEvent.click(screen.getByRole("button", { name: "crumb section" }));
    expect(onTargetSpy).toHaveBeenLastCalledWith({ section: "specs" });
    expect(screen.queryByTestId("page")).toBeNull();
    expect(await screen.findByRole("heading", { level: 1, name: "Specs" })).toBeTruthy();
  });

  it("names the project and goes back to the home", async () => {
    const onTargetSpy = vi.fn();
    render(<Harness initialTarget={{ kind: "plans", slug: "V7 Plan", section: "plans" }} onTargetSpy={onTargetSpy} />);
    await waitFor(() => expect(screen.getByTestId("page").textContent).toBe("v7-plan"));
    fireEvent.click(screen.getByRole("button", { name: "Lens crumb home" }));
    expect(onTargetSpy).toHaveBeenLastCalledWith({ section: null });
    expect(await screen.findByRole("heading", { level: 1, name: "Nerve Center" })).toBeTruthy();
  });
});

describe("A failed read", () => {
  it("says the pages could not be read and reads again on Try again", async () => {
    let fail = true;
    listProjectDocsMock.mockImplementation(async (_p: string, kind: string) => {
      if (fail && kind === "docs") throw new Error("offline");
      return { docs: DOCS[kind] ?? [] };
    });
    render(<Harness />);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Could not read this project's pages.");
    fail = false;
    fireEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("list", { name: "All pages" })).toBeTruthy();
  });
});

describe("New section (C-039) through the backend", () => {
  it("adds a section with a name and a template, then lists it", async () => {
    let added = false;
    const seeded = (id: string, label: string, template: string) => ({
      id, label, kind: "docs" as const, template, icon: null, hidden: false, source: "seeded" as const, created_by: "Lens", created_at: 1, page_count: 0,
    });
    const base = [seeded("briefs", "Briefs", "brief"), seeded("specs", "Specs", "design")];
    const notes = { ...seeded("notes", "Notes", "runbook"), source: "project" as const, created_by: "Planner" };
    const readProjectSections = vi.fn(async () => ({ project_id: "p1", path: "/s.json", sections: added ? [...base, notes] : base }));
    const addProjectSection = vi.fn(async () => {
      added = true;
      return { project_id: "p1", path: "/s.json", sections: [...base, notes] };
    });
    await renderHome({ api: createNerveHomeApi({ readProjectSections, addProjectSection }) });
    fireEvent.click(screen.getByRole("button", { name: "Sections and templates" }));
    const dialog = within(screen.getByRole("dialog"));
    fireEvent.click(dialog.getByRole("button", { name: "New section" }));
    const form = within(dialog.getByRole("form", { name: "New section" }));
    fireEvent.change(form.getByLabelText("Name"), { target: { value: " Notes " } });
    fireEvent.change(form.getByLabelText("New pages start from"), { target: { value: "runbook" } });
    await act(async () => {
      fireEvent.click(form.getByRole("button", { name: "Add section" }));
    });
    expect(addProjectSection).toHaveBeenCalledWith("p1", { label: "Notes", template: "runbook" });
    await waitFor(() =>
      expect(within(dialog.getByRole("list", { name: "Sections" })).getByRole("button", { name: /Notes/ }).textContent).toContain("made by Planner"),
    );
  });

  it("shows a refusal and keeps the form", async () => {
    const addProjectSection = vi.fn(async () => {
      throw new Error("A section named Briefs already exists.");
    });
    await renderHome({ api: createNerveHomeApi({ addProjectSection }) });
    fireEvent.click(screen.getByRole("button", { name: "Sections and templates" }));
    const dialog = within(screen.getByRole("dialog"));
    fireEvent.click(dialog.getByRole("button", { name: "New section" }));
    fireEvent.change(dialog.getByLabelText("Name"), { target: { value: "Briefs" } });
    await act(async () => {
      fireEvent.click(dialog.getByRole("button", { name: "Add section" }));
    });
    expect(dialog.getByRole("alert").textContent).toBe("A section named Briefs already exists.");
    expect(dialog.getByRole("form", { name: "New section" })).toBeTruthy();
  });
});
