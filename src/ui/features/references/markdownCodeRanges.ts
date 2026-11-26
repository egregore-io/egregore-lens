import { fromMarkdown } from "mdast-util-from-markdown";

type SourceRange = { start: number; end: number; code?: string };
type MarkdownNode = ReturnType<typeof fromMarkdown> | ReturnType<typeof fromMarkdown>["children"][number];

/** Preserve CommonMark delimiters and opaque blocks when a plain-text surface handles inline code. */
export function markdownCodeRanges(text: string): SourceRange[] {
  if (!text.includes("`") && !text.includes("~~~")) return [];
  const ranges: SourceRange[] = [];
  function visit(node: MarkdownNode) {
    const { type, position } = node;
    if (type === "inlineCode" || type === "code" || type === "link" || type === "linkReference" ||
        type === "image" || type === "imageReference" || type === "definition") {
      const start = position?.start.offset;
      const end = position?.end.offset;
      if (start !== undefined && end !== undefined) {
        ranges.push({ start, end, ...(type === "inlineCode" ? { code: node.value } : {}) });
      }
    } else if ("children" in node) {
      for (const child of node.children) visit(child);
    }
  }
  visit(fromMarkdown(text));
  return ranges;
}
