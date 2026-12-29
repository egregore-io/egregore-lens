// Type-specific covers and "At a glance" structure for the six Nerve Center
// document types (plans, specs, briefs, reports, documents, rcas). Pure over
// parsed PageNode slices so file line coordinates and comment anchors stay exact.
import type { ProjectDoc } from "@/ui/extensions/host";
import type { Chapter } from "./pageFormat/chapters";
import type { PageFrontmatter, PageNode, ParsedPage } from "./pageFormat/types";
import { checklistProgress, type ChecklistProgress } from "./projectDocumentModel";
import type { PageBlockAnchor } from "./pageSlots";

export type NerveDocType = "plans" | "specs" | "briefs" | "reports" | "documents" | "rcas";

export const AT_A_GLANCE_ID = "__at-a-glance__";

const TYPE_LABELS: Readonly<Record<NerveDocType, string>> = {
  plans: "Plan",
  specs: "Spec",
  briefs: "Brief",
  reports: "Report",
  documents: "Document",
  rcas: "RCA",
};

export function normalizeDocType(section: string): NerveDocType {
  if (
    section === "plans" ||
    section === "specs" ||
    section === "briefs" ||
    section === "reports" ||
    section === "documents" ||
    section === "rcas"
  ) {
    return section;
  }
  return "documents";
}

export function docTypeLabel(type: NerveDocType): string {
  return TYPE_LABELS[type];
}

export type NodeSlice = Readonly<{
  nodes: readonly PageNode[];
  blocks: readonly PageBlockAnchor[];
  offset: number;
}>;

export type SectionSlice = Readonly<{
  title: string;
  chapterId: string | null;
  headingLine: number;
  startIndex: number;
  endIndex: number;
  body: NodeSlice;
}>;

export type SubsectionItem = Readonly<{
  title: string;
  cleanTitle: string;
  status: "open" | "fixed" | "";
  body: NodeSlice;
}>;

export type SubsectionsSlice = Readonly<{
  section: SectionSlice;
  intro: NodeSlice;
  items: readonly SubsectionItem[];
}>;

export type PlanWayStep = Readonly<{
  label: string;
  state: "ok" | "now" | "next";
}>;

export type RcaChainStep = Readonly<{
  label: string;
  chapterId: string | null;
  headingLine: number | null;
}>;

export type ReportMetric = Readonly<{
  count: number;
  label: string;
}>;

export type ReportShortItem = Readonly<{
  severity: "" | "critical" | "high" | "medium" | "low";
  severityLabel: string;
  markdown: string;
}>;

export type PlanGlance = Readonly<{
  goals: SectionSlice | null;
  nonGoals: SectionSlice | null;
  tasks: SectionSlice | null;
  progress: ChecklistProgress | null;
}>;

export type ReportGlance = Readonly<{
  metrics: readonly ReportMetric[];
  summary: SectionSlice | null;
  shortItems: readonly ReportShortItem[] | null;
  findings: SubsectionsSlice | null;
  fixOrder: SectionSlice | null;
  evidence: SectionSlice | null;
}>;

export type RcaGlance = Readonly<{
  impact: SectionSlice | null;
  causes: SubsectionsSlice | null;
  fix: SectionSlice | null;
  verification: SectionSlice | null;
}>;

export type BriefGlance = Readonly<{
  whatChanged: SectionSlice | null;
  todo: SectionSlice | null;
}>;

export type DocumentTypeLayout = Readonly<{
  type: NerveDocType;
  typeLabel: string;
  readingMinutes: number;
  bottomLine: string;
  /** The part of the page the cover took it from, so that it can be commented there. */
  bottomLineBlock: PageBlockAnchor | null;
  suppressedIndices: ReadonlySet<number>;
  planWay: readonly PlanWayStep[] | null;
  reportOutcome: string;
  rcaChain: readonly RcaChainStep[] | null;
  frontChapterIds: ReadonlySet<string>;
  hasGlance: boolean;
  preamble: NodeSlice;
  plan: PlanGlance | null;
  report: ReportGlance | null;
  rca: RcaGlance | null;
  brief: BriefGlance | null;
  documentChapters: readonly Chapter[];
  remainingSlices: readonly NodeSlice[];
}>;

const FRONTMATTER_BLOCK = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/;
const H2_LINE = /^##\s+(.+?)\s*#*\s*$/;
const H3_LINE = /^###\s+(.+?)\s*#*\s*$/;
const FENCE_LINE = /^\s*(```|~~~)/;

function stripMarkdownInline(text: string): string {
  return text
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[`*_~]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function headerText(value: string | readonly string[] | undefined): string {
  if (value === undefined) return "";
  return Array.isArray(value) ? value.join(", ") : String(value);
}

/** Approximate reading time in whole minutes (at least 1). */
export function estimateReadingMinutes(source: string): number {
  const body = source.replace(FRONTMATTER_BLOCK, "").trim();
  if (!body) return 1;
  const words = body.split(/\s+/).filter(Boolean).length;
  return Math.max(1, Math.round(words / 230));
}

function componentText(node: PageNode): string {
  if (node.type === "markdown") return node.markdown.trim();
  const propText = node.props.text?.trim();
  if (propText) return propText;
  return node.children.map(componentText).filter(Boolean).join(" ").trim();
}

function extractBottomLine(
  nodes: readonly PageNode[],
  frontmatter: PageFrontmatter,
): { text: string; componentIndex: number | null } {
  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i];
    if (node.type === "component" && node.tag === "BottomLine") {
      const text = stripMarkdownInline(componentText(node));
      if (text) return { text, componentIndex: i };
    }
  }
  const fromHeader = stripMarkdownInline(headerText(frontmatter.raw.bottom_line));
  if (fromHeader) return { text: fromHeader, componentIndex: null };

  // Leading "**Bottom line:** ..." paragraph before the first ## heading.
  for (const node of nodes) {
    if (node.type !== "markdown") continue;
    const firstNonEmpty = node.markdown.split(/\r?\n/).find((line) => line.trim() !== "");
    if (!firstNonEmpty) continue;
    if (H2_LINE.test(firstNonEmpty)) break;
    const match = /^\*\*Bottom line:\*\*\s*(.+)$/i.exec(firstNonEmpty.trim());
    if (match) return { text: stripMarkdownInline(match[1]), componentIndex: null };
  }
  return { text: "", componentIndex: null };
}

function stripLeadingHeadingNode(
  node: Extract<PageNode, { type: "markdown" }>,
  pattern: RegExp,
): Extract<PageNode, { type: "markdown" }> | null {
  const lines = node.markdown.split(/\r?\n/);
  const first = lines.findIndex((line) => line.trim() !== "");
  if (first < 0 || !pattern.test(lines[first])) return node;
  let next = first + 1;
  while (next < lines.length && lines[next].trim() === "") next += 1;
  if (next >= lines.length) return null;
  return {
    type: "markdown",
    markdown: lines.slice(next).join("\n"),
    range: { startLine: node.range.startLine + next, endLine: node.range.endLine },
  };
}

function buildSlice(
  nodes: readonly PageNode[],
  blocks: readonly PageBlockAnchor[],
  startIndex: number,
  endIndex: number,
  options?: { stripHeading?: RegExp; suppress?: ReadonlySet<number> },
): NodeSlice {
  const outNodes: PageNode[] = [];
  const outBlocks: PageBlockAnchor[] = [];
  let strippedFirst = false;
  for (let i = startIndex; i < endIndex; i += 1) {
    if (options?.suppress?.has(i)) continue;
    let node = nodes[i];
    let block = blocks[i];
    if (!strippedFirst && options?.stripHeading && node.type === "markdown") {
      strippedFirst = true;
      const trimmed = stripLeadingHeadingNode(node, options.stripHeading);
      if (!trimmed) continue;
      if (trimmed !== node) {
        node = trimmed;
        const firstLine = trimmed.markdown.split(/\r?\n/)[0]?.trim() ?? "";
        block = {
          ...block,
          id: `markdown:${trimmed.range.startLine}-${trimmed.range.endLine}`,
          range: trimmed.range,
          anchorText: firstLine,
        };
      }
    }
    outNodes.push(node);
    outBlocks.push(block);
  }
  return { nodes: outNodes, blocks: outBlocks, offset: startIndex };
}

type RawSection = {
  title: string;
  cleanTitle: string;
  chapterId: string | null;
  headingLine: number;
  startIndex: number;
  endIndex: number;
};

/** Partition nodes into top-level `##` sections (and leading preamble range). */
function collectTopSections(
  nodes: readonly PageNode[],
  entries: readonly Chapter[],
): { preambleEnd: number; sections: RawSection[] } {
  const byLine = new Map<number, Chapter>();
  for (const entry of entries) {
    if (entry.depth === 2 || !entry.parentId) byLine.set(entry.line, entry);
  }

  const starts: { title: string; line: number; index: number; chapterId: string | null }[] = [];
  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i];
    if (node.type !== "markdown") continue;
    const lines = node.markdown.split(/\r?\n/);
    const first = lines.findIndex((line) => line.trim() !== "");
    if (first < 0) continue;
    const match = H2_LINE.exec(lines[first]);
    if (!match) continue;
    const lineNo = node.range.startLine + first;
    const title = stripMarkdownInline(match[1]);
    const entry = byLine.get(lineNo);
    starts.push({ title, line: lineNo, index: i, chapterId: entry?.id ?? null });
  }

  if (!starts.length) return { preambleEnd: nodes.length, sections: [] };
  const sections: RawSection[] = starts.map((item, idx) => ({
    title: item.title,
    cleanTitle: item.title.replace(/^\d+[.)]\s+/, "").trim(),
    chapterId: item.chapterId,
    headingLine: item.line,
    startIndex: item.index,
    endIndex: idx + 1 < starts.length ? starts[idx + 1].index : nodes.length,
  }));
  return { preambleEnd: starts[0].index, sections };
}

function toSectionSlice(
  raw: RawSection,
  nodes: readonly PageNode[],
  blocks: readonly PageBlockAnchor[],
  suppress: ReadonlySet<number>,
): SectionSlice {
  return {
    title: raw.title,
    chapterId: raw.chapterId,
    headingLine: raw.headingLine,
    startIndex: raw.startIndex,
    endIndex: raw.endIndex,
    body: buildSlice(nodes, blocks, raw.startIndex, raw.endIndex, { stripHeading: H2_LINE, suppress }),
  };
}

function splitIntoSubsections(
  raw: RawSection,
  nodes: readonly PageNode[],
  blocks: readonly PageBlockAnchor[],
  suppress: ReadonlySet<number>,
): SubsectionsSlice {
  const section = toSectionSlice(raw, nodes, blocks, suppress);
  const subStarts: { title: string; index: number }[] = [];
  for (let i = raw.startIndex; i < raw.endIndex; i += 1) {
    const node = nodes[i];
    if (node.type !== "markdown") continue;
    const lines = node.markdown.split(/\r?\n/);
    const first = lines.findIndex((line) => line.trim() !== "");
    if (first < 0) continue;
    const match = H3_LINE.exec(lines[first]);
    if (match) subStarts.push({ title: stripMarkdownInline(match[1]), index: i });
  }

  if (!subStarts.length) {
    return { section, intro: section.body, items: [] };
  }

  const intro = buildSlice(nodes, blocks, raw.startIndex, subStarts[0].index, {
    stripHeading: H2_LINE,
    suppress,
  });

  const items: SubsectionItem[] = subStarts.map((item, idx) => {
    const end = idx + 1 < subStarts.length ? subStarts[idx + 1].index : raw.endIndex;
    const status: "open" | "fixed" | "" = /\(open\b|\bnot yet\b/i.test(item.title)
      ? "open"
      : /\(fixed\b|\bfixed\b/i.test(item.title)
        ? "fixed"
        : "";
    const cleanTitle = item.title
      .replace(/^(?:[A-Z]|\d+)[.)]\s+/, "")
      .replace(/\s*\((?:open|fixed)[^)]*\)?.*$/i, "")
      .trim();
    return {
      title: item.title,
      cleanTitle: cleanTitle || item.title,
      status,
      body: buildSlice(nodes, blocks, item.index, end, { stripHeading: H3_LINE, suppress }),
    };
  });

  return { section, intro, items };
}

function collectMarkdownText(slice: NodeSlice): string {
  return slice.nodes
    .map((node) => (node.type === "markdown" ? node.markdown : componentText(node)))
    .join("\n\n");
}

function countListItems(slice: NodeSlice): number {
  let count = 0;
  let inFence = false;
  for (const line of collectMarkdownText(slice).split(/\r?\n/)) {
    if (FENCE_LINE.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence && /^\s*(?:[-*+]|\d+[.)])\s+\S/.test(line)) count += 1;
  }
  return count;
}

function countTableDataRows(slice: NodeSlice): number {
  let rows = 0;
  let inFence = false;
  let seenHeader = false;
  let inTable = false;
  for (const line of collectMarkdownText(slice).split(/\r?\n/)) {
    if (FENCE_LINE.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const trimmed = line.trim();
    if (!trimmed.startsWith("|")) {
      inTable = false;
      seenHeader = false;
      continue;
    }
    if (/^\|[\s:|-]+\|$/.test(trimmed)) {
      inTable = true;
      seenHeader = true;
      continue;
    }
    if (inTable && seenHeader) rows += 1;
  }
  return rows;
}

function firstSentence(text: string): string {
  const plain = stripMarkdownInline(text);
  const match = plain.match(/^.{20,}?[.!?](?=\s|$)/);
  return match ? match[0] : plain.slice(0, 220);
}

function extractReportShortItems(summary: SectionSlice | null): readonly ReportShortItem[] | null {
  if (!summary || !summary.body.nodes.length) return null;
  if (summary.body.nodes.some((node) => node.type !== "markdown")) return null;
  const text = collectMarkdownText(summary.body);
  const lines = text.split(/\r?\n/);
  const items: ReportShortItem[] = [];
  let current: string[] | null = null;
  for (const line of lines) {
    if (FENCE_LINE.test(line)) return null;
    if (line.trim() === "") {
      if (current) {
        items.push(parseReportShortBullet(current.join(" ")));
        current = null;
      }
      continue;
    }
    const bullet = /^[-*+]\s+(.+)$/.exec(line);
    if (bullet) {
      if (current) items.push(parseReportShortBullet(current.join(" ")));
      current = [bullet[1].trim()];
    } else if (current && /^\s+(?![-*+]\s|\d+[.)]\s)\S/.test(line)) {
      current.push(line.trim());
    } else {
      // Any prose, sub-list, heading, table, or other non-bullet block makes
      // this a mixed summary: fall back to rendering the full section intact.
      return null;
    }
  }
  if (current) items.push(parseReportShortBullet(current.join(" ")));
  const hasSeverity = items.some((item) => item.severity !== "");
  return hasSeverity ? items : null;
}

function parseReportShortBullet(raw: string): ReportShortItem {
  const boldMatch = /^\*\*([^*]+)\*\*/.exec(raw);
  const lead = boldMatch ? boldMatch[1] : "";
  const sevMatch = /\((Critical|High|Medium|Low)[^)]*\)/i.exec(lead);
  const severityLabel = sevMatch ? sevMatch[1] : "";
  const severity = severityLabel.toLowerCase() as "" | "critical" | "high" | "medium" | "low";
  const cleaned = sevMatch ? raw.replace(/\s*\((Critical|High|Medium|Low)[^)]*\)/i, "") : raw;
  return { severity, severityLabel, markdown: cleaned };
}

function extractReportOutcome(
  bottomLine: string,
  summary: SectionSlice | null,
  shortItems: readonly ReportShortItem[] | null,
): string {
  if (bottomLine) return bottomLine;
  if (shortItems?.length) {
    const bold = /^\*\*([^*]+)\*\*/.exec(shortItems[0].markdown);
    if (bold) {
      const headline = bold[1].replace(/[:.]\s*$/, "").trim();
      if (headline) return `${headline}.`;
    }
  }
  if (summary) {
    const sentence = firstSentence(collectMarkdownText(summary.body));
    if (sentence) return sentence;
  }
  return "";
}

export function buildPlanWay(
  doc: Pick<ProjectDoc, "status">,
  progress: ChecklistProgress | null,
  planApproved = false,
): readonly PlanWayStep[] {
  const status = String(doc.status || "").trim().toLowerCase();
  const allDone = Boolean(progress && progress.total > 0 && progress.done >= progress.total);
  const someDone = Boolean(progress && progress.done > 0);

  let activeIndex = 1; // "Your yes"
  if (allDone || status === "done" || status === "completed" || status === "shipped" || status === "closed") {
    activeIndex = 3;
  } else if (
    planApproved ||
    someDone ||
    status === "approved" ||
    status === "in_progress" ||
    status === "active" ||
    status === "building"
  ) {
    activeIndex = 2;
  }

  return ["Written", "Your yes", "Being built", "Done"].map((label, index) => ({
    label,
    state: index < activeIndex ? "ok" : index === activeIndex ? "now" : "next",
  }));
}

function collectRemainingSlices(
  nodes: readonly PageNode[],
  blocks: readonly PageBlockAnchor[],
  consumedIndices: ReadonlySet<number>,
  suppress: ReadonlySet<number>,
): NodeSlice[] {
  const result: NodeSlice[] = [];
  let start = -1;
  for (let i = 0; i <= nodes.length; i += 1) {
    const keep = i < nodes.length && !consumedIndices.has(i) && !suppress.has(i);
    if (keep && start < 0) start = i;
    if (!keep && start >= 0) {
      const slice = buildSlice(nodes, blocks, start, i, { suppress });
      if (slice.nodes.length) result.push(slice);
      start = -1;
    }
  }
  return result;
}

function markRange(target: Set<number>, raw: RawSection | null) {
  if (!raw) return;
  for (let i = raw.startIndex; i < raw.endIndex; i += 1) target.add(i);
}

/**
 * Derive the Obsidian Deco cover and "At a glance" layout for a document from
 * its real parsed nodes, headings, frontmatter, and checklist progress.
 */
export function buildDocumentTypeLayout({
  section,
  doc,
  page,
  source,
  nodes,
  blocks,
  entries,
  paged,
  planApproved = false,
}: {
  section: string;
  doc: ProjectDoc;
  page: ParsedPage;
  source: string;
  nodes: readonly PageNode[];
  blocks: readonly PageBlockAnchor[];
  entries: readonly Chapter[];
  paged: boolean;
  planApproved?: boolean;
}): DocumentTypeLayout {
  const type = normalizeDocType(section);
  const typeLabel = docTypeLabel(type);
  const readingMinutes = estimateReadingMinutes(source);
  const { text: bottomLine, componentIndex } = extractBottomLine(nodes, page.frontmatter);
  const suppressedIndices = new Set<number>();
  // It moves to the cover, except where the cover of the type has no place for it.
  if (componentIndex !== null && type !== "specs" && type !== "documents") suppressedIndices.add(componentIndex);

  const { preambleEnd, sections } = collectTopSections(nodes, entries);
  const preamble = buildSlice(nodes, blocks, 0, preambleEnd, { suppress: suppressedIndices });

  const pickSection = (pattern: RegExp, taken: Set<RawSection>): RawSection | null => {
    const match = sections.find((item) => !taken.has(item) && pattern.test(item.cleanTitle));
    if (match) taken.add(match);
    return match ?? null;
  };

  const frontChapterIds = new Set<string>();
  const consumed = new Set<number>();
  for (let i = 0; i < preambleEnd; i += 1) consumed.add(i);

  let planWay: readonly PlanWayStep[] | null = null;
  let reportOutcome = "";
  let rcaChain: readonly RcaChainStep[] | null = null;
  let plan: PlanGlance | null = null;
  let report: ReportGlance | null = null;
  let rca: RcaGlance | null = null;
  let brief: BriefGlance | null = null;

  if (type === "plans") {
    const taken = new Set<RawSection>();
    const goalsRaw = pickSection(/^goals?$/i, taken);
    const nonGoalsRaw = pickSection(/^non-goals?$/i, taken);
    const tasksRaw = pickSection(/^(tasks|steps)$/i, taken);
    const progress = checklistProgress(doc);
    planWay = buildPlanWay(doc, progress, planApproved);
    for (const raw of [goalsRaw, nonGoalsRaw, tasksRaw]) {
      if (raw?.chapterId) frontChapterIds.add(raw.chapterId);
      markRange(consumed, raw);
    }
    plan = {
      goals: goalsRaw ? toSectionSlice(goalsRaw, nodes, blocks, suppressedIndices) : null,
      nonGoals: nonGoalsRaw ? toSectionSlice(nonGoalsRaw, nodes, blocks, suppressedIndices) : null,
      tasks: tasksRaw ? toSectionSlice(tasksRaw, nodes, blocks, suppressedIndices) : null,
      progress,
    };
  } else if (type === "reports") {
    const taken = new Set<RawSection>();
    const summaryRaw = pickSection(/^(summary|bottom line|what broke)$/i, taken);
    const findingsRaw = pickSection(/^(findings|root causes?|causes)$/i, taken);
    const fixRaw = pickSection(/^(fix order|fix plan|what to repair first)$/i, taken);
    const evidenceRaw = pickSection(/^evidence$/i, taken);

    const summary = summaryRaw ? toSectionSlice(summaryRaw, nodes, blocks, suppressedIndices) : null;
    const shortItems = extractReportShortItems(summary);
    const findings = findingsRaw ? splitIntoSubsections(findingsRaw, nodes, blocks, suppressedIndices) : null;
    const fixOrder = fixRaw ? toSectionSlice(fixRaw, nodes, blocks, suppressedIndices) : null;
    const evidence = evidenceRaw ? toSectionSlice(evidenceRaw, nodes, blocks, suppressedIndices) : null;

    reportOutcome = extractReportOutcome(bottomLine, summary, shortItems);
    const metrics: ReportMetric[] = [
      { count: findings ? findings.items.length : 0, label: "findings" },
      { count: fixOrder ? countListItems(fixOrder.body) : 0, label: "fixes, in order" },
      { count: evidence ? countTableDataRows(evidence.body) : 0, label: "pieces of evidence" },
    ].filter((item) => item.count > 0);

    if (summaryRaw?.chapterId) frontChapterIds.add(summaryRaw.chapterId);
    markRange(consumed, summaryRaw);
    if (!paged) {
      markRange(consumed, findingsRaw);
      markRange(consumed, fixRaw);
      markRange(consumed, evidenceRaw);
    }

    report = { metrics, summary, shortItems, findings, fixOrder, evidence };
  } else if (type === "rcas") {
    const taken = new Set<RawSection>();
    const impactRaw = pickSection(/^(impact|what broke|what .* sees|where it shows|symptoms?)$/i, taken);
    const causesRaw = pickSection(/^(root causes?|causes?|why)$/i, taken);
    const fixRaw = pickSection(/^(fix|fix and prevention|repair|remediation|resolution)$/i, taken);
    const verifyRaw = pickSection(/^(verification|proof|how we know)$/i, taken);

    rcaChain = [
      { label: "What happened", chapterId: impactRaw?.chapterId ?? null, headingLine: impactRaw?.headingLine ?? null },
      { label: "Why", chapterId: causesRaw?.chapterId ?? null, headingLine: causesRaw?.headingLine ?? null },
      { label: "The repair", chapterId: fixRaw?.chapterId ?? null, headingLine: fixRaw?.headingLine ?? null },
      { label: "How we know", chapterId: verifyRaw?.chapterId ?? null, headingLine: verifyRaw?.headingLine ?? null },
    ];

    if (impactRaw?.chapterId) frontChapterIds.add(impactRaw.chapterId);
    markRange(consumed, impactRaw);
    if (!paged) {
      markRange(consumed, causesRaw);
      markRange(consumed, fixRaw);
      markRange(consumed, verifyRaw);
    }

    rca = {
      impact: impactRaw ? toSectionSlice(impactRaw, nodes, blocks, suppressedIndices) : null,
      causes: causesRaw ? splitIntoSubsections(causesRaw, nodes, blocks, suppressedIndices) : null,
      fix: fixRaw ? toSectionSlice(fixRaw, nodes, blocks, suppressedIndices) : null,
      verification: verifyRaw ? toSectionSlice(verifyRaw, nodes, blocks, suppressedIndices) : null,
    };
  } else if (type === "briefs") {
    const taken = new Set<RawSection>();
    const changedRaw = pickSection(/what changed|changed/i, taken);
    const todoRaw = pickSection(/what you need to do|need to do|action/i, taken);
    markRange(consumed, changedRaw);
    markRange(consumed, todoRaw);
    brief = {
      whatChanged: changedRaw ? toSectionSlice(changedRaw, nodes, blocks, suppressedIndices) : null,
      todo: todoRaw ? toSectionSlice(todoRaw, nodes, blocks, suppressedIndices) : null,
    };
  }

  const documentChapters = entries.filter((entry) => !entry.parentId);
  const remainingSlices = collectRemainingSlices(nodes, blocks, consumed, suppressedIndices);

  const hasGlance = Boolean(
    preamble.nodes.length ||
      (plan && (plan.goals || plan.nonGoals || plan.tasks)) ||
      (report && (report.metrics.length || report.summary)) ||
      (rca && rca.impact) ||
      (brief && (brief.whatChanged || brief.todo)) ||
      (type === "documents" && documentChapters.length > 2),
  );

  return {
    type,
    typeLabel,
    readingMinutes,
    bottomLine,
    bottomLineBlock: componentIndex !== null && suppressedIndices.has(componentIndex) ? blocks[componentIndex] ?? null : null,
    suppressedIndices,
    planWay,
    reportOutcome,
    rcaChain,
    frontChapterIds,
    hasGlance,
    preamble,
    plan,
    report,
    rca,
    brief,
    documentChapters,
    remainingSlices,
  };
}
