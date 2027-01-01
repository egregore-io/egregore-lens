import { createElement, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { WaitingAgentRequest } from "@/ports/attention";
import type { ProjectRuntimeLink } from "@/runtime/types/projects";
import { isBackendTimeoutError } from "@/lib/backendTimeout";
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
    openLane: openLane && ((_linkedProjectId, inRail) => {
      const linked = request.projectId || !isCurrentLink || isCurrentLink() ? project.id : undefined;
      if (inRail) openLane(linked, inRail);
      else if (linked) openLane(linked);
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

export type InventoryWitness = {
  current: boolean;
  isCurrent?: () => boolean;
};

export type WaitingRequestCatalogSnapshot = {
  projects: readonly ProjectMeta[];
  fleets: Fleets;
  inventoryWitness?: InventoryWitness;
};

const witnessCurrent = (witness: ProjectDetailWitness | InventoryWitness | undefined): boolean =>
  !witness || (witness.current && (!witness.isCurrent || witness.isCurrent()));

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
            if (!witnessCurrent(current.detailWitness)) {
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
  getLatest: () => WaitingRequestCatalogSnapshot = () => ({ projects, fleets, inventoryWitness }),
  inventoryWitness?: InventoryWitness,
) {
  const byProject = new Map<string, WaitingAgentRequest[]>();
  const applicable = projects.filter((project) => project.status !== "archived");
  const allCurrent =
    witnessCurrent(inventoryWitness) &&
    applicable.every((project) => fleetCurrent(fleets.get(project.id)));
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
      if (!witnessCurrent(inventoryWitness)) return false;
      const latest = getLatest();
      if (!witnessCurrent(latest.inventoryWitness)) return false;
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

type Catalog = {
  source: LensRuntimeContract["projects"] | null;
  projects: readonly ProjectMeta[];
  fleets: Fleets;
  inventoryWitness?: InventoryWitness;
};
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
export function usePublishWaitingRequestProjects(
  projects: readonly ProjectMeta[],
  fleets: Fleets = noFleets,
  inventoryWitness?: InventoryWitness,
) {
  const source = useLensRuntimeOptional()?.projects ?? null;
  const hasWitness = Boolean(inventoryWitness);
  const witnessCurrentFlag = inventoryWitness?.current ?? true;
  const witnessIsCurrent = inventoryWitness?.isCurrent;
  const stableWitness = useMemo<InventoryWitness | undefined>(
    () => (hasWitness ? { current: witnessCurrentFlag, isCurrent: witnessIsCurrent } : undefined),
    [hasWitness, witnessCurrentFlag, witnessIsCurrent],
  );
  useEffect(() => {
    const catalog: Catalog = { source, projects, fleets, inventoryWitness: stableWitness };
    publishCatalogs([...catalogs, catalog]);
    return () => publishCatalogs(catalogs.filter((entry) => entry !== catalog));
  }, [fleets, projects, source, stableWitness]);
}

export function usePresentedWaitingAgentRequests() {
  const waiting = useWaitingAgentRequests();
  const source = useLensRuntimeOptional()?.projects ?? null;
  const readProjects = useProjectsListReader();
  const available = useSyncExternalStore(subscribeCatalogs, readCatalogs, readCatalogs);
  const matching = useMemo(
    () => available.filter((entry) => entry.source === source),
    [available, source],
  );
  const selected = matching[matching.length - 1] ?? null;
  const needsFallback = !selected
    && waiting.some((request) => request.projectId && !request.project);
  const [fallback, setFallback] = useState<{ source: ProjectsListReader; projects: readonly ProjectMeta[] }>();
  useEffect(() => {
    if (!readProjects || !needsFallback) return;
    let generation = 0;
    let retryTimer: number | null = null;
    let timeoutAttempts = 0;
    const clearRetry = () => {
      if (retryTimer !== null) {
        window.clearTimeout(retryTimer);
        retryTimer = null;
      }
    };
    const refresh = () => {
      clearRetry();
      const current = ++generation;
      void readProjects().then(
        ({ projects }) => {
          if (current !== generation) return;
          timeoutAttempts = 0;
          setFallback({ source: readProjects, projects });
        },
        (err) => {
          if (current !== generation) return;
          setFallback(undefined);
          if (isBackendTimeoutError(err)) {
            const delayMs = Math.min(1000 * (timeoutAttempts + 1), 3000);
            timeoutAttempts += 1;
            retryTimer = window.setTimeout(() => {
              retryTimer = null;
              if (current === generation) refresh();
            }, delayMs);
          }
        },
      );
    };
    refresh();
    window.addEventListener(LENS_PROJECTS_REFRESH_EVENT, refresh);
    return () => {
      generation++;
      clearRetry();
      window.removeEventListener(LENS_PROJECTS_REFRESH_EVENT, refresh);
    };
  }, [readProjects, needsFallback]);
  const activeProjects = selected
    ? selected.projects
    : needsFallback && fallback?.source === readProjects
      ? fallback.projects
      : [];
  const activeFleets = selected ? selected.fleets : noFleets;
  const activeInventoryWitness = useMemo<InventoryWitness>(() => {
    const witnessLiveAtRender =
      Boolean(selected) && matching.every((entry) => witnessCurrent(entry.inventoryWitness));
    return {
      current: witnessLiveAtRender,
      isCurrent: () => {
        if (!witnessLiveAtRender || !selected) return false;
        const live = readCatalogs().filter((entry) => entry.source === source);
        if (!live.includes(selected) || !witnessCurrent(selected.inventoryWitness)) {
          return false;
        }
        return live.every((entry) => witnessCurrent(entry.inventoryWitness));
      },
    };
  }, [matching, selected, source]);
  const latestCatalog = useRef<WaitingRequestCatalogSnapshot>({
    projects: activeProjects,
    fleets: activeFleets,
    inventoryWitness: activeInventoryWitness,
  });
  latestCatalog.current = {
    projects: activeProjects,
    fleets: activeFleets,
    inventoryWitness: activeInventoryWitness,
  };
  return useMemo(() => presentWaitingRequests(
    waiting, activeProjects, activeFleets, () => latestCatalog.current, activeInventoryWitness,
  ).requests, [activeFleets, activeInventoryWitness, activeProjects, waiting]);
}
