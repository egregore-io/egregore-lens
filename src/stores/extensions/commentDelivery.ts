// The host's comment delivery for one project (C40 "Sending to an agent",
// C35 "Comment delivery"). Targets are the project's runtime links of each
// registered integration's declared Fleet kinds that the integration can
// deliver to, named and stated by its Fleet source; a send goes through that
// integration's host-adapted `commentDelivery`, and the host stamps the
// receipt's provider id from its own registry. Core comments reads the
// result (`CommentDelivery`) and imports none of this.
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { LENS_PROJECTS_REFRESH_EVENT } from "@/lib/protocol";
import { useLensRuntimeOptional } from "@/runtime";
import type { ProjectManagerLinkRef, ProjectRuntimeLink } from "@/runtime/types/projects";
import type { CommentRecipientInput } from "@/ports/comments/CommentsPort";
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

type ProjectLinks = {
  projectId: string | null;
  links: readonly ProjectRuntimeLink[];
  manager: ProjectManagerLinkRef | null;
};

const EMPTY_PROJECT: ProjectLinks = { projectId: null, links: [], manager: null };

/**
 * Read the links and PM designation together on each `projects_changed`.
 * Only the newest read for the project still shown is applied.
 */
function useProjectLinks(projectId: string | null): ProjectLinks {
  const runtime = useLensRuntimeOptional();
  const [state, setState] = useState<ProjectLinks>(EMPTY_PROJECT);
  const request = useRef(0);
  const refresh = useCallback(async () => {
    if (!projectId || !runtime) return;
    const sequence = ++request.current;
    // A failed designation read leaves ordinary targets available. Runtime
    // adapters can either throw synchronously or reject a pending read.
    const [detail, designation] = await Promise.all([
      Promise.resolve().then(() => runtime.projects.get(projectId)).catch(() => null),
      Promise.resolve().then(() => runtime.projects.getManager(projectId)).catch(() => null),
    ]);
    if (sequence !== request.current) return;
    setState({
      projectId,
      links: detail?.project?.id === projectId && Array.isArray(detail.runtime_links)
        ? detail.runtime_links : EMPTY_PROJECT.links,
      manager: designation?.project_id === projectId && designation.status === "set"
        ? designation.link : null,
    });
  }, [projectId, runtime]);
  useEffect(() => {
    refresh();
    return () => {
      request.current += 1;
    };
  }, [refresh]);
  useEffect(() => {
    if (!projectId) return;
    const onChanged = (event: Event) => {
      const detail = (event as CustomEvent<unknown>).detail;
      const id = detail && typeof detail === "object" ? (detail as { id?: unknown }).id : undefined;
      if (typeof id !== "string" || id === projectId) refresh();
    };
    window.addEventListener(LENS_PROJECTS_REFRESH_EVENT, onChanged);
    return () => window.removeEventListener(LENS_PROJECTS_REFRESH_EVENT, onChanged);
  }, [projectId, refresh]);
  return state.projectId === projectId ? state : EMPTY_PROJECT;
}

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
      const label = agentDisplayName(row?.label, link.target_id, link.kind)
        ?? agentDisplayName(link.metadata?.label, link.target_id, link.kind) ?? "Agent";
      const state: CommentDeliveryTarget["state"] =
        row?.state === "online" || row?.state === "offline" || row?.state === "unresolved" ? row.state : "unavailable";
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
    // epoch: provider notifications and settled refreshes re-read names.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [owned, epoch]);

  const send = useCallback(
    async (
      target: CommentDeliveryTarget,
      message: { text: string; key: string },
    ): Promise<CommentDeliveryOutcome> => {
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
    const asker = askerId ? targets.filter((target) => target.recipient.targetId === askerId) : [];
    const assignee = targets.filter((target) => target.recipient.targetId === assigneeId);
    const managerTarget = manager && targets.find((target) =>
      target.linkId === manager.link_row_id &&
      target.recipient.kind === manager.kind &&
      target.recipient.source === manager.source &&
      target.recipient.targetId === manager.target_id
    );
    return {
      loading,
      targets,
      storedRecipientLabel(recipient) {
        const link = links.find((candidate) => sameIdentity(candidate, recipient));
        return link ? agentDisplayName(link.metadata?.label, link.target_id, link.kind) : null;
      },
      askerLinkId: asker.length === 1 ? asker[0].linkId : null,
      projectManagerLinkId: managerTarget?.linkId ?? null,
      assigneeLinkId: assignee.length === 1 ? assignee[0].linkId : null,
      unavailableReason: !projectId
        ? NO_PROJECT_REASON
        : targets.length
          ? null
          : providers.length
            ? NO_AGENT_REASON
            : NO_PROVIDER_REASON,
      send,
    };
  }, [askerId, assigneeId, links, loading, manager, projectId, providers.length, runtime, send, targets]);
}
