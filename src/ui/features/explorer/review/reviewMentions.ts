import type { CommentDeliveryTarget } from "@/ports/comments/CommentDeliveryPort";
import type { CommentMentionControl, MentionCandidate } from "@/ui/features/comments/CommentMentions";
import type { ReviewEntry } from "./reviewTypes";

export const REVIEW_MENTION_HINT = "To send to an agent, type @";

export function reviewMentionCandidates(
  targets: readonly CommentDeliveryTarget[],
  projectManagerLinkId: string | null = null,
): MentionCandidate[] {
  const seen = new Set<string>();
  const out: MentionCandidate[] = [];
  for (const target of targets) {
    if (target.shadowedByRoster || target.state === "unresolved") continue;
    const label = target.label.trim();
    if (!label) continue;
    const key = label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      key: target.linkId,
      label,
      seed: target.recipient.targetId || label,
      pm: Boolean(projectManagerLinkId && target.linkId === projectManagerLinkId),
      projectId: target.recipient.projectId || null,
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
    onPick: () => {},
    onRemove: () => {},
  };
}

/**
 * Resolve the explicit `@mentions` in a PDF/HTML review comment body to delivery
 * targets, in the order they are written. Uses strict `@` word-boundary
 * extraction (so emails like `a@b.com` never trigger a send) and an exact
 * case-insensitive label match. A name shared by several targets resolves only
 * when exactly one of them is a local roster agent (T-1172 r2: a project link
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
 * A review comment is admitted for exactly one agent (C40 direct review
 * admission). When it mentions more, say plainly who did not get it.
 */
export function unsentReviewMentionsNotice(
  body: string,
  targets: readonly CommentDeliveryTarget[],
): string | null {
  const others = resolveReviewMentionTargets(body, targets).slice(1);
  if (!others.length) return null;
  const names = others.map((target) => `@${target.label}`).join(", ");
  return `Not sent to ${names}. A comment goes to one agent; add a separate comment for each other agent.`;
}

export type ExtractedNoteMention = Readonly<{
  label: string;
  seed: string;
  projectId: string | null;
}>;

const MENTION_PREFIX = "(?:^|[\\s(\\[{<\"'`])";
const MENTION_END = "(?![\\w@-]|\\.+[\\w@-])";
const FALLBACK_MENTION_RE =
  /(?:^|[\s(\[{<"'`])@([a-zA-Z0-9](?:[a-zA-Z0-9_-]|\.(?=[a-zA-Z0-9_-])){0,31})(?![\w@-]|\.+[\w@-])/g;
const escapeRegExp = (text: string) =>
  text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Extract unique `@mentions` across a review note's entries. Matches known
 * `candidates` first (longest label first, rejecting qualified handles like
 * `@bravo.ops@agent-box` via `MENTION_END`), masks matched spans, then falls
 * back to bare `@name` tokens with the same boundary rules.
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
  const sortedCandidates = [...candidates].sort(
    (a, b) => b.label.length - a.label.length,
  );
  const candidateByLower = new Map(
    candidates.map((candidate) => [candidate.label.toLowerCase(), candidate]),
  );

  for (const entry of entries) {
    if (!entry.body.includes("@")) continue;
    let fallbackBody = entry.body;
    for (const candidate of sortedCandidates) {
      const candidateRe = new RegExp(
        `(${MENTION_PREFIX})@${escapeRegExp(candidate.label)}${MENTION_END}`,
        "gi",
      );
      let at = -1;
      fallbackBody = fallbackBody.replace(
        candidateRe,
        (full: string, prefix: string, offset: number) => {
          if (at < 0) at = offset + prefix.length;
          return prefix + " ".repeat(full.length - prefix.length);
        },
      );
      if (at < 0) continue;
      const key = candidate.label.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      result.push({
        mention: { label: candidate.label, seed: candidate.seed, projectId: candidate.projectId },
        at,
      });
    }
    FALLBACK_MENTION_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = FALLBACK_MENTION_RE.exec(fallbackBody)) !== null) {
      const raw = match[1];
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
