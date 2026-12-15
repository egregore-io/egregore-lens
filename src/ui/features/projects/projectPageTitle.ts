// Cached Nerve Center page title resolution for project-page chips (T-1473).
// Shares one lightweight listDocs(projectId, kind) call per (projectId, kind)
// across every chip via referenceData's bounded, deduplicated cache.
import { useCallback } from "react";
import { useLensRuntimeOptional } from "@/runtime";
import { useReferenceData, type ReferenceDataState } from "@/ui/features/references/chips/referenceData";
import type { ProjectPageLinkTarget } from "./projectPageUri";

type ProjectDocTitleMap = Readonly<Record<string, string>>;

export function projectDocTitlesKey(projectId: string, kind: string): string {
  return `project-doc-titles:${projectId}:${kind}`;
}

/**
 * Resolve the stored human title for a Nerve Center page (`plans`, `docs`, `reports`)
 * using the shared reference-data cache. Returns `null` while loading or when unavailable.
 */
export function useProjectPageTitle(target: ProjectPageLinkTarget | null): string | null {
  const runtime = useLensRuntimeOptional();
  const listDocs = runtime?.projects?.listDocs;
  const projectId = target?.projectId ?? "";
  const kind = target?.kind ?? "";
  const key = target && listDocs ? projectDocTitlesKey(projectId, kind) : null;

  const loader = useCallback(async (): Promise<ReferenceDataState<ProjectDocTitleMap>> => {
    if (!listDocs || !projectId || !kind) return { status: "unavailable" };
    try {
      const result = await listDocs(projectId, kind);
      const titles: Record<string, string> = {};
      for (const doc of result?.docs ?? []) {
        const slug = typeof doc.slug === "string" ? doc.slug.trim() : "";
        const title = typeof doc.title === "string" ? doc.title.trim() : "";
        if (slug && title) titles[slug] = title;
      }
      return { status: "ready", data: titles };
    } catch {
      return { status: "unavailable" };
    }
  }, [kind, listDocs, projectId]);

  const state = useReferenceData<ProjectDocTitleMap>(key, loader);
  if (!target || !state || state.status !== "ready") return null;
  return state.data[target.slug] ?? null;
}
