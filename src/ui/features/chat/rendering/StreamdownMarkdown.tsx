import { type ComponentProps, useMemo, useSyncExternalStore } from "react";
import { Streamdown } from "streamdown";
import { ReferenceLink } from "@/ui/features/references/ReferenceLink";
import {
  linkifyReferences,
  referenceFromHref,
  referenceKindsRevision,
  subscribeReferenceKinds,
} from "@/ui/features/references/references";
import { ChatCodeBlock } from "./ChatCodeBlock";
import { ChatMarkdownTable } from "./ChatMarkdownTable";
import {
  linkifyBareLocalFilePaths,
  MarkdownPathLink,
} from "./MarkdownPathLink";

/** A link: a reference (a ticket, a registered kind) opens through its kind; a path or URL as before. */
function ReferenceAwareLink(props: ComponentProps<typeof MarkdownPathLink>) {
  const reference = referenceFromHref(props.href);
  if (reference && reference.kind !== "path") {
    return <ReferenceLink reference={reference}>{props.children}</ReferenceLink>;
  }
  return <MarkdownPathLink {...props} />;
}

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
  a: ReferenceAwareLink,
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
  // References (tickets and registered kinds) become links once per text and
  // per registry change; paths are linked first, so their links are kept.
  const kindsRevision = useSyncExternalStore(subscribeReferenceKinds, referenceKindsRevision, referenceKindsRevision);
  const markdownContent = useMemo(
    // Chat keeps a path inside a code span literal (a ticket there still links).
    () => linkifyReferences(linkifyBareLocalFilePaths(content), { pathsInCode: false }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [content, kindsRevision],
  );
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
