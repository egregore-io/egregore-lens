import type { ProjectDocSummary } from "@/ui/extensions/host";

export type ProjectWikiKind = "plans" | "docs" | "reports";
export type ProjectWikiView = { mode: "index" } | { mode: "doc"; slug: string };
export type ProjectWikiPlanCommentCounts = Record<string, number>;

export const PROJECT_WIKI_KINDS: ProjectWikiKind[] = ["plans", "docs", "reports"];

const IMPORTANCE_ORDER = new Map([
  ["critical", 0],
  ["high", 1],
  ["normal", 2],
  ["medium", 2],
  ["low", 3],
]);

export function sortProjectDocs(
  kind: ProjectWikiKind,
  docs: ProjectDocSummary[],
): ProjectDocSummary[] {
  const copy = [...docs];
  if (kind === "docs") {
    return copy.sort((left, right) => {
      const byImportance =
        importanceRank(left.importance) - importanceRank(right.importance);
      if (byImportance !== 0) return byImportance;
      return right.updated_at - left.updated_at;
    });
  }
  return copy.sort((left, right) => right.updated_at - left.updated_at);
}

export function groupProjectDocs(
  docs: ProjectDocSummary[],
  key: "category" | "repo",
): Array<{ label: string; docs: ProjectDocSummary[] }> {
  const groups = new Map<string, ProjectDocSummary[]>();
  for (const doc of docs) {
    const label = doc[key] || (key === "category" ? "uncategorized" : "unassigned");
    groups.set(label, [...(groups.get(label) ?? []), doc]);
  }
  return [...groups.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([label, groupDocs]) => ({ label, docs: sortProjectDocs("plans", groupDocs) }));
}

export function groupsFromProjectDocRecord(
  record: Record<string, ProjectDocSummary[]> | undefined,
): Array<{ label: string; docs: ProjectDocSummary[] }> {
  return Object.entries(record ?? {})
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([label, docs]) => ({ label, docs: sortProjectDocs("plans", docs) }));
}

export function normalizeWikiTarget(value: string): string {
  const raw = String(value || "").trim().replace(/\.md$/i, "");
  return raw
    .split("")
    .map((char) => (/[a-z0-9]/i.test(char) ? char.toLowerCase() : "-"))
    .join("")
    .split("-")
    .filter(Boolean)
    .join("-")
    .slice(0, 120);
}

export function markdownWithWikiLinks(markdown: string): string {
  return String(markdown || "").replace(
    /\[\[([^\]\|#]+)(?:[|#]([^\]]+))?\]\]/g,
    (_match, rawTarget: string, rawLabel: string | undefined) => {
      const target = normalizeWikiTarget(rawTarget);
      if (!target) return rawLabel || rawTarget;
      const label = rawLabel?.trim() || rawTarget.trim();
      return `[${escapeMarkdownLinkLabel(label)}](lens-wiki:${encodeURIComponent(target)})`;
    },
  );
}

export function buildWikiDocLookup(
  docsByKind: Record<ProjectWikiKind, ProjectDocSummary[]>,
): Map<string, { kind: ProjectWikiKind; doc: ProjectDocSummary }> {
  const lookup = new Map<string, { kind: ProjectWikiKind; doc: ProjectDocSummary }>();
  for (const kind of PROJECT_WIKI_KINDS) {
    for (const doc of docsByKind[kind]) {
      lookup.set(doc.slug, { kind, doc });
      lookup.set(normalizeWikiTarget(doc.title), { kind, doc });
    }
  }
  return lookup;
}

export function normalizePlanCommentCounts(
  value: unknown,
): ProjectWikiPlanCommentCounts {
  const record = objectRecord(value);
  const source = objectRecord(record?.plans) ?? record;
  const counts: ProjectWikiPlanCommentCounts = {};
  for (const [slug, rawCount] of Object.entries(source ?? {})) {
    const count = normalizedCount(rawCount);
    if (count > 0) counts[normalizeWikiTarget(slug)] = count;
  }
  return counts;
}

export function planCommentCountForDoc(
  counts: ProjectWikiPlanCommentCounts,
  doc: ProjectDocSummary,
): number | undefined {
  const metadataCount = normalizedCount(doc.metadata?.open_comments);
  if (metadataCount > 0) return metadataCount;
  const count =
    counts[normalizeWikiTarget(doc.slug)] ??
    counts[normalizeWikiTarget(doc.title)];
  return count && count > 0 ? count : undefined;
}

function importanceRank(value: string): number {
  return IMPORTANCE_ORDER.get(String(value || "").toLowerCase()) ?? 2;
}

function escapeMarkdownLinkLabel(value: string): string {
  return value.replace(/([\[\]])/g, "\\$1");
}

function objectRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function normalizedCount(value: unknown): number {
  const numeric =
    typeof value === "number"
      ? value
      : typeof value === "string"
        ? Number(value)
        : 0;
  if (!Number.isFinite(numeric)) return 0;
  return Math.floor(numeric);
}
