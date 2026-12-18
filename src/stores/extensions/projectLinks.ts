import { useCallback, useEffect, useRef, useState } from "react";
import { LENS_PROJECTS_REFRESH_EVENT } from "@/lib/protocol";
import {
  evictProjectDetailCache,
  evictProjectManagerCache,
  readProjectDetailCached,
  readProjectManagerCached,
} from "@/stores/projects/projectReadCache";
import { reportRendererFailure } from "@/lib/rendererLog";
import { type LensRuntimeContract, useLensRuntimeOptional } from "@/runtime";
import type { ProjectManagerLinkRef, ProjectRuntimeLink } from "@/runtime/types/projects";

export type ProjectLinks = {
  projectId: string | null;
  links: readonly ProjectRuntimeLink[];
  manager: ProjectManagerLinkRef | null;
  current: boolean;
};

type ProjectLinksState = {
  projectId: string | null;
  runtime: LensRuntimeContract | null;
  links: readonly ProjectRuntimeLink[];
  manager: ProjectManagerLinkRef | null;
  settled: boolean;
};

const EMPTY_PROJECT: ProjectLinks = { projectId: null, links: [], manager: null, current: false };
const INITIAL_STATE: ProjectLinksState = {
  projectId: null,
  runtime: null,
  links: [],
  manager: null,
  settled: false,
};

/**
 * Read the links and PM designation together on each `projects_changed`.
 * Only the newest read for the project still shown is applied.
 */
export function useProjectLinks(projectId: string | null): ProjectLinks {
  const runtime = useLensRuntimeOptional();
  const [state, setState] = useState<ProjectLinksState>(INITIAL_STATE);
  const request = useRef(0);
  const refresh = useCallback(async () => {
    if (!projectId || !runtime) {
      setState((prev) =>
        prev.projectId === null &&
        prev.runtime === null &&
        prev.links.length === 0 &&
        prev.manager === null &&
        !prev.settled
          ? prev
          : INITIAL_STATE,
      );
      return;
    }
    const sequence = ++request.current;
    // Mark unsettled immediately without wiping cached links on same-project
    // refresh so commentDelivery keeps cached targets while operator identity
    // fails closed until the fresh read completes.
    setState((prev) => {
      if (prev.projectId === projectId && prev.runtime === runtime) {
        return prev.settled ? { ...prev, settled: false } : prev;
      }
      return prev.projectId === null &&
        prev.runtime === null &&
        prev.links.length === 0 &&
        prev.manager === null &&
        !prev.settled
        ? prev
        : INITIAL_STATE;
    });
    // A failed designation read leaves ordinary targets available. Runtime
    // adapters can either throw synchronously or reject a pending read.
    const [detail, designation] = await Promise.all([
      Promise.resolve().then(() => readProjectDetailCached(runtime.projects, projectId)).catch((error: unknown) => {
        reportRendererFailure(
          "projects.links.read_failed",
          "lens.projects.links",
          `project detail read failed (${projectId})`,
          { error, details: { projectId } },
        );
        return null;
      }),
      Promise.resolve().then(() => readProjectManagerCached(runtime.projects, projectId)).catch((error: unknown) => {
        reportRendererFailure(
          "projects.links.read_failed",
          "lens.projects.links",
          `project manager designation read failed (${projectId})`,
          { error, details: { projectId } },
        );
        return null;
      }),
    ]);
    if (sequence !== request.current) return;
    setState({
      projectId,
      runtime,
      links:
        detail?.project?.id === projectId && Array.isArray(detail.runtime_links)
          ? detail.runtime_links
          : EMPTY_PROJECT.links,
      manager:
        designation?.project_id === projectId && designation.status === "set"
          ? designation.link
          : null,
      settled: true,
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
      if (typeof id !== "string" || id === projectId) {
        if (runtime) {
          evictProjectDetailCache(runtime.projects, projectId, event);
          evictProjectManagerCache(runtime.projects, projectId, event);
        }
        refresh();
      }
    };
    window.addEventListener(LENS_PROJECTS_REFRESH_EVENT, onChanged);
    return () => window.removeEventListener(LENS_PROJECTS_REFRESH_EVENT, onChanged);
  }, [projectId, refresh, runtime]);
  const sameScope = Boolean(
    projectId && runtime && state.projectId === projectId && state.runtime === runtime,
  );
  return sameScope
    ? {
        projectId: state.projectId,
        links: state.links,
        manager: state.manager,
        current: state.settled,
      }
    : EMPTY_PROJECT;
}
