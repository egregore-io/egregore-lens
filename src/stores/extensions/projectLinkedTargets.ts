// A project's linked agents as comment targets, READ ONLY (maintainer's note): the
// runtime links of each registered integration's declared Fleet kinds that it can deliver
// to, named and stated by its Fleet source. No relink, no roster, no send: those are
// `useProjectCommentDelivery`'s (commentDelivery.ts), which builds on this. A view that only
// shows agent names (the ticket owner resolver) reads this alone.
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { useLensRuntimeOptional } from "@/runtime";
import type { ProjectRuntimeLink } from "@/runtime/types/projects";
import { agentDisplayName, type CommentDeliveryTarget } from "@/ports/comments/CommentDeliveryPort";
import type { ProjectFleetLinkRow, ProjectIntegrationContribution, RegisteredExtension } from "@/ports";
import {
  listRegisteredProjectIntegrations,
  registeredExtensionsRevision,
  subscribeRegisteredExtensions,
} from "./extensionHost";
import { useProjectLinks } from "./projectLinks";

export type Provider = {
  extension: RegisteredExtension;
  integration: ProjectIntegrationContribution;
  kinds: ReadonlySet<string>;
};

export type Owned = { link: ProjectRuntimeLink; provider: Provider };

/**
 * The one provider of a link: it declares the link's kind as a Fleet kind
 * and can deliver, and a link stamped for an owner belongs to that owner
 * only. No provider, or more than one for an unstamped link: none (never a
 * silent choice).
 */
export function providerFor(link: ProjectRuntimeLink, providers: readonly Provider[]): Provider | null {
  const owners = providers.filter(
    (provider) =>
      provider.kinds.has(link.kind) &&
      (link.provider_id === null ||
        link.provider_id === undefined ||
        (link.provider_id === provider.extension.id && link.integration_id === provider.integration.id)),
  );
  return owners.length === 1 ? owners[0] : null;
}

export function readRows(provider: Provider, links: readonly ProjectRuntimeLink[]): readonly ProjectFleetLinkRow[] {
  try {
    const rows = provider.integration.fleet?.getSnapshot(links);
    return Array.isArray(rows) ? rows : [];
  } catch {
    return [];
  }
}

/**
 * A project's linked agents as targets (their Fleet names and presence), READ ONLY: no relink,
 * no roster and no send. `useProjectCommentDelivery` builds on it; a view that only shows names
 * (the ticket owner resolver) reads it alone.
 */
export function useProjectLinkedTargets(projectId: string | null) {
  const runtime = useLensRuntimeOptional();
  const revision = useSyncExternalStore(
    subscribeRegisteredExtensions,
    registeredExtensionsRevision,
    registeredExtensionsRevision,
  );
  const { links, manager, projectId: loadedProjectId } = useProjectLinks(runtime ? projectId : null);
  const loading = Boolean(projectId && loadedProjectId !== projectId);
  const providers = useMemo<Provider[]>(
    () =>
      listRegisteredProjectIntegrations().flatMap(({ extension, integration }) => {
        const declaration = integration.fleetDeclaration;
        return declaration && integration.commentDelivery
          ? [{ extension, integration, kinds: new Set(declaration.kinds) }]
          : [];
      }),
    // The registry revision decides when to re-read the registry.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [revision],
  );
  // A link without a source cannot be admitted (C39 exact identity): not offered.
  const owned = useMemo<Owned[]>(
    () =>
      links.flatMap((link) => {
        if (!projectId || link.project_id !== projectId || typeof link.source !== "string" || !link.source) {
          return [];
        }
        const provider = providerFor(link, providers);
        return provider ? [{ link, provider }] : [];
      }),
    [links, projectId, providers],
  );
  // One per project: what is still being sent goes on with the links of its own project.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const latest = useMemo(() => ({ current: owned }), [projectId]);
  latest.current = owned;

  // Fleet names and presence: re-read when a provider notifies, refreshed
  // once per capture (which also activates the provider).
  const [epoch, setEpoch] = useState(0);
  const signature = JSON.stringify(
    owned.map(({ link, provider }) => [link.id, link.kind, link.source, link.target_id, provider.extension.id]),
  );
  useEffect(() => {
    let live = true;
    const unsubscribes: Array<() => void> = [];
    const groups = new Map<Provider, ProjectRuntimeLink[]>();
    for (const { link, provider } of latest.current) {
      groups.set(provider, [...(groups.get(provider) ?? []), link]);
    }
    for (const [provider, group] of groups) {
      const fleet = provider.integration.fleet;
      if (!fleet) continue;
      try {
        const unsubscribe = fleet.subscribe(() => {
          if (live) setEpoch((value) => value + 1);
        });
        if (typeof unsubscribe === "function") unsubscribes.push(unsubscribe);
      } catch {
        // A failing provider only loses its live names and presence.
      }
      try {
        fleet.refresh(group).then(
          () => {
            if (live) setEpoch((value) => value + 1);
          },
          () => undefined,
        );
      } catch {
        // As above.
      }
    }
    return () => {
      live = false;
      for (const unsubscribe of unsubscribes) {
        try {
          unsubscribe();
        } catch {
          // A provider's failing cleanup never affects comments.
        }
      }
    };
  }, [signature]);

  const { targets, staleRelinks } = useMemo<{
    targets: CommentDeliveryTarget[];
    staleRelinks: Array<{ projectId: string; linkId: string; oldTargetId: string; newTargetId: string }>;
  }>(() => {
    const rowsByProvider = new Map<Provider, readonly ProjectFleetLinkRow[]>();
    const relinks: Array<{ projectId: string; linkId: string; oldTargetId: string; newTargetId: string }> = [];
    const nextTargets = owned.map(({ link, provider }) => {
      if (!rowsByProvider.has(provider)) {
        rowsByProvider.set(
          provider,
          readRows(
            provider,
            owned.filter((entry) => entry.provider === provider).map((entry) => entry.link),
          ),
        );
      }
      const row = rowsByProvider.get(provider)!.find((candidate) => candidate.linkId === link.id);
      const label = agentDisplayName(row?.label, link.target_id, link.kind)
        ?? agentDisplayName(link.metadata?.label, link.target_id, link.kind) ?? "Agent";
      const state: CommentDeliveryTarget["state"] =
        row?.state === "online" || row?.state === "offline" || row?.state === "unresolved" ? row.state : "unavailable";
      if (
        row?.agentId &&
        row.agentId !== link.target_id &&
        (row.state === "online" || row.state === "offline")
      ) {
        relinks.push({
          projectId: link.project_id,
          linkId: link.id,
          oldTargetId: link.target_id,
          newTargetId: row.agentId,
        });
      }
      return {
        linkId: link.id,
        label,
        recipient: {
          projectId: link.project_id,
          kind: link.kind,
          source: link.source ?? "",
          targetId: link.target_id,
        },
        state,
        ...(row?.activity === "working" ? { busy: true } : {}),
      };
    });
    return { targets: nextTargets, staleRelinks: relinks };
    // epoch: provider notifications and settled refreshes re-read names.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [owned, epoch]);
  return { runtime, links, manager, loading, providers, owned, latest, targets, staleRelinks, epoch };
}
