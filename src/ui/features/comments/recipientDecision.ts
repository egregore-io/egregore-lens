// Who a comment goes to when nobody chose (C40 "Sending to an agent", the
// explicit-choice cut and its successors, Bravo 2026-11-24): one rule, shared
// by the panel's composers and by the decision note sender, so a host's
// "Send to <agent>" button can never pick differently from the panel.
import type { CommentDelivery, CommentDeliveryTarget } from "@/ports/comments/CommentDeliveryPort";
import type { CommentRecipientInput } from "@/ports/comments/CommentsPort";
import { sameRecipient, type CommentThreadState } from "./useCommentThreads";

/** Several registered recipients: each comment names who it goes to (no group send by default). */
export const CHOOSE_SEVERAL = "Several agents are on this thread. Choose who this comment goes to.";
/** Who the thread goes to could not be read: never "no one", so never a default. */
export const UNKNOWN_READ = "Lens could not read who this thread goes to. Save only, or try again.";
/** The thread's recipients are not linked to this project: no substitute. */
export const NOT_LINKED_HERE = "The agents on this thread are not linked to this project.";
/** Removed records were not read (an active-only membership port): no manager or assignee is offered. */
export const REMOVALS_UNKNOWN = "Lens cannot tell whether an agent was removed from this thread. Choose who it goes to, or save only.";

/**
 * Who a draft goes to: `targets` undefined while it cannot be known (or
 * needs a choice, with `note` saying why), `[]` for Save only. `registers`:
 * sending also adds them to the thread (the button must say so).
 */
export type RecipientDecision = {
  targets: readonly CommentDeliveryTarget[] | undefined;
  note: string | null;
  registers: boolean;
  /**
   * Of `targets`, the agents this send adds to a thread that already has
   * recipients (an @mention of a linked agent not on it, T-968). Absent: all
   * of `targets` join when `registers`, none otherwise.
   */
  joins?: readonly CommentDeliveryTarget[];
};

export const SAVE_ONLY: RecipientDecision = { targets: [], note: null, registers: false };
export const WAITING: RecipientDecision = { targets: undefined, note: null, registers: false };

/** The delivery's target for a registered identity, or null when it is not linked here. */
export function linkedTargetOf(
  targets: readonly CommentDeliveryTarget[],
  recipient: CommentRecipientInput,
): CommentDeliveryTarget | null {
  return targets.find((target) => sameRecipient(target.recipient, recipient)) ?? null;
}

/** The thread's registered recipients that are linked here, with their rows. */
export function membersOf(
  targets: readonly CommentDeliveryTarget[],
  entry: CommentThreadState,
): { target: CommentDeliveryTarget; rowId: string }[] {
  return entry.recipients.flatMap((row) => {
    const target = linkedTargetOf(targets, row);
    return target ? [{ target, rowId: row.id }] : [];
  });
}

/** link id → thread recipient row, for the thread's registered recipients (sent through their rows). */
export function registeredOf(
  targets: readonly CommentDeliveryTarget[],
  entry: CommentThreadState | null,
): Record<string, string> {
  return entry ? Object.fromEntries(membersOf(targets, entry).map((member) => [member.target.linkId, member.rowId])) : {};
}

/** Removed from this thread and not added back: out of every default on it. */
export function removedFrom(entry: CommentThreadState, target: CommentDeliveryTarget): boolean {
  return entry.removedRecipients.some((row) => sameRecipient(row, target.recipient))
    && !entry.recipients.some((row) => sameRecipient(row, target.recipient));
}

/**
 * The default when the person has made no choice:
 * - No delivery (or a port that cannot send, passed as null): Save only.
 * - The delivery's defaults still loading: not known.
 * - A new thread: the asking agent, then the project manager, then the
 *   assignee, added to it; else Save only.
 * - A thread whose membership is unread, failed or incomplete: never "none".
 * - Its registered rows, counted BEFORE filtering to linked agents: several
 *   need a choice; one is the default if linked here; none, with removals
 *   known: the asking agent, then the project manager, then the assignee (not
 *   removed), added; else Save only.
 */
export function defaultDecision(
  delivery: CommentDelivery | null,
  entry: CommentThreadState | null,
): RecipientDecision {
  if (!delivery) return SAVE_ONLY;
  if (delivery.loading) return WAITING;
  const { targets } = delivery;
  const rosterTargets = delivery.rosterTargets ?? [];
  const allTargets = rosterTargets.length ? [...targets, ...rosterTargets] : targets;
  const asker = delivery.askerLinkId ? allTargets.find((target) => target.linkId === delivery.askerLinkId) : undefined;
  const projectManager = targets.find((target) => target.linkId === delivery.projectManagerLinkId);
  const assignee = delivery.assigneeLinkId ? allTargets.find((target) => target.linkId === delivery.assigneeLinkId) : undefined;
  if (!entry) {
    const fallback = asker ?? projectManager ?? assignee;
    return fallback ? { targets: [fallback], note: null, registers: !fallback.direct } : SAVE_ONLY;
  }
  const unread = membershipUnread(entry);
  if (unread) return unread;
  if (entry.recipients.length > 1) return { targets: undefined, note: CHOOSE_SEVERAL, registers: false };
  if (entry.recipients.length === 1) {
    const only = linkedTargetOf(targets, entry.recipients[0]!);
    return only ? { targets: [only], note: null, registers: false } : { targets: [], note: NOT_LINKED_HERE, registers: false };
  }
  if (!entry.removalsKnown) return { targets: undefined, note: REMOVALS_UNKNOWN, registers: false };
  const fallback = [asker, projectManager, assignee].find((target) => target && !removedFrom(entry, target));
  return fallback ? { targets: [fallback], note: null, registers: !fallback.direct } : SAVE_ONLY;
}

/** A thread whose membership is not known yet (or could not be read): its decision, else null. */
export function membershipUnread(entry: CommentThreadState): RecipientDecision | null {
  if (entry.recipientsError) return { targets: undefined, note: UNKNOWN_READ, registers: false };
  if (!entry.recipientsLoaded || !entry.membershipKnown) return WAITING;
  return null;
}
