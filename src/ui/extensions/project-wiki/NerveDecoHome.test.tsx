// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProjectDocSummary } from "@/ui/extensions/host";
import { publishTicketOwnerNames } from "@/lib/ticketOwnerNamesCache";
import { ThemeScope } from "@/ui/design/ThemeScope";
import { wearShipped } from "@/ui/theme-views/wearForTests";
import { SEEDED_SECTIONS, type NervePageReadState } from "./nerveHomeApi";
import type { ProjectNerveIndex } from "./nerveIndex";
import type { NerveSearchState } from "./useNerveSearch";

const { surfaceThreadsMock, searchStateMock } = vi.hoisted(() => ({
  surfaceThreadsMock: { current: [] as unknown[] },
  searchStateMock: { current: null as NerveSearchState | null },
}));

vi.mock("@/ui/extensions/host", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/ui/extensions/host")>();
  return {
    ...actual,
    TaskDiscussionSummaries: Object.assign(actual.TaskDiscussionSummaries, {
      useProjectSurfaces: () => ({ rows: surfaceThreadsMock.current, failed: false, retry: vi.fn() }),
    }),
  };
});

vi.mock("./useNerveSearch", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./useNerveSearch")>()),
  useNerveSearch: () => searchStateMock.current ?? { results: [], status: "idle" },
}));

import { ProjectNerveHome } from "./ProjectWikiSurface";

function makeDoc(patch: Partial<ProjectDocSummary> & { slug: string; title: string }): ProjectDocSummary {
  const kind = patch.kind ?? "plans";
  return {
    project_id: "proj-1",
    kind,
    status: "active",
    importance: "normal",
    updated_at: Date.parse("2025-05-10T10:00:00Z"),
    path: `/workspace/${kind}/${patch.slug}.md`,
    wikilinks: [],
    metadata: {},
    ...patch,
  };
}

const PLAN_NEW = makeDoc({
  slug: "queue-plan",
  kind: "plans",
  section: "plans",
  title: "Queue backpressure plan",
  lead: "Keep every pending request bounded with explicit backpressure.",
  word_count: 690,
  checklist_done: 2,
  checklist_total: 5,
  owner: "reviewer",
  contributors: ["reviewer"],
  header: { ticket: "REF-10" },
  updated_at: Date.parse("2025-05-12T10:00:00Z"),
});

const PLAN_READ = makeDoc({
  slug: "older-plan",
  kind: "plans",
  section: "plans",
  title: "Older completed plan",
  lead: "Already reviewed and read earlier.",
  word_count: 460,
  owner: "builder",
  contributors: ["builder"],
  updated_at: Date.parse("2025-05-13T10:00:00Z"),
});

const REPORT_DOC = makeDoc({
  slug: "audit-report",
  kind: "reports",
  section: "reports",
  title: "Storage audit report",
  word_count: 920,
  owner: "builder",
  contributors: ["builder"],
  updated_at: Date.parse("2025-05-11T10:00:00Z"),
});

const DECISION_DOC = makeDoc({
  slug: "legacy-decision",
  kind: "docs",
  section: "decisions",
  title: "Legacy decision document",
  updated_at: Date.parse("2025-05-14T10:00:00Z"),
});

const SAMPLE_INDEX: ProjectNerveIndex = {
  total: 4,
  kinds: [
    { kind: "plans", label: "Plans", docs: [PLAN_READ, PLAN_NEW] },
    { kind: "reports", label: "Reports", docs: [REPORT_DOC] },
    { kind: "docs", label: "Docs", docs: [DECISION_DOC] },
  ],
};

afterEach(async () => {
  cleanup();
  await wearShipped(null);
  surfaceThreadsMock.current = [];
  searchStateMock.current = null;
  publishTicketOwnerNames("__nexus_fleet__", []);
});

function renderDecoHome(options?: {
  index?: ProjectNerveIndex;
  readPages?: ReadonlyMap<string, NervePageReadState> | null;
  layout?: "horizon" | "spotlight";
  design?: "deco" | "starlight";
  onOpenDocument?: (ref: { kind: string; slug: string; title?: string }) => void;
  onOpenSection?: (id: string) => void;
  onOpenTemplates?: () => void;
  onNewBrief?: () => void;
  onNewReport?: () => void;
  onCreate?: () => void;
  onRefresh?: () => void;
}) {
  const onOpenDocument = options?.onOpenDocument ?? vi.fn();
  const onOpenSection = options?.onOpenSection ?? vi.fn();
  const onOpenTemplates = options?.onOpenTemplates ?? vi.fn();
  const onNewBrief = options?.onNewBrief ?? vi.fn();
  const onNewReport = options?.onNewReport ?? vi.fn();
  const onCreate = options?.onCreate ?? vi.fn();
  const onRefresh = options?.onRefresh ?? vi.fn();
  render(
    <ThemeScope value={{ "data-pc-design": options?.design ?? "deco" }}>
      <ProjectNerveHome
        projectId="proj-1"
        projectName="Workspace"
        layout={options?.layout ?? "horizon"}
        heading={<h1>Nerve Center</h1>}
        index={options?.index ?? SAMPLE_INDEX}
        sections={SEEDED_SECTIONS}
        readPages={options?.readPages}
        onOpenTemplates={onOpenTemplates}
        onOpenSection={onOpenSection}
        onOpenDocument={onOpenDocument}
        onNewBrief={onNewBrief}
        onNewReport={onNewReport}
        onCreate={onCreate}
        onRefresh={onRefresh}
      />
    </ThemeScope>,
  );
  return { onOpenDocument, onOpenSection, onOpenTemplates, onNewBrief, onNewReport, onCreate, onRefresh };
}

describe("Obsidian Deco Nerve Center first page", () => {
  it("leads the hero with the newest unread page, cycles with Next new one, and opens on Read and comment", () => {
    const readPages = new Map<string, NervePageReadState>([
      [PLAN_READ.path, "read"],
      [PLAN_NEW.path, "new"],
      [REPORT_DOC.path, "read"],
    ]);
    const { onOpenDocument } = renderDecoHome({ readPages });

    const hero = screen.getByRole("region", { name: "Featured page" });
    expect(within(hero).getByText(/New: Plan by reviewer/)).toBeTruthy();
    expect(within(hero).getByRole("button", { name: "Queue backpressure plan" })).toBeTruthy();
    expect(within(hero).getByText(PLAN_NEW.lead!)).toBeTruthy();

    fireEvent.click(within(hero).getByRole("button", { name: "Read and comment" }));
    expect(onOpenDocument).toHaveBeenCalledWith(expect.objectContaining({ slug: "queue-plan" }));

    fireEvent.click(within(hero).getByRole("button", { name: /Next new one/ }));
    expect(within(hero).getByRole("button", { name: "Older completed plan" })).toBeTruthy();
    expect(within(hero).getByText(/Last changed: Plan by builder/)).toBeTruthy();
  });

  it("shows real comment answers in Also new and never invents one when absent", () => {
    renderDecoHome();
    const alsoEmpty = screen.getByRole("region", { name: "Also new" });
    expect(within(alsoEmpty).queryByText(/answered your comment/)).toBeNull();
    cleanup();

    surfaceThreadsMock.current = [
      {
        threadId: "th-1",
        projectId: "proj-1",
        alias: "TH-1",
        source: "page",
        title: REPORT_DOC.title,
        path: REPORT_DOC.path,
        location: "",
        state: "open",
        count: 2,
        createdAt: 1000,
        latest: {
          id: "e-2",
          author: { kind: "agent", label: "peer" },
          createdAt: 2000,
          preview: "Updated the section.",
        },
        thread: {
          id: "th-1",
          alias: "TH-1",
          state: "open",
          entries: [{ author: { kind: "user", label: "operator" } }],
        },
        subject: null,
      },
    ];
    const { onOpenDocument } = renderDecoHome();
    const also = screen.getByRole("region", { name: "Also new" });
    const answerBtn = within(also).getByRole("button", { name: /peer answered your comment/ });
    fireEvent.click(answerBtn);
    expect(onOpenDocument).toHaveBeenCalledWith(expect.objectContaining({ slug: "audit-report" }));
  });

  it("renders interactive posters without Decisions, folds empty sections, and expands hovered poster", () => {
    const { onOpenSection } = renderDecoHome();
    const posters = screen.getByLabelText("Page collections");
    expect(within(posters).queryByText("Decisions")).toBeNull();

    const plansPoster = within(posters).getByRole("button", { name: "Open Plans, 2 pages" }).closest("section")!;
    const reportsPoster = within(posters).getByRole("button", { name: "Open Reports, 1 page" }).closest("section")!;
    expect(plansPoster.getAttribute("data-active")).toBe("true");
    expect(reportsPoster.getAttribute("data-active")).toBe("false");

    fireEvent.pointerEnter(reportsPoster);
    expect(reportsPoster.getAttribute("data-active")).toBe("true");
    expect(plansPoster.getAttribute("data-active")).toBe("false");

    fireEvent.click(within(reportsPoster).getByRole("button", { name: "All reports" }));
    expect(onOpenSection).toHaveBeenCalledWith("reports");

    expect(screen.getByText(/Still empty:/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Briefs" }));
    expect(onOpenSection).toHaveBeenCalledWith("briefs");
  });

  it("filters All pages by contributor and section pills without a details fold or placeholder columns", () => {
    renderDecoHome();
    expect(document.querySelector("details.lens-nerve-index")).toBeNull();

    const list = screen.getByRole("list", { name: "All pages" });
    expect(list.textContent).not.toContain("Author unlisted");
    expect(list.textContent).toContain("2 of 5 done");
    expect(list.textContent).toContain("REF-10");

    const writers = screen.getByRole("region", { name: "Who writes here" });
    const reviewerBtn = within(writers).getByRole("button", { name: /reviewer/ });
    fireEvent.click(reviewerBtn);
    expect(reviewerBtn.getAttribute("aria-pressed")).toBe("true");
    expect(within(screen.getByRole("list", { name: "All pages" })).getAllByRole("button")).toHaveLength(1);

    fireEvent.click(reviewerBtn);
    expect(within(screen.getByRole("list", { name: "All pages" })).getAllByRole("button")).toHaveLength(3);
  });

  it("resolves differently cased written author names to one registered agent with one face and combined count", () => {
    publishTicketOwnerNames("__nexus_fleet__", [
      { id: "a_s_22222222222222222222222222222222", label: "Reviewer" },
    ]);
    const upperDoc = makeDoc({
      slug: "upper-author",
      kind: "plans",
      section: "plans",
      title: "Second plan by registered agent",
      owner: "Reviewer",
      contributors: ["Reviewer", "reviewer"],
      updated_at: Date.parse("2025-05-15T10:00:00Z"),
    });
    const mixedIndex: ProjectNerveIndex = {
      total: 2,
      kinds: [
        { kind: "plans", label: "Plans", docs: [upperDoc, PLAN_NEW] },
        { kind: "reports", label: "Reports", docs: [] },
        { kind: "docs", label: "Docs", docs: [] },
      ],
    };
    renderDecoHome({ index: mixedIndex });
    const writers = screen.getByRole("region", { name: "Who writes here" });
    const buttons = within(writers).getAllByRole("button");
    expect(buttons).toHaveLength(1);
    expect(buttons[0].textContent).toBe("Reviewer2");

    fireEvent.click(buttons[0]);
    expect(within(screen.getByRole("list", { name: "All pages" })).getAllByRole("button")).toHaveLength(2);
  });

  it("keeps classic NerveShowcase and details fold untouched for other themes and layouts", () => {
    renderDecoHome({ design: "starlight", layout: "horizon" });
    expect(document.querySelector("details.lens-nerve-index")).toBeTruthy();
    expect(document.querySelector(".nerve-deco-home")).toBeNull();
    cleanup();

    renderDecoHome({ design: "deco", layout: "spotlight" });
    expect(document.querySelector("details.lens-nerve-index")).toBeTruthy();
    expect(document.querySelector(".nerve-deco-home")).toBeNull();
  });
});

it("leaves the first page to a theme that draws it: every kind is a place, and each way on is still there", async () => {
  await wearShipped("obsidian-starlight");
  const did = renderDecoHome({ readPages: new Map([[PLAN_READ.path, "read"], [REPORT_DOC.path, "read"]]) });
  expect(document.querySelector(".nerve-posters")).toBeNull();
  const hero = within(screen.getByRole("region", { name: "Featured page" }));
  fireEvent.click(hero.getByRole("button", { name: "Read and comment" }));
  expect(did.onOpenDocument).toHaveBeenCalledWith(expect.objectContaining({ slug: "queue-plan" }));
  fireEvent.click(hero.getByRole("button", { name: "Next new one" }));
  expect(hero.getByRole("button", { name: "Older completed plan" })).toBeTruthy();
  const wall = within(screen.getByRole("group", { name: "Page collections" }));
  fireEvent.click(wall.getByRole("button", { name: "Open Plans, 2 pages, something new" }));
  expect(did.onOpenSection).toHaveBeenCalledWith("plans");
  expect(wall.queryByRole("button", { name: /Decisions/ })).toBeNull();
  fireEvent.click(wall.getByRole("button", { name: /New page/ }));
  expect(did.onCreate).toHaveBeenCalledOnce();
  fireEvent.click(within(screen.getByRole("region", { name: "Who writes here" })).getByRole("button", { name: /builder/ }));
  expect(within(screen.getByRole("list", { name: "All pages" })).getAllByRole("button")).toHaveLength(2);
  // While something is looked for, only the list has the word, and the field keeps the focus.
  const find = screen.getByRole("searchbox", { name: "Search pages" });
  find.focus();
  fireEvent.change(find, { target: { value: "queue" } });
  expect(screen.queryByRole("region", { name: "Featured page" })).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole("searchbox", { name: "Search pages" }));
});

it("stays the same size in a theme's own page with 600 pages", async () => {
  await wearShipped("obsidian-starlight");
  const docs = Array.from({ length: 600 }, (_, n) => makeDoc({ slug: `s${n}`, section: "plans", title: `Page ${n}`, path: `/w/${n}.md`, updated_at: n }));
  renderDecoHome({ index: { total: 600, kinds: [{ kind: "plans", label: "Plans", docs }] }, readPages: new Map() });
  const also = within(screen.getByRole("region", { name: "Also new" }));
  expect(also.getAllByRole("button")).toHaveLength(4);
  fireEvent.click(also.getByRole("button", { name: "Show all 5" }));
  expect(also.getAllByRole("button")).toHaveLength(6);
  expect(screen.getByRole("button", { name: "Open Plans, 600 pages, something new" })).toBeTruthy();
  expect(within(screen.getByRole("list", { name: "All pages" })).getAllByRole("button")).toHaveLength(10);
});

it("keeps the kinds in folders in Paper: one is open with its last pages, and leads to all of them", async () => {
  await wearShipped("paper");
  const did = renderDecoHome({ readPages: new Map([[PLAN_READ.path, "read"], [REPORT_DOC.path, "read"]]) });
  fireEvent.click(within(screen.getByRole("region", { name: "Featured page" })).getByRole("button", { name: "Read and comment" }));
  expect(did.onOpenDocument).toHaveBeenCalledWith(expect.objectContaining({ slug: "queue-plan" }));
  const folders = within(screen.getByRole("region", { name: "Page collections" })), plans = folders.getByRole("button", { name: /^Plans ?2/ });
  expect(plans.getAttribute("aria-expanded")).toBe("true");
  expect(folders.getAllByRole("listitem")).toHaveLength(2);
  fireEvent.click(folders.getByRole("button", { name: "Open Plans" }));
  expect(did.onOpenSection).toHaveBeenCalledWith("plans");
  fireEvent.click(plans);
  expect(plans.getAttribute("aria-expanded")).toBe("false");
  expect(folders.queryByRole("listitem")).toBeNull();
});

it("shows a single failed-load alert and retry action without duplication, and labels non-search empty filter reset accurately", async () => {
  const failedIndex: ProjectNerveIndex = {
    total: null,
    failed: true,
    kinds: [
      { kind: "plans", label: "Plans", docs: null },
      { kind: "reports", label: "Reports", docs: null },
      { kind: "docs", label: "Docs", docs: null },
    ],
  };
  const onRefresh = vi.fn();
  renderDecoHome({ index: failedIndex, onRefresh });
  expect(screen.getAllByText("Could not read this project's pages.")).toHaveLength(1);
  expect(screen.getAllByRole("button", { name: "Try again" })).toHaveLength(1);
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(onRefresh).toHaveBeenCalledTimes(1);
  cleanup();

  // Same single alert in Deep Sea theme too.
  await wearShipped("deep-sea");
  renderDecoHome({ index: failedIndex, onRefresh });
  expect(screen.getAllByText("Could not read this project's pages.")).toHaveLength(1);
  expect(screen.getAllByRole("button", { name: "Try again" })).toHaveLength(1);
  cleanup();
  await wearShipped(null);

  // Loading state also renders a single placeholder instead of two.
  const loadingIndex: ProjectNerveIndex = {
    total: null,
    kinds: [
      { kind: "plans", label: "Plans", docs: null },
      { kind: "reports", label: "Reports", docs: null },
      { kind: "docs", label: "Docs", docs: null },
    ],
  };
  renderDecoHome({ index: loadingIndex });
  expect(screen.getAllByText("Loading pages...")).toHaveLength(1);
  cleanup();

  // Filtering by contributor + section with no overlap (and no search query) offers "Show all pages" instead of "Clear the search".
  renderDecoHome();
  fireEvent.click(within(screen.getByLabelText("Who writes here")).getByRole("button", { name: /reviewer/i }));
  fireEvent.click(within(screen.getByRole("group", { name: "Filter pages by section" })).getByRole("button", { name: /^Reports/ }));
  const resetBtn = screen.getByRole("button", { name: "Show all pages" });
  expect(screen.queryByRole("button", { name: "Clear the search" })).toBeNull();
  fireEvent.click(resetBtn);
  expect(within(screen.getByRole("list", { name: "All pages" })).getAllByRole("button")).toHaveLength(3);
});
