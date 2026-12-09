import { type ComponentProps, type ComponentType, createElement, useCallback, useDeferredValue, useMemo, useSyncExternalStore } from "react";
import type { Root } from "hast";
import { visit } from "unist-util-visit";
import { defaultRehypePlugins, defaultRemarkPlugins, Streamdown } from "streamdown";
import { ReferenceBudget, useReferenceSlot } from "@/ui/features/references/ReferenceBudget";
import { ReferenceAnchor } from "@/ui/features/references/ReferenceLink";
import { useReferenceScope } from "@/ui/features/references/ReferenceScope";
import {
  isHomePath,
  OPEN_CODE_MARK,
  referenceMark,
  referenceFromHref,
  referenceKindsRevision,
  remarkReferences,
  resolveScopedReference,
  subscribeReferenceKinds,
  subscribeScopedReferences,
} from "@/ui/features/references/references";
import { remarkDiscussionBreaks } from "./remarkDiscussionBreaks";
import { ChatCodeBlock } from "./ChatCodeBlock";
import { ChatMarkdownTable } from "./ChatMarkdownTable";
import { OperatorShellFence, remarkOperatorShellFences, type OperatorChatRunScope } from "./operatorCodeRun";
import {
  decodeGeneratedTrailingPunct,
  linkifyBareLocalFilePaths,
  MarkdownLinkOptionsContext,
  MarkdownPathLink,
  resolveDocumentRelativeHref,
  sanitizeTrailingPathPunctuation,
  type MarkdownWebLinkTarget,
} from "./MarkdownPathLink";

type AnchorProps = ComponentProps<typeof MarkdownPathLink> & {
  "data-lens-generated-punct"?: string;
};

/**
 * A link: one the references plugin made counts in its row's budget (live
 * while granted, else its plain text); an author's own link is as before.
 */
function ReferenceAwareLink({
  "data-lens-generated-punct": rawGeneratedPunct,
  "data-trailing-punct": _ignoredTrailingPunct,
  ...props
}: AnchorProps) {
  void _ignoredTrailingPunct;
  const trailingPunct = decodeGeneratedTrailingPunct(rawGeneratedPunct);
  const nextProps = trailingPunct ? { ...props, "data-trailing-punct": trailingPunct } : props;
  if (referenceMark(props.title) === "bare-agent") return <BareCodeAgentLink {...nextProps} />;
  if (referenceMark(props.title)) return <BudgetedReference {...nextProps} />;
  return <MarkdownPathLink {...nextProps} />;
}

function BareCodeAgentLink(props: AnchorProps) {
  const scope = useReferenceScope();
  const ref = useMemo(() => referenceFromHref(props.href), [props.href]);
  const readResolved = useCallback(
    () => Boolean(ref && resolveScopedReference(ref, scope)),
    [ref, scope],
  );
  const resolved = useSyncExternalStore(subscribeScopedReferences, readResolved, readResolved);
  if (!resolved) return <>{props.children}</>;
  return <BudgetedReference {...props} />;
}

// A caller's own link renderer (the concierge, the wiki) gets the author's
// links only: a generated reference is handled BEFORE it, in the budget.
const withGenerated = new WeakMap<object, ComponentType<AnchorProps>>();

function generatedFirst(caller: ComponentType<AnchorProps>): ComponentType<AnchorProps> {
  let wrapped = withGenerated.get(caller);
  if (!wrapped) {
    wrapped = function CallerLinkAfterReferences({
      "data-lens-generated-punct": rawGeneratedPunct,
      "data-trailing-punct": _ignoredTrailingPunct,
      ...callerProps
    }: AnchorProps) {
      void _ignoredTrailingPunct;
      if (referenceMark(callerProps.title)) {
        return (
          <ReferenceAwareLink
            {...callerProps}
            {...(rawGeneratedPunct !== undefined ? { "data-lens-generated-punct": rawGeneratedPunct } : {})}
          />
        );
      }
      const trailingPunct = decodeGeneratedTrailingPunct(rawGeneratedPunct);
      const rendered = createElement(caller, callerProps);
      return trailingPunct ? (
        <>
          {rendered}
          {trailingPunct}
        </>
      ) : (
        rendered
      );
    };
    withGenerated.set(caller, wrapped);
  }
  return wrapped;
}

function BudgetedReference({ href, children, title, ...anchor }: AnchorProps) {
  const [live, place] = useReferenceSlot<HTMLSpanElement>();
  const { "data-lens-generated-punct": rawGeneratedPunct, ...restAnchor } = anchor;
  const trailingPunct =
    decodeGeneratedTrailingPunct(rawGeneratedPunct) ??
    sanitizeTrailingPathPunctuation(restAnchor["data-trailing-punct"]);
  if (!live) {
    return (
      <>
        <span ref={place} className="lens-ref-plain">{children}</span>
        {trailingPunct}
      </>
    );
  }
  const reference = referenceFromHref(href);
  let link;
  // An absolute path or a web link keeps the anchor it was parsed as; every
  // other reference (a `~/` path, a local address, an id) is drawn by its kind.
  if (reference && (reference.kind !== "path" || isHomePath(reference))) {
    const written = referenceMark(title) === "bare-agent" ? { ...reference, text: reference.value } : reference;
    link = <ReferenceAnchor reference={written} trailingPunct={trailingPunct}>{children}</ReferenceAnchor>;
  } else {
    link = (
      <MarkdownPathLink
        {...restAnchor}
        href={href}
        {...(trailingPunct ? { "data-trailing-punct": trailingPunct } : {})}
      >
        {children}
      </MarkdownPathLink>
    );
  }
  return <span ref={place} className="lens-ref-slot">{link}</span>;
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
  /** Only ChatTurn's settled assistant body in a bound operator transcript sets this. */
  operatorCodeRun?: OperatorChatRunScope | null;
  /** Wraps each rendered section (the Files reader maps them to source lines). */
  BlockComponent?: ComponentProps<typeof Streamdown>["BlockComponent"];
  /** Kept for callers; a code span that is exactly a path links everywhere now. */
  referencePathsInCode?: boolean;
  /** Display raw HTML literally. Discussions can also admit a plain <br> as a line break. */
  htmlAsText?: boolean | "allow-br";
  /** Relative destinations have no document base on this surface. */
  relativeLinksAsText?: boolean;
  /** Absolute path of the Markdown file being previewed, for resolving relative file links. */
  documentPath?: string | null;
  /** Where http(s) links open on click ("in-app" for chat, "external" for Markdown file preview). */
  webLinkTarget?: MarkdownWebLinkTarget;
};

type RemarkPlugins = NonNullable<ComponentProps<typeof Streamdown>["remarkPlugins"]>;
type RehypePlugins = NonNullable<ComponentProps<typeof Streamdown>["rehypePlugins"]>;

// Before hardening can normalize "./images/1.png" to "/images/1.png", retain
// the author's label as text. Resolved reference-style links arrive here too.
function plainRelativeLinks() {
  return (tree: Root) => visit(tree, "element", (node) => {
    if (node.tagName !== "a") return;
    const href = node.properties.href;
    if (typeof href !== "string" || !href || /^(?:[a-z][a-z0-9+.-]*:|[/?#])/i.test(href)) return;
    node.tagName = "span";
    node.properties = {};
  });
}

function rehypeResolveDocumentLinks(options?: { documentPath?: string | null }) {
  const documentPath = options?.documentPath;
  return (tree: Root) => {
    if (!documentPath || !documentPath.startsWith("/")) return;
    visit(tree, "element", (node) => {
      if (node.tagName !== "a") return;
      const href = node.properties?.href;
      if (typeof href !== "string") return;
      const resolved = resolveDocumentRelativeHref(href, documentPath);
      if (resolved) {
        node.properties.href = resolved;
      }
    });
  };
}

function preserveSameDocumentHashLinks() {
  return (tree: Root) => {
    visit(tree, "element", (node) => {
      if (node.tagName !== "a") return;
      const href = node.properties?.href;
      if (typeof href === "string" && href.trim().startsWith("#")) {
        delete node.properties.target;
        delete node.properties.rel;
      }
    });
  };
}

function sanitizeWithTrailingPunct(): RehypePlugins[number] {
  const sanitize = defaultRehypePlugins.sanitize;
  if (!Array.isArray(sanitize)) return sanitize;
  const [plugin, schema] = sanitize as [unknown, { attributes?: Record<string, unknown[]> } & Record<string, unknown>];
  return [
    plugin,
    {
      ...schema,
      attributes: {
        ...schema.attributes,
        a: [...(schema.attributes?.a ?? []), "dataLensGeneratedPunct"],
        code: [...(schema.attributes?.code ?? []), "dataLensShellFence"],
      },
    },
  ] as RehypePlugins[number];
}

const SANITIZE_PLUGIN = sanitizeWithTrailingPunct();
// Without the raw-HTML pass, an HTML node in the source is drawn as its text;
// links and images are still hardened.
const HTML_AS_TEXT_REHYPE = [defaultRehypePlugins.harden, preserveSameDocumentHashLinks] as RehypePlugins;
const DEFAULT_REHYPE_PLUGINS = [
  defaultRehypePlugins.raw,
  SANITIZE_PLUGIN,
  defaultRehypePlugins.harden,
  preserveSameDocumentHashLinks,
] as RehypePlugins;
const PLAIN_LINKS_REHYPE = [plainRelativeLinks, ...DEFAULT_REHYPE_PLUGINS] as RehypePlugins;
const PLAIN_LINKS_HTML_AS_TEXT_REHYPE = [plainRelativeLinks, ...HTML_AS_TEXT_REHYPE] as RehypePlugins;

// References are found on the parsed tree, after GFM: prose text and inline
// code spans only, so the source bytes of URLs, links and code never change.
// A stable list, so Streamdown's per-block memo holds. The cap is not here:
// it is the row's budget, at the output (ReferenceBudget).
const REMARK_PLUGINS = [...Object.values(defaultRemarkPlugins), [remarkReferences, { pathsInCode: true, barePaths: true }]] as RemarkPlugins;

const DISCUSSION_PLUGINS: RemarkPlugins = [remarkDiscussionBreaks, ...REMARK_PLUGINS];

// While a message streams, the repair step closes an open inline code span,
// so a half-written `T-242 r4` is drawn as the code span `T-24`. Around its
// inline-code handler (priority 50) these mark such a span for the references plugin, so
// nothing in it links until the author closes it: just before, a mark goes at
// the end (whitespace to the repair's tests, so its decisions do not change);
// just after, it stays only where a closing backtick was added after it.
// Text that already ends in a backtick has no open span to mark.
const OPEN_CODE_CLOSED = `${OPEN_CODE_MARK}\``;
const REMEND_OPTIONS = {
  handlers: [
    {
      name: "lens-open-code-mark",
      priority: 49,
      handle: (text: string) => (text.endsWith("`") ? text : `${text}${OPEN_CODE_MARK}`),
    },
    {
      name: "lens-open-code-settle",
      priority: 51,
      handle: (text: string) =>
        text.endsWith(OPEN_CODE_CLOSED) || !text.endsWith(OPEN_CODE_MARK) ? text : text.slice(0, -OPEN_CODE_MARK.length),
    },
  ],
} satisfies ComponentProps<typeof Streamdown>["remend"];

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
  operatorCodeRun,
  BlockComponent,
  htmlAsText,
  relativeLinksAsText,
  documentPath,
  webLinkTarget,
}: StreamdownMarkdownProps) {
  const rehypePlugins = useMemo<RehypePlugins>(() => {
    if (relativeLinksAsText) {
      return htmlAsText ? PLAIN_LINKS_HTML_AS_TEXT_REHYPE : PLAIN_LINKS_REHYPE;
    }
    if (documentPath && documentPath.startsWith("/")) {
      const resolvePlugin: RehypePlugins[number] = [rehypeResolveDocumentLinks, { documentPath }];
      return htmlAsText
        ? [resolvePlugin, ...HTML_AS_TEXT_REHYPE]
        : [
            defaultRehypePlugins.raw,
            resolvePlugin,
            SANITIZE_PLUGIN,
            defaultRehypePlugins.harden,
            preserveSameDocumentHashLinks,
          ];
    }
    return htmlAsText ? HTML_AS_TEXT_REHYPE : DEFAULT_REHYPE_PLUGINS;
  }, [documentPath, htmlAsText, relativeLinksAsText]);
  const linkOptions = useMemo(
    () => ({
      documentPath: documentPath ?? null,
      webLinkTarget: webLinkTarget ?? ("in-app" as const),
    }),
    [documentPath, webLinkTarget],
  );
  const deferredContent = useDeferredValue(content);
  const effectiveContent = mode === "static" ? content : deferredContent;
  const markdownContent = useMemo(
    () => linkifyBareLocalFilePaths(effectiveContent, { provenance: true }),
    [effectiveContent],
  );
  const merged = useMemo(() => {
    const caller = components?.a as ComponentType<AnchorProps> | string | undefined;
    return {
      ...DEFAULT_MD_COMPONENTS,
      ...components,
      a: caller && typeof caller !== "string" ? generatedFirst(caller) : ReferenceAwareLink,
    } as AssistantMarkdownComponents;
  }, [components]);
  // Streamdown's memo does not compare plugins. Reparse when Run becomes
  // available or unavailable, but keep the parser nonce when a live scope's
  // data changes (e.g. its project resolves while the text stays the same).
  // The button still reads the current scope and retires its prior visit.
  const kindsRevision = useSyncExternalStore(subscribeReferenceKinds, referenceKindsRevision, referenceKindsRevision);
  const runEnabled = operatorCodeRun != null;
  const runNonce = useMemo(() => runEnabled && typeof globalThis.crypto?.randomUUID === "function"
    ? globalThis.crypto.randomUUID()
    : null, [runEnabled]);
  const runScope = useMemo(() => runNonce && operatorCodeRun
    ? { nonce: runNonce, transcript: operatorCodeRun }
    : null, [runNonce, operatorCodeRun]);
  const remarkPlugins = useMemo<RemarkPlugins>(() => {
    const original = htmlAsText === "allow-br" ? DISCUSSION_PLUGINS : REMARK_PLUGINS;
    return runNonce ? [...original, [remarkOperatorShellFences, runNonce]] : original;
  }, [htmlAsText, runNonce]);
  // Inside a chat row this opens nothing (the row's budget holds); alone, it is this text's budget.
  return (
    <ReferenceBudget>
      <OperatorShellFence.Provider value={runScope}>
      <MarkdownLinkOptionsContext.Provider value={linkOptions}>
      <Streamdown
        key={`${kindsRevision}:${runNonce ?? ""}:${documentPath ?? ""}`}
        components={merged}
        controls={false}
        plugins={plugins}
        remarkPlugins={remarkPlugins}
        remend={REMEND_OPTIONS}
        {...(rehypePlugins ? { rehypePlugins } : {})}
        {...(mode === undefined ? {} : { mode })}
        {...(parseIncompleteMarkdown === undefined ? {} : { parseIncompleteMarkdown })}
        {...(BlockComponent ? { BlockComponent } : {})}
      >
        {markdownContent}
      </Streamdown>
      </MarkdownLinkOptionsContext.Provider>
      </OperatorShellFence.Provider>
    </ReferenceBudget>
  );
}
