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
  plugins?: ComponentProps<typeof Streamdown>["plugins"];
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
  plugins,
}: StreamdownMarkdownProps) {
  const markdownContent = linkifyBareLocalFilePaths(content);
  return (
    <Streamdown
      components={{ ...DEFAULT_MD_COMPONENTS, ...components }}
      controls={false}
      plugins={plugins}
    >
      {markdownContent}
    </Streamdown>
  );
}
