import type { PaletteItem, PaletteItemKind } from "@/ports/palette";

type RankedItem = {
  item: PaletteItem;
  tier: number;
  subScore: number;
  recentAt: number;
  liveRank: number;
  kindRank: number;
  index: number;
};

function stripHash(value: string): string {
  return value.startsWith("#") ? value.slice(1) : value;
}

function isWordBoundary(text: string, pos: number): boolean {
  if (pos === 0) return true;
  const prev = text[pos - 1];
  return (
    prev === " " ||
    prev === "-" ||
    prev === "_" ||
    prev === "/" ||
    prev === ":" ||
    prev === "." ||
    prev === "#"
  );
}

/**
 * Case-insensitive subsequence fuzzy scorer.
 * Returns null if `needle` is not a subsequence of `haystack`.
 * Higher scores reward consecutive runs, word boundaries, and compact spans.
 */
export function fuzzyScore(haystack: string, needle: string): number | null {
  if (!needle) return 0;
  const h = haystack.toLowerCase();
  const n = needle.toLowerCase();
  if (n.length > h.length) return null;

  let score = 0;
  let searchFrom = 0;
  let prevMatch = -2;
  let firstMatch = -1;

  for (let i = 0; i < n.length; i += 1) {
    const ch = n[i]!;
    const idx = h.indexOf(ch, searchFrom);
    if (idx === -1) return null;
    if (firstMatch === -1) firstMatch = idx;
    if (idx === prevMatch + 1) {
      score += 18;
    } else {
      if (isWordBoundary(h, idx)) score += 12;
      if (prevMatch >= 0) score -= Math.min(10, idx - prevMatch - 1);
    }
    if (idx === 0) score += 14;
    prevMatch = idx;
    searchFrom = idx + 1;
  }

  const span = prevMatch - firstMatch + 1;
  score -= Math.min(30, span - n.length);
  score -= Math.min(20, h.length - n.length);
  return score;
}

function liveStateRank(item: PaletteItem): number {
  const tone = item.state?.tone;
  if (tone === "positive" || tone === "warning") return 2;
  if (tone === "info") return 1;
  return 0;
}

function exactTieKindRank(kind: PaletteItemKind): number {
  if (kind === "person") return 3;
  if (kind === "channel") return 2;
  if (kind === "command" || kind === "profile") return 1;
  return 0;
}

function matchItem(
  item: PaletteItem,
  q: string,
  hashQuery: boolean,
  bareQ: string,
): { tier: number; subScore: number } | null {
  const isChannel = item.kind === "channel";
  const effectiveQ = hashQuery && isChannel ? bareQ : q;

  const exactCandidates = item.exactNames?.length
    ? item.exactNames
    : [item.label];

  // Tier 0: Exact name match
  for (const raw of exactCandidates) {
    const lower = raw.toLowerCase();
    if (lower === q || (hashQuery && isChannel && stripHash(lower) === bareQ)) {
      return { tier: 0, subScore: 100 };
    }
  }
  if (item.label.toLowerCase() === q) {
    return { tier: 0, subScore: 90 };
  }

  // Tier 1: Name/label prefix match
  const primaryNames = [...exactCandidates, item.label];
  for (const raw of primaryNames) {
    const lower = raw.toLowerCase();
    const bare = isChannel ? stripHash(lower) : lower;
    if (
      lower.startsWith(q) ||
      (effectiveQ && bare.startsWith(effectiveQ))
    ) {
      return { tier: 1, subScore: Math.max(0, 100 - bare.length) };
    }
  }

  // Tier 2: Substring match on name/label (word-boundary preferred)
  let bestSub: number | null = null;
  for (const raw of primaryNames) {
    const lower = raw.toLowerCase();
    const bare = isChannel ? stripHash(lower) : lower;
    let idx = lower.indexOf(q);
    let source = lower;
    if (idx === -1 && effectiveQ) {
      idx = bare.indexOf(effectiveQ);
      source = bare;
    }
    if (idx !== -1) {
      const boundaryBonus = isWordBoundary(source, idx) ? 50 : 0;
      const candidate = boundaryBonus + Math.max(0, 40 - idx);
      if (bestSub === null || candidate > bestSub) bestSub = candidate;
    }
  }
  if (bestSub !== null) {
    return { tier: 2, subScore: bestSub };
  }

  // Tier 3: Fuzzy subsequence match on name/label
  if (effectiveQ.length >= 2) {
    let bestFuzzy: number | null = null;
    for (const raw of primaryNames) {
      const bare = isChannel ? stripHash(raw) : raw;
      const score = fuzzyScore(bare, effectiveQ);
      if (score !== null && (bestFuzzy === null || score > bestFuzzy)) {
        bestFuzzy = score;
      }
    }
    if (bestFuzzy !== null) {
      return { tier: 3, subScore: bestFuzzy };
    }
  }

  // Tier 4: Hint / keyword substring match
  const metaParts = [
    ...(item.hint ? [item.hint] : []),
    ...(item.harness?.label ? [item.harness.label] : []),
    ...(item.state?.label ? [item.state.label] : []),
    ...(item.keywords ?? []),
  ];
  for (const part of metaParts) {
    const lower = part.toLowerCase();
    if (lower.includes(q)) {
      return { tier: 4, subScore: lower.startsWith(q) ? 20 : 10 };
    }
  }

  return null;
}

/**
 * Filter and rank palette items.
 * - Empty query: keeps built-in commands first, then contributed people &
 *   channels ordered by recency (and live state), then profiles and sessions.
 * - Non-empty query: exact name first, then prefix, substring, fuzzy, and
 *   keyword/hint matches; within each tier, most recent first.
 */
export function rankPaletteItems(
  items: readonly PaletteItem[],
  rawQuery: string,
  selectionRecentAt: (id: string) => number = () => 0,
): PaletteItem[] {
  const q = rawQuery.trim().toLowerCase();

  const recentOf = (item: PaletteItem) =>
    Math.max(item.recentAt ?? 0, selectionRecentAt(item.id));

  if (!q) {
    const commands: PaletteItem[] = [];
    const contributed: PaletteItem[] = [];
    const profiles: PaletteItem[] = [];
    const sessions: PaletteItem[] = [];
    for (const item of items) {
      if (item.searchOnly) continue;
      if (item.kind === "command") commands.push(item);
      else if (item.kind === "person" || item.kind === "channel") contributed.push(item);
      else if (item.kind === "profile") profiles.push(item);
      else sessions.push(item);
    }
    contributed.sort((a, b) => {
      const recDiff = recentOf(b) - recentOf(a);
      if (recDiff !== 0) return recDiff;
      const liveDiff = liveStateRank(b) - liveStateRank(a);
      if (liveDiff !== 0) return liveDiff;
      return stripHash(a.label).localeCompare(stripHash(b.label), undefined, {
        sensitivity: "base",
      });
    });
    return [...commands, ...contributed, ...profiles, ...sessions];
  }

  const hashQuery = q.startsWith("#");
  const bareQ = hashQuery ? q.slice(1).trim() : q;

  if (hashQuery && !bareQ) {
    return items
      .filter((item) => item.kind === "channel")
      .sort((a, b) => {
        const recDiff = recentOf(b) - recentOf(a);
        if (recDiff !== 0) return recDiff;
        return stripHash(a.label).localeCompare(stripHash(b.label), undefined, {
          sensitivity: "base",
        });
      });
  }

  const ranked: RankedItem[] = [];
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]!;
    const match = matchItem(item, q, hashQuery, bareQ);
    if (!match) continue;
    ranked.push({
      item,
      tier: match.tier,
      subScore: match.subScore,
      recentAt: recentOf(item),
      liveRank: liveStateRank(item),
      kindRank: exactTieKindRank(item.kind),
      index,
    });
  }

  ranked.sort((a, b) => {
    if (a.tier !== b.tier) return a.tier - b.tier;
    if (hashQuery) {
      const aChan = a.item.kind === "channel" ? 1 : 0;
      const bChan = b.item.kind === "channel" ? 1 : 0;
      if (aChan !== bChan) return bChan - aChan;
    }
    if (a.tier === 0 && a.kindRank !== b.kindRank) {
      return b.kindRank - a.kindRank;
    }
    if (a.recentAt !== b.recentAt) return b.recentAt - a.recentAt;
    if (a.subScore !== b.subScore) return b.subScore - a.subScore;
    if (a.liveRank !== b.liveRank) return b.liveRank - a.liveRank;
    const lenDiff = a.item.label.length - b.item.label.length;
    if (lenDiff !== 0) return lenDiff;
    const alpha = stripHash(a.item.label).localeCompare(
      stripHash(b.item.label),
      undefined,
      { sensitivity: "base" },
    );
    return alpha !== 0 ? alpha : a.index - b.index;
  });

  return ranked.map((entry) => entry.item);
}
