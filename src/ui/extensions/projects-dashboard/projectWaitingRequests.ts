import { createElement, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { WaitingAgentRequest } from "@/ports/attention";
import type { ProjectRuntimeLink } from "@/runtime/types/projects";
import { useLensRuntimeOptional, type LensRuntimeContract } from "@/runtime";
import { LENS_PROJECTS_REFRESH_EVENT } from "@/lib/protocol";
import {
  projectIconForValue, useProjectsListReader, useWaitingAgentRequests,
  type ProjectDetail, type ProjectMeta, type ProjectsListReader,
} from "@/ui/extensions/host";

type ProjectPresentation = Pick<ProjectMeta, "id" | "name" | "icon" | "color">;
type Scope = {
  project: ProjectPresentation;
  links: readonly ProjectRuntimeLink[];
};
type Fleets = ReadonlyMap<string, { links: readonly ProjectRuntimeLink[] }>;
const noFleets: Fleets = new Map();
const noRequests: readonly WaitingAgentRequest[] = [];

export function requestWaitsInProject(request: WaitingAgentRequest, scope: Scope): boolean {
  if (request.projectId) return request.projectId === scope.project.id;
  const link = request.runtimeLink;
  return !!link && scope.links.some((row) =>
    row.project_id === scope.project.id &&
    row.kind === link.kind && row.source === link.source && row.target_id === link.targetId,
  );
}

export function withRequestProject(
  request: WaitingAgentRequest,
  project: ProjectPresentation,
): WaitingAgentRequest {
  const { openLane } = request;
  return {
    ...request,
    openLane: openLane && (() => openLane(project.id)),
    project: {
      name: project.name,
      color: project.color,
      glyph: project.icon ? createElement(projectIconForValue(project.icon)) : undefined,
    },
  };
}

export function useProjectWaitingRequests(projectId: string | undefined, detail: ProjectDetail | null | undefined) {
  const waiting = useWaitingAgentRequests();
  return useMemo(() => {
    if (!projectId) return noRequests;
    const project = detail?.project.id === projectId ? detail.project : null;
    const scope = { project: project ?? { id: projectId, name: "" }, links: project ? detail?.runtime_links ?? [] : [] };
    return waiting.filter((request) => requestWaitsInProject(request, scope))
      .map((request) => project ? withRequestProject(request, project) : request);
  }, [detail, projectId, waiting]);
}

export function presentWaitingRequests(
  waiting: readonly WaitingAgentRequest[],
  projects: readonly ProjectMeta[],
  fleets: Fleets,
) {
  const byProject = new Map<string, WaitingAgentRequest[]>();
  const requests = waiting.map((request) => {
    const matches = projects.filter((project) => requestWaitsInProject(request, {
      project, links: fleets.get(project.id)?.links ?? [],
    }));
    for (const project of matches) {
      const group = byProject.get(project.id) ?? [];
      group.push(withRequestProject(request, project));
      byProject.set(project.id, group);
    }
    const project = matches.length === 1 ? matches[0] : undefined;
    return project ? withRequestProject(request, project) : request;
  });
  return { requests, byProject };
}

type Catalog = { source: LensRuntimeContract["projects"] | null; projects: readonly ProjectMeta[]; fleets: Fleets };
let catalogs: readonly Catalog[] = [];
const readCatalogs = () => catalogs;
const observers = new Set<() => void>();
const subscribeCatalogs = (notify: () => void) => {
  observers.add(notify);
  return () => { observers.delete(notify); };
};
const publishCatalogs = (next: readonly Catalog[]) => {
  catalogs = next;
  observers.forEach((notify) => notify());
};

/** The visible Projects surfaces lend the toast metadata they already resolved. */
export function usePublishWaitingRequestProjects(projects: readonly ProjectMeta[], fleets: Fleets = noFleets) {
  const source = useLensRuntimeOptional()?.projects ?? null;
  useEffect(() => {
    const catalog = { source, projects, fleets };
    publishCatalogs([...catalogs, catalog]);
    return () => publishCatalogs(catalogs.filter((entry) => entry !== catalog));
  }, [fleets, projects, source]);
}

export function usePresentedWaitingAgentRequests() {
  const waiting = useWaitingAgentRequests();
  const source = useLensRuntimeOptional()?.projects ?? null;
  const readProjects = useProjectsListReader();
  const available = useSyncExternalStore(subscribeCatalogs, readCatalogs, readCatalogs);
  const catalog = useMemo(() => {
    const projects = new Map<string, ProjectMeta>();
    const fleets = new Map<string, { links: readonly ProjectRuntimeLink[] }>();
    for (const entry of available) {
      if (entry.source !== source) continue;
      for (const project of entry.projects) projects.set(project.id, project);
      for (const [id, fleet] of entry.fleets) fleets.set(id, fleet);
    }
    return { projects: [...projects.values()], fleets };
  }, [available, source]);
  const needsFallback = !available.some((entry) => entry.source === source)
    && waiting.some((request) => request.projectId && !request.project);
  const [fallback, setFallback] = useState<{ source: ProjectsListReader; projects: readonly ProjectMeta[] }>();
  useEffect(() => {
    if (!readProjects || !needsFallback) return;
    let generation = 0;
    const refresh = () => {
      const current = ++generation;
      void readProjects().then(
        ({ projects }) => { if (current === generation) setFallback({ source: readProjects, projects }); },
        () => { if (current === generation) setFallback(undefined); },
      );
    };
    refresh();
    window.addEventListener(LENS_PROJECTS_REFRESH_EVENT, refresh);
    return () => {
      generation++;
      window.removeEventListener(LENS_PROJECTS_REFRESH_EVENT, refresh);
    };
  }, [readProjects, needsFallback]);
  return useMemo(() => presentWaitingRequests(
    waiting, needsFallback && fallback?.source === readProjects ? fallback.projects : catalog.projects, catalog.fleets,
  ).requests, [catalog, fallback, needsFallback, readProjects, waiting]);
}
