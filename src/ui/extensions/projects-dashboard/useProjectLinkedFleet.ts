import { useCallback, useEffect, useRef, useState } from "react";
import { LENS_PROJECTS_REFRESH_EVENT } from "@/lib/protocol";
import { useLensRuntime } from "@/runtime";
import type { ProjectRuntimeLink, ProjectDetail } from "@/runtime/types/projects";
import {
  listRegisteredProjectIntegrations,
  registeredExtensionsRevision,
  subscribeRegisteredExtensions,
  useNavigation,
} from "@/ui/extensions/host";
import {
  evictProjectDetailCacheSafe,
  evictProjectManagerCacheSafe,
  getCachedProjectDetailSafe,
  readProjectDetailCachedSafe,
} from "./projectReadCacheAccess";
import type { ProjectFleetLinkMember } from "./projectFleet";
import { useProjectFleetSeats } from "./projectFleetSeats";
import { projectIntegrationViewRef } from "./projectIntegrationNavigation";

const NO_MEMBERS: ProjectFleetLinkMember[] = [];
const NO_LINKS: readonly ProjectRuntimeLink[] = Object.freeze([]);
const fleetRegistry = {
  listRegisteredProjectIntegrations: () => listRegisteredProjectIntegrations(),
  registeredExtensionsRevision: () => registeredExtensionsRevision(),
  subscribeRegisteredExtensions: (listener: () => void) => subscribeRegisteredExtensions(listener),
};

/**
 * True when a project refresh event concerns `projectId`: its payload names
 * that project, or names none (a change without a project id refreshes all).
 */
export function projectRefreshConcerns(event: Event, projectId: string): boolean {
  const detail = (event as CustomEvent<unknown>).detail;
  const id =
    detail && typeof detail === "object" ? (detail as { id?: unknown }).id : undefined;
  return typeof id !== "string" || id === projectId;
}

/**
 * The runtime links of ONE project, re-read when the backend reports
 * `projects_changed` so a newly saved or removed link shows without a reload.
 * The backend sends that change only as an AG-UI CUSTOM event on the global
 * `agui` channel; the app's global AG-UI consumer re-dispatches it as
 * LENS_PROJECTS_REFRESH_EVENT, which is what this listens to (there is no
 * "projects_changed" transport channel to subscribe to). Late-result fence:
 * only the newest read started for the project still shown is applied, and
 * links are only ever returned for the project they were read for.
 */
export function useProjectRuntimeLinks(
  projectId: string | null,
): readonly ProjectRuntimeLink[] {
  return useProjectRuntimeLinkState(projectId).links;
}

function sameProjectDetailSnapshot(a: ProjectDetail | undefined, b: ProjectDetail): boolean {
  if (a === b) return true;
  if (!a || a.project?.id !== b.project?.id) return false;
  if (
    a.project.updated_at !== b.project.updated_at ||
    a.project.purpose !== b.project.purpose ||
    a.project.name !== b.project.name ||
    a.project.status !== b.project.status ||
    a.project.metadata?.cover !== b.project.metadata?.cover
  ) {
    return false;
  }
  const aLinks = a.runtime_links ?? NO_LINKS;
  const bLinks = b.runtime_links ?? NO_LINKS;
  if (aLinks.length !== bLinks.length) return false;
  for (let i = 0; i < aLinks.length; i += 1) {
    const x = aLinks[i];
    const y = bLinks[i];
    if (
      x.id !== y.id ||
      x.updated_at !== y.updated_at ||
      x.kind !== y.kind ||
      x.source !== y.source ||
      x.target_id !== y.target_id ||
      x.role !== y.role ||
      x.metadata?.label !== y.metadata?.label
    ) {
      return false;
    }
  }
  const aRes = a.resources ?? [];
  const bRes = b.resources ?? [];
  if (aRes.length !== bRes.length) return false;
  for (let i = 0; i < aRes.length; i += 1) {
    if (aRes[i].id !== bRes[i].id || aRes[i].kind !== bRes[i].kind || aRes[i].label !== bRes[i].label || aRes[i].path !== bRes[i].path) {
      return false;
    }
  }
  return true;
}

/** The same links, with the re-read (for a writer that just changed them). */
export function useProjectRuntimeLinkState(projectId: string | null): {
  detail?: ProjectDetail;
  links: readonly ProjectRuntimeLink[];
  refresh(): void;
  loaded: boolean;
  failed: boolean;
  isCurrent(): boolean;
} {
  const runtime = useLensRuntime();
  const [state, setState] = useState<{
    projectId: string | null;
    detail?: ProjectDetail;
    links: readonly ProjectRuntimeLink[];
    sequence: number;
    failed: boolean;
  }>(() => {
    const cached = projectId ? getCachedProjectDetailSafe(runtime.projects, projectId) : null;
    if (cached && cached.project?.id === projectId) {
      return { projectId, detail: cached, links: cached.runtime_links ?? NO_LINKS, sequence: 1, failed: false };
    }
    return { projectId: null, links: NO_LINKS, sequence: 0, failed: false };
  });
  const request = useRef(state.sequence);
  const minAuthoritative = useRef(state.sequence);

  const runRead = useCallback((options: { retire: boolean; evict: boolean; event?: Event | null }) => {
    if (!projectId) return;
    if (options.evict) {
      evictProjectDetailCacheSafe(runtime.projects, projectId, options.event);
      evictProjectManagerCacheSafe(runtime.projects, projectId, options.event);
    }
    const sequence = ++request.current;
    if (options.retire) {
      minAuthoritative.current = sequence;
      // Retire callbacks immediately, including ones already published to another pane.
      setState(previous => previous.sequence === 0 && !previous.failed ? previous : { ...previous, sequence: 0, failed: false });
    }
    readProjectDetailCachedSafe(runtime.projects, projectId).then(
      (detail) => {
        if (sequence !== request.current || detail?.project?.id !== projectId) return;
        setState((previous) => {
          if (
            previous.projectId === projectId &&
            previous.sequence >= minAuthoritative.current &&
            previous.sequence > 0 &&
            !previous.failed &&
            sameProjectDetailSnapshot(previous.detail, detail)
          ) {
            return previous;
          }
          return { projectId, detail, links: detail.runtime_links ?? NO_LINKS, sequence, failed: false };
        });
      },
      () => {
        if (sequence !== request.current) return;
        evictProjectDetailCacheSafe(runtime.projects, projectId);
        minAuthoritative.current = request.current + 1;
        // What is shown already stays when only a refresh of it failed.
        setState(previous => previous.projectId !== projectId || !previous.links.length
          ? { projectId, detail: undefined, links: NO_LINKS, sequence: 0, failed: true }
          : previous.sequence === 0 ? previous : { ...previous, sequence: 0 });
      },
    );
  }, [projectId, runtime]);

  const refresh = useCallback((event?: Event) => {
    runRead({ retire: true, evict: true, event });
  }, [runRead]);

  useEffect(() => {
    if (!projectId) return undefined;
    const cached = getCachedProjectDetailSafe(runtime.projects, projectId);
    if (cached && cached.project?.id === projectId) {
      const seedSeq = ++request.current;
      minAuthoritative.current = seedSeq;
      setState((previous) => {
        if (
          previous.projectId === projectId &&
          previous.sequence > 0 &&
          !previous.failed &&
          sameProjectDetailSnapshot(previous.detail, cached)
        ) {
          return previous.sequence >= minAuthoritative.current ? previous : { ...previous, sequence: seedSeq, failed: false };
        }
        return { projectId, detail: cached, links: cached.runtime_links ?? NO_LINKS, sequence: seedSeq, failed: false };
      });
      runRead({ retire: false, evict: false });
    } else {
      runRead({ retire: true, evict: false });
    }
    return () => {
      // Retire every read started for this project (switch or unmount).
      request.current += 1;
      minAuthoritative.current = request.current + 1;
    };
  }, [projectId, runRead, runtime]);

  useEffect(() => {
    if (!projectId) return;
    const onProjectsChanged = (event: Event) => {
      if (projectRefreshConcerns(event, projectId)) refresh(event);
    };
    window.addEventListener(LENS_PROJECTS_REFRESH_EVENT, onProjectsChanged);
    return () => window.removeEventListener(LENS_PROJECTS_REFRESH_EVENT, onProjectsChanged);
  }, [projectId, refresh]);

  const matches = projectId !== null && state.projectId === projectId;
  const { sequence } = state;
  const loaded = matches && sequence > 0 && sequence >= minAuthoritative.current;
  const failed = matches && state.failed;
  const isCurrent = useCallback(
    () => loaded && sequence >= minAuthoritative.current,
    [loaded, sequence],
  );
  return { detail: loaded ? state.detail : undefined, links: matches ? state.links : NO_LINKS, refresh, loaded, failed, isCurrent };
}

export type ProjectLinkedFleet = {
  hasFleetProvider: boolean;
  members: ProjectFleetLinkMember[];
  /** Opens a member through its integration's `open` seat with its link id. */
  open(member: ProjectFleetLinkMember): void;
};

/** The rail also accepts the integration's ordinary navigation fallback. */
export function useProjectLinkedFleet(input: Parameters<typeof useProjectFleetSeats>[0]): ProjectLinkedFleet {
  const navigation = useNavigation();
  const { members, open: openSeat, hasFleetProvider } = useProjectFleetSeats(input, fleetRegistry);
  const open = useCallback((member: ProjectFleetLinkMember) => {
    const result = openSeat(member);
    if (result && !("status" in result)) navigation.to(projectIntegrationViewRef(result));
  }, [navigation, openSeat]);
  return { members, open, hasFleetProvider };
}

/** The rail's entry point: this project's links, read here, as Fleet members. */
export function useProjectLinkedFleetForProject(projectId: string | null): ProjectLinkedFleet {
  return useProjectLinkedFleetAndLinks(projectId);
}

/** The rail's entry point with the links themselves (agents and channels). */
export function useProjectLinkedFleetAndLinks(projectId: string | null): ProjectLinkedFleet & {
  detail?: ProjectDetail;
  links: readonly ProjectRuntimeLink[];
  refreshLinks(): void;
  loaded: boolean;
  failed: boolean;
  isCurrent(): boolean;
} {
  const { links, detail, refresh, loaded, failed, isCurrent } = useProjectRuntimeLinkState(projectId);
  const { members, open: openMember, hasFleetProvider } = useProjectLinkedFleet({ projectId, links });
  const open = useCallback((member: ProjectFleetLinkMember) => {
    if (isCurrent() && members.includes(member)) openMember(member);
  }, [isCurrent, members, openMember]);
  return {
    detail,
    members: loaded ? members : NO_MEMBERS,
    links: loaded ? links : NO_LINKS,
    hasFleetProvider, open, refreshLinks: refresh, loaded, failed, isCurrent,
  };
}
