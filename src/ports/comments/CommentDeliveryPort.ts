// Where a subject's comments can be sent (contract C40, "Sending to an
// agent"). The HOST builds it from the subject's project runtime links and
// the provider that links them (C35 `commentDelivery`); core comments code
// only reads it and never imports a provider, plugin or host module.
import type { CommentFileOwnerEndpoint, CommentRecipientInput } from "./CommentsPort";

/** Provider labels and older snapshots can repeat the raw link identity. */
export function agentDisplayName(value: unknown, targetId?: string, kind?: string): string | null {
  const name = typeof value === "string" ? value.trim() : "";
  return name && name !== targetId && name !== kind ? name : null;
}

function isLiveOwnerCandidate(target: CommentDeliveryTarget): boolean {
  return target.state === "online" || target.state === "offline";
}

function isExplicitAgentId(rawId: string): boolean {
  return /^(?:a_|agt_|s_)/i.test(rawId);
}

function matchExactTargetId(
  candidates: readonly CommentDeliveryTarget[],
  rawId: string,
): CommentDeliveryTarget | null {
  const exact = candidates.filter(
    (target) => target.recipient.targetId === rawId || target.direct?.agentId === rawId,
  );
  return exact.length === 1 ? exact[0]! : null;
}

function matchUniqueLiveByName(
  candidates: readonly CommentDeliveryTarget[],
  rawName: string,
): CommentDeliveryTarget | null {
  const clean = rawName.replace(/^@/, "");
  if (!clean) return null;
  const live = candidates.filter(isLiveOwnerCandidate);
  const pickUnique = (matches: readonly CommentDeliveryTarget[]): CommentDeliveryTarget | null => {
    const byAgent = new Map<string, CommentDeliveryTarget>();
    for (const target of matches) {
      const key = `${target.direct?.gatewayUrl ?? target.recipient.source}\u0000${target.direct?.agentId ?? target.recipient.targetId}`;
      if (!byAgent.has(key)) byAgent.set(key, target);
    }
    return byAgent.size === 1 ? [...byAgent.values()][0]! : null;
  };
  const exactCase = live.filter((target) => target.label.replace(/^@/, "").trim() === clean);
  if (exactCase.length > 0) return pickUnique(exactCase);
  const lower = clean.toLowerCase();
  const folded = live.filter((target) => target.label.replace(/^@/, "").trim().toLowerCase() === lower);
  return pickUnique(folded);
}

/**
 * Resolve a decision or ticket owner against linked targets and the live
 * Gateway roster (including headed and unlinked agents).
 *
 * 1. Exact durable/target ID match across linked targets first, then live roster.
 * 2. For legacy name-only owners (not explicit `a_`/`agt_`/`s_` IDs and without
 *    surrounding whitespace), uniquely match a live target by name across linked
 *    targets first, then live roster; ambiguous or absent names fail closed.
 *    An explicit agent ID that is gone NEVER falls back to a same-name agent.
 */
export function matchOwnerTarget(
  targets: readonly CommentDeliveryTarget[],
  rosterTargets: readonly CommentDeliveryTarget[],
  rawId: string | null | undefined,
): CommentDeliveryTarget | null {
  if (typeof rawId !== "string" || !rawId || rawId !== rawId.trim()) return null;
  // Implicit agent-owner resolution never binds to a human Nexus roster member
  // (humans stay selectable/mentionable in `rosterTargets`, never auto-DM'd as owner).
  const agentTargets = targets.filter((target) => target.memberKind !== "human");
  const agentRoster = rosterTargets.filter((target) => target.memberKind !== "human");
  const byId = matchExactTargetId(agentTargets, rawId) ?? matchExactTargetId(agentRoster, rawId);
  if (byId) return byId;
  if (isExplicitAgentId(rawId)) return null;
  return matchUniqueLiveByName(agentTargets, rawId) ?? matchUniqueLiveByName(agentRoster, rawId);
}

/** One linked agent a comment can be sent to: one project runtime link. */
export type CommentDeliveryTarget = {
  /** The runtime link's id: the stable key of this target. */
  linkId: string;
  /** Display name: the provider's current name, else the link's stored label. */
  label: string;
  /** The exact runtime-link identity, copied verbatim (the C39 recipient). */
  recipient: CommentRecipientInput;
  /** File-only or unlinked direct roster routing, never a project runtime link. */
  direct?: CommentFileOwnerEndpoint;
  /** True when this target comes from the live connected roster without a project link. */
  unlinked?: boolean;
  /** Whether a Nexus roster target is a human or an agent (defaults to agent when omitted). */
  memberKind?: "agent" | "human";
  /** Keep an old linked selection resolvable, but do not offer a duplicate owner choice. */
  shadowedByRoster?: boolean;
  /** Presence as the provider projects it. Shown; never a reason to send or not. */
  state: "online" | "offline" | "unavailable" | "unresolved";
  /** Optional live work signal: true when the agent is currently busy on a turn. */
  busy?: boolean;
};

/**
 * A provider's answer for one send. `accepted` carries the receipt (the
 * host stamps `providerId` from its own registry); `refused` sent nothing;
 * `unknown` may have sent (a retry with the same key is safe).
 */
export type CommentDeliveryOutcome =
  | { status: "accepted"; providerId: string; messageId: string }
  | { status: "refused" | "unknown"; reason: string };

export type CommentDelivery = {
  /** The first project link/manager read is pending; the default recipient is not known yet. */
  loading?: boolean;
  /** Individual file comments can send only to the explicitly assigned direct owner. */
  fileOwnerOnly?: boolean;
  /** The subject project's linked agents, in stored order. */
  targets: readonly CommentDeliveryTarget[];
  /**
   * Live connected-Gateway agents that are not linked to this project (or when
   * the subject has no project): usable for `@mention` routing and projectless
   * ticket delivery without requiring a project runtime link.
   */
  rosterTargets?: readonly CommentDeliveryTarget[];
  /** Saved display label of an exact project link, including while its provider is absent. */
  storedRecipientLabel?(recipient: CommentRecipientInput): string | null;
  /** The project's designated manager, while its exact runtime link is a current target (marked in the @ list; no default). */
  projectManagerLinkId: string | null;
  /** Display-only project manager link id preserved for picker/mention ordering even when file ownership clears `projectManagerLinkId` (never an implicit owner). */
  displayProjectManagerLinkId?: string | null;
  /**
   * The subject's OWNER, while it is a target here, else `null`: every
   * comment goes to the owner plus the agents it @mentions, and the owner's chip leads.
   * A task's owner is its assignee (the ticket's Owner); a decision's is the project
   * manager; a file's is its assigned file owner.
   */
  ownerLinkId: string | null;
  /**
   * The owner's stored exact id (a task's assignee, a file's owner agent), whether or not it
   * is a live agent now; `null` or absent: no owner. With `ownerLinkId` null, a send says the
   * owner isn't reachable instead of skipping them silently. Never a name.
   */
  ownerId?: string | null;
  /** The stored owner's display name, when known (never used to route; only to say who). */
  ownerLabel?: string | null;
  /** Why there is nothing to send to (no project, no linked agent), else `null`. */
  unavailableReason: string | null;
  /** Send the exact text to one target through Nexus (an ordinary DM); `key` is the send's own. */
  send(
    target: CommentDeliveryTarget,
    message: { text: string; key: string; voiceContext?: import("@/ports/chat/ChatPort").ChatInput["voiceContext"] },
  ): Promise<CommentDeliveryOutcome>;
};
