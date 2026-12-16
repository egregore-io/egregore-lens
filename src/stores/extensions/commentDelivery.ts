// The host's comment delivery for one project (C40 "Sending to an agent",
// C35 "Comment delivery"). Targets are the project's runtime links of each
// registered integration's declared Fleet kinds that the integration can
// deliver to, named and stated by its Fleet source; a send goes through that
// integration's host-adapted `commentDelivery`, and the host stamps the
// receipt's provider id from its own registry. Core comments reads the
// result (`CommentDelivery`) and imports none of this.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { reportRendererFailure } from "@/lib/rendererLog";
import type { ProjectRuntimeLink } from "@/runtime/types/projects";
import {
  directAgentRecipient,
  type CommentRecipientInput,
} from "@/ports/comments/CommentsPort";
import { agentDisplayName, matchOwnerTarget } from "@/ports/comments/CommentDeliveryPort";
import type {
  CommentDelivery,
  CommentDeliveryOutcome,
  CommentDeliveryTarget,
} from "@/ports/comments/CommentDeliveryPort";
import { useProjectLinkedTargets, type Provider } from "./projectLinkedTargets";

export const NO_PROJECT_REASON = "This task has no project, so there is no agent to send it to.";
export const NO_PROVIDER_REASON = "No agent provider is available in this window.";
export const NO_AGENT_REASON = "No agent is linked to this project yet.";
const UNLINKED_REASON = "This agent is no longer linked to this project.";
const LOST_REASON = "The agent's provider did not confirm the message; it may have been sent.";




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

function isLiveOwnerCandidate(target: CommentDeliveryTarget): boolean {
  return target.state === "online" || target.state === "offline";
}




/**
 * Where a subject's comments can be sent: its project's linked agents and their
 * provider's send. `null` outside a runtime. The owner (Owner 12-10: every comment goes to
 * the owner plus whom it @mentions) is a task's assignee, matched by exact target id
 * first or else a unique live agent name (ambiguous or unknown names never match).
 * Decisions use their recorded asking agent. Only legacy subjects without an owner
 * field default to the manager.
 */
export function useProjectCommentDelivery({
  projectId,
  assigneeId: taskOwner,
  decisionAsker,
}: {
  projectId: string | null;
  /** The task's assignee (its Owner); `null`: unassigned, no owner. Absent: not a task. */
  assigneeId?: string | null;
  /** Decision's recorded asking identity; a person or system is never implicitly addressed to a project agent. */
  decisionAsker?: { kind: string; id: string } | null;
}): CommentDelivery | null {
  const assigneeId = decisionAsker ? (decisionAsker.kind === "agent" ? decisionAsker.id : null) : taskOwner;
  const { runtime, links, manager, loading, providers, owned, latest, targets, staleRelinks, epoch } = useProjectLinkedTargets(projectId);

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
          (error: unknown) => {
            // Definite failure: release inFlight so a later refresh can retry within the bound.
            const exhausted = nextState.attempts >= MAX_RELINK_ATTEMPTS;
            reportRendererFailure(
              exhausted ? "comments.relink.exhausted" : "comments.relink.failed",
              "lens.comments.delivery",
              exhausted
                ? `stale link relink exhausted after ${nextState.attempts} attempts`
                : `stale link relink attempt ${nextState.attempts} failed`,
              {
                level: exhausted ? "error" : "warn",
                error,
                details: {
                  projectId: item.projectId,
                  linkId: item.linkId,
                  attempts: nextState.attempts,
                },
              },
            );
            relinkAttempts.current.set(key, {
              inFlight: false,
              attempts: nextState.attempts,
              settled: false,
            });
          },
        );
    }
  }, [runtime, staleRelinks, epoch]);

  // Live connected-Gateway roster targets (for unlinked recipients, @mentions,
  // and projectless tasks, T-1073 / T-1055 / T-1536). Uses each provider's full
  // roster seat (agents + humans) when exposed, else falls back to `fileOwners`.
  const rosterSourceOf = (provider: Provider) =>
    provider.integration.commentDelivery?.roster ?? provider.integration.commentDelivery?.fileOwners;
  const rosterProviders = useMemo(() => {
    const byId = new Map<string, Provider[]>();
    for (const provider of providers) {
      if (!rosterSourceOf(provider)) continue;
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
      const source = rosterSourceOf(provider)!;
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
      const source = rosterSourceOf(provider)!;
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
          ...(row.memberKind ? { memberKind: row.memberKind } : {}),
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
    // Exclude agents already represented by a LIVE project runtime link (by exact
    // id or same local name+gateway). An unhydrated or unavailable link stays
    // reachable via the live Nexus roster instead of vanishing from both lists.
    const liveLinkIds = new Set(
      targets.filter(isLiveOwnerCandidate).map((target) => target.linkId),
    );
    const linkedIds = new Set(
      owned
        .filter(({ link }) => liveLinkIds.has(link.id))
        .map(({ link, provider }) =>
          JSON.stringify([provider.extension.id, link.source ?? "", link.target_id]),
        ),
    );
    const linkedLocalNames = new Set(
      targets.flatMap((target) => {
        if (!isLiveOwnerCandidate(target)) return [];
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

  const send = useCallback(
    async (
      target: CommentDeliveryTarget,
      message: Parameters<CommentDelivery["send"]>[1],
    ): Promise<CommentDeliveryOutcome> => {
      if (target.direct) {
        const direct = target.direct;
        // The exact endpoint resolved at Send, in the CURRENT roster (never a same-name other).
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
        const source =
          match?.provider.integration.commentDelivery?.roster ??
          match?.provider.integration.commentDelivery?.fileOwners;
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
            ...(message.voiceContext && { voiceContext: message.voiceContext }),
            idempotencyKey: message.key,
          });
          return result.status === "accepted"
            ? { status: "accepted", providerId: match.provider.extension.id, messageId: result.messageId }
            : { status: result.status, reason: result.reason };
        } catch (error) {
          reportRendererFailure(
            "comments.delivery.send_threw",
            "lens.comments.delivery",
            "direct comment delivery send threw",
            { level: "error", error, details: { providerId: direct.providerId, agentId: direct.agentId } },
          );
          return { status: "unknown", reason: LOST_REASON };
        }
      }
      // The CURRENT link with this id and exactly this identity.
      const entry = latest.current.find(({ link }) => link.id === target.linkId);
      if (!entry || !sameIdentity(entry.link, target.recipient)) return { status: "refused", reason: UNLINKED_REASON };
      const source = entry.provider.integration.commentDelivery;
      if (!source) return { status: "refused", reason: NO_PROVIDER_REASON };
      try {
        const result = await source.send({ link: entry.link, message: message.text, idempotencyKey: message.key,
          ...(message.voiceContext && { voiceContext: message.voiceContext }) });
        if (result.status === "accepted") {
          return { status: "accepted", providerId: entry.provider.extension.id, messageId: result.messageId };
        }
        return { status: result.status, reason: result.reason };
      } catch (error) {
        reportRendererFailure(
          "comments.delivery.send_threw",
          "lens.comments.delivery",
          "linked comment delivery send threw",
          { level: "error", error, details: { linkId: target.linkId } },
        );
        return { status: "unknown", reason: LOST_REASON };
      }
    },
    [],
  );

  return useMemo<CommentDelivery | null>(() => {
    if (!runtime) return null;
    const assignee = matchOwnerTarget(targets, rosterTargets, assigneeId);
    const managerTarget = manager && targets.find((target) =>
      target.linkId === manager.link_row_id &&
      target.recipient.kind === manager.kind &&
      target.recipient.source === manager.source &&
      target.recipient.targetId === manager.target_id
    );
    return {
      loading,
      targets,
      ...(rosterTargets.length ? { rosterTargets } : {}),
      storedRecipientLabel(recipient) {
        const link = links.find((candidate) => sameIdentity(candidate, recipient));
        return link ? agentDisplayName(link.metadata?.label, link.target_id, link.kind) : null;
      },
      projectManagerLinkId: managerTarget?.linkId ?? null,
      ownerLinkId: assigneeId === undefined ? managerTarget?.linkId ?? null : assignee?.linkId ?? null,
      ownerId: assigneeId === undefined ? manager?.target_id ?? null : assigneeId ?? null,
      ...(assignee ? { ownerLabel: assignee.label } : {}),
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
  }, [assigneeId, links, loading, manager, projectId, providers.length, rosterTargets, runtime, send, targets]);
}
