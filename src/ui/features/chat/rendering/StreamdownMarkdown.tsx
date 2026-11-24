import { type ComponentProps } from "react";
import { Streamdown } from "streamdown";
import { ChatCodeBlock } from "./ChatCodeBlock";
import { ChatMarkdownTable } from "./ChatMarkdownTable";
import {
  linkifyBareLocalFilePaths,
  MarkdownPathLink,
} from "./MarkdownPathLink";

export type AssistantMarkdownComponents =
  ComponentProps<typeof Streamdown>["components"];

export type StreamdownMarkdownProps = {
  components?: AssistantMarkdownComponents;
  content: string;
  mode?: ComponentProps<typeof Streamdown>["mode"];
  plugins?: ComponentProps<typeof Streamdown>["plugins"];
  /** `false` for complete documents: no incomplete-markdown repair, so blocks are the source verbatim. */
  parseIncompleteMarkdown?: boolean;
  /** Wraps each rendered section (the Files reader maps them to source lines). */
  BlockComponent?: ComponentProps<typeof Streamdown>["BlockComponent"];
};

const DEFAULT_MD_COMPONENTS: AssistantMarkdownComponents = {
  a: MarkdownPathLink,
  code: ChatCodeBlock,
  table: ChatMarkdownTable,
  inlineCode({ children, className, node, ...props }) {
    void node;
    return (
      <code className={className} {...props}>
        {children}
      </code>
    );
  },
  strong({ children, className, node, ...props }) {
    void node;
    return (
      <strong className={className} {...props}>
        {children}
      </strong>
    );
  },
};

export default function StreamdownMarkdown({
  components,
  content,
  mode,
  plugins,
  parseIncompleteMarkdown,
  BlockComponent,
}: StreamdownMarkdownProps) {
  const markdownContent = linkifyBareLocalFilePaths(content);
  return (
    <Streamdown
      components={{ ...DEFAULT_MD_COMPONENTS, ...components }}
      controls={false}
      plugins={plugins}
      {...(mode === undefined ? {} : { mode })}
      {...(parseIncompleteMarkdown === undefined ? {} : { parseIncompleteMarkdown })}
      {...(BlockComponent ? { BlockComponent } : {})}
    >
      {markdownContent}
    </Streamdown>
  );
}
