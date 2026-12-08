import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { ProjectFleetLinkRow } from "@/ports";
import type { ProjectRuntimeLink } from "@/runtime/types/projects";
import { OFFICIAL_PROJECT_INTEGRATION_IDS, officialProjectIntegration, type OwnedProjectIntegration } from "./projectDependencyState";
import { buildProjectFleetLinkMembers, projectFleetLinks, type ProjectFleetLinkMember, type ProjectFleetProvider } from "./projectFleet";

type FleetRegistry = {
  listRegisteredProjectIntegrations(): OwnedProjectIntegration[];
  subscribeRegisteredExtensions(listener: () => void): () => void;
  registeredExtensionsRevision(): number;
};

const NO_KEYS: ReadonlySet<string> = new Set();

type FleetCapture = {
  key: string;
  owned: OwnedProjectIntegration;
};

type FleetEntry = FleetCapture & {
  /** This project's links of the integration's declared Fleet kinds. */
  links: readonly ProjectRuntimeLink[];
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
export function useProjectFleetSeats({
  projectId,
  links,
}: {
  projectId: string | null;
  links: readonly ProjectRuntimeLink[];
}, registry: FleetRegistry) {
  const registryRevision = useSyncExternalStore(
    registry.subscribeRegisteredExtensions,
    registry.registeredExtensionsRevision,
    registry.registeredExtensionsRevision,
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
    const integrations = registry.listRegisteredProjectIntegrations();
    return OFFICIAL_PROJECT_INTEGRATION_IDS.flatMap((id) => {
      const owned = officialProjectIntegration(integrations, id);
      const declaration = owned?.integration.fleetDeclaration;
      if (!owned || !declaration) return [];
      return [{ key: `${owned.extension.id}:${owned.integration.id}`, owned }];
    });
    // linksSignature and registryRevision decide when to re-capture.
  }, [linksSignature, projectId, registry, registryRevision]);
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
      const snapshotSignature = () => {
        const current = latestEntries.current.find((candidate) => candidate.key === entry.key);
        if (!current || current.links.length === 0) return "";
        try {
          const rows = source.getSnapshot(current.links);
          return JSON.stringify(rows ?? null);
        } catch {
          return null;
        }
      };
      let lastSignature = snapshotSignature();
      try {
        const unsubscribe = source.subscribe(() => {
          if (!live) return;
          const nextSignature = snapshotSignature();
          if (nextSignature !== null && nextSignature === lastSignature) return;
          lastSignature = nextSignature;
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
      return entry.owned.integration.open({
        projectId,
        selectedId: member.linkId,
        runtimeLinks: links.filter((link) => link.project_id === projectId),
      });
    },
    [entries, links, projectId],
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
