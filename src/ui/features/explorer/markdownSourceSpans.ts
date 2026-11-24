// Which source lines each rendered Markdown block came from, for comments
// placed in the Files reader (crit's model: comments live on source lines).
import { parseMarkdownIntoBlocks } from "streamdown";
import { Lexer, type Token } from "marked";
import type { CommentFileBlockKind } from "@/ports/comments/CommentsPort";

export type MarkdownSourceSpan = {
  /** The block's markdown exactly as the renderer receives it. */
  content: string;
  start: number;
  end: number;
  kind: CommentFileBlockKind;
  /**
   * The document line of `content`'s first line (it may be blank): a line
   * the renderer numbers within the block is `origin + line - 1` here.
   */
  origin: number;
} | null;

function blockKind(body: string): CommentFileBlockKind {
  if (/^\s*\$\$/.test(body)) return "math";
  let tokens: Token[];
  try {
    tokens = Lexer.lex(body, { gfm: true });
  } catch {
    return "block";
  }
  const token = tokens.find((candidate) => candidate.type !== "space");
  switch (token?.type) {
    case "heading":
      return "heading";
    case "code":
      return "code";
    case "table":
      return "table";
    case "list":
      return "list";
    case "blockquote":
      return "blockquote";
    case "hr":
      return "rule";
    case "html":
      return "html";
    case "paragraph": {
      const inline = (token as { tokens?: Token[] }).tokens ?? [];
      const visible = inline.filter((part) => !(part.type === "text" && !part.raw.trim()));
      return visible.length > 0 && visible.every((part) => part.type === "image") ? "image" : "paragraph";
    }
    default:
      return "block";
  }
}

/**
 * Each block's source lines: the renderer splits the document into
 * contiguous blocks, so a block starts where the previous one ended. Blank
 * blocks carry no span. Linking bare paths never adds or removes a line.
 */
export function markdownSourceSpans(markdown: string): MarkdownSourceSpan[] {
  let line = 1;
  return parseMarkdownIntoBlocks(markdown).map((content) => {
    const rows = content.split("\n");
    const first = rows.findIndex((row) => row.trim());
    let last = rows.length - 1;
    while (last >= 0 && !rows[last].trim()) last -= 1;
    const span = first < 0
      ? null
      : {
          content,
          start: line + first,
          end: line + last,
          kind: blockKind(rows.slice(first, last + 1).join("\n")),
          origin: line,
        };
    line += rows.length - 1;
    return span;
  });
}
