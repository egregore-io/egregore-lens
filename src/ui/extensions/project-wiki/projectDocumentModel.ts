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

/** The body without its leading `# Heading` line regardless of text (used when front matter `title:` is authoritative). */
export function stripLeadingH1(body: string): string {
  const lines = body.split(/\r?\n/);
  const first = lines.findIndex((line) => line.trim() !== "");
  if (first < 0) return body;
  if (!/^#\s+(.+?)\s*#*\s*$/.test(lines[first])) return body;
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
  // Page keys the page shell shows its own way (iteration 6): the plugins as "uses"
  // chips, the section in the breadcrumb, the author only as the owner fallback, the
  // stages as the stage tracker, the bottom line as its block.
  "title", "redirects", "plugins", "template", "author", "section", "stages", "stage", "comments", "bottom_line",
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

// ---------------------------------------------------------------- Nerve Center pages (iteration 6, lane A3)

/**
 * The page's source as written in its file: `content` when it is the whole file with
 * `body` at its end (the backend's shape), else `body` (older readers and fixtures),
 * so source lines match the file whenever the file is known.
 */
export function pageSourceOf(doc: { content?: string; body: string }): string {
  const content = doc.content ?? "";
  return content && content.endsWith(doc.body) ? content : doc.body;
}

type AnchorNode = { type: "markdown" | "component"; range: { startLine: number; endLine: number }; tag?: string };

/** The page's top-level blocks as comment anchors (pageSlots.ts PageBlockAnchor). */
export function pageBlockAnchors(nodes: readonly AnchorNode[], source: string) {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  return nodes.map((node) => {
    const tag = node.type === "component" ? node.tag : undefined;
    const { startLine, endLine } = node.range;
    return {
      id: `${tag ?? "markdown"}:${startLine}-${endLine}`,
      kind: node.type,
      ...(tag ? { tag } : {}),
      range: { startLine, endLine },
      anchorText: (lines[startLine - 1] ?? "").trim(),
    };
  });
}

const FRONTMATTER_FENCE = /^---\s*$/;

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === "string") return parsed.trim();
    } catch {
      return trimmed.slice(1, -1).trim();
    }
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function formatYamlTitleScalar(title: string, preferQuotes: boolean): string {
  const clean = title.trim();
  if (preferQuotes || /[:#"\[\]{},&*?|>!%@`']/.test(clean) || clean !== title) {
    return JSON.stringify(clean);
  }
  return clean;
}

function findTitleLines(source: string): {
  lines: string[];
  lineBreak: string;
  fmIndex: number;
  fmTitle: string;
  fmQuoted: boolean;
  h1Index: number;
  h1Title: string;
} {
  const lineBreak = source.includes("\r\n") ? "\r\n" : "\n";
  const lines = source.split(/\r?\n/);
  let fmIndex = -1;
  let fmTitle = "";
  let fmQuoted = false;
  let bodyStart = 0;
  if (FRONTMATTER_FENCE.test(lines[0] ?? "")) {
    const close = lines.findIndex((line, index) => index > 0 && FRONTMATTER_FENCE.test(line));
    if (close > 0) {
      bodyStart = close + 1;
      for (let i = 1; i < close; i += 1) {
        const match = /^title\s*:(.*)$/i.exec(lines[i].trim());
        if (match) {
          const rawVal = match[1].trim();
          const parsed = unquoteYamlScalar(rawVal);
          if (parsed) {
            fmIndex = i;
            fmTitle = parsed;
            fmQuoted = rawVal.startsWith('"') || rawVal.startsWith("'");
          }
          break;
        }
      }
    }
  }
  let h1Index = -1;
  let h1Title = "";
  let inFence = false;
  for (let i = bodyStart; i < lines.length; i += 1) {
    const line = lines[i];
    if (FENCE.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const match = /^#\s+(.+?)\s*#*\s*$/.exec(line);
    if (match) {
      h1Index = i;
      h1Title = match[1].trim();
      break;
    }
  }
  return { lines, lineBreak, fmIndex, fmTitle, fmQuoted, h1Index, h1Title };
}

/**
 * Keep front matter `title:` and the leading `# ` heading in sync as a single
 * source of truth on save. When both exist and differ: if the user only edited
 * the `# ` heading (leaving front matter `title:` unchanged relative to
 * `baseSource`), update front matter `title:`; otherwise front matter `title:`
 * wins and updates the `# ` heading.
 */
export function syncTitleHeading(draft: string, baseSource?: string): string {
  const current = findTitleLines(draft);
  if (current.fmIndex < 0 || current.h1Index < 0) return draft;
  if (current.fmTitle === current.h1Title) return draft;

  if (baseSource !== undefined) {
    const base = findTitleLines(baseSource);
    const fmUnchanged = base.fmIndex >= 0 && base.fmTitle === current.fmTitle;
    const h1Changed = base.h1Index >= 0 && base.h1Title !== current.h1Title;
    if (fmUnchanged && h1Changed) {
      const colon = current.lines[current.fmIndex].indexOf(":");
      const key = current.lines[current.fmIndex].slice(0, colon);
      current.lines[current.fmIndex] = `${key}: ${formatYamlTitleScalar(current.h1Title, current.fmQuoted)}`;
      return current.lines.join(current.lineBreak);
    }
  }

  current.lines[current.h1Index] = `# ${current.fmTitle}`;
  return current.lines.join(current.lineBreak);
}

/**
 * Add a plugin to the page's `plugins:` line (C-050), keeping everything else as
 * written. Adds the line, or the whole header, when missing. Unchanged when present.
 */
export function addPluginToSource(source: string, pluginId: string): string {
  const id = pluginId.trim();
  if (!id) return source;
  const lineBreak = source.includes("\r\n") ? "\r\n" : "\n";
  const lines = source.split(/\r?\n/);
  const hasHeader = FRONTMATTER_FENCE.test(lines[0] ?? "");
  const close = hasHeader ? lines.findIndex((line, index) => index > 0 && FRONTMATTER_FENCE.test(line)) : -1;
  if (close < 0) {
    return ["---", `plugins: [${id}]`, "---", "", ...(source ? [source] : [])].join(lineBreak);
  }
  const keyIndex = lines.findIndex((line, index) => index > 0 && index < close && /^plugins\s*:/i.test(line.trim()));
  if (keyIndex < 0) {
    lines.splice(close, 0, `plugins: [${id}]`);
    return lines.join(lineBreak);
  }
  const line = lines[keyIndex];
  const value = line.slice(line.indexOf(":") + 1).trim();
  if (!value) {
    // A `- item` list under the key.
    let last = keyIndex;
    const items: string[] = [];
    while (last + 1 < close && /^\s*-\s+/.test(lines[last + 1])) {
      last += 1;
      items.push(lines[last].replace(/^\s*-\s+/, "").trim().replace(/^["']|["']$/g, ""));
    }
    if (items.includes(id)) return source;
    const indent = last > keyIndex ? /^\s*/.exec(lines[last])![0] : "  ";
    lines.splice(last + 1, 0, `${indent}- ${id}`);
    return lines.join(lineBreak);
  }
  const listed = value.startsWith("[") && value.endsWith("]") ? value.slice(1, -1) : value;
  const items = listed
    .split(/[,\s]+/)
    .map((item) => item.trim().replace(/^["']|["']$/g, ""))
    .filter(Boolean);
  if (items.includes(id)) return source;
  const key = line.slice(0, line.indexOf(":"));
  lines[keyIndex] = `${key}: [${[...items, id].join(", ")}]`;
  return lines.join(lineBreak);
}

/**
 * Insert a component's source at the cursor (C-049): on the cursor's line when it is
 * blank, else on a new line after it. Returns the new source and the inserted line.
 */
export function insertBlockAtLine(source: string, line: number, snippet: string): { source: string; line: number } {
  const lineBreak = source.includes("\r\n") ? "\r\n" : "\n";
  const lines = source.split(/\r?\n/);
  const index = Math.min(Math.max(1, Math.floor(line) || 1), lines.length) - 1;
  if (!lines[index]?.trim()) {
    lines[index] = snippet;
    return { source: lines.join(lineBreak), line: index + 1 };
  }
  lines.splice(index + 1, 0, snippet);
  return { source: lines.join(lineBreak), line: index + 2 };
}

/** "updated just now" / "12m ago" / "3h ago" / "2d ago" / "Dec 2". */
export function formatUpdated(updatedAt: number, now = Date.now()): string {
  if (!updatedAt) return "not dated";
  const minutes = Math.floor((now - updatedAt) / 60000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  return new Date(updatedAt).toLocaleDateString("en-GB", { month: "short", day: "numeric", year: "numeric" });
}

type HeaderLike = Readonly<Record<string, string | readonly string[]>>;

function headerText(value: string | readonly string[] | undefined): string {
  if (value === undefined) return "";
  return Array.isArray(value) ? value.join(", ") : String(value);
}

/** False when the page turns comments off: `comments: off|false|no|none`. */
export function pageCommentsEnabled(raw: HeaderLike): boolean {
  return !/^(off|false|no|none)$/i.test(headerText(raw.comments).trim());
}

/** Frontmatter `owner`, else `author`: the owner chip's fallback (never an "author" field). */
export function pageFallbackOwner(frontmatter: { owner?: string; author?: string }): string | undefined {
  return frontmatter.owner || frontmatter.author || undefined;
}

export type StageTrack = { stages: string[]; current: number };

/**
 * The brief's stage tracker (C-055) from props, else frontmatter: `stages: [Draft,
 * Review, Build, Ship]` and `stage: Build` (a name or a 1-based number). Null when no
 * stages are written.
 */
export function stageTrack(raw: HeaderLike, props: Readonly<Record<string, string>> = {}): StageTrack | null {
  const listed = props.stages ?? headerText(raw.stages);
  const stages = (Array.isArray(raw.stages) && props.stages === undefined ? [...raw.stages] : listed.split(","))
    .map((stage) => stage.trim())
    .filter(Boolean);
  if (!stages.length) return null;
  const at = (props.current ?? headerText(raw.stage)).trim();
  let current = stages.findIndex((stage) => stage.toLowerCase() === at.toLowerCase());
  if (current < 0 && /^\d+$/.test(at)) current = Math.min(stages.length, Math.max(1, Number(at))) - 1;
  return { stages, current: current < 0 ? 0 : current };
}
