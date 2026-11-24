import { type ComponentProps, useSyncExternalStore } from "react";
import { defaultRemarkPlugins, Streamdown } from "streamdown";
import { ReferenceLink } from "@/ui/features/references/ReferenceLink";
import {
  referenceFromHref,
  referenceKindsRevision,
  remarkReferences,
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
  /** A code span that is exactly a file path links (documents). Chat keeps it literal. */
  referencePathsInCode?: boolean;
};

type RemarkPlugins = NonNullable<ComponentProps<typeof Streamdown>["remarkPlugins"]>;

// References are found on the parsed tree, after GFM: prose text and exact
// code spans only, so the source bytes of URLs, links and code never change.
// Stable lists, so Streamdown's per-block memo holds.
const REMARK_PLUGINS: Record<"chat" | "document", RemarkPlugins> = {
  chat: [...Object.values(defaultRemarkPlugins), [remarkReferences, { pathsInCode: false }]] as RemarkPlugins,
  document: [...Object.values(defaultRemarkPlugins), [remarkReferences, { pathsInCode: true }]] as RemarkPlugins,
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
  referencePathsInCode,
}: StreamdownMarkdownProps) {
  const markdownContent = linkifyBareLocalFilePaths(content);
  // Streamdown's memo does not compare plugins: a change of registered kinds
  // (rare: a plugin activating) renders the text afresh.
  const kindsRevision = useSyncExternalStore(subscribeReferenceKinds, referenceKindsRevision, referenceKindsRevision);
  return (
    <Streamdown
      key={kindsRevision}
      components={{ ...DEFAULT_MD_COMPONENTS, ...components }}
      controls={false}
      plugins={plugins}
      remarkPlugins={REMARK_PLUGINS[referencePathsInCode ? "document" : "chat"]}
      {...(mode === undefined ? {} : { mode })}
      {...(parseIncompleteMarkdown === undefined ? {} : { parseIncompleteMarkdown })}
      {...(BlockComponent ? { BlockComponent } : {})}
    >
      {markdownContent}
    </Streamdown>
  );
}
