// The host's comment delivery for one project (C40 "Sending to an agent",
// C35 "Comment delivery"). Targets are the project's runtime links of each
// registered integration's declared Fleet kinds that the integration can
// deliver to, named and stated by its Fleet source; a send goes through that
// integration's host-adapted `commentDelivery`, and the host stamps the
// receipt's provider id from its own registry. Core comments reads the
// result (`CommentDelivery`) and imports none of this.
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useLensRuntimeOptional } from "@/runtime";
import type { ProjectRuntimeLink } from "@/runtime/types/projects";
import {
  directAgentRecipient,
  isDirectAgentRecipient,
  type CommentRecipientInput,
} from "@/ports/comments/CommentsPort";
import { agentDisplayName } from "@/ports/comments/CommentDeliveryPort";
import type {
  CommentDelivery,
  CommentDeliveryOutcome,
  CommentDeliveryTarget,
} from "@/ports/comments/CommentDeliveryPort";
import type {
  ProjectFleetLinkRow,
  ProjectIntegrationContribution,
  RegisteredExtension,
} from "@/ports";
import {
  listRegisteredProjectIntegrations,
  registeredExtensionsRevision,
  subscribeRegisteredExtensions,
} from "./extensionHost";
import { useProjectLinks } from "./projectLinks";

export const NO_PROJECT_REASON = "This task has no project, so there is no agent to send it to.";
export const NO_PROVIDER_REASON = "No agent provider is available in this window.";
export const NO_AGENT_REASON = "No agent is linked to this project yet.";
const UNLINKED_REASON = "This agent is no longer linked to this project.";
const LOST_REASON = "The agent's provider did not confirm the message; it may have been sent.";

type Provider = {
  extension: RegisteredExtension;
  integration: ProjectIntegrationContribution;
  kinds: ReadonlySet<string>;
};

type Owned = { link: ProjectRuntimeLink; provider: Provider };

/**
 * The one provider of a link: it declares the link's kind as a Fleet kind
 * and can deliver, and a link stamped for an owner belongs to that owner
 * only. No provider, or more than one for an unstamped link: none (never a
 * silent choice).
 */
function providerFor(link: ProjectRuntimeLink, providers: readonly Provider[]): Provider | null {
  const owners = providers.filter(
    (provider) =>
      provider.kinds.has(link.kind) &&
      (link.provider_id === null ||
        link.provider_id === undefined ||
        (link.provider_id === provider.extension.id && link.integration_id === provider.integration.id)),
  );
  return owners.length === 1 ? owners[0] : null;
}

function sameIdentity(link: ProjectRuntimeLink, recipient: CommentRecipientInput): boolean {
  return (
    link.project_id === recipient.projectId &&
    link.kind === recipient.kind &&
    link.source === recipient.source &&
    link.target_id === recipient.targetId
  );
}

function sameDirectRecipient(a: CommentRecipientInput, b: CommentRecipientInput): boolean {
  return a.projectId === b.projectId && a.kind === b.kind && a.source === b.source && a.targetId === b.targetId;
}

function matchExactTargetId(
  candidates: readonly CommentDeliveryTarget[],
  rawId: string | null | undefined,
): CommentDeliveryTarget | null {
  if (typeof rawId !== "string" || !rawId) return null;
  const exact = candidates.filter(
    (target) => target.recipient.targetId === rawId || target.direct?.agentId === rawId,
  );
  return exact.length === 1 ? exact[0]! : null;
}

function matchProjectlessAssignee(
  candidates: readonly CommentDeliveryTarget[],
  rawId: string | null | undefined,
): CommentDeliveryTarget | null {
  const exact = matchExactTargetId(candidates, rawId);
  if (exact) return exact;
  if (typeof rawId !== "string" || !rawId || rawId !== rawId.trim() || rawId.includes("@")) {
    return null;
  }
  const needle = rawId.replace(/^@/, "").toLowerCase();
  if (!needle) return null;
  const byName = candidates.filter(
    (target) =>
      !target.direct?.node &&
      target.label.replace(/^@/, "").trim().toLowerCase() === needle,
  );
  return byName.length === 1 ? byName[0]! : null;
}

function readRows(provider: Provider, links: readonly ProjectRuntimeLink[]): readonly ProjectFleetLinkRow[] {
  try {
    const rows = provider.integration.fleet?.getSnapshot(links);
    return Array.isArray(rows) ? rows : [];
  } catch {
    return [];
  }
}

/**
 * Where a task's comments can be sent: its project's linked agents and their
 * provider's send. `null` outside a runtime. The asker and assignee each
 * preselect a target only when they name exactly one target's id (names never
 * match).
 */
export function useProjectCommentDelivery({
  projectId,
  assigneeId,
  askerId,
}: {
  projectId: string | null;
  assigneeId?: string | null;
  askerId?: string | null;
}): CommentDelivery | null {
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
  const latest = useRef(owned);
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
      };
    });
    return { targets: nextTargets, staleRelinks: relinks };
    // epoch: provider notifications and settled refreshes re-read names.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [owned, epoch]);

  const relinkAttempts = useRef<Map<string, { inFlight: boolean; attempts: number; settled: boolean }>>(new Map());
  useEffect(() => {
    const relink = runtime?.projects?.relinkRuntimeLink;
    if (typeof relink !== "function" || !staleRelinks.length) return;
    const MAX_RELINK_ATTEMPTS = 3;
    for (const item of staleRelinks) {
      const key = `${item.projectId}\u0000${item.linkId}\u0000${item.oldTargetId}\u0000${item.newTargetId}`;
      const prior = relinkAttempts.current.get(key);
      if (prior && (prior.inFlight || prior.settled || prior.attempts >= MAX_RELINK_ATTEMPTS)) {
        continue;
      }
      const nextState = { inFlight: true, attempts: (prior?.attempts ?? 0) + 1, settled: false };
      relinkAttempts.current.set(key, nextState);
      void Promise.resolve()
        .then(() => relink(item.projectId, item.linkId, item.oldTargetId, item.newTargetId))
        .then(
          () => {
            // Backend answered cleanly (updated or clean no-op): settle so it does not replay.
            relinkAttempts.current.set(key, {
              inFlight: false,
              attempts: nextState.attempts,
              settled: true,
            });
          },
          () => {
            // Definite failure: release inFlight so a later refresh can retry within the bound.
            relinkAttempts.current.set(key, {
              inFlight: false,
              attempts: nextState.attempts,
              settled: false,
            });
          },
        );
    }
  }, [runtime, staleRelinks, epoch]);

  // Live connected-Gateway roster targets (for unlinked @mentions and projectless
  // tasks, T-1073 / T-1055). Uses each provider's existing `fileOwners` roster seat.
  const rosterProviders = useMemo(() => {
    const byId = new Map<string, Provider[]>();
    for (const provider of providers) {
      if (!provider.integration.commentDelivery?.fileOwners) continue;
      const id = provider.extension.id;
      byId.set(id, [...(byId.get(id) ?? []), provider]);
    }
    return [...byId.values()].flatMap((group) => (group.length === 1 ? group : []));
  }, [providers]);
  const [rosterEpoch, setRosterEpoch] = useState(0);
  useEffect(() => {
    if (!rosterProviders.length) return;
    let live = true;
    const changed = () => {
      if (live) setRosterEpoch((value) => value + 1);
    };
    const stops = rosterProviders.map((provider) => {
      const source = provider.integration.commentDelivery!.fileOwners!;
      try {
        const stop = source.subscribe(changed);
        void Promise.resolve()
          .then(() => source.refresh())
          .then(changed, changed);
        return typeof stop === "function" ? stop : () => undefined;
      } catch {
        return () => undefined;
      }
    });
    return () => {
      live = false;
      for (const stop of stops) {
        try {
          stop();
        } catch {
          // Ignore provider cleanup errors.
        }
      }
    };
  }, [rosterProviders]);

  const rosterEntries = useMemo(() => {
    const rows = new Map<string, { provider: Provider; target: CommentDeliveryTarget } | null>();
    for (const provider of rosterProviders) {
      const source = provider.integration.commentDelivery!.fileOwners!;
      let snapshot: ReturnType<typeof source.getSnapshot>;
      try {
        snapshot = source.getSnapshot();
      } catch {
        continue;
      }
      for (const row of snapshot) {
        const direct = {
          providerId: provider.extension.id,
          gatewayUrl: row.gatewayUrl,
          agentId: row.agentId,
          node: row.node,
        };
        const recipient = directAgentRecipient(direct);
        const linkId = JSON.stringify([recipient.kind, recipient.source, recipient.targetId]);
        const target: CommentDeliveryTarget = {
          linkId,
          recipient,
          direct,
          unlinked: true,
          label: row.label,
          state: row.state,
        };
        rows.set(linkId, rows.has(linkId) ? null : { provider, target });
      }
    }
    return [...rows.values()].filter((row): row is NonNullable<typeof row> => row !== null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rosterProviders, rosterEpoch]);

  const currentRoster = useRef(rosterEntries);
  currentRoster.current = rosterEntries;

  const rosterTargets = useMemo<CommentDeliveryTarget[]>(() => {
    if (!rosterEntries.length) return [];
    // Exclude agents already represented by a project runtime link (by exact id or same local name+gateway).
    const linkedIds = new Set(
      owned.map(({ link, provider }) =>
        JSON.stringify([provider.extension.id, link.source ?? "", link.target_id]),
      ),
    );
    const linkedLocalNames = new Set(
      targets.flatMap((target) => {
        const clean = target.label.replace(/^@/, "").trim().toLowerCase();
        return clean && !clean.includes("@")
          ? [JSON.stringify([target.recipient.source, clean])]
          : [];
      }),
    );
    return rosterEntries
      .map((entry) => entry.target)
      .filter((target) => {
        const direct = target.direct!;
        if (linkedIds.has(JSON.stringify([direct.providerId, direct.gatewayUrl, direct.agentId]))) {
          return false;
        }
        if (direct.node === null) {
          const clean = target.label.replace(/^@/, "").trim().toLowerCase();
          if (clean && linkedLocalNames.has(JSON.stringify([direct.gatewayUrl, clean]))) {
            return false;
          }
        }
        return true;
      });
  }, [owned, rosterEntries, targets]);

  const resolveDirectRetry = useCallback(
    (recipient: CommentRecipientInput): CommentDeliveryTarget | null => {
      if (!isDirectAgentRecipient(recipient)) return null;
      // L1: a frozen direct retry must re-confirm ONLY the exact admitted endpoint;
      // never substitute a different same-name agentId under the old snapshot/key.
      const exact = currentRoster.current.find(({ target }) => sameDirectRecipient(target.recipient, recipient));
      return exact ? exact.target : null;
    },
    [],
  );

  const send = useCallback(
    async (
      target: CommentDeliveryTarget,
      message: { text: string; key: string },
    ): Promise<CommentDeliveryOutcome> => {
      if (target.direct) {
        const direct = target.direct;
        // L1: preserve the exact admitted endpoint at final send; never redirect to a
        // different same-name roster entry with the old frozen snapshot/idempotency key.
        const match = currentRoster.current.find(
          (row) =>
            row.target.linkId === target.linkId &&
            row.target.direct !== undefined &&
            row.target.direct.providerId === direct.providerId &&
            row.target.direct.gatewayUrl === direct.gatewayUrl &&
            row.target.direct.agentId === direct.agentId &&
            row.target.direct.node === direct.node &&
            sameDirectRecipient(row.target.recipient, directAgentRecipient(direct)),
        );
        const source = match?.provider.integration.commentDelivery?.fileOwners;
        if (!match || !source) {
          return { status: "refused", reason: "This agent is no longer available on the connected Gateway." };
        }
        try {
          const result = await source.send({
            gatewayUrl: direct.gatewayUrl,
            agentId: direct.agentId,
            node: direct.node,
            label: target.label,
            message: message.text,
            idempotencyKey: message.key,
          });
          return result.status === "accepted"
            ? { status: "accepted", providerId: match.provider.extension.id, messageId: result.messageId }
            : { status: result.status, reason: result.reason };
        } catch {
          return { status: "unknown", reason: LOST_REASON };
        }
      }
      // The CURRENT link with this id and exactly this identity.
      const entry = latest.current.find(({ link }) => link.id === target.linkId);
      if (!entry || !sameIdentity(entry.link, target.recipient)) return { status: "refused", reason: UNLINKED_REASON };
      const source = entry.provider.integration.commentDelivery;
      if (!source) return { status: "refused", reason: NO_PROVIDER_REASON };
      try {
        const result = await source.send({ link: entry.link, message: message.text, idempotencyKey: message.key });
        if (result.status === "accepted") {
          return { status: "accepted", providerId: entry.provider.extension.id, messageId: result.messageId };
        }
        return { status: result.status, reason: result.reason };
      } catch {
        return { status: "unknown", reason: LOST_REASON };
      }
    },
    [],
  );

  return useMemo<CommentDelivery | null>(() => {
    if (!runtime) return null;
    const asker =
      matchExactTargetId(targets, askerId) ??
      (!projectId ? matchExactTargetId(rosterTargets, askerId) : null);
    const assignee =
      matchExactTargetId(targets, assigneeId) ??
      (!projectId ? matchProjectlessAssignee(rosterTargets, assigneeId) : null);
    const managerTarget = manager && targets.find((target) =>
      target.linkId === manager.link_row_id &&
      target.recipient.kind === manager.kind &&
      target.recipient.source === manager.source &&
      target.recipient.targetId === manager.target_id
    );
    return {
      loading,
      targets,
      ...(rosterTargets.length ? { rosterTargets, resolveDirectRetry } : {}),
      storedRecipientLabel(recipient) {
        const link = links.find((candidate) => sameIdentity(candidate, recipient));
        return link ? agentDisplayName(link.metadata?.label, link.target_id, link.kind) : null;
      },
      askerLinkId: asker?.linkId ?? null,
      projectManagerLinkId: managerTarget?.linkId ?? null,
      assigneeLinkId: assignee?.linkId ?? null,
      unavailableReason: !projectId
        ? rosterTargets.length > 0
          ? null
          : NO_PROJECT_REASON
        : targets.length || rosterTargets.length
          ? null
          : providers.length
            ? NO_AGENT_REASON
            : NO_PROVIDER_REASON,
      send,
    };
  }, [askerId, assigneeId, links, loading, manager, projectId, providers.length, resolveDirectRetry, rosterTargets, runtime, send, targets]);
}
