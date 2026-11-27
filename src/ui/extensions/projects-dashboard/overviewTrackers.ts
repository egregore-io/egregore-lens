import type { ProjectStatusDigestResult } from "@/runtime/types/projects";

export type ProjectTracker = Readonly<{
  slug: string;
  title: string;
  status: string;
  openComments: number;
  /** Ticked of total task boxes, when the plan has any. */
  progress: { done: number; total: number } | null;
}>;

/**
 * The project's trackers: its plans, as the status digest already reads
 * them (kind `plans`: slug, title, status, open comment count; at most
 * eight). Rows that are not well formed are dropped.
 */
export function projectTrackers(digest: ProjectStatusDigestResult | null): ProjectTracker[] {
  const docs = Array.isArray(digest?.docs) ? digest.docs : [];
  const trackers: ProjectTracker[] = [];
  for (const doc of docs) {
    if (!doc || typeof doc !== "object") continue;
    const {
      kind, slug, title, status, open_comments: openComments,
      checklist_done: done, checklist_total: total,
    } = doc as Record<string, unknown>;
    if (kind !== "plans" || typeof slug !== "string" || !slug.trim()) continue;
    trackers.push({
      slug,
      title: typeof title === "string" && title.trim() ? title : slug,
      status: typeof status === "string" ? status : "",
      openComments: typeof openComments === "number" && openComments > 0 ? Math.floor(openComments) : 0,
      progress: typeof total === "number" && total > 0
        ? { done: typeof done === "number" ? Math.min(Math.max(0, done), total) : 0, total }
        : null,
    });
  }
  return trackers;
}
