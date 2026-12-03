// Cross-project fallback comment delivery for project-less files (T-947).
//
// Used ONLY when a file belongs to no linked project folder AND no active
// surface declares a project. Aggregates live Fleet-deliverable links across
// linked projects while preserving each link's exact `projectId`.
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { LENS_PROJECTS_REFRESH_EVENT } from "@/lib/protocol";
import { useLensRuntimeOptional } from "@/runtime";
import type { ProjectRuntimeLink } from "@/runtime/types/projects";
import type { CommentRecipientInput } from "@/ports/comments/CommentsPort";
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
}: {
  enabled: boolean;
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
        .catch(() => null);
      if (sequence !== request.current) return;
      const projects = Array.isArray(listResult?.projects) ? listResult.projects : [];
      const details = await Promise.all(
        projects.map((project) =>
          Promise.resolve()
            .then(() => runtime.projects.get(project.id))
            .catch(() => null),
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
    } catch {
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
  latest.current = owned;

  const [epoch, setEpoch] = useState(0);
  const signature = JSON.stringify(
    owned.map(({ link, provider }) => [link.id, link.project_id, link.kind, link.source, link.target_id, provider.extension.id]),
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
      } catch {
        return { status: "unknown", reason: LOST_REASON };
      }
    },
    [],
  );

  return useMemo<CommentDelivery | null>(() => {
    if (!enabled || !runtime) return null;
    if (state.settled && targets.length === 0) return null;
    return {
      loading: !state.settled,
      targets,
      storedRecipientLabel(recipient) {
        const link = state.links.find((candidate) => sameIdentity(candidate, recipient));
        return link ? agentDisplayName(link.metadata?.label, link.target_id, link.kind) : null;
      },
      askerLinkId: null,
      projectManagerLinkId: null,
      assigneeLinkId: null,
      unavailableReason: targets.length
        ? null
        : providers.length
          ? NO_AGENT_REASON
          : NO_PROVIDER_REASON,
      send,
    };
  }, [enabled, providers.length, runtime, send, state.links, state.settled, targets]);
}
