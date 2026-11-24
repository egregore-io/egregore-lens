// The reader's rendered Markdown with each top-level section marked by the
// source lines it came from, for file comments. Same renderer and look as the
// plain preview (the shared Streamdown surface); each section is wrapped in a
// plain element that carries `data-source-start`/`data-source-end` (1-based,
// inclusive) and `data-block-kind`. A wrapper without padding or border lets
// the section's own margins collapse exactly as before.
//
// A Markdown table row is one source line (GFM), so each rendered row also
// carries its line as `data-source-row`: the header row and every body row,
// never the delimiter (it renders nothing), in a list or a quote as well. The
// line comes from the renderer's own position of the row within its section,
// offset by the section's first line. An HTML table's rows are not marked.
import { createContext, useContext, useMemo, type ComponentProps } from "react";
import { Block, type BlockProps, type ExtraProps } from "streamdown";
import StreamdownMarkdown, {
  type AssistantMarkdownComponents,
} from "@/ui/features/chat/rendering/StreamdownMarkdown";
import { linkifyBareLocalFilePaths } from "@/ui/features/chat/rendering/MarkdownPathLink";
import { katexMathPlugin } from "@/ui/features/chat/rendering/katexMathPlugin";
import {
  BLOCK_KIND_ATTRIBUTE,
  SOURCE_END_ATTRIBUTE,
  SOURCE_ROW_ATTRIBUTE,
  SOURCE_START_ATTRIBUTE,
} from "@/ui/features/comments/fileComments";
import { markdownSourceSpans, type MarkdownSourceSpan } from "./markdownSourceSpans";

export { markdownSourceSpans } from "./markdownSourceSpans";

const Spans = createContext<readonly MarkdownSourceSpan[]>([]);
/** The section being rendered, for the lines of its table rows. */
const Section = createContext<NonNullable<MarkdownSourceSpan> | null>(null);

const HTML_ROW = /^<tr[\s>/]/i;

/** A rendered table row's document line, or null when it is not one Markdown row. */
function rowLine(section: NonNullable<MarkdownSourceSpan> | null, node: ExtraProps["node"]): number | null {
  const position = node?.position;
  if (!section || section.kind === "html" || !position || position.start.line !== position.end.line) return null;
  const offset = position.start.offset;
  if (typeof offset === "number" && HTML_ROW.test(section.content.slice(offset))) return null;
  const line = section.origin + position.start.line - 1;
  return line >= section.start && line <= section.end ? line : null;
}

function SourceRow({ node, children, ...props }: ComponentProps<"tr"> & ExtraProps) {
  const line = rowLine(useContext(Section), node);
  return (
    <tr
      data-streamdown="table-row"
      {...props}
      {...(line === null ? {} : { [SOURCE_ROW_ATTRIBUTE]: line })}
    >
      {children}
    </tr>
  );
}

const ROW_COMPONENTS: AssistantMarkdownComponents = { tr: SourceRow };

function SourceSection(props: BlockProps) {
  const span = useContext(Spans)[props.index];
  const rendered = <Block {...props} />;
  if (!span || span.content !== props.content) return rendered;
  return (
    <div
      className="lens-source-block"
      {...{
        [SOURCE_START_ATTRIBUTE]: span.start,
        [SOURCE_END_ATTRIBUTE]: span.end,
        [BLOCK_KIND_ATTRIBUTE]: span.kind,
      }}
    >
      <Section.Provider value={span}>{rendered}</Section.Provider>
    </div>
  );
}

export function SourceMappedMarkdown({ markdown }: { markdown: string }) {
  const spans = useMemo(() => markdownSourceSpans(linkifyBareLocalFilePaths(markdown)), [markdown]);
  return (
    <Spans.Provider value={spans}>
      <StreamdownMarkdown
        content={markdown}
        parseIncompleteMarkdown={false}
        BlockComponent={SourceSection}
        components={ROW_COMPONENTS}
        plugins={{ math: katexMathPlugin }}
      />
    </Spans.Provider>
  );
}
