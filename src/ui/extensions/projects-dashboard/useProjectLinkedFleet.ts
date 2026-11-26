import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { LENS_PROJECTS_REFRESH_EVENT } from "@/lib/protocol";
import type { ProjectFleetLinkRow } from "@/ports";
import { useLensRuntime } from "@/runtime";
import type { ProjectRuntimeLink } from "@/runtime/types/projects";
import {
  listRegisteredProjectIntegrations,
  registeredExtensionsRevision,
  subscribeRegisteredExtensions,
  useNavigation,
} from "@/ui/extensions/host";
import {
  OFFICIAL_PROJECT_INTEGRATION_IDS,
  officialProjectIntegration,
  type OwnedProjectIntegration,
} from "./projectDependencyState";
import { projectIntegrationViewRef } from "./projectIntegrationNavigation";
import {
  buildProjectFleetLinkMembers,
  projectFleetLinks,
  type ProjectFleetLinkMember,
  type ProjectFleetProvider,
} from "./projectFleet";

const NO_LINKS: readonly ProjectRuntimeLink[] = Object.freeze([]);
const NO_MEMBERS: ProjectFleetLinkMember[] = [];
const NO_KEYS: ReadonlySet<string> = new Set();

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
  links: readonly ProjectRuntimeLink[];
  refresh(): void;
  loaded: boolean;
  isCurrent(): boolean;
} {
  const runtime = useLensRuntime();
  const [state, setState] = useState<{
    projectId: string | null;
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
        setState({ projectId, links: detail.runtime_links ?? NO_LINKS, sequence });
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
  return { links: matches ? state.links : NO_LINKS, refresh, loaded, isCurrent };
}

type FleetCapture = {
  key: string;
  owned: OwnedProjectIntegration;
};

type FleetEntry = FleetCapture & {
  /** This project's links of the integration's declared Fleet kinds. */
  links: readonly ProjectRuntimeLink[];
};

export type ProjectLinkedFleet = {
  hasFleetProvider: boolean;
  members: ProjectFleetLinkMember[];
  /** Opens a member through its integration's `open` seat with its link id. */
  open(member: ProjectFleetLinkMember): void;
};

/**
 * Provider-linked Fleet members for ONE project. Generic over every official
 * integration that declares Fleet kinds; nothing here knows a provider.
 *
 * The provider's source is read with the project's current links on every
 * render (`getSnapshot(links)`), re-read when it notifies, and refreshed once
 * per (project, links, registry) capture. Notifications and refreshes from
 * an earlier capture are retired. A provider that throws, rejects, returns
 * no rows or has no source is listed from stored labels as unavailable.
 */
export function useProjectLinkedFleet({
  projectId,
  links,
}: {
  projectId: string | null;
  links: readonly ProjectRuntimeLink[];
}): ProjectLinkedFleet {
  const navigation = useNavigation();
  const registryRevision = useSyncExternalStore(
    subscribeRegisteredExtensions,
    registeredExtensionsRevision,
    registeredExtensionsRevision,
  );
  // The CAPTURE (which integrations, subscriptions, one refresh) lives as
  // long as the identity-relevant link fields are unchanged, so a refreshed
  // label or role does not resubscribe or refresh. The LINK VALUES handed to
  // providers and to the fallback are always the current ones.
  const linksSignature = useMemo(
    () =>
      JSON.stringify(
        links.map((link) => [link.id, link.project_id, link.kind, link.source, link.target_id]),
      ),
    [links],
  );
  const capture = useMemo<FleetCapture[]>(() => {
    if (!projectId) return [];
    const integrations = listRegisteredProjectIntegrations();
    return OFFICIAL_PROJECT_INTEGRATION_IDS.flatMap((id) => {
      const owned = officialProjectIntegration(integrations, id);
      const declaration = owned?.integration.fleetDeclaration;
      if (!owned || !declaration) return [];
      return [{ key: `${owned.extension.id}:${owned.integration.id}`, owned }];
    });
    // linksSignature and registryRevision decide when to re-capture.
  }, [linksSignature, projectId, registryRevision]);
  const entries = useMemo<FleetEntry[]>(
    () =>
      projectId
        ? capture.map((entry) => ({
            ...entry,
            links: projectFleetLinks(links, projectId, entry.owned.integration.fleetDeclaration!),
          }))
        : [],
    [capture, links, projectId],
  );
  const latestEntries = useRef(entries);
  latestEntries.current = entries;

  const [epoch, setEpoch] = useState(0);
  const [failed, setFailed] = useState<{ capture: object | null; keys: ReadonlySet<string> }>({
    capture: null,
    keys: NO_KEYS,
  });

  useEffect(() => {
    let live = true;
    const setFailure = (key: string, value: boolean) =>
      setFailed((previous) => {
        const keys = new Set(previous.capture === capture ? previous.keys : NO_KEYS);
        if (value) keys.add(key);
        else keys.delete(key);
        return { capture, keys };
      });
    const unsubscribes: Array<() => void> = [];
    // Each provider is isolated: a synchronous throw from subscribe or
    // refresh, a rejected refresh, or a throwing cleanup marks only THAT
    // provider as failing (its links fall back to stored labels); other
    // providers and the native rows are unaffected.
    for (const entry of latestEntries.current) {
      const source = entry.owned.integration.fleet;
      if (!source || entry.links.length === 0) continue;
      try {
        const unsubscribe = source.subscribe(() => {
          if (!live) return;
          setFailure(entry.key, false);
          setEpoch((value) => value + 1);
        });
        if (typeof unsubscribe === "function") unsubscribes.push(unsubscribe);
      } catch {
        setFailure(entry.key, true);
        continue;
      }
      try {
        source.refresh(entry.links).then(
          () => {
            if (live) setEpoch((value) => value + 1);
          },
          () => {
            if (live) setFailure(entry.key, true);
          },
        );
      } catch {
        setFailure(entry.key, true);
      }
    }
    return () => {
      live = false;
      for (const unsubscribe of unsubscribes) {
        try {
          unsubscribe();
        } catch {
          // A provider's failing cleanup never affects the Fleet.
        }
      }
    };
  }, [capture]);

  const failedKeys = failed.capture === capture ? failed.keys : NO_KEYS;
  const members = useMemo(() => {
    if (!projectId) return [];
    const providers: ProjectFleetProvider[] = entries.map((entry) => ({
      extensionId: entry.owned.extension.id,
      integrationId: entry.owned.integration.id,
      providerTitle: entry.owned.extension.name || entry.owned.integration.title,
      declaration: entry.owned.integration.fleetDeclaration!,
      rows: failedKeys.has(entry.key) ? null : readRows(entry),
    }));
    return buildProjectFleetLinkMembers({ projectId, links, providers });
    // epoch: provider notifications and settled refreshes re-read snapshots.
  }, [entries, epoch, failedKeys, links, projectId]);

  const open = useCallback(
    (member: ProjectFleetLinkMember) => {
      if (!projectId || !member.openable) return;
      const entry = entries.find(
        ({ owned }) =>
          owned.extension.id === member.extensionId &&
          owned.integration.id === member.integrationId,
      );
      if (!entry?.links.some((link) => link.id === member.linkId)) return;
      const result = entry.owned.integration.open({
        projectId,
        selectedId: member.linkId,
        runtimeLinks: links.filter((link) => link.project_id === projectId),
      });
      // null: the host refused and already reported it. An acknowledgement:
      // the host opened or refocused a side target itself (no navigation).
      if (!result || "status" in result) return;
      navigation.to(projectIntegrationViewRef(result));
    },
    [entries, links, navigation, projectId],
  );

  return { members, open, hasFleetProvider: capture.length > 0 };
}

function readRows(entry: FleetEntry): readonly ProjectFleetLinkRow[] | null {
  const source = entry.owned.integration.fleet;
  if (!source || entry.links.length === 0) return null;
  try {
    const rows = source.getSnapshot(entry.links);
    return Array.isArray(rows) ? rows : null;
  } catch {
    return null;
  }
}

/** The rail's entry point: this project's links, read here, as Fleet members. */
export function useProjectLinkedFleetForProject(projectId: string | null): ProjectLinkedFleet {
  return useProjectLinkedFleetAndLinks(projectId);
}

/** The rail's entry point with the links themselves (agents and channels). */
export function useProjectLinkedFleetAndLinks(projectId: string | null): ProjectLinkedFleet & {
  links: readonly ProjectRuntimeLink[];
  refreshLinks(): void;
  loaded: boolean;
  isCurrent(): boolean;
} {
  const { links, refresh, loaded, isCurrent } = useProjectRuntimeLinkState(projectId);
  const { members, open: openMember, hasFleetProvider } = useProjectLinkedFleet({ projectId, links });
  const open = useCallback((member: ProjectFleetLinkMember) => {
    if (isCurrent() && members.includes(member)) openMember(member);
  }, [isCurrent, members, openMember]);
  return {
    members: loaded ? members : NO_MEMBERS,
    links: loaded ? links : NO_LINKS,
    hasFleetProvider, open, refreshLinks: refresh, loaded, isCurrent,
  };
}
