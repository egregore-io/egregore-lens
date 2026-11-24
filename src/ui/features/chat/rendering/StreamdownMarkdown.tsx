import { type ComponentProps, type ComponentType, createElement, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { defaultRemarkPlugins, Streamdown } from "streamdown";
import { useLensRuntimeOptional } from "@/runtime";
import { ReferenceBudget, useReferenceSlot } from "@/ui/features/references/ReferenceBudget";
import { ReferenceLink } from "@/ui/features/references/ReferenceLink";
import {
  HOME_PATH_HREF,
  referenceMark,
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

type AnchorProps = ComponentProps<typeof MarkdownPathLink>;

/**
 * A link: one the references plugin made counts in its row's budget (live
 * while granted, else its plain text); an author's own link is as before.
 */
function ReferenceAwareLink(props: AnchorProps) {
  if (referenceMark(props.title)) return <BudgetedReference {...props} />;
  return <MarkdownPathLink {...props} />;
}

// A caller's own link renderer (the concierge, the wiki) gets the author's
// links only: a generated reference is handled BEFORE it, in the budget.
const withGenerated = new WeakMap<object, ComponentType<AnchorProps>>();

function generatedFirst(caller: ComponentType<AnchorProps>): ComponentType<AnchorProps> {
  let wrapped = withGenerated.get(caller);
  if (!wrapped) {
    wrapped = function CallerLinkAfterReferences(props: AnchorProps) {
      if (referenceMark(props.title)) return <BudgetedReference {...props} />;
      return createElement(caller, props);
    };
    withGenerated.set(caller, wrapped);
  }
  return wrapped;
}

function BudgetedReference({ href, children, title: _mark, ...anchor }: AnchorProps) {
  const [live, place] = useReferenceSlot<HTMLSpanElement>();
  void _mark;
  if (!live) return <span ref={place} className="lens-ref-plain">{children}</span>;
  const reference = referenceFromHref(href);
  let link;
  if (reference && reference.kind !== "path") link = <ReferenceLink reference={reference}>{children}</ReferenceLink>;
  else if (href?.startsWith(HOME_PATH_HREF)) link = <HomePathLink path={href.slice(HOME_PATH_HREF.length)}>{children}</HomePathLink>;
  else link = <MarkdownPathLink {...anchor} href={href}>{children}</MarkdownPathLink>;
  return <span ref={place} className="lens-ref-slot">{link}</span>;
}

// The user's home, read once PER RUNTIME (a replaced runtime reads its own), for `~/` paths.
const homes = new WeakMap<object, Promise<string | null>>();

/** A `~/` path opens as the absolute path under the user's home; plain until that is known. */
function HomePathLink({ path, children }: { path: string; children: AnchorProps["children"] }) {
  const runtime = useLensRuntimeOptional();
  const [root, setRoot] = useState<string | null>(null);
  useEffect(() => {
    // Plain until THIS runtime answers; plain when it cannot.
    setRoot(null);
    const read = runtime?.workspace?.getUserHomePath;
    if (!read) return;
    let live = true;
    const workspace = runtime!.workspace as object;
    let home = homes.get(workspace);
    if (!home) {
      home = read().catch(() => null);
      homes.set(workspace, home);
    }
    void home.then((value) => { if (live) setRoot(value ? value.replace(/\/+$/, "") : null); });
    return () => { live = false; };
  }, [runtime]);
  if (!root) return <>{children}</>;
  return <MarkdownPathLink href={`${root}/${path}`}>{children}</MarkdownPathLink>;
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
  /** Kept for callers; a code span that is exactly a path links everywhere now. */
  referencePathsInCode?: boolean;
};

type RemarkPlugins = NonNullable<ComponentProps<typeof Streamdown>["remarkPlugins"]>;

// References are found on the parsed tree, after GFM: prose text and exact
// code spans only, so the source bytes of URLs, links and code never change.
// A stable list, so Streamdown's per-block memo holds. The cap is not here:
// it is the row's budget, at the output (ReferenceBudget).
const REMARK_PLUGINS = [...Object.values(defaultRemarkPlugins), [remarkReferences, { pathsInCode: true }]] as RemarkPlugins;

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
  const markdownContent = linkifyBareLocalFilePaths(content);
  const merged = useMemo(() => {
    const caller = components?.a as ComponentType<AnchorProps> | string | undefined;
    return {
      ...DEFAULT_MD_COMPONENTS,
      ...components,
      a: caller && typeof caller !== "string" ? generatedFirst(caller) : ReferenceAwareLink,
    } as AssistantMarkdownComponents;
  }, [components]);
  // Streamdown's memo does not compare plugins: a change of registered kinds
  // (rare: a plugin activating) renders the text afresh.
  const kindsRevision = useSyncExternalStore(subscribeReferenceKinds, referenceKindsRevision, referenceKindsRevision);
  // Inside a chat row this opens nothing (the row's budget holds); alone, it is this text's budget.
  return (
    <ReferenceBudget>
      <Streamdown
        key={kindsRevision}
        components={merged}
        controls={false}
        plugins={plugins}
        remarkPlugins={REMARK_PLUGINS}
        {...(mode === undefined ? {} : { mode })}
        {...(parseIncompleteMarkdown === undefined ? {} : { parseIncompleteMarkdown })}
        {...(BlockComponent ? { BlockComponent } : {})}
      >
        {markdownContent}
      </Streamdown>
    </ReferenceBudget>
  );
}
