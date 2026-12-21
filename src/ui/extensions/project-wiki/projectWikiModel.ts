import type { ProjectDocSummary } from "@/ui/extensions/host";
import { BUILT_IN_TEMPLATES } from "./nerveHomeApi";
import { NERVE_SECTIONS, NERVE_SECTION_IDS, type NerveSectionId } from "./sections";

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

// --- Nerve Center sections (iteration 6, C-033 to C-038) -------------------

/** Words a page may use for a seeded section (id, label, singular). */
const SECTION_WORDS = new Map<string, NerveSectionId>([
  ...NERVE_SECTIONS.flatMap((section) => [
    [section.id, section.id] as const,
    [section.label.toLowerCase(), section.id] as const,
  ]),
  ["brief", "briefs"],
  ["report", "reports"],
  ["plan", "plans"],
  ["spec", "specs"],
  ["design", "specs"],
  ["designs", "specs"],
  ["runbook", "documents"],
  ["contract", "documents"],
  ["runbooks", "documents"],
  ["contracts", "documents"],
  ["decision", "decisions"],
  ["rca", "rcas"],
  ["document", "documents"],
]);

function seededSectionFromWord(value: unknown): NerveSectionId | null {
  if (typeof value !== "string") return null;
  return SECTION_WORDS.get(value.trim().toLowerCase()) ?? null;
}

function headerText(doc: ProjectDocSummary, key: string): string {
  const value = doc.header?.[key];
  if (Array.isArray(value)) return String(value[0] ?? "").trim();
  return typeof value === "string" ? value.trim() : "";
}

/**
 * The section a page belongs to. Its own `section:` header first (a project's
 * own section shows as written), then its `template:`, then where it lives:
 * plans and reports are their own sections, other reference material goes into Documents.
 */
export function nerveSectionOfDoc(doc: ProjectDocSummary): string {
  // The backend's own reading of the header (A2: `section` on every summary), then the header itself.
  const fromBackend = (doc as { section?: unknown }).section;
  const declared = (typeof fromBackend === "string" ? fromBackend.trim() : "") || headerText(doc, "section");
  if (declared) return seededSectionFromWord(declared) ?? declared;
  const template = headerText(doc, "template").toLowerCase();
  if (template) {
    const builtIn = BUILT_IN_TEMPLATES.find(
      (entry) => entry.id === template || template.startsWith(`${entry.id}-`),
    );
    if (builtIn?.section) return builtIn.section;
  }
  if (doc.kind === "plans") return "plans";
  if (doc.kind === "reports" || doc.kind === "inbox") return "reports";
  const byCategory = seededSectionFromWord(doc.category);
  if (byCategory) return byCategory;
  return "documents";
}

/**
 * Who a row names: the page's file owner, else its `author:` header shown the
 * same way (Visitor, design answer 2). The backend resolves it (`page_owner`),
 * so an owner Operator cleared names nobody. Without that answer: the header's
 * `owner:`, else `author:`. Null when nobody is named.
 */
export function nerveDocOwner(doc: ProjectDocSummary): string | null {
  if (doc.page_owner_source) return doc.page_owner?.trim() || null;
  const owner = personName(doc, doc.owner);
  if (owner) return owner;
  return headerText(doc, "author") || null;
}

/** Every page once (by path), newest first. */
export function flattenNerveDocs(
  lists: ReadonlyArray<readonly ProjectDocSummary[] | null | undefined>,
): ProjectDocSummary[] {
  const byPath = new Map<string, ProjectDocSummary>();
  for (const list of lists) {
    for (const doc of list ?? []) {
      if (!byPath.has(doc.path)) byPath.set(doc.path, doc);
    }
  }
  return [...byPath.values()].sort((left, right) => right.updated_at - left.updated_at);
}

/**
 * Pages per section: the seeded seven in order (each present even with no
 * pages), then any project's own sections the pages name, in the order met.
 */
export function groupNerveDocsBySection(
  docs: readonly ProjectDocSummary[],
  sectionIds: readonly string[] = NERVE_SECTION_IDS,
): Map<string, ProjectDocSummary[]> {
  const groups = new Map<string, ProjectDocSummary[]>(sectionIds.map((id) => [id, []]));
  for (const doc of docs) {
    const section = nerveSectionOfDoc(doc);
    const list = groups.get(section);
    if (list) list.push(doc);
    else groups.set(section, [doc]);
  }
  return groups;
}

/** The pages in one section ("all" keeps every page). */
export function filterNerveDocs(
  docs: readonly ProjectDocSummary[],
  section: string,
): ProjectDocSummary[] {
  return section === "all" ? [...docs] : docs.filter((doc) => nerveSectionOfDoc(doc) === section);
}

// Older bridges also put the report generator in the owner field.
function personName(doc: ProjectDocSummary, value?: string | null): string | null {
  const name = value?.trim();
  if (!name || /^(unknown|unassigned)$/i.test(name)) return null;
  const source = doc.metadata?.source;
  return typeof source === "string" && source.toLowerCase() === name.toLowerCase() ? null : name;
}

export function nerveByline(doc: ProjectDocSummary): string | null {
  if (doc.last_author !== undefined) return personName(doc, doc.last_author);
  return personName(doc, nerveDocOwner(doc));
}

/** Page writers and owners in recent page order. Ownership never overrides a recorded writer. */
export function nerveContributors(docs: readonly ProjectDocSummary[]): string[] {
  const people = new Map<string, string>();
  for (const doc of [...docs].sort((left, right) => right.updated_at - left.updated_at)) {
    for (const value of [nerveByline(doc), ...(doc.contributors ?? [])]) {
      const name = personName(doc, value);
      if (!name) continue;
      const key = name.toLowerCase();
      if (!people.has(key)) people.set(key, name);
    }
  }
  return [...people.values()];
}

/** "manager writes here", "manager and Visitor write here", "manager, Visitor and 3 others write here". */
export function nerveContributorsLine(names: readonly string[]): string {
  if (!names.length) return "";
  if (names.length === 1) return `${names[0]} writes here`;
  if (names.length === 2) return `${names[0]} and ${names[1]} write here`;
  const others = names.length - 2;
  return `${names[0]}, ${names[1]} and ${others} ${others === 1 ? "other" : "others"} write here`;
}
