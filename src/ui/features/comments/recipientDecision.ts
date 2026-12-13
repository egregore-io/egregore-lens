// Who a comment goes to, as the composer shows it before Send (C40 "Sending to an agent";
// Owner's rule of 2026-12-10): the owner first, then each agent the text @mentions. The
// composer's chips, "Send to …" label and autocomplete read this; the send itself resolves
// again from live data at the click (`resolveCommentRecipients` in sendComment.ts), so what
// is shown here never pins a name to an agent.
import type { CommentDelivery, CommentDeliveryTarget } from "@/ports/comments/CommentDeliveryPort";
import { mentionedIn, type MentionCandidate } from "./CommentMentions";
import { targetsInPickerOrder } from "./CommentThreadParts";
import { allTargetsOf, resolveCommentRecipients } from "./sendComment";

/**
 * Who a draft goes to as of now: `targets` undefined while it cannot be known (the delivery
 * is still loading; `note` says why, if anything), `[]` for Save only.
 */
export type RecipientDecision = {
  targets: readonly CommentDeliveryTarget[] | undefined;
  note: string | null;
};

export const SAVE_ONLY: RecipientDecision = { targets: [], note: null };
export const WAITING: RecipientDecision = { targets: undefined, note: null };

/** Every target a comment may reach: the project's linked agents, then live roster agents. */
export function deliveryTargetsOf(delivery: CommentDelivery | null | undefined): CommentDeliveryTarget[] {
  return allTargetsOf(delivery);
}

/** The subject's owner (a task's assignee, a file's owner), when it is a target here. */
export function ownerOf(delivery: CommentDelivery | null | undefined): CommentDeliveryTarget | null {
  if (!delivery?.ownerLinkId) return null;
  return allTargetsOf(delivery).find((target) => target.linkId === delivery.ownerLinkId) ?? null;
}

/** One agent a comment can @mention: its chip candidate and the target it routes to. */
export type MentionTarget = { candidate: MentionCandidate; target: CommentDeliveryTarget };

/**
 * The agents a comment can @mention (A-137 to A-140; T-1073 / T-1055 / T-978), shared by the
 * panel and the decision note sender so both read a mention as the same agent: linked
 * project agents first (the project manager first), then unlinked live Gateway agents
 * (`rosterTargets`), so @mentions route even when an agent is not linked to the project or
 * there is no project. Same-name targets are deduped to the single best live identity.
 */
export function mentionTargetsOf(delivery: CommentDelivery): MentionTarget[] {
  const targets = delivery.targets;
  const rosterTargets = delivery.rosterTargets ?? [];
  const projectManager = delivery.projectManagerLinkId ?? null;
  const ownerId = delivery.ownerLinkId ?? null;
  const stateScore = (state: CommentDeliveryTarget["state"]): number => {
    if (state === "online") return 100;
    if (state === "offline") return 80;
    if (state === "unresolved") return 10;
    return 0;
  };
  const candidateScore = (target: CommentDeliveryTarget, isDirect: boolean): number => {
    let score = stateScore(target.state);
    if (target.linkId === ownerId) score += 1000;
    if (!target.shadowedByRoster) score += 40;
    if (target.linkId === projectManager) score += 20;
    if (!isDirect) score += 10;
    return score;
  };
  const ordered: Array<{ target: CommentDeliveryTarget; isDirect: boolean }> = [
    ...targetsInPickerOrder(targets, projectManager)
      .filter((target) => !target.shadowedByRoster || target.linkId === ownerId)
      .map((target) => ({ target, isDirect: Boolean(target.direct) })),
    ...rosterTargets.map((target) => ({ target, isDirect: true })),
  ];
  const bestByName = new Map<string, { index: number; score: number }>();
  const deduped: Array<{ target: CommentDeliveryTarget; isDirect: boolean }> = [];
  for (const item of ordered) {
    const nameKey = item.target.label.replace(/^@/, "").trim().toLowerCase();
    if (!nameKey) {
      deduped.push(item);
      continue;
    }
    const score = candidateScore(item.target, item.isDirect);
    const prev = bestByName.get(nameKey);
    if (!prev) {
      bestByName.set(nameKey, { index: deduped.length, score });
      deduped.push(item);
    } else if (score > prev.score) {
      deduped[prev.index] = item;
      bestByName.set(nameKey, { index: prev.index, score });
    }
  }
  return deduped.map(({ target, isDirect }) => ({
    target,
    candidate: {
      key: target.linkId,
      label: target.label,
      seed: target.direct?.agentId ?? target.recipient.targetId,
      pm: !isDirect && target.linkId === projectManager,
      projectId: isDirect ? null : target.recipient.projectId,
      note: isDirect && targets.some((candidate) => !candidate.direct) ? "direct · not in project" : null,
    },
  }));
}

/** The targets `text` @mentions, by the shared tokenizer (exactly the chips it shows). */
export function mentionedTargetsIn(text: string, mentionTargets: readonly MentionTarget[]): CommentDeliveryTarget[] {
  const keys = new Set(mentionedIn(text, mentionTargets.map(({ candidate }) => candidate)).map((candidate) => candidate.key));
  return mentionTargets.filter(({ candidate }) => keys.has(candidate.key)).map(({ target }) => target);
}

/**
 * Who `text` would go to if sent now (the composer's preview; T-981, Owner 12-10):
 * - No delivery (or a port that cannot send, passed as null): Save only.
 * - The delivery still loading: not known.
 * - Else the owner (by its exact id, if it is a live agent) then each live agent the text
 *   @mentions, as `resolveCommentRecipients` reads them; nobody: Save only.
 * Send resolves again at the click; this is display only.
 */
export function recipientsDecision(delivery: CommentDelivery | null, text: string): RecipientDecision {
  if (!delivery) return SAVE_ONLY;
  if (delivery.loading) return WAITING;
  const { recipients } = resolveCommentRecipients(delivery, text);
  return { targets: recipients.map(({ target }) => target), note: null };
}
