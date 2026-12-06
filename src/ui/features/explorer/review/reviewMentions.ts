import type { MentionCandidate } from "@/ui/features/comments/CommentMentions";
import type { ReviewEntry } from "./reviewTypes";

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
