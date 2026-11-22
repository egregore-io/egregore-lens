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
import type { ProjectRuntimeLink } from "@/runtime/types/projects";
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
  kindLabel: string;
};

type Owned = { link: ProjectRuntimeLink; provider: Provider };

const NO_LINKS: readonly ProjectRuntimeLink[] = Object.freeze([]);

/**
 * One project's runtime links, re-read on the bridged `projects_changed`
 * event. Only the newest read for the project still shown is applied.
 */
function useProjectLinks(projectId: string | null): readonly ProjectRuntimeLink[] {
  const runtime = useLensRuntimeOptional();
  const [state, setState] = useState<{ projectId: string | null; links: readonly ProjectRuntimeLink[] }>({
    projectId: null,
    links: NO_LINKS,
  });
  const request = useRef(0);
  const refresh = useCallback(() => {
    if (!projectId || !runtime) return;
    const sequence = ++request.current;
    // Contained: a missing or failing project read only means no targets;
    // it never reaches the host surface.
    let read: ReturnType<typeof runtime.projects.get>;
    try {
      read = Promise.resolve(runtime.projects.get(projectId));
    } catch {
      return;
    }
    read.then(
      (detail) => {
        if (sequence !== request.current || detail?.project?.id !== projectId) return;
        setState({ projectId, links: Array.isArray(detail.runtime_links) ? detail.runtime_links : NO_LINKS });
      },
      () => undefined,
    );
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
  return state.projectId === projectId && projectId ? state.links : NO_LINKS;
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

function storedLabel(link: ProjectRuntimeLink, fallback: string): string {
  const label = link.metadata?.label;
  return typeof label === "string" && label.trim() ? label : fallback;
}

function sameIdentity(link: ProjectRuntimeLink, target: CommentDeliveryTarget): boolean {
  return (
    link.project_id === target.recipient.projectId &&
    link.kind === target.recipient.kind &&
    link.source === target.recipient.source &&
    link.target_id === target.recipient.targetId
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
 * provider's send. `null` outside a runtime. The assignee preselects a
 * target only when it names exactly one target's id (names never match).
 */
export function useProjectCommentDelivery({
  projectId,
  assigneeId,
}: {
  projectId: string | null;
  assigneeId?: string | null;
}): CommentDelivery | null {
  const runtime = useLensRuntimeOptional();
  const revision = useSyncExternalStore(
    subscribeRegisteredExtensions,
    registeredExtensionsRevision,
    registeredExtensionsRevision,
  );
  const links = useProjectLinks(runtime ? projectId : null);
  const providers = useMemo<Provider[]>(
    () =>
      listRegisteredProjectIntegrations().flatMap(({ extension, integration }) => {
        const declaration = integration.fleetDeclaration;
        return declaration && integration.commentDelivery
          ? [{ extension, integration, kinds: new Set(declaration.kinds), kindLabel: declaration.label }]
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
      const label = typeof row?.label === "string" && row.label.trim() ? row.label : storedLabel(link, provider.kindLabel);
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
      if (!entry || !sameIdentity(entry.link, target)) return { status: "refused", reason: UNLINKED_REASON };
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
    const assignee = assigneeId?.trim()
      ? targets.filter((target) => target.recipient.targetId === assigneeId.trim())
      : [];
    return {
      targets,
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
  }, [assigneeId, projectId, providers.length, runtime, send, targets]);
}
