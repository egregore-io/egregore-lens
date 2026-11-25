// A project's own text (its documents) gives its references the project's
// scope: the project id and its runtime links as stored (C35: who stamped
// each link, what it names, on which source). A plugin's reference kind reads
// only the links its own plugin stamped (the host filters them); nothing here
// is resolved, so an unconnected Gateway or a missing link stays plain text.
import { useEffect, useMemo, useState } from "react";
import { LENS_PROJECTS_REFRESH_EVENT } from "@/lib/protocol";
import { useLensRuntimeOptional } from "@/runtime/LensRuntimeProvider";
import type { ReferenceScope, ReferenceScopeLink } from "./references";

const NO_LINKS: readonly ReferenceScopeLink[] = [];

function concerns(event: Event, projectId: string): boolean {
  const detail = (event as CustomEvent<unknown>).detail;
  const id = detail && typeof detail === "object" ? (detail as { id?: unknown }).id : undefined;
  return typeof id !== "string" || id === projectId;
}

/** The scope of a project's documents; null without a project. */
export function useProjectReferenceScope(projectId: string | null): ReferenceScope | null {
  const runtime = useLensRuntimeOptional();
  const [read, setRead] = useState<{ projectId: string; links: readonly ReferenceScopeLink[] } | null>(null);

  useEffect(() => {
    if (!runtime || !projectId) return;
    let sequence = 0;
    let live = true;
    const load = () => {
      const mine = ++sequence;
      let pending: Promise<unknown>;
      try {
        pending = runtime.projects.get(projectId);
      } catch {
        return;
      }
      void pending.then(
        (detail) => {
          const value = detail as { project?: { id?: string }; runtime_links?: readonly Record<string, unknown>[] } | null;
          if (!live || mine !== sequence || value?.project?.id !== projectId) return;
          const links = (value.runtime_links ?? []).flatMap((link): ReferenceScopeLink[] =>
            link.project_id === projectId && typeof link.kind === "string" && typeof link.target_id === "string"
              ? [{
                  kind: link.kind,
                  source: typeof link.source === "string" ? link.source : null,
                  targetId: link.target_id,
                  provider: typeof link.provider_id === "string" ? link.provider_id : null,
                }]
              : [],
          );
          setRead({ projectId, links });
        },
        () => undefined,
      );
    };
    load();
    const onChanged = (event: Event) => {
      if (concerns(event, projectId)) load();
    };
    window.addEventListener(LENS_PROJECTS_REFRESH_EVENT, onChanged);
    return () => {
      live = false;
      window.removeEventListener(LENS_PROJECTS_REFRESH_EVENT, onChanged);
    };
  }, [projectId, runtime]);

  const links = read && read.projectId === projectId ? read.links : NO_LINKS;
  return useMemo(() => (projectId ? { projectId, links } : null), [links, projectId]);
}
