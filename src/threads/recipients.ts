const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/**
 * THE mention tokenizer's rules (H2: one rule set for the chip, the route and the saved
 * text): "@" at the start or after a space or an opening bracket or quote ("(@ray)"),
 * the name matched case-insensitively ("@RAY"), and not followed by more name: the
 * dotted name in @reviewer.ops@other-computer is not @reviewer, and an email is never a mention. A
 * final period, with no name characters after it, is sentence punctuation.
 */
export const MENTION_START = "(^|[\\s(\\[{<\"'`])";
export const MENTION_END = "(?![\\w@-]|\\.+[\\w@-])";

/** Where each known agent's @mention sits in `text` (`at` is the "@"), in text order. */
export function mentionSpans<T extends { label: string }>(
  text: string,
  candidates: readonly T[],
): { at: number; end: number; candidate: T }[] {
  const labels = [...new Set(candidates.map((candidate) => candidate.label))].sort((a, b) => b.length - a.length);
  if (!labels.length || !text.includes("@")) return [];
  const byLabel = new Map(candidates.map((candidate) => [candidate.label.toLowerCase(), candidate]));
  const re = new RegExp(`${MENTION_START}@(${labels.map(escapeRegExp).join("|")})${MENTION_END}`, "gi");
  const spans: { at: number; end: number; candidate: T }[] = [];
  for (const match of text.matchAll(re)) {
    const at = (match.index ?? 0) + (match[1] ?? "").length;
    const candidate = byLabel.get((match[2] ?? "").toLowerCase());
    if (candidate) spans.push({ at, end: at + 1 + (match[2] ?? "").length, candidate });
  }
  return spans;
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
function parseMentions(text: string, known: readonly string[] = []) {
  if (!text.includes("@")) return { leading: false, names: [] };
  const candidates = [...new Set(known.map((label) => label.replace(/^@/, "").trim()))]
    .filter(Boolean)
    .map((label) => ({ label }));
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
  const names = found.flatMap(({ name }) => {
    const key = name.toLowerCase();
    if (seen.has(key)) return [];
    seen.add(key);
    return [name];
  });
  return { leading: found[0]?.at === text.search(/\S/), names };
}

export function mentionedNames(text: string, known?: readonly string[]): string[] {
  return parseMentions(text, known).names;
}

export function startsWithMention(text: string, known?: readonly string[]): boolean {
  return parseMentions(text, known).leading;
}

export const notLiveAgent = (name: string) => `@${name} isn't a live agent.`;
export const notOneLiveAgent = (name: string) => `@${name} matches more than one live agent; it was not sent to them.`;

/** One send-time resolution rule across comments, chats, replies and peeks.
 * Hosts supply their live targets and the identity already addressed by the primary send. */
export function resolveMentionTargets<T>(
  text: string, live: readonly T[], label: (target: T) => string, identity: (target: T) => string,
  options: { known?: readonly string[]; skip?: (normalizedName: string) => boolean; taken?: Set<string> } = {},
) {
  return resolveNames(mentionedNames(text, options.known ?? live.map(label)), live, label, identity, options);
}

function resolveNames<T>(
  names: readonly string[], live: readonly T[], label: (target: T) => string, identity: (target: T) => string,
  options: { skip?: (normalizedName: string) => boolean; taken?: Set<string> },
) {
  const targets: T[] = [];
  const errors: { name: string; reason: string }[] = [];
  const taken = new Set(options.taken);
  for (const name of names) {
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

export type OwnerPolicy = "default" | "required";

/**
 * Resolve one entry from its authored text and current recipients. The host supplies the
 * owner by identity, including an optional reserved name if that identity is unavailable.
 * A leading mention replaces the default on new entries only. Explicit replies always
 * keep their author, or the original addressees when answering one's own entry.
 */
export function threadRecipients<T>(text: string, options: {
  owner: T | null;
  ownerPolicy?: OwnerPolicy;
  reply?: { author: T | "self" | null; recipients: readonly T[] };
  ownerLabel?: string | null;
  live: readonly T[];
  label: (target: T) => string;
  identity: (target: T) => string;
  known?: readonly string[];
}) {
  const { owner, live, label, identity } = options;
  const ownerLabel = owner === null ? options.ownerLabel : label(owner);
  const ownerName = nameOf(ownerLabel ?? "");
  const known = options.known ?? live.map(label);
  const { leading, names } = parseMentions(text, ownerLabel ? [...known, ownerLabel] : known);
  const reply = options.reply;
  const includeOwner = (!reply && (options.ownerPolicy === "required" || !leading)) || names.some(name => nameOf(name) === ownerName);
  const primary = reply && !leading
    ? (reply.author === "self" ? reply.recipients : reply.author != null ? [reply.author] : [])
    : [];
  const ownerFirst = includeOwner && (!reply || !leading);
  const selected = new Map<string, T>();
  for (const target of [...primary, ...(ownerFirst && owner !== null ? [owner] : [])]) {
    const key = identity(target);
    const current = live.find(item => identity(item) === key);
    if (current) selected.set(key, current);
  }
  const ordered: T[] = [...selected.values()];
  const taken = new Set(selected.keys());
  const errors: { name: string; reason: string }[] = [];
  for (const name of names) {
    if (nameOf(name) === ownerName) {
      // Always preserve the reserved owner identity — never match a live namesake.
      if (!ownerFirst && includeOwner && owner !== null) {
        const key = identity(owner);
        const current = live.find(item => identity(item) === key);
        if (current && !taken.has(key)) {
          ordered.push(current);
          taken.add(key);
        }
      }
      continue;
    }
    const resolved = resolveNames([name], live, label, identity, { taken });
    ordered.push(...resolved.targets);
    for (const target of resolved.targets) taken.add(identity(target));
    errors.push(...resolved.errors);
  }
  return { targets: ordered, errors, includeOwner };
}
