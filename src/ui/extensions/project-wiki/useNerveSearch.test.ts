// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import type { ProjectDocSummary } from "@/ui/extensions/host";
import type { ProjectNerveIndex } from "./nerveIndex";
import { NERVE_SEARCH_DEBOUNCE_MS, searchNerveIndex, useNerveSearch, type NerveSearchBackend } from "./useNerveSearch";

function doc(slug: string, title: string, kind: string, extra: Partial<ProjectDocSummary> = {}): ProjectDocSummary {
  return {
    project_id: "p1",
    kind,
    slug,
    title,
    status: "active",
    importance: "normal",
    updated_at: 1,
    path: `/home/p1/${kind}/${slug}.md`,
    wikilinks: [],
    metadata: {},
    ...extra,
  };
}

const index: ProjectNerveIndex = {
  total: 4,
  kinds: [
    { kind: "reports", label: "Reports", docs: [doc("report-24h-2026-12-02", "24-hour report", "reports")] },
    {
      kind: "plans",
      label: "Plans",
      docs: [
        doc("close-brief", "Close brief", "plans", { category: "briefs", updated_at: 5 }),
        doc("rail-layout", "Rail layout", "plans", { category: "close-out" }),
      ],
    },
    { kind: "docs", label: "Docs", docs: [doc("brief-close-notes", "Notes", "docs", { updated_at: 9 })] },
  ],
};

describe("searchNerveIndex", () => {
  it("returns nothing for an empty query", () => {
    expect(searchNerveIndex(index, "  ")).toEqual([]);
  });

  it("matches title, then slug, then category, case-insensitively", () => {
    expect(searchNerveIndex(index, "CLOSE").map((result) => result.slug)).toEqual([
      "close-brief",
      "brief-close-notes",
      "rail-layout",
    ]);
  });

  it("returns slug, title, snippet, kind and path, and honours the limit", () => {
    const [first, ...rest] = searchNerveIndex(index, "close", 1);
    expect(rest).toEqual([]);
    expect(first).toEqual({
      slug: "close-brief",
      title: "Close brief",
      snippet: "briefs",
      kind: "plans",
      path: "/home/p1/plans/close-brief.md",
    });
  });
});

describe("useNerveSearch", () => {
  it("is idle for an empty query and ready with results over a passed index", () => {
    // The client-index stub: no backend search (the app's default is searchProjectDocs).
    const { result, rerender } = renderHook(({ query }) => useNerveSearch("p1", query, { index, search: null }), {
      initialProps: { query: "" },
    });
    expect(result.current).toEqual({ results: [], status: "idle" });
    rerender({ query: "24-hour" });
    expect(result.current.status).toBe("ready");
    expect(result.current.results.map((entry) => entry.slug)).toEqual(["report-24h-2026-12-02"]);
  });

  it("is loading while no kind has been read", () => {
    const unread: ProjectNerveIndex = { total: null, kinds: index.kinds.map((entry) => ({ ...entry, docs: null })) };
    const { result } = renderHook(() => useNerveSearch("p1", "close", { index: unread, search: null }));
    expect(result.current).toEqual({ results: [], status: "loading" });
  });
});

describe("useNerveSearch through the backend (A2 searchProjectDocs)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const hit = {
    project_id: "p1",
    kind: "docs",
    slug: "close-brief",
    title: "Close brief",
    path: "/home/p1/docs/close-brief.md",
    section: "briefs",
    match: "body" as const,
    snippet: "Closes T-603 once Bravo passes it",
    line: 12,
    updated_at: 5,
  };

  it("keeps only project-local hits and preserves their revision", async () => {
    vi.useFakeTimers();
    const search = vi.fn<NerveSearchBackend>(async () => ({
      project_id: "p1", query: "needle", truncated: false,
      results: [{...hit, project_id:"other"}, {...hit, sha256:"saved-revision"}],
    }));
    const {result} = renderHook(() => useNerveSearch("p1","needle",{index,search}));
    await act(async () => { await vi.advanceTimersByTimeAsync(NERVE_SEARCH_DEBOUNCE_MS); });
    expect(result.current.results).toHaveLength(1);
    expect(result.current.results[0]?.sha256).toBe("saved-revision");
  });

  it("asks the backend after a pause, never for an empty query, and maps the hits", async () => {
    vi.useFakeTimers();
    const search = vi.fn<NerveSearchBackend>(async () => ({ project_id: "p1", query: "T-603", results: [hit], truncated: true }));
    const { result, rerender } = renderHook(({ query }) => useNerveSearch("p1", query, { index, search }), {
      initialProps: { query: "  " },
    });
    expect(result.current).toEqual({ results: [], status: "idle" });
    rerender({ query: "T-6" });
    rerender({ query: " T-603 " });
    expect(result.current.status).toBe("loading");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(NERVE_SEARCH_DEBOUNCE_MS);
    });
    expect(search).toHaveBeenCalledTimes(1);
    expect(search).toHaveBeenCalledWith("p1", "T-603", { limit: 20 });
    expect(result.current).toEqual({
      status: "ready",
      truncated: true,
      results: [
        { slug: "close-brief", title: "Close brief", snippet: "Closes T-603 once Bravo passes it", kind: "docs", path: hit.path, section: "briefs", match: "body", line: 12 },
      ],
    });
  });

  it("falls back to the title match when the backend fails", async () => {
    vi.useFakeTimers();
    const search = vi.fn<NerveSearchBackend>(async () => {
      throw new Error("offline");
    });
    const { result } = renderHook(() => useNerveSearch("p1", "24-hour", { index, search, limit: 99 }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(NERVE_SEARCH_DEBOUNCE_MS);
    });
    expect(search).toHaveBeenCalledWith("p1", "24-hour", { limit: 50 });
    expect(result.current.status).toBe("ready");
    expect(result.current.results.map((entry) => entry.slug)).toEqual(["report-24h-2026-12-02"]);
  });
});
