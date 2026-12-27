// Cross-project fallback comment delivery for project-less files.
//
// Used ONLY when a file belongs to no linked project folder AND no active
// surface declares a project. Aggregates live Fleet-deliverable links across
// linked projects while preserving each link's exact `projectId`.
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { LENS_PROJECTS_REFRESH_EVENT } from "@/lib/protocol";
import { reportRendererFailure } from "@/lib/rendererLog";
import { useLensRuntimeOptional } from "@/runtime";
import type { ProjectRuntimeLink } from "@/runtime/types/projects";
import { fileOwnerRecipient, type CommentRecipientInput } from "@/ports/comments/CommentsPort";
import {
  agentDisplayName,
  type CommentDelivery,
  type CommentDeliveryOutcome,
  type CommentDeliveryTarget,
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
} from "@/stores/extensions/extensionHost";

const NO_PROVIDER_REASON = "No agent provider is available in this window.";
const NO_AGENT_REASON = "No linked project agents available.";
const UNLINKED_REASON = "This agent is no longer linked to this project.";
const LOST_REASON = "The agent's provider did not confirm the message; it may have been sent.";

type Provider = {
  extension: RegisteredExtension;
  integration: ProjectIntegrationContribution;
  kinds: ReadonlySet<string>;
};

type Owned = { link: ProjectRuntimeLink; provider: Provider };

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

function readRows(provider: Provider, links: readonly ProjectRuntimeLink[]): readonly ProjectFleetLinkRow[] {
  try {
    const rows = provider.integration.fleet?.getSnapshot(links);
    return Array.isArray(rows) ? rows : [];
  } catch {
    return [];
  }
}

export function useCrossProjectCommentDelivery({
  enabled,
  includeRoster = false,
}: {
  enabled: boolean;
  /** The file owner record proved that this exact path belongs to no project. */
  includeRoster?: boolean;
}): CommentDelivery | null {
  const runtime = useLensRuntimeOptional();
  const revision = useSyncExternalStore(
    subscribeRegisteredExtensions,
    registeredExtensionsRevision,
    registeredExtensionsRevision,
  );
  const [state, setState] = useState<{
    settled: boolean;
    links: readonly ProjectRuntimeLink[];
  }>({ settled: false, links: [] });
  const request = useRef(0);

  const refresh = useCallback(async () => {
    if (!enabled || !runtime?.projects) return;
    const sequence = ++request.current;
    try {
      const listResult = await Promise.resolve()
        .then(() => runtime.projects.list())
        .catch((error: unknown) => {
          reportRendererFailure(
            "projects.links.read_failed",
            "lens.projects.links",
            "cross-project links list read failed",
            { error },
          );
          return null;
        });
      if (sequence !== request.current) return;
      const projects = Array.isArray(listResult?.projects) ? listResult.projects : [];
      const details = await Promise.all(
        projects.map((project) =>
          Promise.resolve()
            .then(() => runtime.projects.get(project.id))
            .catch((error: unknown) => {
              reportRendererFailure(
                "projects.links.read_failed",
                "lens.projects.links",
                `cross-project detail read failed (${project.id})`,
                { error, details: { projectId: project.id } },
              );
              return null;
            }),
        ),
      );
      if (sequence !== request.current) return;
      const collected: ProjectRuntimeLink[] = [];
      for (const detail of details) {
        if (detail?.project?.id && Array.isArray(detail.runtime_links)) {
          for (const link of detail.runtime_links) {
            if (link.project_id === detail.project.id) {
              collected.push(link);
            }
          }
        }
      }
      setState({ settled: true, links: collected });
    } catch (error) {
      reportRendererFailure(
        "projects.links.read_failed",
        "lens.projects.links",
        "cross-project links refresh threw",
        { error },
      );
      if (sequence === request.current) {
        setState({ settled: true, links: [] });
      }
    }
  }, [enabled, runtime]);

  useEffect(() => {
    if (!enabled || !runtime?.projects) {
      request.current += 1;
      setState({ settled: false, links: [] });
      return;
    }
    void refresh();
    return () => {
      request.current += 1;
    };
  }, [enabled, refresh, runtime]);

  useEffect(() => {
    if (!enabled || !runtime?.projects) return;
    const onChanged = () => void refresh();
    window.addEventListener(LENS_PROJECTS_REFRESH_EVENT, onChanged);
    return () => window.removeEventListener(LENS_PROJECTS_REFRESH_EVENT, onChanged);
  }, [enabled, refresh, runtime]);

  const providers = useMemo<Provider[]>(
    () =>
      listRegisteredProjectIntegrations().flatMap(({ extension, integration }) => {
        const declaration = integration.fleetDeclaration;
        return declaration && integration.commentDelivery
          ? [{ extension, integration, kinds: new Set(declaration.kinds) }]
          : [];
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [revision],
  );

  const rosterProviders = useMemo(() => {
    if (!enabled || !includeRoster) return [];
    const byId = new Map<string, Provider[]>();
    for (const provider of providers) {
      if (!provider.integration.commentDelivery?.fileOwners) continue;
      const id = provider.extension.id;
      byId.set(id, [...(byId.get(id) ?? []), provider]);
    }
    return [...byId.values()].flatMap((group) => group.length === 1 ? group : []);
  }, [enabled, includeRoster, providers]);
  const [rosterEpoch, setRosterEpoch] = useState(0);
  useEffect(() => {
    let live = true;
    const changed = () => { if (live) setRosterEpoch((value) => value + 1); };
    const stops = rosterProviders.map((provider) => {
      const source = provider.integration.commentDelivery!.fileOwners!;
      const stop = source.subscribe(changed);
      void source.refresh().then(changed, changed);
      return stop;
    });
    return () => {
      live = false;
      for (const stop of stops) stop();
    };
  }, [rosterProviders]);
  const roster = useMemo(() => {
    const rows = new Map<string, { provider: Provider; target: CommentDeliveryTarget } | null>();
    for (const provider of rosterProviders) {
      const source = provider.integration.commentDelivery!.fileOwners!;
      for (const row of source.getSnapshot()) {
        const direct = { providerId: provider.extension.id, gatewayUrl: row.gatewayUrl,
          agentId: row.agentId, node: row.node };
        const recipient = fileOwnerRecipient(direct);
        const linkId = JSON.stringify([recipient.kind, recipient.source, recipient.targetId]);
        const target = { linkId, recipient, direct, label: row.label, state: row.state };
        rows.set(linkId, rows.has(linkId) ? null : { provider, target });
      }
    }
    return [...rows.values()].filter((row): row is NonNullable<typeof row> => row !== null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rosterProviders, rosterEpoch]);
  const currentRoster = useRef(roster);
  // What is still being sent goes on with these while a file of a project is shown.
  if (enabled) currentRoster.current = roster;
  const owned = useMemo<Owned[]>(
    () =>
      enabled
        ? state.links.flatMap((link) => {
            if (!link.project_id || typeof link.source !== "string" || !link.source) {
              return [];
            }
            const provider = providerFor(link, providers);
            return provider ? [{ link, provider }] : [];
          })
        : [],
    [enabled, providers, state.links],
  );
  const latest = useRef(owned);
  if (enabled) latest.current = owned;

  const [epoch, setEpoch] = useState(0);
  const signature = JSON.stringify(
    owned.map(({ link, provider }) => [link.id, link.project_id, link.kind, link.source, link.target_id, provider.extension.id]),
  );
  useEffect(() => {
    let live = true;
    const unsubscribes: Array<() => void> = [];
    const groups = new Map<Provider, ProjectRuntimeLink[]>();
    for (const { link, provider } of enabled ? latest.current : []) {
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
        // Ignore provider subscription failures.
      }
      try {
        fleet.refresh(group).then(
          () => {
            if (live) setEpoch((value) => value + 1);
          },
          () => undefined,
        );
      } catch {
        // Ignore provider refresh failures.
      }
    }
    return () => {
      live = false;
      for (const unsubscribe of unsubscribes) {
        try {
          unsubscribe();
        } catch {
          // Ignore cleanup errors.
        }
      }
    };
  }, [signature]);

  const targets = useMemo<CommentDeliveryTarget[]>(() => {
    const rowsByProvider = new Map<Provider, readonly ProjectFleetLinkRow[]>();
    return owned.map(({ link, provider }) => {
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
      const label =
        agentDisplayName(row?.label, link.target_id, link.kind) ??
        agentDisplayName(link.metadata?.label, link.target_id, link.kind) ??
        "Agent";
      const stateValue: CommentDeliveryTarget["state"] =
        row?.state === "online" || row?.state === "offline" || row?.state === "unresolved"
          ? row.state
          : "unavailable";
      return {
        linkId: link.id,
        label,
        recipient: {
          projectId: link.project_id,
          kind: link.kind,
          source: link.source ?? "",
          targetId: link.target_id,
        },
        state: stateValue,
      };
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [owned, epoch]);

  const send = useCallback(
    async (
      target: CommentDeliveryTarget,
      message: { text: string; key: string },
    ): Promise<CommentDeliveryOutcome> => {
      if (target.direct) {
        const direct = target.direct;
        const match = currentRoster.current.find((row) => row.target.linkId === target.linkId &&
          sameDirectRecipient(row.target.recipient, fileOwnerRecipient(direct)));
        const source = match?.provider.integration.commentDelivery?.fileOwners;
        if (!match || !source) return { status: "refused", reason: "The file owner is no longer on the connected roster." };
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
        } catch (error) {
          reportRendererFailure(
            "comments.delivery.send_threw",
            "lens.comments.delivery",
            "cross-project direct comment delivery send threw",
            { level: "error", error, details: { providerId: direct.providerId, agentId: direct.agentId } },
          );
          return { status: "unknown", reason: LOST_REASON };
        }
      }
      const entry = latest.current.find(({ link }) => link.id === target.linkId);
      if (!entry || !sameIdentity(entry.link, target.recipient)) {
        return { status: "refused", reason: UNLINKED_REASON };
      }
      const source = entry.provider.integration.commentDelivery;
      if (!source) return { status: "refused", reason: NO_PROVIDER_REASON };
      try {
        const result = await source.send({
          link: entry.link,
          message: message.text,
          idempotencyKey: message.key,
        });
        if (result.status === "accepted") {
          return {
            status: "accepted",
            providerId: entry.provider.extension.id,
            messageId: result.messageId,
          };
        }
        return { status: result.status, reason: result.reason };
      } catch (error) {
        reportRendererFailure(
          "comments.delivery.send_threw",
          "lens.comments.delivery",
          "cross-project linked comment delivery send threw",
          { level: "error", error, details: { linkId: target.linkId } },
        );
        return { status: "unknown", reason: LOST_REASON };
      }
    },
    [],
  );

  return useMemo<CommentDelivery | null>(() => {
    if (!enabled || !runtime) return null;
    const normalizeUrl = (url: string) => url.trim().replace(/\/+$/, "");
    const normalizeLabel = (label: string) => label.replace(/^@/, "").trim().toLowerCase();
    const directTargets = roster.map((row) => row.target);
    const directLocals = new Set(directTargets.flatMap(({ direct }) => direct?.node === null
      ? [JSON.stringify([direct.providerId, normalizeUrl(direct.gatewayUrl), direct.agentId])] : []));
    const directLocalNameCounts = new Map<string, number>();
    for (const target of directTargets) {
      if (target.direct?.node !== null) continue;
      if (target.state !== "online" && target.state !== "offline") continue;
      const clean = normalizeLabel(target.label);
      if (!clean || clean.includes("@")) continue;
      const key = JSON.stringify([target.direct.providerId, normalizeUrl(target.direct.gatewayUrl), clean]);
      directLocalNameCounts.set(key, (directLocalNameCounts.get(key) ?? 0) + 1);
    }
    const ownedById = new Map(owned.map((row) => [row.link.id, row]));
    const distinctChoices = targets.map((target) => {
      const link = ownedById.get(target.linkId);
      if (!link) return target;
      const exactKey = JSON.stringify([
        link.provider.extension.id, normalizeUrl(target.recipient.source), target.recipient.targetId,
      ]);
      if (directLocals.has(exactKey)) return { ...target, shadowedByRoster: true };
      const isStale = target.state === "unavailable" || target.state === "unresolved";
      if (isStale) {
        const clean = normalizeLabel(target.label);
        const nameKey = JSON.stringify([
          link.provider.extension.id, normalizeUrl(target.recipient.source), clean,
        ]);
        if (clean && !clean.includes("@") && directLocalNameCounts.get(nameKey) === 1) {
          return { ...target, shadowedByRoster: true };
        }
      }
      return target;
    });
    const allTargets = [...directTargets, ...distinctChoices];
    if (state.settled && allTargets.length === 0 && !includeRoster) return null;
    return {
      loading: !state.settled && allTargets.length === 0,
      targets: allTargets,
      storedRecipientLabel(recipient) {
        const link = state.links.find((candidate) => sameIdentity(candidate, recipient));
        return link ? agentDisplayName(link.metadata?.label, link.target_id, link.kind) : null;
      },
      projectManagerLinkId: null,
      // No owner here: the file's owner is set by its ownership wrapper (`useFileOwnership`).
      ownerLinkId: null,
      ownerId: null,
      unavailableReason: allTargets.length
        ? null
        : providers.length
          ? includeRoster ? "No agents are available on the connected roster." : NO_AGENT_REASON
          : NO_PROVIDER_REASON,
      send,
    };
  }, [enabled, includeRoster, owned, providers.length, roster, runtime, send, state.links, state.settled, targets]);
}
