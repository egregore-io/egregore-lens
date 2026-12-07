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
 * Resolve an explicit `@mention` in a PDF/HTML review comment body to a unique
 * delivery target. Uses strict `@` word-boundary extraction (so emails like
 * `a@b.com` never trigger a send) and requires a unique exact case-insensitive
 * label match (never silently guessing on ambiguous names).
 */
export function resolveReviewMentionTarget(
  body: string,
  targets: readonly CommentDeliveryTarget[],
): CommentDeliveryTarget | null {
  if (!body.includes("@") || targets.length === 0) return null;
  const usable = targets.filter((t) => !t.shadowedByRoster && t.state !== "unresolved");
  if (usable.length === 0) return null;
  const mentions = extractNoteMentions([{ body }], reviewMentionCandidates(usable));
  for (const mention of mentions) {
    const key = mention.label.trim().toLowerCase();
    if (!key) continue;
    const exact = usable.filter((t) => t.label.trim().toLowerCase() === key);
    if (exact.length === 1) return exact[0]!;
  }
  return null;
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
  const result: ExtractedNoteMention[] = [];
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
      let matched = false;
      fallbackBody = fallbackBody.replace(
        candidateRe,
        (full, prefix: string) => {
          matched = true;
          return prefix + " ".repeat(full.length - prefix.length);
        },
      );
      if (!matched) continue;
      const key = candidate.label.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      result.push({
        label: candidate.label,
        seed: candidate.seed,
        projectId: candidate.projectId,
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
      result.push(
        known
          ? { label: known.label, seed: known.seed, projectId: known.projectId }
          : { label: raw, seed: raw, projectId: null },
      );
    }
  }
  return result;
}
