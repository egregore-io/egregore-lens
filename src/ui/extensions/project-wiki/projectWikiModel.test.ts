import { describe, expect, it } from "vitest";
import type { ProjectDocSummary } from "@/ui/extensions/host";
import {
  buildWikiDocLookup,
  filterNerveDocs,
  flattenNerveDocs,
  groupNerveDocsBySection,
  nerveContributors,
  nerveContributorsLine,
  nerveDocOwner,
  nerveByline,
  nerveSectionOfDoc,
  groupProjectDocs,
  groupsFromProjectDocRecord,
  markdownWithWikiLinks,
  normalizePlanCommentCounts,
  normalizeWikiTarget,
  planCommentCountForDoc,
  sortProjectDocs,
} from "./projectWikiModel";
import { nerveSectionsOf } from "./nerveIndex";

const baseDoc = {
  project_id: "project-1",
  kind: "plans",
  status: "active",
  path: "/tmp/doc.md",
  wikilinks: [],
  metadata: {},
} satisfies Partial<ProjectDocSummary>;

function doc(patch: Partial<ProjectDocSummary>): ProjectDocSummary {
  return {
    ...baseDoc,
    slug: patch.slug ?? "doc",
    title: patch.title ?? "Doc",
    importance: patch.importance ?? "normal",
    updated_at: patch.updated_at ?? 0,
    ...patch,
  } as ProjectDocSummary;
}

describe("project wiki model", () => {
  it("sorts docs by importance and reports by recency", () => {
    expect(
      sortProjectDocs("docs", [
        doc({ slug: "low", importance: "low", updated_at: 3 }),
        doc({ slug: "critical", importance: "critical", updated_at: 1 }),
        doc({ slug: "high", importance: "high", updated_at: 2 }),
      ]).map((item) => item.slug),
    ).toEqual(["critical", "high", "low"]);

    expect(
      sortProjectDocs("reports", [
        doc({ slug: "old", updated_at: 1 }),
        doc({ slug: "new", updated_at: 5 }),
      ]).map((item) => item.slug),
    ).toEqual(["new", "old"]);
  });

  it("groups plans with stable fallback labels", () => {
    expect(
      groupProjectDocs(
        [
          doc({ slug: "b", category: "Runtime" }),
          doc({ slug: "a", category: "" }),
        ],
        "category",
      ).map((group) => [group.label, group.docs.map((item) => item.slug)]),
    ).toEqual([
      ["Runtime", ["b"]],
      ["uncategorized", ["a"]],
    ]);
  });

  it("turns generated index records into sorted groups", () => {
    expect(
      groupsFromProjectDocRecord({
        runtime: [
          doc({ slug: "old", updated_at: 1 }),
          doc({ slug: "new", updated_at: 5 }),
        ],
        backend: [doc({ slug: "api", updated_at: 3 })],
      }).map((group) => [group.label, group.docs.map((item) => item.slug)]),
    ).toEqual([
      ["backend", ["api"]],
      ["runtime", ["new", "old"]],
    ]);
  });

  it("normalizes and rewrites wikilinks to private markdown links", () => {
    expect(normalizeWikiTarget("Reports/June Audit.md")).toBe("reports-june-audit");
    expect(markdownWithWikiLinks("See [[Reports/June Audit|audit notes]].")).toBe(
      "See [audit notes](lens-wiki:reports-june-audit).",
    );
  });

  it("builds lookup entries by slug and title", () => {
    const lookup = buildWikiDocLookup({
      plans: [doc({ slug: "plan-a", title: "Plan A" })],
      docs: [doc({ kind: "docs", slug: "runtime-model", title: "Runtime Model" })],
      reports: [],
    });
    expect(lookup.get("plan-a")?.kind).toBe("plans");
    expect(lookup.get("runtime-model")?.kind).toBe("docs");
  });

  it("normalizes optional phase-five plan comment counts", () => {
    expect(
      normalizePlanCommentCounts({
        plans: {
          "Plan A": 2.8,
          empty: 0,
          invalid: "nope",
          "string-count": "3",
        },
      }),
    ).toEqual({
      "plan-a": 2,
      "string-count": 3,
    });

    expect(normalizePlanCommentCounts({ "runtime-plan": 1 })).toEqual({
      "runtime-plan": 1,
    });
    expect(normalizePlanCommentCounts(null)).toEqual({});
  });

  it("resolves comment counts by plan slug or title and omits empty counts", () => {
    const counts = normalizePlanCommentCounts({
      plans: {
        "Plan A": 2,
        "plan-b": 0,
      },
    });
    expect(planCommentCountForDoc(counts, doc({ slug: "other", title: "Plan A" }))).toBe(2);
    expect(planCommentCountForDoc(counts, doc({ slug: "plan-b", title: "Plan B" }))).toBeUndefined();
  });

  it("prefers indexed plan comment counts from document metadata", () => {
    expect(
      planCommentCountForDoc(
        { "plan-a": 1 },
        doc({ slug: "plan-a", metadata: { open_comments: 4 } }),
      ),
    ).toBe(4);
  });
});

describe("Nerve Center sections (C-033 to C-038)", () => {
  it("files a page by its section header, then its template, then where it lives", () => {
    expect(nerveSectionOfDoc(doc({ kind: "docs", header: { section: "Designs" } }))).toBe("specs");
    expect(nerveSectionOfDoc(doc({ kind: "docs", header: { section: "brief" } }))).toBe("briefs");
    // A project's own section shows as written.
    expect(nerveSectionOfDoc(doc({ kind: "docs", header: { section: "Research notes" } }))).toBe("Research notes");
    expect(nerveSectionOfDoc(doc({ kind: "docs", header: { template: "brief" } }))).toBe("briefs");
    expect(nerveSectionOfDoc(doc({ kind: "reports", header: { template: "report-24h" } }))).toBe("reports");
    expect(nerveSectionOfDoc(doc({ kind: "plans" }))).toBe("plans");
    expect(nerveSectionOfDoc(doc({ kind: "reports" }))).toBe("reports");
    expect(nerveSectionOfDoc(doc({ kind: "docs", category: "runbook" }))).toBe("documents");
    // A reference doc is a document unless it declares a section or template.
    expect(nerveSectionOfDoc(doc({ kind: "docs", repo: "egregore-lens" }))).toBe("documents");
    expect(nerveSectionOfDoc(doc({ kind: "docs" }))).toBe("documents");
  });

  it("names the owner, else the author header shown the same way, never a guess", () => {
    expect(nerveDocOwner(doc({ owner: "triage", header: { author: "Planner" } }))).toBe("triage");
    expect(nerveDocOwner(doc({ owner: " ", header: { author: "Planner" } }))).toBe("Planner");
    expect(nerveDocOwner(doc({}))).toBeNull();
  });

  it("takes the backend's page owner when it gives one: the file owner, the author while never set, nobody once cleared", () => {
    expect(nerveDocOwner(doc({ owner: "triage", header: { author: "Planner" }, page_owner: "scribe", page_owner_source: "record" }))).toBe("scribe");
    expect(nerveDocOwner(doc({ header: { author: "Planner" }, page_owner: "Planner", page_owner_source: "page_author" }))).toBe("Planner");
    expect(nerveDocOwner(doc({ owner: "triage", header: { author: "Planner" }, page_owner: null, page_owner_source: "none" }))).toBeNull();
  });

  it("keeps every seeded section, even empty, and adds a project's own after them", () => {
    const docs = [
      doc({ slug: "a", path: "/a.md", kind: "plans" }),
      doc({ slug: "b", path: "/b.md", kind: "docs", header: { section: "Research" } }),
    ];
    const groups = groupNerveDocsBySection(docs);
    expect([...groups.keys()]).toEqual(["plans", "specs", "briefs", "reports", "documents", "decisions", "rcas", "Research"]);
    expect(groups.get("plans")?.map((entry) => entry.slug)).toEqual(["a"]);
    expect(groups.get("briefs")).toEqual([]);
    expect(filterNerveDocs(docs, "all")).toHaveLength(2);
    expect(filterNerveDocs(docs, "Research").map((entry) => entry.slug)).toEqual(["b"]);
  });

  it("lists each page once, newest first", () => {
    const shared = doc({ slug: "s", path: "/s.md", updated_at: 5 });
    const flat = flattenNerveDocs([[shared, doc({ slug: "old", path: "/old.md", updated_at: 1 })], [shared], null]);
    expect(flat.map((entry) => entry.slug)).toEqual(["s", "old"]);
  });

  it("excludes report generators and distinguishes the writer from the file owner", () => {
    const report = doc({ owner: "impeccable", metadata: { source: "impeccable" }, contributors: ["Impeccable"] });
    const plan = doc({ last_author: "nel", contributors: ["Nel", "Bot", "Unknown", "triage"], page_owner: "triage", page_owner_source: "record" });
    expect(nerveByline(report)).toBeNull();
    expect(nerveDocOwner(report)).toBeNull();
    expect(nerveByline(plan)).toBe("nel");
    expect(nerveContributors([report, plan])).toEqual(["nel", "Bot", "triage"]);
  });

  it("says who writes here from owners and authors, most recent first (past writers wait for history)", () => {
    const names = nerveContributors([
      doc({ path: "/1", owner: "triage", updated_at: 1 }),
      doc({ path: "/2", owner: "Planner", updated_at: 3 }),
      doc({ path: "/3", header: { author: "TRIAGE" }, updated_at: 2 }),
      doc({ path: "/4", updated_at: 4 }),
    ]);
    expect(names).toEqual(["Planner", "TRIAGE"]);
    expect(nerveContributorsLine([])).toBe("");
    expect(nerveContributorsLine(["Planner"])).toBe("Planner writes here");
    expect(nerveContributorsLine(["Planner", "triage"])).toBe("Planner and triage write here");
    expect(nerveContributorsLine(["Planner", "triage", "Bot", "nel"])).toBe("Planner, triage and 2 others write here");
  });
});

describe("the bar's Nerve Center index by section (C-017)", () => {
  it("groups read kinds into the six sections, Designs labelled, and waits until every kind is read", () => {
    const plans = [doc({ slug: "p", path: "/p.md", kind: "plans" })];
    const docs = [doc({ slug: "d", path: "/d.md", kind: "docs", repo: "lens" })];
    const read = nerveSectionsOf([
      { kind: "reports", label: "Reports", docs: [] },
      { kind: "plans", label: "Plans", docs: plans },
      { kind: "docs", label: "Docs", docs },
    ]);
    expect(read.map((section) => `${section.label} ${section.docs?.length}`)).toEqual([
      "Plans 1", "Specs 0", "Briefs 0", "Reports 0", "Documents 1", "Decisions 0", "RCAs 0",
    ]);
    const unread = nerveSectionsOf([
      { kind: "reports", label: "Reports", docs: null },
      { kind: "plans", label: "Plans", docs: plans },
      { kind: "docs", label: "Docs", docs },
    ]);
    expect(unread.every((section) => section.docs === null)).toBe(true);
  });

  it("follows the project's section list: its order and labels, empty ones at 0, hidden ones and their pages left out", () => {
    const kinds = [
      { kind: "reports" as const, label: "Reports", docs: [] },
      { kind: "plans" as const, label: "Plans", docs: [doc({ slug: "p", path: "/p.md", kind: "plans" })] },
      {
        kind: "docs" as const,
        label: "Docs",
        docs: [
          doc({ slug: "r", path: "/r.md", kind: "docs", header: { section: "documents" } }),
          doc({ slug: "x", path: "/x.md", kind: "docs", header: { section: "Loose" } }),
        ],
      },
    ];
    const records = [
      { id: "plans", label: "Plans" },
      { id: "research", label: "Research notes" },
      { id: "documents", label: "Documents", hidden: true },
      { id: "specs", label: "Designs" },
    ];
    expect(nerveSectionsOf(kinds, records).map((section) => `${section.label} ${section.docs?.length}`)).toEqual([
      "Plans 1", "Research notes 0", "Designs 0", "Loose 1",
    ]);
    expect(nerveSectionsOf([{ ...kinds[0], docs: null }, kinds[1], kinds[2]], records).map((section) => section.id)).toEqual([
      "plans", "research", "specs",
    ]);
  });
});
