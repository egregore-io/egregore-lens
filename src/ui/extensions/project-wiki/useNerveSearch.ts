// Nerve Center search (iteration 6, C-029): the interface the home calls.
//
// TODO(T-327): cross-Nexus search is its own ticket (triage's ruling). Without a
// backend this filters the client index already read for the Nerve band (title,
// slug, category), the same match the old wiki search used. With one (A2's
// `searchProjectDocs`, title and page text including ticket IDs, one project), the
// hook calls it, debounced, and never with an empty query. It is the default
// (`DEFAULT_NERVE_SEARCH` below); a caller can pass `options.search` instead.
import { useEffect, useMemo, useState } from "react";
import { searchProjectDocs, type ProjectDocSummary, type ProjectPassage } from "@/ui/extensions/host";
import { useProjectNerveIndex, type ProjectNerveIndex } from "./nerveIndex";

export type NerveSearchResult = Readonly<{
  passage?: ProjectPassage;
  slug: string;
  title: string;
  /** A short line under the title. The stub has no body text, so it shows the category or kind. */
  snippet: string;
  /** The doc kind it came from ("plans", "docs", "reports"). */
  kind: string;
  /** Absolute path of the page file. */
  path: string;
  sha256?: string | null;
  /** Backend search only: the page's section, where it matched, the matching line. */
  section?: string | null;
  match?: "title" | "body";
  line?: number | null;
}>;

/** One hit from A2's `searchProjectDocs` (exact shape, lanes/a2-backend.md). */
export type NerveSearchHit = Partial<ProjectPassage> & {
  project_id: string;
  kind: string;
  slug: string;
  title: string;
  path: string;
  sha256?: string | null;
  section: string | null;
  match: "title" | "body";
  /** At most 160 characters. */
  snippet: string;
  line: number | null;
  updated_at: number;
};

/** A2's `searchProjectDocs` signature. Refuses an empty query; the hook never sends one. */
export type NerveSearchBackend = (
  projectId: string,
  query: string,
  options?: { limit?: number; mode?: "passages"; ranking?: "bm25" | "hybrid" },
) => Promise<{ ranking?: "bm25" | "hybrid" | "bm25_fallback"; project_id: string; query: string; results: readonly NerveSearchHit[]; truncated: boolean }>;

/** The search the hook uses when no `options.search` is passed: A2's page-text search. */
export const DEFAULT_NERVE_SEARCH: NerveSearchBackend | null = (projectId, query, options) =>
  searchProjectDocs(projectId, query, options);

/** Wait after the last keystroke before asking the backend. */
export const NERVE_SEARCH_DEBOUNCE_MS = 200;
/** The backend caps a search at 50 results. */
const BACKEND_LIMIT = 50;

export type NerveSearchState = Readonly<{
  results: readonly NerveSearchResult[];
  /** "idle" for an empty query, "loading" until the index is read (or the backend answers). */
  status: "idle" | "loading" | "ready";
  /** Backend search only: a cap stopped the scan, so more pages may match. */
  truncated?: boolean;
  ranking?: "bm25" | "hybrid" | "bm25_fallback";
}>;

export type NerveSearchOptions = Readonly<{
  /** Pass the index the caller already reads, so the hook does not read it again. */
  index?: ProjectNerveIndex;
  /** Most results returned (default 20; the backend gives at most 50). */
  limit?: number;
  /** Search page text through the backend; null forces the client-side stub. */
  search?: NerveSearchBackend | null;
  ranking?: "bm25" | "hybrid";
}>;

const DEFAULT_LIMIT = 20;

function snippetOf(doc: ProjectDocSummary): string {
  return doc.category?.trim() || doc.kind;
}

/** Pure search over an index: title, slug and category, case-insensitive; title matches first. */
export function searchNerveIndex(
  index: ProjectNerveIndex,
  query: string,
  limit: number = DEFAULT_LIMIT,
): NerveSearchResult[] {
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return [];
  const scored: Array<{ rank: number; doc: ProjectDocSummary }> = [];
  const seen = new Set<string>();
  for (const entry of index.kinds) {
    for (const doc of entry.docs ?? []) {
      if (seen.has(doc.path)) continue;
      const title = doc.title.toLocaleLowerCase();
      const rank = title.includes(needle)
        ? 0
        : doc.slug.toLocaleLowerCase().includes(needle)
          ? 1
          : (doc.category ?? "").toLocaleLowerCase().includes(needle)
            ? 2
            : -1;
      if (rank < 0) continue;
      seen.add(doc.path);
      scored.push({ rank, doc });
    }
  }
  return scored
    .sort((left, right) => left.rank - right.rank || right.doc.updated_at - left.doc.updated_at)
    .slice(0, Math.max(0, limit))
    .map(({ doc }) => ({
      slug: doc.slug,
      title: doc.title,
      snippet: snippetOf(doc),
      kind: doc.kind,
      path: doc.path,
    }));
}

/** Search one project's Nerve Center pages. */
export function useNerveSearch(
  projectId: string | null,
  query: string,
  options: NerveSearchOptions = {},
): NerveSearchState {
  // Read the index only when the caller did not pass one (a null id reads nothing).
  const ownIndex = useProjectNerveIndex(options.index || !query.trim() ? null : projectId);
  const index = options.index ?? ownIndex;
  const limit = options.limit ?? DEFAULT_LIMIT;
  const search = options.search === undefined ? DEFAULT_NERVE_SEARCH : options.search;
  const trimmed = query.trim();
  const local = useMemo<NerveSearchState>(() => {
    if (!trimmed) return { results: [], status: "idle" } as const;
    const loaded = index.kinds.some((entry) => entry.docs !== null);
    const results = searchNerveIndex(index, trimmed, limit);
    return { results, status: loaded ? "ready" : "loading" } as const;
  }, [index, trimmed, limit]);

  const ranking = options.ranking;
  const key = `${ranking ?? ""}\u0000${projectId ?? ""}\u0000${trimmed}\u0000${limit}`;
  const [answer, setAnswer] = useState<{ key: string; state: NerveSearchState } | null>(null);
  useEffect(() => {
    if (!search || !projectId || !trimmed) return undefined;
    let current = true;
    const timer = setTimeout(() => {
      search(projectId, trimmed, { limit: Math.min(limit, BACKEND_LIMIT), ...(ranking && { mode: "passages" as const, ranking }) }).then(
        (result) => {
          if (!current) return;
          const normalize = (q: string) => q.trim().replace(/\s+/g, " ").toLowerCase();
          if (result.project_id !== projectId || normalize(result.query) !== normalize(trimmed)) {
            setAnswer({ key, state: { ...searchFallback(index, trimmed, limit), truncated: false } });
            return;
          }
          setAnswer({
            key,
            state: {
              ...(result.ranking && { ranking: result.ranking }),
              results: result.results.filter((hit) => hit.project_id === projectId && (!result.ranking ||
                (hit.access_scope_id === "local-operator" && hit.audience === "internal" &&
                  hit.source_id === "project-home" && hit.sha256 && hit.range && hit.parent_range &&
                  hit.document_id && hit.block_id && hit.revision_id && hit.block_kind && Array.isArray(hit.heading_path))))
                .map((hit) => ({
                ...(result.ranking && { passage: hit as ProjectPassage }),
                slug: hit.slug,
                title: hit.title,
                snippet: hit.snippet,
                kind: hit.kind,
                path: hit.path,
                section: hit.section,
                match: hit.match,
                line: hit.line,
                ...(hit.sha256 && {sha256:hit.sha256}),
              })),
              status: "ready",
              truncated: result.truncated,
            },
          });
        },
        () => {
          // A failed backend search falls back to the title match, never to nothing.
          if (current) setAnswer({ key, state: { ...searchFallback(index, trimmed, limit), truncated: false } });
        },
      );
    }, NERVE_SEARCH_DEBOUNCE_MS);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [index, key, limit, projectId, search, trimmed, ranking]);

  if (!search || !trimmed) return local;
  return answer?.key === key ? answer.state : { results: [], status: "loading" };
}

function searchFallback(index: ProjectNerveIndex, query: string, limit: number): NerveSearchState {
  return { results: searchNerveIndex(index, query, limit), status: "ready" };
}
