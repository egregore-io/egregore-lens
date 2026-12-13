// Sending a comment to agents (C40 "Sending to an agent"; T-981, Owner 2026-12-10: "this is
// just supposed to be a parser: check how many are mentioned, send them all in nexus").
//
// One path for every comment surface (task and decision threads, Discuss, file and review
// notes, projectless file threads):
//   1. At Send, from the delivery the host holds NOW (its live roster and links; never a copy
//      taken while typing), resolve the owner (its stored exact id) and every @name the typed
//      text mentions (the shared tokenizer's rules). A name goes to the one live agent with
//      that name at this moment; no live agent, or more than one, and it is not sent and says
//      so. An owner id that is not a live agent now gets nothing and says so; never a name.
//   2. One store write records who the comment went to and returns each one's message
//      (`addressEntry`; data only, nothing frozen or refused).
//   3. One ordinary Nexus send per recipient (`delivery.send`, the provider's DM), owner first.
//   4. Nexus's own answer is recorded (`recordReceipt`, data for "Sent to" and reply filing)
//      and returned per recipient: accepted, or Nexus's error text.
// There is no Retry, queue, admission, freeze or retarget in Lens: delivery is Nexus's job.
import type {
  CommentDelivery,
  CommentDeliveryOutcome,
  CommentDeliveryTarget,
} from "@/ports/comments/CommentDeliveryPort";
import {
  directAgentRecipient,
  type CommentAddressInput,
  type CommentReceiptInputView,
  type CommentsPort,
} from "@/ports/comments/CommentsPort";
import { logRendererEvent } from "@/lib/rendererLog";
import { ticketOwnerDisplay } from "@/lib/ticketOwnerDisplay";
import { MENTION_END, MENTION_START, mentionSpans, type MentionCandidate } from "./CommentMentions";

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

function nameOf(label: string): string {
  return label.replace(/^@/, "").trim().toLowerCase();
}

// The shared tokenizer's boundaries (CommentMentions), for names no agent has as well.
const NAME_RE = new RegExp(
  `${MENTION_START}@([a-zA-Z0-9](?:[a-zA-Z0-9_-]|\\.(?=[a-zA-Z0-9_-])){0,63})${MENTION_END}`,
  "g",
);

/**
 * Every @name `text` mentions, once each (case-insensitive), in text order. Names the delivery
 * knows are found by the shared tokenizer (`mentionSpans`, so a known name with a space or dot
 * reads as the chip shows it); any other @name by the same boundary rules.
 */
export function mentionedNames(text: string, known: readonly string[] = []): string[] {
  if (!text.includes("@")) return [];
  const candidates: MentionCandidate[] = [...new Set(known.map((label) => label.replace(/^@/, "").trim()))]
    .filter(Boolean)
    .map((label) => ({ key: label, label, seed: label, pm: false, projectId: null }));
  const found: { at: number; name: string }[] = [];
  let masked = text;
  for (const { at, end, candidate } of mentionSpans(text, candidates)) {
    found.push({ at, name: candidate.label });
    masked = masked.slice(0, at) + " ".repeat(end - at) + masked.slice(end);
  }
  NAME_RE.lastIndex = 0;
  for (const match of masked.matchAll(NAME_RE)) {
    const raw = match[2];
    if (raw) found.push({ at: (match.index ?? 0) + (match[1] ?? "").length, name: raw });
  }
  found.sort((a, b) => a.at - b.at);
  const seen = new Set<string>();
  return found.flatMap(({ name }) => {
    const key = name.toLowerCase();
    if (seen.has(key)) return [];
    seen.add(key);
    return [name];
  });
}

export type CommentRecipientRole = "owner" | "mention";

/** Who a comment goes to, resolved from live data at Send. */
export type CommentAddressing = {
  /** Owner first, then each mentioned live agent; one entry per agent. */
  recipients: { target: CommentDeliveryTarget; role: CommentRecipientRole }[];
  /** Who it does NOT go to, and why (said in the UI). */
  unreachable: { role: CommentRecipientRole; name: string; reason: string; title?: string }[];
};

export const ownerUnreachable = (name: string) => `The owner ${name} isn't a live agent, so it was not sent to them.`;
export const notLiveAgent = (name: string) => `@${name} isn't a live agent.`;
export const notOneLiveAgent = (name: string) => `@${name} matches more than one live agent; it was not sent to them.`;

/**
 * Resolve who `text` goes to NOW (T-981, Owner 12-10). `text` is what the person typed, before
 * the owner's lead mention is added (`withOwnerLead`), so the owner is reached only by its id.
 * Pass the delivery current at the click, never one captured while typing.
 */
export function resolveCommentRecipients(
  delivery: CommentDelivery | null | undefined,
  text: string,
): CommentAddressing {
  const out: CommentAddressing = { recipients: [], unreachable: [] };
  if (!delivery) return out;
  const all = allTargetsOf(delivery);
  const taken = new Set<string>();
  const ownerTarget = delivery.ownerLinkId ? all.find((target) => target.linkId === delivery.ownerLinkId) ?? null : null;
  if (ownerTarget && isLiveTarget(ownerTarget)) {
    out.recipients.push({ target: ownerTarget, role: "owner" });
    taken.add(agentKey(ownerTarget));
  } else if (ownerTarget || delivery.ownerId) {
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
  const live = all.filter(isLiveTarget);
  // The owner is reached by its id only: "@<owner's name>" (the saved lead included) never
  // routes to another agent who has that name now.
  const hasOwner = Boolean(ownerTarget || delivery.ownerId);
  const ownerName = nameOf(ownerTarget?.label ?? delivery.ownerLabel ?? "");
  const resolved = resolveMentionTargets(text, live, t => t.label, agentKey, {
    known: all.map(t => t.label), skip: name => hasOwner && name === ownerName, taken,
  });
  for (const target of resolved.targets) out.recipients.push({ target, role: "mention" });
  for (const failure of resolved.errors) out.unreachable.push({ ...failure, role: "mention" });
  return out;
}

/** One send-time resolution rule across comments, chats, replies and peeks.
 * Hosts supply their live targets and the identity already addressed by the primary send. */
export function resolveMentionTargets<T>(
  text: string, live: readonly T[], label: (target: T) => string, identity: (target: T) => string,
  options: { known?: string[]; skip?: (normalizedName: string) => boolean; taken?: Set<string> } = {},
) {
  const targets: T[] = [];
  const errors: { name: string; reason: string }[] = [];
  const taken = new Set(options.taken);
  for (const name of mentionedNames(text, options.known ?? live.map(label))) {
    const key = nameOf(name);
    if (options.skip?.(key)) continue;
    const agents = new Map<string, T>();
    for (const target of live) {
      if (nameOf(label(target)) !== key) continue;
      const id = identity(target);
      if (!agents.has(id)) agents.set(id, target);
    }
    if (agents.size !== 1) {
      errors.push({ name, reason: agents.size ? notOneLiveAgent(name) : notLiveAgent(name) });
      continue;
    }
    const [id, target] = [...agents.entries()][0]!;
    if (!taken.has(id)) targets.push(target);
    taken.add(id);
  }
  return { targets, errors };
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
};

/** The host's send, contained: a throw or a malformed answer becomes an error outcome. */
export async function sendThrough(
  delivery: CommentDelivery,
  target: CommentDeliveryTarget,
  message: { text: string; key: string },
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

/**
 * Send a saved comment to the recipients resolved at Send: one normal Nexus send each, owner
 * first. Returns one outcome per recipient, then one per unreachable name; nothing retries.
 */
export async function sendComment({
  port,
  delivery,
  entryId,
  addressing,
}: {
  port: CommentsPort;
  delivery: CommentDelivery;
  entryId: string;
  addressing: CommentAddressing;
}): Promise<CommentSendOutcome[]> {
  const skipped: CommentSendOutcome[] = addressing.unreachable.map(({ role, name, reason, title }) => ({
    label: name, role, ok: false, error: reason, ...(title ? { title } : {}),
  }));
  const { recipients } = addressing;
  if (!recipients.length) return skipped;
  if (!canSend(port)) {
    return [
      ...recipients.map(({ target, role }) => ({
        label: target.label, role, ok: false, error: "This comment store cannot send to agents.",
      })),
      ...skipped,
    ];
  }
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
    const outcome = await sendThrough(delivery, target, { text: row.message, key: sendKey(row.snapshotId) });
    try {
      await port.recordReceipt(row.snapshotId, receiptFor(outcome));
    } catch (error) {
      // Data only: the send happened (or not) whatever the record says.
      logRendererEvent("WARN", "lens.comments.send", `Could not record Nexus's answer for ${target.label}`, {
        details: { entryId, snapshotId: row.snapshotId, error: error instanceof Error ? error.message : String(error) },
      });
    }
    if (outcome.status === "accepted") {
      outcomes.push({ label: target.label, role, ok: true, error: null });
    } else {
      logRendererEvent("WARN", "lens.comments.send", `Comment ${entryId} not sent to ${target.label}`, {
        details: { entryId, snapshotId: row.snapshotId, status: outcome.status, reason: outcome.reason },
      });
      outcomes.push({ label: target.label, role, ok: false, error: outcome.reason });
    }
  }
  return [...outcomes, ...skipped];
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
