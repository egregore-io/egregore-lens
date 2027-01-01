// Sending a comment to agents (C40 "Sending to an agent"; "this is
// just supposed to be a parser: check how many are mentioned, send them all in nexus").
//
// One path for every comment surface (task and decision threads, Discuss, file and review
// notes, projectless file threads):
//   1. Resolve the parent, owner and mentions against the current roster using the
//      shared thread rule. Report missing or ambiguous recipients before sending.
//   2. One store write records who the comment went to and returns each one's message
//      and its stable provider key when the store tracks the send.
//   3. One ordinary Nexus send per recipient (`delivery.send`, the provider's DM).
//   4. Nexus's own answer is recorded (`recordReceipt`, data for "Sent to" and reply filing)
//      and returned per recipient: accepted, or Nexus's error text.
// Only Nexus delivers messages. Recovery uses the same stored key and envelope.
import type {
  CommentDelivery,
  CommentDeliveryOutcome,
  CommentDeliveryTarget,
} from "@/ports/comments/CommentDeliveryPort";
import {
  directAgentRecipient,
  CommentsPortError,
  type CommentEntryView,
  type CommentSubjectInput,
  type CommentDeliveryView,
  type CommentAddressInput,
  type CommentSendView,
  type CommentReceiptInputView,
  type CommentsPort,
} from "@/ports/comments/CommentsPort";
import { logRendererEvent } from "@/lib/rendererLog";
import { ticketOwnerDisplay } from "@/lib/ticketOwnerDisplay";
import { mentionedNames, startsWithMention, threadRecipients, type OwnerPolicy } from "@/threads/recipients";
export { mentionedNames, resolveMentionTargets, notLiveAgent, notOneLiveAgent } from "@/threads/recipients";

/** A target is a live agent when its provider reports it present (online or offline). */
export function isLiveTarget(target: CommentDeliveryTarget): boolean {
  return target.state === "online" || target.state === "offline";
}

/** Every target the delivery knows now: the project's linked agents, then live roster agents. */
export function allTargetsOf(delivery: CommentDelivery | null | undefined): CommentDeliveryTarget[] {
  if (!delivery) return [];
  return [...delivery.targets, ...(delivery.rosterTargets ?? [])];
}

/** One agent, however it is reached (a link or the roster): its Gateway and agent id. */
function agentKey(target: CommentDeliveryTarget): string {
  const source = target.direct?.gatewayUrl ?? target.recipient.source;
  const agent = target.direct?.agentId ?? target.recipient.targetId;
  return `${source}\u0000${agent}`;
}

export type CommentRecipientRole = "owner" | "mention";

/** Who a comment goes to, resolved from live data at Send. */
export type CommentAddressing = {
  /** Primary recipients first, then mentions. One entry per agent. */
  recipients: { target: CommentDeliveryTarget; role: CommentRecipientRole }[];
  /** Who it does NOT go to, and why (said in the UI). */
  unreachable: { role: CommentRecipientRole; name: string; reason: string; title?: string; peerSkipped?: true }[];
};

export const ownerUnreachable = (name: string) => `The owner ${name} isn't a live agent, so it was not sent to them.`;
export type AnsweredComment = {
  author: CommentEntryView["author"];
  delivery: readonly Pick<CommentDeliveryView, "recipient" | "recipientLabel" | "targetId">[];
};

/** Bind stored identities to the current roster. An absent or ambiguous author never
 * falls back to a namesake. A null parent means a reply whose original is missing. */
function replyTargets(entry: AnsweredComment | null, live: CommentDeliveryTarget[], out: CommentAddressing) {
  function find(label: string, matches: (target: CommentDeliveryTarget) => boolean) {
    const candidates = live.filter(matches);
    if (new Set(candidates.map(agentKey)).size === 1) return candidates[0]!;
    const name = label.replace(/^@/, "") || "Unknown author";
    out.unreachable.push({ role: "mention", name, reason: `Cannot reach ${name} for this reply.` });
    return null;
  }
  if (entry?.author.kind === "user") {
    const recipients = entry.delivery.flatMap(row => {
      const target = find(row.recipientLabel, t => row.recipient
        ? sameIdentity(row.recipient, t.recipient) || sameIdentity(row.recipient, addressOf(t).recipient)
        : t.recipient.targetId === row.targetId || t.direct?.agentId === row.targetId);
      return target ? [target] : [];
    });
    return { author: "self" as const, recipients };
  }
  const author = entry?.author;
  const id = author?.kind === "agent" || author?.kind === "reply_door" ? author.id : undefined;
  // lens-id-allow: non-display target identity lookup predicate
  const target = find(author?.label ?? "", t => !!id && (t.direct?.agentId === id || t.recipient.targetId === id));
  return { author: target, recipients: [] };
}

export function newEntryOwnerPolicy(kind: CommentSubjectInput["kind"]): OwnerPolicy {
  return kind === "decision" ? "required" : "default";
}

export function resolveCommentRecipients(
  delivery: CommentDelivery | null | undefined,
  text: string,
  answered?: AnsweredComment | null,
  ownerPolicy: OwnerPolicy = "default",
): CommentAddressing {
  const out: CommentAddressing = { recipients: [], unreachable: [] };
  if (!delivery) return out;
  const all = allTargetsOf(delivery);
  function include(target: CommentDeliveryTarget, role: CommentRecipientRole) {
    if (globalThis.window?.lensElectron?.discussions?.localAgentRepliesOnly &&
        target.direct?.providerId === "lens.nexus" && target.direct.node && target.memberKind !== "human") {
      const name = target.label.replace(/^@/, "");
      out.unreachable.push({ role, name, peerSkipped: true,
        reason: `@${name} can’t reply from that computer yet and won’t receive this comment.` });
    } else {
      out.recipients.push({ target, role });
    }
  }
  const live = all.filter(isLiveTarget);
  const ownerTarget = delivery.ownerLinkId ? all.find((target) => target.linkId === delivery.ownerLinkId) ?? null : null;
  const ownerLabel = delivery.ownerId ? delivery.ownerLabel : null;
  const known = all.map(t => t.label);
  const leading = startsWithMention(text, ownerLabel ? [...known, ownerLabel] : known);
  const resolved = threadRecipients<CommentDeliveryTarget>(text, {
    ownerPolicy, owner: ownerTarget, ownerLabel,
    live, known, label: t => t.label, identity: agentKey,
    // Leading @mentions replace the reply target completely (even on required-owner
    // decisions), and must not warn about an offline agent the user explicitly replaced.
    reply: answered === undefined
      ? undefined
      : leading
        ? { author: null, recipients: [] }
        : replyTargets(answered, live, out),
  });
  for (const target of resolved.targets) {
    include(target, ownerTarget && agentKey(target) === agentKey(ownerTarget) ? "owner" : "mention");
  }
  if (resolved.includeOwner && (ownerTarget || delivery.ownerId) && !(ownerTarget && isLiveTarget(ownerTarget))) {
    // Never a raw id inline: the one owner resolver (`ticketOwnerDisplay`) names it, else
    // "Unknown agent" with the id only on hover.
    const shown = ownerTarget?.label ?? delivery.ownerLabel
      ? { name: (ownerTarget?.label ?? delivery.ownerLabel)!, title: undefined as string | undefined }
      : (() => {
          const display = ticketOwnerDisplay(
            all.map((target) => ({ id: target.direct?.agentId ?? target.recipient.targetId, label: target.label })),
            delivery.ownerId ?? "",
          );
          return { name: display.name, title: display.unknown ? display.title : undefined };
        })();
    out.unreachable.push({
      role: "owner",
      name: shown.name,
      reason: ownerUnreachable(shown.name),
      ...(shown.title ? { title: shown.title } : {}),
    });
  }
  for (const failure of resolved.errors) out.unreachable.push({ ...failure, role: "mention" });
  return out;
}

/** What happened for one recipient: Nexus's own answer, or why it was not sent. */
export type CommentSendOutcome = {
  label: string;
  role: CommentRecipientRole;
  ok: boolean;
  /** Nexus's error text (or why Lens did not send it); `null` when accepted. */
  error: string | null;
  /** Hover text for a recipient shown without its id (an unknown owner's id), else absent. */
  title?: string;
  /** Nexus took it, but Lens could not note that yet. Until it can, the agent's answer is not shown here. */
  unnoted?: true;
  /** Lens does not know yet whether Nexus has it, and asks. It is never said to be not sent, nor offered to be sent. */
  pending?: true;
};

const NOT_KNOWN = "Lens does not know yet whether Nexus has it, and finds out by itself.";
const NOTE_AGAIN_MS = [1_000, 2_000, 5_000, 15_000];
const NOTE_FOR_MS = 60 * 60_000;

/**
 * An agent's answer is only taken in for a send whose receipt is stored. A receipt that could not be stored
 * is therefore tried again for an hour. The store takes the same receipt twice as one.
 */
function noteLater(record: () => Promise<unknown>, attempt = 0, since = Date.now()): void {
  setTimeout(() => {
    record().catch(() => {
      if (Date.now() - since < NOTE_FOR_MS) noteLater(record, attempt + 1, since);
    });
  }, NOTE_AGAIN_MS[Math.min(attempt, NOTE_AGAIN_MS.length - 1)]);
}

/** The host's send, contained: a throw or a malformed answer becomes an error outcome. */
export async function sendThrough(
  delivery: CommentDelivery,
  target: CommentDeliveryTarget,
  message: Parameters<CommentDelivery["send"]>[1],
): Promise<CommentDeliveryOutcome> {
  const lost: CommentDeliveryOutcome = {
    status: "unknown",
    reason: "Nexus did not answer the send.",
  };
  try {
    const answer: unknown = await delivery.send(target, message);
    if (!answer || typeof answer !== "object") return lost;
    const status = (answer as { status?: unknown }).status;
    if (status === "accepted") {
      const { providerId, messageId } = answer as { providerId?: unknown; messageId?: unknown };
      return typeof providerId === "string" && providerId && typeof messageId === "string" && messageId
        ? { status: "accepted", providerId, messageId }
        : lost;
    }
    if (status === "refused" || status === "unknown") {
      const reason = (answer as { reason?: unknown }).reason;
      const words = typeof reason === "string" && reason.trim() ? reason : null;
      return { status, reason: words ?? (status === "refused" ? "Nexus did not send it." : lost.reason) };
    }
    return lost;
  } catch (error) {
    return { status: "unknown", reason: error instanceof Error && error.message ? error.message : lost.reason };
  }
}

/** Nexus's answer as the receipt recorded for it. */
export function receiptFor(outcome: CommentDeliveryOutcome): CommentReceiptInputView {
  if (outcome.status === "accepted") {
    return { state: "accepted_by_bus", providerId: outcome.providerId, messageId: outcome.messageId };
  }
  return { state: outcome.status === "refused" ? "failed" : "unknown", detail: outcome.reason };
}

/** The port can record who a comment went to, so it can send. */
export function canSend(port: CommentsPort | null | undefined): port is CommentsPort &
  Required<Pick<CommentsPort, "addressEntry" | "recordReceipt">> {
  return Boolean(port) && typeof port!.addressEntry === "function" && typeof port!.recordReceipt === "function";
}

function addressOf(target: CommentDeliveryTarget): CommentAddressInput {
  return {
    recipient: target.direct ? directAgentRecipient(target.direct) : target.recipient,
    label: target.label,
    ...(target.direct?.agentId ? { agentId: target.direct.agentId } : {}),
  };
}

/** The recipients that Lens's main process sends to by itself. Null when one of them is not an agent of Nexus. */
export function hostSend(port: CommentsPort | null | undefined, addressing: CommentAddressing | undefined,
  voiceContext?: CommentSendView["voiceContext"]): CommentSendView | undefined {
  if (!port?.deliverEntry || !addressing?.recipients.length
    || addressing.recipients.some(({ target }) => target.direct ? target.direct.providerId !== "lens.nexus" : target.recipient.kind !== "nexus-agent")) return undefined;
  return { recipients: addressing.recipients.map(({ target }) => addressOf(target)), ...(voiceContext && { voiceContext }) };
}

function sameIdentity(a: CommentAddressInput["recipient"], b: CommentAddressInput["recipient"]): boolean {
  return a.projectId === b.projectId && a.kind === b.kind && a.source === b.source && a.targetId === b.targetId;
}

let sends = 0;
function sendKey(snapshotId: string): string {
  sends += 1;
  return `lens-comment:${snapshotId}:${Date.now().toString(36)}${sends.toString(36)}`;
}

/** Plan and diff comments have a separate durable store and notify their
 * runtime owner themselves. Capture only explicit addressees at submission. */
export function documentMentionDispatch(delivery: CommentDelivery | null, text: string) {
  const { recipients, unreachable } = resolveCommentRecipients(
    delivery && { ...delivery, ownerId: null, ownerLinkId: null }, text,
  );
  return async () => {
    if (!delivery) return mentionedNames(text).length ? "Mention delivery unavailable." : "";
    const outcomes = await Promise.all(recipients.map(async ({ target }) => {
      const result = await sendThrough(delivery, target, { text, key: sendKey("document") });
      return result.status === "accepted" ? "" : `@${target.label}: ${result.reason}`;
    }));
    return [...unreachable.map(item => item.reason), ...outcomes].filter(Boolean).join(" ");
  };
}

const skippedOf = ({ unreachable }: CommentAddressing): CommentSendOutcome[] => unreachable.map(({ role, name, reason, title }) => ({
  label: name, role, ok: false, error: reason, ...(title ? { title } : {}),
}));

/** What became of one comment that Lens's main process sent, per recipient. Without `answers` the call failed. */
function hostOutcomes(addressing: CommentAddressing, send: CommentSendView,
  answers: Awaited<ReturnType<NonNullable<CommentsPort["deliverEntry"]>>> | null, failure?: unknown): CommentSendOutcome[] {
  const { recipients } = addressing;
  const one = ({ target, role }: (typeof recipients)[number], more: Omit<CommentSendOutcome, "label" | "role">) => ({ label: target.label, role, ...more });
  if (answers) return [...recipients.map((recipient, index) => {
    const answer = answers.find(row => sameIdentity(row.recipient, send.recipients[index]!.recipient));
    return answer?.state === "sent" ? one(recipient, { ok: true, error: null })
      : answer?.state === "refused" ? one(recipient, { ok: false, error: answer.detail })
        : one(recipient, { ok: false, error: answer?.detail ?? NOT_KNOWN, pending: true });
  }), ...skippedOf(addressing)];
  // The line to Lens on the computer can break with the comment saved. What it stored says what became of it.
  const lost = failure instanceof CommentsPortError && failure.code !== "failed" && failure.code !== "not_found";
  const words = failure instanceof Error && failure.message ? failure.message : "Lens could not send it.";
  return [...recipients.map(recipient => one(recipient, lost ? { ok: false, error: NOT_KNOWN, pending: true } : { ok: false, error: words })), ...skippedOf(addressing)];
}

/**
 * Send a saved comment to the recipients resolved at Send: one normal Nexus send each, owner
 * first. Returns one outcome per recipient, then one per unreachable name; nothing retries.
 */
export async function sendComment({
  port,
  delivery,
  entryId,
  addressing,
  ticketId,
  voiceContext,
  stopped = () => null,
}: {
  port: CommentsPort;
  delivery: CommentDelivery;
  entryId: string;
  addressing: CommentAddressing;
  /** Captured by the ticket controller at Send. */
  ticketId?: string;
  voiceContext?: Parameters<CommentDelivery["send"]>[1]["voiceContext"];
  /** Asked before each step: why nothing more may be handed to Nexus. What it has taken already is still recorded. */
  stopped?: () => string | null;
}): Promise<CommentSendOutcome[]> {
  const skipped = skippedOf(addressing);
  const { recipients } = addressing;
  if (!recipients.length) return skipped;
  const send = hostSend(port, addressing, voiceContext);
  if (send) {
    const ended = stopped();
    if (ended) return [...recipients.map(({ target, role }) => ({ label: target.label, role, ok: false, error: ended })), ...skipped];
    try {
      return hostOutcomes(addressing, send, await port.deliverEntry!(entryId, send));
    } catch (error) {
      return hostOutcomes(addressing, send, null, error);
    }
  }
  if (!canSend(port)) {
    return [
      ...recipients.map(({ target, role }) => ({
        label: target.label, role, ok: false, error: "This comment store cannot send to agents.",
      })),
      ...skipped,
    ];
  }
  const ended = stopped();
  if (ended) return [...recipients.map(({ target, role }) => ({ label: target.label, role, ok: false, error: ended })), ...skipped];
  const asked = recipients.map(({ target }) => addressOf(target));
  let addressed: Awaited<ReturnType<NonNullable<CommentsPort["addressEntry"]>>>;
  try {
    addressed = await port.addressEntry(entryId, asked);
  } catch (error) {
    const words = error instanceof Error && error.message ? error.message : "Lens could not record who it goes to.";
    return [
      ...recipients.map(({ target, role }) => ({ label: target.label, role, ok: false, error: `Not sent: ${words}` })),
      ...skipped,
    ];
  }
  const outcomes: CommentSendOutcome[] = [];
  for (let index = 0; index < recipients.length; index += 1) {
    const { target, role } = recipients[index]!;
    const row = addressed.recipients.find((candidate) => sameIdentity(candidate.recipient, asked[index]!.recipient));
    if (!row) {
      outcomes.push({ label: target.label, role, ok: false, error: "Not sent: Lens could not record who it goes to." });
      continue;
    }
    const { snapshotId, dispatchKey, message } = row;
    if (dispatchKey !== undefined && (typeof dispatchKey !== "string" || !dispatchKey
      || dispatchKey.length > 256 || /[\p{Cc}\p{Cs}\s]/u.test(dispatchKey))) {
      outcomes.push({ label: target.label, role, ok: false, error: "Not sent: Invalid dispatch key." });
      continue;
    }
    // Addressing and each preceding receipt can outlive the ticket. A bounded
    // read resolves the current Board owner by ID on the original visit.
    if (ticketId !== undefined) {
      try {
        const page = await port.listThreads({ kind: "task", taskId: ticketId }, { threadLimit: 1, entryLimit: 1 });
        if (page.subjectClosed || !page.threads.length) throw new Error("Ticket unavailable");
      } catch {
        for (const pending of recipients.slice(index)) {
          outcomes.push({ label: pending.target.label, role: pending.role, ok: false,
            error: "Not sent: Lens could not confirm this ticket is still open." });
        }
        break;
      }
    }
    const late = stopped();
    const outcome: CommentDeliveryOutcome = late ? { status: "refused", reason: late }
      : await sendThrough(delivery, target, { text: message, key: dispatchKey ?? sendKey(snapshotId), ...(voiceContext && { voiceContext }) });
    let unnoted = false;
    const receipt = receiptFor(outcome);
    const record = async () => port.recordReceipt(snapshotId, dispatchKey === undefined ? receipt : { ...receipt, dispatchKey });
    try {
      await record();
    } catch (error) {
      // The send happened (or not) whatever the record says.
      if (outcome.status === "accepted") {
        unnoted = true;
        noteLater(record);
      }
      logRendererEvent("WARN", "lens.comments.send", `Could not record Nexus's answer for ${target.label}`, {
        details: { entryId, snapshotId: row.snapshotId, error: error instanceof Error ? error.message : String(error) },
      });
    }
    if (outcome.status === "accepted") {
      outcomes.push({ label: target.label, role, ok: true, error: null, ...(unnoted && { unnoted }) });
    } else {
      logRendererEvent("WARN", "lens.comments.send", `Comment ${entryId} not sent to ${target.label}`, {
        details: { entryId, snapshotId: row.snapshotId, status: outcome.status, reason: outcome.reason },
      });
      outcomes.push({ label: target.label, role, ok: false, error: outcome.reason,
        ...(outcome.status === "unknown" && { pending: true as const }) });
    }
  }
  return [...outcomes, ...skipped];
}

/** So many comments go out with one call. */
const TOGETHER = 50;

/**
 * Sends saved comments of one place, in the order written: whoever gets several gets them as one message. The outcomes
 * stand in the order of `items`, each as `sendComment` gives them.
 */
export async function sendComments({ port, delivery, items }: {
  port: CommentsPort;
  delivery: CommentDelivery;
  items: readonly { entryId: string; addressing: CommentAddressing }[];
}): Promise<CommentSendOutcome[][]> {
  const single = ({ entryId, addressing }: (typeof items)[number]) => sendComment({ port, delivery, entryId, addressing });
  const outcomes: CommentSendOutcome[][] = items.map(() => []);
  const together = items.flatMap(({ entryId, addressing }, index) => {
    const send = port.deliverEntries && hostSend(port, addressing);
    return send ? [{ entryId, addressing, index, send }] : [];
  });
  const joined = new Set(together.length > 1 ? together.map(({ index }) => index) : []);
  for (let from = 0; joined.size && from < together.length; from += TOGETHER) {
    const part = together.slice(from, from + TOGETHER);
    let answers: Awaited<ReturnType<NonNullable<CommentsPort["deliverEntries"]>>> | null = null;
    let failure: unknown;
    try {
      answers = await port.deliverEntries!(part.map(({ entryId, send }) => ({ entryId, send })));
    } catch (error) {
      failure = error;
    }
    part.forEach(({ addressing, index, send }, at) => {
      outcomes[index] = hostOutcomes(addressing, send, answers?.[at] ?? null, failure);
    });
  }
  for (const [index, item] of items.entries()) if (!joined.has(index)) outcomes[index] = await single(item);
  return outcomes;
}

/** One line for the UI: "Sent to @a, @b" and each "Not sent to @c: <reason>". */
export function sendOutcomeSummary(outcomes: readonly CommentSendOutcome[]): {
  sent: string[];
  failed: { label: string; error: string }[];
} {
  return {
    sent: outcomes.filter((outcome) => outcome.ok).map((outcome) => outcome.label),
    failed: outcomes.flatMap((outcome) => (outcome.ok ? [] : [{ label: outcome.label, error: outcome.error ?? "" }])),
  };
}
