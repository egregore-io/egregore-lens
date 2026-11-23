// The reader's rendered Markdown with each top-level section marked by the
// source lines it came from, for file comments. Same renderer and look as the
// plain preview (the shared Streamdown surface); each section is wrapped in a
// plain element that carries `data-source-start`/`data-source-end` (1-based,
// inclusive) and `data-block-kind`. A wrapper without padding or border lets
// the section's own margins collapse exactly as before.
import { createContext, useContext, useMemo } from "react";
import { Block, type BlockProps } from "streamdown";
import StreamdownMarkdown from "@/ui/features/chat/rendering/StreamdownMarkdown";
import { linkifyBareLocalFilePaths } from "@/ui/features/chat/rendering/MarkdownPathLink";
import { katexMathPlugin } from "@/ui/features/chat/rendering/katexMathPlugin";
import {
  BLOCK_KIND_ATTRIBUTE,
  SOURCE_END_ATTRIBUTE,
  SOURCE_START_ATTRIBUTE,
} from "@/ui/features/comments/fileComments";
import { markdownSourceSpans, type MarkdownSourceSpan } from "./markdownSourceSpans";

export { markdownSourceSpans } from "./markdownSourceSpans";

const Spans = createContext<readonly MarkdownSourceSpan[]>([]);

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
      {rendered}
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
        plugins={{ math: katexMathPlugin }}
      />
    </Spans.Provider>
  );
}
