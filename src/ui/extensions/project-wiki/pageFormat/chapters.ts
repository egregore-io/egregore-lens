import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmTable } from "micromark-extension-gfm-table";
import { gfmTableFromMarkdown } from "mdast-util-gfm-table";
import type { PhrasingContent } from "mdast";
import type { PageNode } from "./types";

export type Chapter = {
  id: string;
  slug: string;
  title: string;
  label: string;
  number: string;
  parentId?: string;
  preview?: string;
  depth: number;
  line: number;
  start: number;
  end: number;
};

function label(tokens: PhrasingContent[]): string {
  return tokens.map(t => "children" in t ? label(t.children)
    : t.type === "image" ? t.alt ?? "" : "value" in t ? t.value : "").join("");
}

/** Derive a reading projection. File lines and page components remain native comment targets. */
export function pageChapters(original: PageNode[]) {
  const intact = { nodes: original, entries: [] as Chapter[], paged: false };
  const nodes: PageNode[] = [];
  const entries: Chapter[] = [];
  const occurrences = new Map<string, number>();
  const usedSlugs = new Set<string>();
  let characters = 0;
  let definitions = false;
  for (const node of original) {
    if (node.type !== "markdown" || !/(?:^|\n) {0,3}(?:#{1,6}[ \t]|[-=]+[ \t]*(?:\n|$))/.test(node.markdown)) {
      nodes.push(node);
      if (node.type === "markdown") characters += node.markdown.length;
      continue;
    }
    const md = node.markdown;
    characters += md.length;
    const ast = fromMarkdown(md, { extensions: [gfmTable()], mdastExtensions: [gfmTableFromMarkdown()] });
    const lines = md.split("\n");
    let from = 0;
    function emit(to: number) {
      let end = to;
      while (end > from && !lines[end - 1].trim()) end--;
      if (end > from) nodes.push({
        type: "markdown",
        markdown: lines.slice(from, end).join("\n"),
        range: { startLine: node.range.startLine + from, endLine: node.range.startLine + end - 1 },
      });
      from = to;
    }
    for (const block of ast.children) {
      if (block.type === "definition") definitions = true;
      if (block.type !== "heading") {
        // Reuse the parsed prose without mounting interactive blocks or comment anchors twice.
        const entry = entries.at(-1);
        if (entry && !entry.preview) {
          const first = block.type === "list" ? block.children[0]?.children[0]
            : block.type === "blockquote" ? block.children[0] : block;
          if (first?.type === "paragraph") {
            const text = label(first.children).replace(/\s+/g, " ").trim();
            const chars = Array.from(text);
            entry.preview = chars.length <= 240 ? text
              : chars.slice(0, 240).join("").replace(/\s+\S*$/, "") + "…";
          }
        }
        continue;
      }
      if (!block.position) continue;
      const title = label(block.children).trim();
      if (!title) continue;
      const offset = block.position.start.line - 1;
      emit(offset);
      const name = title.normalize("NFC").toLowerCase().replace(/\s+/g, " ");
      const count = (occurrences.get(name) ?? 0) + 1;
      occurrences.set(name, count);
      const base = name.replace(/[^\p{L}\p{N}\p{M} _-]/gu, "").replace(/ /g, "-") || "section";
      let suffix = count - 1;
      let slug = suffix ? base + "-" + suffix : base;
      while (usedSlugs.has(slug)) slug = base + "-" + (++suffix);
      usedSlugs.add(slug);
      const prefix = title.match(/^(\d+(?:\.\d+)*)(?:[.):]|[ ]+[–—-])\s+(.+)$/);
      entries.push({ id: JSON.stringify([name, count]), slug, title, depth: block.depth,
        number: prefix?.[1] ?? "", label: prefix?.[2] ?? title,
        line: node.range.startLine + offset, start: nodes.length, end: 0 });
    }
    emit(lines.length);
  }
  // Splitting a Markdown reference definition from its link would lose the link.
  if (entries.length < 2 || definitions) return intact;
  // Preserve original headings for anchors, including skipped heading levels.
  const path: Chapter[] = [];
  const groups = new Map<string | undefined, Chapter[]>();
  for (const entry of entries) {
    while (path.length && path[path.length - 1].depth >= entry.depth) path.pop();
    entry.parentId = path[path.length - 1]?.id;
    path.push(entry);
    const siblings = groups.get(entry.parentId);
    if (siblings) siblings.push(entry);
    else groups.set(entry.parentId, [entry]);
  }
  const byId = new Map(entries.map(entry => [entry.id, entry]));
  const separate = new Set<string>();
  for (const [parentId, siblings] of groups) {
    const parent = parentId && byId.get(parentId);
    const numbered = siblings.some(entry => entry.number);
    siblings.forEach((entry, index) => {
      if (!numbered) entry.number = (parent && parent.number ? parent.number + "." : "") + (index + 1);
      if (!parent || (siblings.length > 1 && characters >= 4000 && !parent.parentId)) {
        separate.add(entry.id);
      }
    });
  }
  const boundaries = entries.filter(entry => separate.has(entry.id));
  for (let i = 0; i < boundaries.length; i++) {
    const start = i === 0 ? 0 : boundaries[i].start;
    const end = boundaries[i + 1]?.start ?? nodes.length;
    boundaries[i].start = start;
    boundaries[i].end = end;
  }
  let at = 0;
  for (const entry of entries) {
    if (boundaries[at + 1] && entry.start >= boundaries[at + 1].start) at++;
    entry.start = boundaries[at].start;
    entry.end = boundaries[at].end;
  }
  return { nodes, entries, paged: boundaries.length > 1 && characters >= 4000 };
}
