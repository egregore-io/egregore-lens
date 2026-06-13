import { describe, expect, it } from "vitest";
import type { ProjectDocSummary } from "@/ui/extensions/host";
import {
  buildWikiDocLookup,
  groupProjectDocs,
  groupsFromProjectDocRecord,
  markdownWithWikiLinks,
  normalizePlanCommentCounts,
  normalizeWikiTarget,
  planCommentCountForDoc,
  sortProjectDocs,
} from "./projectWikiModel";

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
