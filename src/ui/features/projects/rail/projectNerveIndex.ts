// The project bar's Nerve Center band (C-016 to C-018): the project's document
// kinds with their page counts and, for the open kind, its page titles. Read
// with the same reader the Nerve Center tab uses (one list per kind).
import { useEffect, useState } from "react";
import { LENS_PROJECTS_REFRESH_EVENT } from "@/lib/protocol";
import { listProjectDocs, type ProjectDocSummary } from "@/ui/extensions/host";
import {
  PROJECT_WIKI_KINDS,
  sortProjectDocs,
  type ProjectWikiKind,
} from "@/ui/extensions/project-wiki/projectWikiModel";

export type NerveKindIndex = Readonly<{
  kind: ProjectWikiKind;
  label: string;
  /** Null while unread or when the read failed. */
  docs: readonly ProjectDocSummary[] | null;
}>;

export type ProjectNerveIndex = Readonly<{
  kinds: readonly NerveKindIndex[];
  /** Pages across every kind, or null until every kind is read. */
  total: number | null;
}>;

const LABELS: Record<ProjectWikiKind, string> = { reports: "Reports", plans: "Plans", docs: "Docs" };
/** v27 order: what was reported first, then plans, then the reference docs. */
export const NERVE_KIND_ORDER: readonly ProjectWikiKind[] = ["reports", "plans", "docs"];

function emptyIndex(): ProjectNerveIndex {
  return { kinds: NERVE_KIND_ORDER.map((kind) => ({ kind, label: LABELS[kind], docs: null })), total: null };
}

export function nerveKindLabel(kind: ProjectWikiKind): string {
  return LABELS[kind];
}

export function useProjectNerveIndex(projectId: string | null): ProjectNerveIndex {
  const [state, setState] = useState<{ projectId: string | null; index: ProjectNerveIndex }>(() => ({
    projectId: null,
    index: emptyIndex(),
  }));

  useEffect(() => {
    if (!projectId) return undefined;
    let current = true;
    const read = () => {
      void Promise.all(
        PROJECT_WIKI_KINDS.map((kind) =>
          Promise.resolve()
            .then(() => listProjectDocs(projectId, kind))
            .then(
              (result) => [kind, sortProjectDocs(kind, result?.docs ?? [])] as const,
              () => [kind, null] as const,
            ),
        ),
      ).then((entries) => {
        if (!current) return;
        const byKind = new Map<ProjectWikiKind, readonly ProjectDocSummary[] | null>(entries);
        const kinds = NERVE_KIND_ORDER.map((kind) => ({ kind, label: LABELS[kind], docs: byKind.get(kind) ?? null }));
        const total = kinds.every((entry) => entry.docs)
          ? kinds.reduce((sum, entry) => sum + (entry.docs?.length ?? 0), 0)
          : null;
        setState({ projectId, index: { kinds, total } });
      });
    };
    read();
    const onChanged = (event: Event) => {
      const detail = (event as CustomEvent<unknown>).detail;
      const id = detail && typeof detail === "object" ? (detail as { id?: unknown }).id : undefined;
      if (typeof id !== "string" || id === projectId) read();
    };
    window.addEventListener(LENS_PROJECTS_REFRESH_EVENT, onChanged);
    return () => {
      current = false;
      window.removeEventListener(LENS_PROJECTS_REFRESH_EVENT, onChanged);
    };
  }, [projectId]);

  return state.projectId === projectId ? state.index : emptyIndex();
}
