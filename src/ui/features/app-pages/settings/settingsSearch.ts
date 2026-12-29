import type { SettingsContribution } from "./settingsContribution";

/** One searchable Settings entry: a page, one of its sections, or a row. */
export type SettingsSearchEntry = Readonly<{
  key: string;
  kind: "page" | "section" | "row";
  contributionId: string;
  pageId: string;
  pageLabel: string;
  label: string;
  section?: string;
  sectionTitle?: string;
  row?: string;
  keywords: readonly string[];
}>;

/** Flatten every registered page into searchable entries, in rail order. */
export function settingsSearchEntries(
  contributions: readonly SettingsContribution[],
): SettingsSearchEntry[] {
  const entries: SettingsSearchEntry[] = [];
  for (const page of contributions) {
    const base = {
      contributionId: page.id,
      pageId: page.route.pageId,
      pageLabel: page.rail.label,
    };
    const pageEntryLabel = page.rail.hidden ? page.title : page.rail.label;
    const pageKeywords =
      page.title !== pageEntryLabel
        ? [...(page.keywords ?? []), page.title]
        : (page.keywords ?? []);
    entries.push({
      ...base,
      key: `${page.id}`,
      kind: "page",
      label: pageEntryLabel,
      keywords: pageKeywords,
    });
    const titles = new Map<string, string>();
    for (const section of page.sections ?? []) {
      titles.set(section.key, section.title);
      entries.push({
        ...base,
        key: `${page.id}/${section.key}`,
        kind: "section",
        label: section.title,
        section: section.key,
        sectionTitle: section.title,
        keywords: section.keywords ?? [],
      });
    }
    for (const row of page.rows ?? []) {
      entries.push({
        ...base,
        key: `${page.id}/${row.section}/${row.id}`,
        kind: "row",
        label: row.label,
        section: row.section,
        sectionTitle: titles.get(row.section),
        row: row.id,
        keywords: row.keywords ?? [],
      });
    }
  }
  return entries;
}

function score(entry: SettingsSearchEntry, query: string): number {
  const label = entry.label.toLowerCase();
  if (label === query) return 100;
  if (label.startsWith(query)) return 80;
  if (label.split(/[\s/·&-]+/).some((word) => word.startsWith(query))) return 60;
  if (label.includes(query)) return 45;
  const keywords = entry.keywords.map((keyword) => keyword.toLowerCase());
  if (keywords.some((keyword) => keyword === query)) return 40;
  if (keywords.some((keyword) => keyword.startsWith(query))) return 30;
  if (keywords.some((keyword) => keyword.includes(query))) return 20;
  // Multi-word: every word hits the label, keywords, section or page name.
  const words = query.split(/\s+/).filter(Boolean);
  if (words.length > 1) {
    const hay = [label, ...keywords, entry.sectionTitle ?? "", entry.pageLabel]
      .join(" ")
      .toLowerCase();
    if (words.every((word) => hay.includes(word))) return 10;
  }
  return 0;
}

const KIND_RANK = { page: 0, section: 1, row: 2 } as const;

/**
 * Shared Settings search: matches rows (and sections/pages) by label and
 * keywords. An empty query lists every row, in rail order.
 */
export function searchSettings(
  contributions: readonly SettingsContribution[],
  rawQuery: string,
  limit = 60,
): SettingsSearchEntry[] {
  const entries = settingsSearchEntries(contributions);
  const query = rawQuery.trim().toLowerCase();
  if (!query) return entries.filter((entry) => entry.kind === "row").slice(0, limit);
  return entries
    .map((entry, index) => ({ entry, index, score: score(entry, query) }))
    .filter((item) => item.score > 0)
    .sort(
      (left, right) =>
        right.score - left.score ||
        KIND_RANK[left.entry.kind] - KIND_RANK[right.entry.kind] ||
        left.index - right.index,
    )
    .slice(0, limit)
    .map((item) => item.entry);
}
