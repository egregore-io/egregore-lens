import { mentionedIn, type MentionCandidate } from "@/ui/features/comments/CommentMentions";
import type { ReviewEntry } from "./reviewTypes";

export type ExtractedNoteMention = Readonly<{
  label: string;
  seed: string;
  projectId: string | null;
}>;

const FALLBACK_MENTION_RE =
  /(?:^|[\s(\[{<"'`])@([a-zA-Z0-9][a-zA-Z0-9._-]{0,31})\b/g;
const MENTION_END = "(?![\\w@-]|\\.+[\\w@-])";
const escapeRegExp = (text: string) =>
  text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Extract unique `@mentions` across a review note's entries. Matches known
 * `candidates` first (using `mentionedIn`), then falls back to bare `@name`
 * tokens so mentions saved offline or before Fleet loads still render chips.
 */
export function extractNoteMentions(
  entries: readonly Pick<ReviewEntry, "body">[],
  candidates: readonly MentionCandidate[] = [],
): ExtractedNoteMention[] {
  const result: ExtractedNoteMention[] = [];
  const seen = new Set<string>();
  const candidateByLower = new Map(
    candidates.map((candidate) => [candidate.label.toLowerCase(), candidate]),
  );

  for (const entry of entries) {
    if (!entry.body.includes("@")) continue;
    const matched = mentionedIn(entry.body, candidates);
    for (const candidate of matched) {
      const key = candidate.label.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      result.push({
        label: candidate.label,
        seed: candidate.seed,
        projectId: candidate.projectId,
      });
    }
    let fallbackBody = entry.body;
    for (const candidate of [...matched].sort(
      (a, b) => b.label.length - a.label.length,
    )) {
      fallbackBody = fallbackBody.replace(
        new RegExp(`(^|\\s)@${escapeRegExp(candidate.label)}${MENTION_END}`, "gi"),
        "$1 ",
      );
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
