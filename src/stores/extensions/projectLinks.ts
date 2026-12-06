import { useCallback, useEffect, useRef, useState } from "react";
import { LENS_PROJECTS_REFRESH_EVENT } from "@/lib/protocol";
import { useLensRuntimeOptional } from "@/runtime";
import type { ProjectManagerLinkRef, ProjectRuntimeLink } from "@/runtime/types/projects";

export type ProjectLinks = {
  projectId: string | null;
  links: readonly ProjectRuntimeLink[];
  manager: ProjectManagerLinkRef | null;
};

const EMPTY_PROJECT: ProjectLinks = { projectId: null, links: [], manager: null };

/**
 * Read the links and PM designation together on each `projects_changed`.
 * Only the newest read for the project still shown is applied.
 */
export function useProjectLinks(projectId: string | null): ProjectLinks {
  const runtime = useLensRuntimeOptional();
  const [state, setState] = useState<ProjectLinks>(EMPTY_PROJECT);
  const request = useRef(0);
  const refresh = useCallback(async () => {
    if (!projectId || !runtime) return;
    const sequence = ++request.current;
    // A failed designation read leaves ordinary targets available. Runtime
    // adapters can either throw synchronously or reject a pending read.
    const [detail, designation] = await Promise.all([
      Promise.resolve().then(() => runtime.projects.get(projectId)).catch(() => null),
      Promise.resolve().then(() => runtime.projects.getManager(projectId)).catch(() => null),
    ]);
    if (sequence !== request.current) return;
    setState({
      projectId,
      links:
        detail?.project?.id === projectId && Array.isArray(detail.runtime_links)
          ? detail.runtime_links
          : EMPTY_PROJECT.links,
      manager:
        designation?.project_id === projectId && designation.status === "set"
          ? designation.link
          : null,
    });
  }, [projectId, runtime]);
  useEffect(() => {
    refresh();
    return () => {
      request.current += 1;
    };
  }, [refresh]);
  useEffect(() => {
    if (!projectId) return;
    const onChanged = (event: Event) => {
      const detail = (event as CustomEvent<unknown>).detail;
      const id =
        detail && typeof detail === "object"
          ? (detail as { id?: unknown }).id
          : undefined;
      if (typeof id !== "string" || id === projectId) refresh();
    };
    window.addEventListener(LENS_PROJECTS_REFRESH_EVENT, onChanged);
    return () => window.removeEventListener(LENS_PROJECTS_REFRESH_EVENT, onChanged);
  }, [projectId, refresh]);
  return state.projectId === projectId ? state : EMPTY_PROJECT;
}
