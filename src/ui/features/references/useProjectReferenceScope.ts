// A project's own text (its documents) gives its references the project's
// scope: the project id and its runtime links as stored (C35: who stamped
// each link, what it names, on which source). A plugin's reference kind reads
// only the links its own plugin stamped (the host filters them); nothing here
// is resolved, so an unconnected Gateway or a missing link stays plain text.
import { useCallback, useMemo, useSyncExternalStore } from "react";
import type { LensRuntimeContract } from "@/runtime/LensRuntimeContract";
import { LENS_PROJECTS_REFRESH_EVENT } from "@/lib/protocol";
import { useLensRuntimeOptional } from "@/runtime/LensRuntimeProvider";
import type { ProjectRuntimeLink } from "@/runtime/types/projects";
import { evictProjectDetailCache, followedProjectDetail, followProjectDetail } from "@/stores/projects/projectReadCache";
import type { ReferenceScope } from "./references";

const NO_LINKS: readonly ProjectRuntimeLink[] = [];

function concerns(event: Event, projectId: string): boolean {
  const detail = (event as CustomEvent<unknown>).detail;
  const id = detail && typeof detail === "object" ? (detail as { id?: unknown }).id : undefined;
  return typeof id !== "string" || id === projectId;
}

type ProjectSnapshot = { links: readonly ProjectRuntimeLink[]; name: string | null };
const EMPTY_PROJECT: ProjectSnapshot = { links: NO_LINKS, name: null };
type ProjectRead = { snapshot: ProjectSnapshot; listeners: Set<() => void>; stop: () => void };
const reads = new WeakMap<LensRuntimeContract, Map<string, ProjectRead>>();

function subscribe(runtime: LensRuntimeContract, projectId: string, listener: () => void) {
  let projects = reads.get(runtime);
  if (!projects) reads.set(runtime, projects = new Map());
  let entry = projects.get(projectId);
  if (!entry) {
    const current: ProjectRead = { snapshot: EMPTY_PROJECT, listeners: new Set(), stop: () => undefined };
    projects.set(projectId, current);
    let sequence = 0;
    const load = async () => {
      const mine = ++sequence;
      let links = NO_LINKS;
      let name: string | null = null;
      try {
        const detail = await followedProjectDetail(runtime.projects, projectId);
        if (detail?.project?.id === projectId) {
          name = detail.project.name?.trim() || null;
          links = (detail.runtime_links ?? []).filter((link) =>
            link.project_id === projectId && typeof link.kind === "string" && typeof link.target_id === "string",
          );
        }
      } catch {
        // A failed refresh cannot confirm the previous links.
      }
      if (mine !== sequence) return;
      current.snapshot = { links, name };
      current.listeners.forEach((notify) => notify());
    };
    const unfollow = followProjectDetail(runtime.projects, projectId);
    const onChanged = (event: Event) => {
      if (!concerns(event, projectId)) return;
      evictProjectDetailCache(runtime.projects, projectId, event);
      void load();
    };
    window.addEventListener(LENS_PROJECTS_REFRESH_EVENT, onChanged);
    current.stop = () => {
      ++sequence;
      unfollow();
      window.removeEventListener(LENS_PROJECTS_REFRESH_EVENT, onChanged);
    };
    void load();
    entry = current;
  }
  entry.listeners.add(listener);
  return () => {
    entry.listeners.delete(listener);
    if (!entry.listeners.size) {
      entry.stop();
      projects.delete(projectId);
    }
  };
}

/** One live project read across all of its visible references, released with the last chip. */
function useReferenceProject(projectId: string | null): ProjectSnapshot {
  const runtime = useLensRuntimeOptional();
  const listen = useCallback((notify: () => void) =>
    runtime && projectId ? subscribe(runtime, projectId, notify) : () => undefined, [runtime, projectId]);
  const snapshot = useCallback(() => runtime && projectId ? reads.get(runtime)?.get(projectId)?.snapshot ?? EMPTY_PROJECT : EMPTY_PROJECT, [runtime, projectId]);
  return useSyncExternalStore(listen, snapshot, snapshot);
}

export function useReferenceProjectLinks(projectId: string | null): readonly ProjectRuntimeLink[] {
  return useReferenceProject(projectId).links;
}

export function useReferenceProjectName(projectId: string | null): string | null {
  return useReferenceProject(projectId).name;
}

export function useProjectReferenceScope(projectId: string | null): ReferenceScope | null {
  const links = useReferenceProjectLinks(projectId);
  return useMemo(() => projectId ? {
    projectId,
    links: links.map((link) => ({
      kind: link.kind, source: link.source ?? null, targetId: link.target_id, provider: link.provider_id ?? null,
    })),
  } : null, [projectId, links]);
}
