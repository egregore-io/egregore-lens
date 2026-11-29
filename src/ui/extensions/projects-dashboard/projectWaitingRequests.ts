import { createElement, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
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
type FleetLinks = {
  links: readonly ProjectRuntimeLink[];
  loaded?: boolean;
  isCurrent?: () => boolean;
};
type Fleets = ReadonlyMap<string, FleetLinks>;
const noFleets: Fleets = new Map();
const noRequests: readonly WaitingAgentRequest[] = [];

const fleetCurrent = (fleet: FleetLinks | undefined): boolean =>
  !!fleet && fleet.loaded !== false && (!fleet.isCurrent || fleet.isCurrent());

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
  isCurrentLink?: () => boolean,
): WaitingAgentRequest {
  const { openLane } = request;
  return {
    ...request,
    openLane: openLane && (() => {
      if (request.projectId || !isCurrentLink || isCurrentLink()) openLane(project.id);
      else openLane();
    }),
    project: {
      name: project.name,
      color: project.color,
      glyph: project.icon ? createElement(projectIconForValue(project.icon)) : undefined,
    },
  };
}

export type ProjectDetailWitness = {
  current: boolean;
  isCurrent?: () => boolean;
};

export function useProjectWaitingRequests(
  projectId: string | undefined,
  detail: ProjectDetail | null | undefined,
  detailWitness?: ProjectDetailWitness,
) {
  const waiting = useWaitingAgentRequests();
  const latestRef = useRef({ active: true, projectId, detail, detailWitness });
  latestRef.current.projectId = projectId;
  latestRef.current.detail = detail;
  latestRef.current.detailWitness = detailWitness;
  useEffect(() => {
    latestRef.current.active = true;
    return () => {
      latestRef.current.active = false;
    };
  }, []);
  const detailCurrent = detailWitness?.current ?? true;
  return useMemo(() => {
    if (!projectId) return noRequests;
    const project = detail?.project.id === projectId ? detail.project : null;
    const scope = {
      project: project ?? { id: projectId, name: "" },
      links: project && detailCurrent ? detail?.runtime_links ?? [] : [],
    };
    return waiting.filter((request) => requestWaitsInProject(request, scope))
      .map((request) => project
        ? withRequestProject(request, project, () => {
            const current = latestRef.current;
            if (!current.active || current.projectId !== project.id) return false;
            if (
              current.detailWitness &&
              (!current.detailWitness.current ||
                (current.detailWitness.isCurrent && !current.detailWitness.isCurrent()))
            ) {
              return false;
            }
            const currentProject = current.detail?.project.id === project.id ? current.detail.project : null;
            return !!currentProject && requestWaitsInProject(request, {
              project: currentProject,
              links: current.detail?.runtime_links ?? [],
            });
          })
        : request);
  }, [detail, detailCurrent, projectId, waiting]);
}

export function presentWaitingRequests(
  waiting: readonly WaitingAgentRequest[],
  projects: readonly ProjectMeta[],
  fleets: Fleets,
  getLatest: () => { projects: readonly ProjectMeta[]; fleets: Fleets } = () => ({ projects, fleets }),
) {
  const byProject = new Map<string, WaitingAgentRequest[]>();
  const applicable = projects.filter((project) => project.status !== "archived");
  const allCurrent = applicable.every((project) => fleetCurrent(fleets.get(project.id)));
  const requests = waiting.map((request) => {
    const matches: Array<{ project: ProjectMeta; currentLink: () => boolean }> = [];
    for (const project of projects) {
      const fleet = fleets.get(project.id);
      const links = fleetCurrent(fleet) ? fleet!.links : [];
      if (!requestWaitsInProject(request, { project, links })) continue;
      matches.push({
        project,
        currentLink: () => fleets.get(project.id) === fleet && fleetCurrent(fleet),
      });
    }
    for (const { project, currentLink } of matches) {
      const group = byProject.get(project.id) ?? [];
      group.push(withRequestProject(request, project, currentLink));
      byProject.set(project.id, group);
    }
    if (request.projectId) {
      const single = matches.length === 1 ? matches[0] : undefined;
      return single ? withRequestProject(request, single.project, single.currentLink) : request;
    }
    if (!allCurrent || matches.length !== 1) return request;
    const single = matches[0]!;
    return withRequestProject(request, single.project, () => {
      const latest = getLatest();
      const latestApplicable = latest.projects.filter((project) => project.status !== "archived");
      if (!latestApplicable.every((project) => fleetCurrent(latest.fleets.get(project.id)))) {
        return false;
      }
      const latestMatches = latestApplicable.filter((project) =>
        requestWaitsInProject(request, {
          project,
          links: latest.fleets.get(project.id)!.links,
        }),
      );
      return latestMatches.length === 1 && latestMatches[0]!.id === single.project.id;
    });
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
    const fleets = new Map<string, FleetLinks>();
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
  const activeProjects = needsFallback && fallback?.source === readProjects ? fallback.projects : catalog.projects;
  const latestCatalog = useRef({ projects: activeProjects, fleets: catalog.fleets });
  latestCatalog.current = { projects: activeProjects, fleets: catalog.fleets };
  return useMemo(() => presentWaitingRequests(
    waiting, activeProjects, catalog.fleets, () => latestCatalog.current,
  ).requests, [activeProjects, catalog.fleets, waiting]);
}
