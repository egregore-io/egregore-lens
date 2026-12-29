import type { CommentDelivery, CommentDeliveryTarget } from "@/ports/comments/CommentDeliveryPort";
import {
  MENTION_END,
  MENTION_START,
  mentionSpans,
  type CommentMentionControl,
  type MentionCandidate,
} from "@/ui/features/comments/CommentMentions";
import { allTargetsOf, resolveCommentRecipients } from "@/ui/features/comments/sendComment";
import type { ReviewEntry, ReviewSendRoute, ReviewSentTo } from "./reviewTypes";
import type { CommentEntry } from "@/runtime/types/comments";

// Save never sends; the page's Send sends each note to its owner and mentions.
export const REVIEW_MENTION_HINT = "Mention @agent to route this note; Send sends all waiting notes";

export function reviewMentionCandidates(
  targets: readonly CommentDeliveryTarget[],
  projectManagerLinkId: string | null = null,
): MentionCandidate[] {
  const usable = targets.filter((target) => !target.shadowedByRoster && target.state !== "unresolved");
  const byLabel = (left: CommentDeliveryTarget, right: CommentDeliveryTarget) =>
    left.label.localeCompare(right.label, undefined, { sensitivity: "base" });
  const projectTargets = usable.filter((target) => !target.direct && !target.unlinked);
  const pmTargets = projectManagerLinkId
    ? projectTargets.filter((target) => target.linkId === projectManagerLinkId)
    : [];
  const otherProjectTargets = projectTargets
    .filter((target) => !projectManagerLinkId || target.linkId !== projectManagerLinkId)
    .sort(byLabel);
  const nexusTargets = usable
    .filter((target) => Boolean(target.direct) || Boolean(target.unlinked))
    .sort(byLabel);
  const ordered = [
    ...pmTargets.map((target) => ({ target, section: "project" as const })),
    ...otherProjectTargets.map((target) => ({ target, section: "project" as const })),
    ...nexusTargets.map((target) => ({ target, section: "nexus" as const })),
  ];
  const seen = new Set<string>();
  const out: MentionCandidate[] = [];
  for (const { target, section } of ordered) {
    const label = target.label.trim();
    if (!label) continue;
    const key = label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      key: target.linkId,
      label,
      seed: target.direct?.agentId ?? (target.recipient.targetId || label),
      pm: section === "project" && Boolean(projectManagerLinkId && target.linkId === projectManagerLinkId),
      projectId: section === "project" ? target.recipient.projectId || null : null,
      section,
      ...(target.memberKind ? { memberKind: target.memberKind } : {}),
      note: target.memberKind === "human" ? "Human" : null,
    });
  }
  return out;
}

export function buildReviewMentionControl(
  targets: readonly CommentDeliveryTarget[],
  projectManagerLinkId: string | null = null,
): CommentMentionControl | null {
  const candidates = reviewMentionCandidates(targets, projectManagerLinkId);
  if (candidates.length === 0) return null;
  return {
    candidates,
    reachOf: () => ({ notified: true, reason: null }),
  };
}

/**
 * Resolve the explicit `@mentions` in a PDF/HTML review comment body to delivery
 * targets, in the order they are written. Uses strict `@` word-boundary
 * extraction (so emails like `a@b.com` never trigger a send) and an exact
 * case-insensitive label match. A name shared by several targets resolves only
 * when exactly one of them is a local roster agent (a project link
 * saved before a relaunch keeps the agent's old id, so the roster cannot shadow
 * it, yet the live agent is the one the operator means). Otherwise it is
 * ambiguous and never guessed.
 */
export function resolveReviewMentionTargets(
  body: string,
  targets: readonly CommentDeliveryTarget[],
): CommentDeliveryTarget[] {
  if (!body.includes("@") || targets.length === 0) return [];
  const usable = targets.filter((t) => !t.shadowedByRoster && t.state !== "unresolved");
  if (usable.length === 0) return [];
  // The matcher's own offsets: an email or a longer name never stands in for a mention.
  const mentions = scanNoteMentions([{ body }], reviewMentionCandidates(usable)).sort((a, b) => a.at - b.at);
  const resolved: CommentDeliveryTarget[] = [];
  for (const { mention } of mentions) {
    const key = mention.label.trim().toLowerCase();
    if (!key) continue;
    const exact = usable.filter((t) => t.label.trim().toLowerCase() === key);
    const local = exact.filter((t) => t.direct && t.direct.node === null);
    const target = exact.length === 1 ? exact[0]! : local.length === 1 ? local[0]! : null;
    if (target && !resolved.includes(target)) resolved.push(target);
  }
  return resolved;
}

/** The first agent a review comment mentions: the one its send goes to. */
export function resolveReviewMentionTarget(
  body: string,
  targets: readonly CommentDeliveryTarget[],
): CommentDeliveryTarget | null {
  return resolveReviewMentionTargets(body, targets)[0] ?? null;
}

/**
 * The text a person typed in a saved review note: the stored body without the owner's lead
 * mention that Save adds (`withOwnerLead`), so the owner is reached only by its exact id,
 * never by name. `ownerLabel` is the owner's name as Save wrote it.
 */
export function typedReviewText(body: string, ownerLabel: string | null | undefined): string {
  const label = ownerLabel?.trim();
  if (!label) return body;
  const lead = `@${label} `;
  return body.toLowerCase().startsWith(lead.toLowerCase()) ? body.slice(lead.length) : body;
}

/** The owner's display name in `delivery` (by its link, live or not), for `typedReviewText`. */
export function reviewOwnerLabel(delivery: CommentDelivery | null | undefined): string | null {
  if (!delivery?.ownerLinkId) return null;
  return allTargetsOf(delivery).find((target) => target.linkId === delivery.ownerLinkId)?.label ?? null;
}

/**
 * The Send island's chips: who each waiting note goes to with the delivery shown NOW (the
 * owner, then the agents the note mentions). Display only: Send resolves again at the click.
 * A note with no owner and no mention is `unrouted`.
 */
export function reviewSendRoutes<T>(
  items: readonly T[],
  idOf: (item: T) => string,
  textOf: (item: T) => string,
  delivery: CommentDelivery | null | undefined,
): { routes: ReviewSendRoute[]; unrouted: T[]; peerWarning: string } {
  const warnings = new Set<string>();
  const routes: ReviewSendRoute[] = [];
  const unrouted: T[] = [];
  const owner = reviewOwnerLabel(delivery);
  for (const item of items) {
    const { recipients, unreachable } = resolveCommentRecipients(delivery, typedReviewText(textOf(item), owner), undefined, "required");
    for (const item of unreachable) if (item.peerSkipped) warnings.add(item.reason);
    if (!recipients.length && !unreachable.length) {
      unrouted.push(item);
      continue;
    }
    for (const { target } of recipients) {
      const route = routes.find((known) => known.key === target.linkId);
      if (route) route.noteIds.push(idOf(item));
      else routes.push({
        key: target.linkId,
        label: target.label,
        seed: target.direct?.agentId || target.recipient.targetId || target.label,
        noteIds: [idOf(item)],
      });
    }
  }
  return { routes, unrouted, peerWarning: [...warnings].join(" ") };
}

export type ExtractedNoteMention = Readonly<{
  label: string;
  seed: string;
  projectId: string | null;
}>;

// H2: the shared tokenizer's rules (CommentMentions), also for names no agent has.
const FALLBACK_MENTION_RE = new RegExp(
  `${MENTION_START}@([a-zA-Z0-9](?:[a-zA-Z0-9_-]|\\.(?=[a-zA-Z0-9_-])){0,31})${MENTION_END}`,
  "g",
);

/**
 * Extract unique `@mentions` across a review note's entries. Known `candidates` are found
 * by the shared tokenizer (`mentionSpans`, the chip's and the route's: H2), their spans
 * masked, then bare `@name` tokens by the same rules.
 */
export function extractNoteMentions(
  entries: readonly Pick<ReviewEntry, "body">[],
  candidates: readonly MentionCandidate[] = [],
): ExtractedNoteMention[] {
  return scanNoteMentions(entries, candidates).map(({ mention }) => mention);
}

/** A mention and the offset of its first `@` in its entry, as the matcher found it. */
type ScannedNoteMention = { mention: ExtractedNoteMention; at: number };

function scanNoteMentions(
  entries: readonly Pick<ReviewEntry, "body">[],
  candidates: readonly MentionCandidate[],
): ScannedNoteMention[] {
  const result: ScannedNoteMention[] = [];
  const seen = new Set<string>();
  const candidateByLower = new Map(
    candidates.map((candidate) => [candidate.label.toLowerCase(), candidate]),
  );

  for (const entry of entries) {
    if (!entry.body.includes("@")) continue;
    let fallbackBody = entry.body;
    for (const { at, end, candidate } of mentionSpans(entry.body, candidates)) {
      fallbackBody = fallbackBody.slice(0, at) + " ".repeat(end - at) + fallbackBody.slice(end);
      const key = candidate.label.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      result.push({ mention: { label: candidate.label, seed: candidate.seed, projectId: candidate.projectId }, at });
    }
    FALLBACK_MENTION_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = FALLBACK_MENTION_RE.exec(fallbackBody)) !== null) {
      const raw = match[2];
      if (!raw) continue;
      const key = raw.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const known = candidateByLower.get(key);
      result.push({
        mention: known
          ? { label: known.label, seed: known.seed, projectId: known.projectId }
          : { label: raw, seed: raw, projectId: null },
        at: match.index + match[0].length - raw.length - 1,
      });
    }
  }
  return result;
}

/**
 * Who a review note's newest sent comment went to, from its stored rows: every
 * recipient Nexus accepted, in the order it was sent (owner first). The same data the comment
 * threads' "Sent to" line reads.
 */
export function reviewNoteSentTo(entries: readonly CommentEntry[]): ReviewSentTo[] {
  for (const entry of [...entries].reverse().sort((a, b) => b.number - a.number)) {
    if (entry.author.type !== "user" || (entry.kind !== "note" && entry.kind !== "ask")) continue;
    const accepted = entry.recipients.filter((row) => row.delivery?.state === "accepted_by_bus");
    if (!accepted.length) continue;
    const out: ReviewSentTo[] = [];
    for (const row of accepted) {
      const label = (row.label ?? "").replace(/^@/, "").trim() || "Agent";
      // lens-id-allow: non-display avatar seed
      if (!out.some((known) => known.label === label)) out.push({ label, seed: row.agent_id ?? row.recipient.target_id });
    }
    return out;
  }
  return [];
}

/** Every recipient of the notes now being worked on, owner first, each once. */
export function reviewSentToAll(notes: readonly { sentTo?: readonly ReviewSentTo[] }[], owner?: string): ReviewSentTo[] {
  const out: ReviewSentTo[] = [];
  for (const note of notes) {
    for (const who of note.sentTo ?? []) if (!out.some((known) => known.label === who.label)) out.push(who);
  }
  const lead = owner ? out.findIndex((who) => who.label.toLowerCase() === owner.replace(/^@/, "").toLowerCase()) : -1;
  return lead > 0 ? [out[lead]!, ...out.slice(0, lead), ...out.slice(lead + 1)] : out;
}
