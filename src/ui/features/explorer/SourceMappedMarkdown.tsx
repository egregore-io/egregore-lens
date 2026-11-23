// The reader's rendered Markdown with each top-level block marked by the
// source lines it came from, for file comments. Same renderer and look as the
// plain preview (the shared Streamdown surface); each block is wrapped in a
// plain block element that carries `data-source-start`/`data-source-end`
// (1-based, inclusive) and `data-block-kind`. A wrapper without padding or
// border lets the block's own margins collapse exactly as before.
import { createContext, useContext, useMemo } from "react";
import { Block, parseMarkdownIntoBlocks, type BlockProps } from "streamdown";
import { Lexer, type Token } from "marked";
import StreamdownMarkdown from "@/ui/features/chat/rendering/StreamdownMarkdown";
import { linkifyBareLocalFilePaths } from "@/ui/features/chat/rendering/MarkdownPathLink";
import { katexMathPlugin } from "@/ui/features/chat/rendering/katexMathPlugin";
import type { CommentFileBlockKind } from "@/ports/comments/CommentsPort";
import {
  BLOCK_KIND_ATTRIBUTE,
  SOURCE_END_ATTRIBUTE,
  SOURCE_START_ATTRIBUTE,
} from "@/ui/features/comments/fileComments";

export type MarkdownSourceSpan = {
  /** The block's markdown exactly as the renderer receives it. */
  content: string;
  start: number;
  end: number;
  kind: CommentFileBlockKind;
} | null;

const Spans = createContext<readonly MarkdownSourceSpan[]>([]);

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
        };
    line += rows.length - 1;
    return span;
  });
}

function SourceBlock(props: BlockProps) {
  const span = useContext(Spans)[props.index];
  const block = <Block {...props} />;
  if (!span || span.content !== props.content) return block;
  return (
    <div
      className="lens-source-block"
      {...{
        [SOURCE_START_ATTRIBUTE]: span.start,
        [SOURCE_END_ATTRIBUTE]: span.end,
        [BLOCK_KIND_ATTRIBUTE]: span.kind,
      }}
    >
      {block}
    </div>
  );
}

export function SourceMappedMarkdown({ contents }: { contents: string }) {
  const spans = useMemo(() => markdownSourceSpans(linkifyBareLocalFilePaths(contents)), [contents]);
  return (
    <Spans.Provider value={spans}>
      <StreamdownMarkdown
        content={contents}
        parseIncompleteMarkdown={false}
        BlockComponent={SourceBlock}
        plugins={{ math: katexMathPlugin }}
      />
    </Spans.Provider>
  );
}
