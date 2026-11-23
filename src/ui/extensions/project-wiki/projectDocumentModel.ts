// How Lens reads a Control Center document: its header as chips, its
// headings as an outline, and its task boxes as progress. The document stays
// plain Markdown; anything Lens does not know is shown as written.
import type { ProjectDocSummary } from "@/ui/extensions/host";

export type OutlineEntry = { level: 2 | 3; text: string; index: number };

const FENCE = /^\s*(```|~~~)/;
const HEADING = /^(#{1,3})\s+(.+?)\s*#*\s*$/;
const TASK_BOX = /^\s*(?:[-*+]|\d+[.)])\s+\[([ xX])\]\s/;

function eachLineOutsideFences(body: string, visit: (line: string) => void) {
  let inFence = false;
  for (const line of body.split(/\r?\n/)) {
    if (FENCE.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence) visit(line);
  }
}

/** Section headings (## and ###), in order; `index` counts rendered h2/h3. */
export function documentOutline(body: string): OutlineEntry[] {
  const entries: OutlineEntry[] = [];
  eachLineOutsideFences(body, (line) => {
    const match = HEADING.exec(line);
    if (!match || match[1].length === 1) return;
    entries.push({ level: match[1].length as 2 | 3, text: plainHeading(match[2]), index: entries.length });
  });
  return entries;
}

function plainHeading(text: string): string {
  return text.replace(/[`*_]/g, "").replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").trim();
}

/** The body without its first `# Title` line when the header already shows that title. */
export function bodyWithoutTitle(body: string, title: string): string {
  const lines = body.split(/\r?\n/);
  const first = lines.findIndex((line) => line.trim() !== "");
  if (first < 0) return body;
  const match = /^#\s+(.+?)\s*#*\s*$/.exec(lines[first]);
  if (!match || match[1].trim() !== title.trim()) return body;
  return lines.slice(first + 1).join("\n");
}

export type ChecklistProgress = { done: number; total: number };

/** Ticked of total task boxes: from the indexer, else counted here. */
export function checklistProgress(
  doc: Pick<ProjectDocSummary, "checklist_done" | "checklist_total"> & { body?: string },
): ChecklistProgress | null {
  if (typeof doc.checklist_total === "number" && doc.checklist_total > 0) {
    return { done: doc.checklist_done ?? 0, total: doc.checklist_total };
  }
  if (!doc.body) return null;
  let done = 0;
  let total = 0;
  eachLineOutsideFences(doc.body, (line) => {
    const match = TASK_BOX.exec(line);
    if (!match) return;
    total += 1;
    if (match[1] !== " ") done += 1;
  });
  return total ? { done, total } : null;
}

/** The header keys Lens shows with their own mark; the rest are shown as written. */
export const KNOWN_HEADER_KEYS = [
  "status", "importance", "category", "owner", "repo", "date", "depends_on", "related",
] as const;

export type HeaderExtra = { key: string; value: string };

/** Header entries Lens has no mark for, as `key: value` (lists joined). */
export function extraHeaderEntries(header: Record<string, string | string[]> | undefined): HeaderExtra[] {
  if (!header) return [];
  const known = new Set<string>(KNOWN_HEADER_KEYS);
  return Object.entries(header)
    .filter(([key, value]) => !known.has(key) && (Array.isArray(value) ? value.length > 0 : value !== ""))
    .map(([key, value]) => ({ key, value: Array.isArray(value) ? value.join(", ") : value }));
}
