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

/** The same links, with the re-read (for a writer that just changed them). */
export function useProjectRuntimeLinkState(projectId: string | null): {
  detail?: ProjectDetail;
  links: readonly ProjectRuntimeLink[];
  refresh(): void;
  loaded: boolean;
  isCurrent(): boolean;
} {
  const runtime = useLensRuntime();
  const [state, setState] = useState<{
    projectId: string | null;
    detail?: ProjectDetail;
    links: readonly ProjectRuntimeLink[];
    sequence: number;
  }>({ projectId: null, links: NO_LINKS, sequence: 0 });
  const request = useRef(0);

  const refresh = useCallback(() => {
    if (!projectId) return;
    const sequence = ++request.current;
    // Retire callbacks immediately, including ones already published to another pane.
    setState(previous => previous.sequence === 0 ? previous : { ...previous, sequence: 0 });
    runtime.projects.get(projectId).then(
      (detail) => {
        if (sequence !== request.current || detail?.project?.id !== projectId) return;
        setState({ projectId, detail, links: detail.runtime_links ?? NO_LINKS, sequence });
      },
      () => { /* A failed read leaves the capture retired. */ },
    );
  }, [projectId, runtime]);

  useEffect(() => {
    refresh();
    return () => {
      // Retire every read started for this project (switch or unmount).
      request.current += 1;
    };
  }, [refresh]);

  useEffect(() => {
    if (!projectId) return;
    const onProjectsChanged = (event: Event) => {
      if (projectRefreshConcerns(event, projectId)) refresh();
    };
    window.addEventListener(LENS_PROJECTS_REFRESH_EVENT, onProjectsChanged);
    return () => window.removeEventListener(LENS_PROJECTS_REFRESH_EVENT, onProjectsChanged);
  }, [projectId, refresh]);

  const matches = projectId !== null && state.projectId === projectId;
  const { sequence } = state;
  const loaded = matches && sequence !== 0 && request.current === sequence;
  const isCurrent = useCallback(() => loaded && request.current === sequence, [loaded, sequence]);
  return { detail: loaded ? state.detail : undefined, links: matches ? state.links : NO_LINKS, refresh, loaded, isCurrent };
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
  isCurrent(): boolean;
} {
  const { links, detail, refresh, loaded, isCurrent } = useProjectRuntimeLinkState(projectId);
  const { members, open: openMember, hasFleetProvider } = useProjectLinkedFleet({ projectId, links });
  const open = useCallback((member: ProjectFleetLinkMember) => {
    if (isCurrent() && members.includes(member)) openMember(member);
  }, [isCurrent, members, openMember]);
  return {
    detail,
    members: loaded ? members : NO_MEMBERS,
    links: loaded ? links : NO_LINKS,
    hasFleetProvider, open, refreshLinks: refresh, loaded, isCurrent,
  };
}
