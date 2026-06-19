import { type ComponentProps } from "react";
import { Streamdown } from "streamdown";
import { ChatCodeBlock } from "./ChatCodeBlock";

export type AssistantMarkdownComponents =
  ComponentProps<typeof Streamdown>["components"];

export type StreamdownMarkdownProps = {
  components?: AssistantMarkdownComponents;
  content: string;
  plugins?: ComponentProps<typeof Streamdown>["plugins"];
};

const DEFAULT_MD_COMPONENTS: AssistantMarkdownComponents = {
  code: ChatCodeBlock,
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
  return (
    <Streamdown
      components={{ ...DEFAULT_MD_COMPONENTS, ...components }}
      controls={false}
      plugins={plugins}
    >
      {content}
    </Streamdown>
  );
}
