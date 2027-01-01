import { type ComponentProps, type ComponentType, createElement, useCallback, useContext, useDeferredValue, useEffect, useMemo, useState } from "react";
import { useVisibleExternalStore } from "@/ui/workbench/layout/surfaceVisibility";
import type { Root } from "hast";
import type { Root as MdastRoot } from "mdast";
import { visit } from "unist-util-visit";
import { isAbsolutePath } from "@/files/paths";
import { defaultRehypePlugins, defaultRemarkPlugins, Streamdown } from "streamdown";
import { useLensRuntimeOptional } from "@/runtime";
import {
  resolveMarkdownImageTarget,
  WORKSPACE_IMAGE_SENTINEL_PREFIX,
} from "./markdownWorkspaceImages";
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
import { isHtmlTag } from "./htmlTags";
import { rehypeHighlights } from "./rehypeHighlights";
import { remarkDiscussionBreaks } from "./remarkDiscussionBreaks";
import { lazy, Suspense } from "react";
import { ChatMarkdownTable } from "./ChatMarkdownTable";
import { OperatorShellFence, remarkOperatorShellFences, type OperatorChatRunScope } from "./operatorCodeRun";
import {
  decodeGeneratedTrailingPunct,
  growingLocalFilePaths,
  linkifyBareLocalFilePaths,
  MarkdownLinkOptionsContext,
  MarkdownPathLink,
  resolveDocumentRelativeHref,
  sanitizeTrailingPathPunctuation,
  type MarkdownWebLinkTarget,
} from "./MarkdownPathLink";

const HighlightedCode = lazy(() => import("./ChatCodeBlock").then(m => ({ default: m.ChatCodeBlock })));
function ChatCodeBlock(props: Omit<ComponentProps<typeof HighlightedCode>, "ref">) {
  const isBlock = Boolean(props["data-block"] || /\blanguage-/.test(props.className ?? ""));
  const fallback = isBlock
    ? <pre data-markdown-pending className="lens-chat-code-block"><code className={props.className}>{props.children}</code></pre>
    : <code className={props.className}>{props.children}</code>;
  return <Suspense fallback={fallback}><HighlightedCode {...props} /></Suspense>;
}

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
  const resolved = useVisibleExternalStore(subscribeScopedReferences, readResolved, readResolved, { transition: true });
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
  /** A tag that is no HTML (and an HTML comment) is shown as written, also while it is still arriving. */
  unknownTagsAsText?: boolean;
  /** Relative destinations have no document base on this surface. */
  relativeLinksAsText?: boolean;
  /** Words of somebody outside: a path or a number in them is no file or ticket of this computer. */
  referencesAsText?: boolean;
  /** Absolute path of the Markdown file being previewed, for resolving relative file links and images. */
  documentPath?: string | null;
  /** Workspace/repo root confining relative images inside the previewed Markdown file. */
  workspaceRoot?: string | null;
  /** Draw `==words==` as highlighted: a file's Markdown, never a message's. */
  highlights?: boolean;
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

function rehypeResolveDocumentLinks(options?: {
  documentPath?: string | null;
  workspaceRoot?: string | null;
}) {
  const documentPath = options?.documentPath;
  const workspaceRoot = options?.workspaceRoot ?? null;
  return (tree: Root) => {
    if (!isAbsolutePath(documentPath)) return;
    visit(tree, "element", (node) => {
      if (node.tagName === "a") {
        const href = node.properties?.href;
        if (typeof href !== "string") return;
        const resolved = resolveDocumentRelativeHref(href, documentPath);
        if (resolved) {
          node.properties.href = resolved;
        }
        return;
      }
      if (node.tagName === "img") {
        const props = node.properties ?? (node.properties = {});
        // Strip any author-supplied internal marker attributes before resolving `src`.
        delete props.dataLensWorkspaceImage;
        delete props.dataLensWorkspaceRoot;
        delete props["data-lens-workspace-image"];
        delete props["data-lens-workspace-root"];
        const src = props.src;
        if (typeof src !== "string") return;
        const decision = resolveMarkdownImageTarget(src, documentPath, workspaceRoot);
        if (decision.kind === "https") {
          props.src = decision.url;
        } else if (decision.kind === "workspace") {
          props.dataLensWorkspaceImage = decision.resolvedPath;
          props.dataLensWorkspaceRoot = decision.root;
          props.src = `${WORKSPACE_IMAGE_SENTINEL_PREFIX}${encodeURIComponent(decision.resolvedPath)}`;
        } else {
          // Force rehype-harden to render `[Image blocked: <alt>]` for any disallowed scheme/escape.
          props.src = "javascript:blocked";
        }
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
        img: [...(schema.attributes?.img ?? []), "dataLensWorkspaceImage", "dataLensWorkspaceRoot"],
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
const PLUGINS_WITHOUT_REFERENCES = Object.values(defaultRemarkPlugins) as RemarkPlugins;
const REMARK_PLUGINS = [...Object.values(defaultRemarkPlugins), [remarkReferences, { pathsInCode: true, barePaths: true }]] as RemarkPlugins;

/** Raw HTML that holds a tag the sanitizer would drop is drawn as its text. */
function remarkUnknownTagsAsText() {
  return (tree: MdastRoot) => visit(tree, "html", (node, index, parent) => {
    if (!parent || index === undefined || holdsOnlyHtml(node.value)) return;
    const text = { type: "text" as const, value: node.value, position: node.position };
    parent.children[index] = parent.type === "root" ? { type: "paragraph", children: [text], position: node.position } : text;
  });
}

function holdsOnlyHtml(html: string): boolean {
  if (/<[!?]/.test(html)) return false;
  return Array.from(html.matchAll(/<\/?([a-z][^\s/>]*)/gi), (match) => match[1]!).every(isHtmlTag);
}

const DISCUSSION_PLUGINS: RemarkPlugins = [remarkDiscussionBreaks, ...REMARK_PLUGINS];
const UNKNOWN_TAG_PLUGINS: RemarkPlugins = [remarkUnknownTagsAsText, ...REMARK_PLUGINS];

// While a message streams, the repair step closes an open inline code span,
// so a half-written `` is drawn as the code span `T-24`. Around its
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

const REMEND_KEEPING_TAGS = { ...REMEND_OPTIONS, htmlTags: false };

type ImageProps = ComponentProps<"img"> & {
  node?: unknown;
  "data-lens-workspace-image"?: string;
  "data-lens-workspace-root"?: string;
};

function WorkspaceAwareImage({
  node: _ignoredNode,
  "data-lens-workspace-image": workspaceImagePath,
  "data-lens-workspace-root": workspaceImageRoot,
  src,
  alt,
  ...rest
}: ImageProps) {
  void _ignoredNode;
  const linkOptions = useContext(MarkdownLinkOptionsContext);
  const runtime = useLensRuntimeOptional();
  const artifacts = runtime?.artifacts ?? null;
  const isWorkspaceImage = Boolean(
    linkOptions.documentPath &&
      workspaceImagePath &&
      workspaceImageRoot &&
      typeof src === "string" &&
      src.startsWith(WORKSPACE_IMAGE_SENTINEL_PREFIX),
  );
  const [state, setState] = useState<{
    key: string;
    status: "resolved" | "blocked";
    url?: string;
  } | null>(null);
  const requestKey = isWorkspaceImage ? `${workspaceImageRoot}\0${workspaceImagePath}` : "";

  useEffect(() => {
    if (!isWorkspaceImage || !workspaceImagePath || !workspaceImageRoot) return;
    if (!artifacts?.artifactUrlForPath) {
      setState({ key: requestKey, status: "blocked" });
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        if (artifacts.registerArtifactRoot) {
          await artifacts.registerArtifactRoot("project", workspaceImageRoot, {
            mode: "images",
          });
        }
        const resolvedUrl = await artifacts.artifactUrlForPath(
          "project",
          workspaceImagePath,
          workspaceImageRoot,
          { mode: "images" },
        );
        if (cancelled) return;
        setState({ key: requestKey, status: "resolved", url: resolvedUrl });
      } catch {
        if (cancelled) return;
        setState({ key: requestKey, status: "blocked" });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [artifacts, isWorkspaceImage, requestKey, workspaceImagePath, workspaceImageRoot]);

  if (!isWorkspaceImage) {
    return <img {...rest} src={src} alt={alt} />;
  }

  if (!state || state.key !== requestKey) {
    return null;
  }

  if (state.status === "blocked" || !state.url) {
    return (
      <span className="inline-block bg-gray-200 dark:bg-gray-700 text-gray-600 dark:text-gray-400 px-3 py-1 rounded text-sm">
        [Image blocked: {alt || "No description"}]
      </span>
    );
  }

  return <img {...rest} src={state.url} alt={alt} />;
}

const DEFAULT_MD_COMPONENTS: AssistantMarkdownComponents = {
  a: ReferenceAwareLink,
  img: WorkspaceAwareImage,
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

const PLAIN_TEXT_MARKDOWN_OR_REF_SPECIAL_RE = /[*_`#[\]<>~|!\\/@:$=&^]/;
const PLAIN_TEXT_REF_OR_LIST_OR_FILE_RE =
  /(?:\b(?:[A-Z]{1,4}-\d+|https?:|www\.|[0-9a-f]{7,40})\b|[A-Za-z0-9_-]\.[A-Za-z0-9_-]|^(?: {4}|\t)|^\s*(?:[-+*>]|(?:\d+[.)]))\s| {2,}$)/m;

function canRenderAsPlainStaticParagraph(
  text: string,
  mode: StreamdownMarkdownProps["mode"],
  components: StreamdownMarkdownProps["components"],
  documentPath: StreamdownMarkdownProps["documentPath"],
  blockComponent: StreamdownMarkdownProps["BlockComponent"],
  plugins: StreamdownMarkdownProps["plugins"],
): boolean {
  if (
    (mode !== "static" && mode !== undefined) ||
    components?.p ||
    documentPath ||
    blockComponent ||
    plugins ||
    !text ||
    text.length > 16_384 ||
    text.includes("\n")
  ) {
    return false;
  }
  return (
    !PLAIN_TEXT_MARKDOWN_OR_REF_SPECIAL_RE.test(text) &&
    !PLAIN_TEXT_REF_OR_LIST_OR_FILE_RE.test(text)
  );
}

export default function StreamdownMarkdown({
  components,
  content,
  mode,
  plugins,
  parseIncompleteMarkdown,
  operatorCodeRun,
  BlockComponent,
  htmlAsText,
  unknownTagsAsText,
  relativeLinksAsText,
  referencesAsText,
  documentPath,
  workspaceRoot,
  webLinkTarget,
  highlights,
}: StreamdownMarkdownProps) {
  const deferredContent = useDeferredValue(content);
  const effectiveContent = mode === "static" ? content : deferredContent;
  const isPlainStaticParagraph = canRenderAsPlainStaticParagraph(
    effectiveContent,
    mode,
    components,
    documentPath,
    BlockComponent,
    plugins,
  );
  const rehypePlugins = useMemo<RehypePlugins>(() => {
    if (relativeLinksAsText) {
      return htmlAsText ? PLAIN_LINKS_HTML_AS_TEXT_REHYPE : PLAIN_LINKS_REHYPE;
    }
    if (isAbsolutePath(documentPath)) {
      const resolvePlugin: RehypePlugins[number] = [
        rehypeResolveDocumentLinks,
        { documentPath, workspaceRoot: workspaceRoot ?? null },
      ];
      return htmlAsText
        ? [resolvePlugin, ...HTML_AS_TEXT_REHYPE]
        : [
            defaultRehypePlugins.raw,
            resolvePlugin,
            SANITIZE_PLUGIN,
            defaultRehypePlugins.harden,
            preserveSameDocumentHashLinks,
            ...(highlights ? [rehypeHighlights] : []),
          ];
    }
    return htmlAsText ? HTML_AS_TEXT_REHYPE : DEFAULT_REHYPE_PLUGINS;
  }, [documentPath, highlights, htmlAsText, relativeLinksAsText, workspaceRoot]);
  const linkOptions = useMemo(
    () => ({
      documentPath: documentPath ?? null,
      webLinkTarget: webLinkTarget ?? ("in-app" as const),
    }),
    [documentPath, webLinkTarget],
  );
  const [linkGrowingText] = useState(() => growingLocalFilePaths({ provenance: true }));
  const markdownContent = useMemo(
    () =>
      isPlainStaticParagraph || referencesAsText
        ? effectiveContent
        : mode === "static"
          ? linkifyBareLocalFilePaths(effectiveContent, { provenance: true })
          : linkGrowingText(effectiveContent),
    [effectiveContent, isPlainStaticParagraph, linkGrowingText, mode, referencesAsText],
  );
  const merged = useMemo(() => {
    const caller = components?.a as ComponentType<AnchorProps> | string | undefined;
    return {
      ...DEFAULT_MD_COMPONENTS,
      ...components,
      a: caller && typeof caller !== "string" ? generatedFirst(caller) : ReferenceAwareLink,
    } as AssistantMarkdownComponents;
  }, [components]);
  // Streamdown's memo does not compare plugins. Reparse the first time Run is
  // there, then keep the parser nonce: when a live scope's data changes, and when
  // the scope goes and comes back (a Nexus that restarts), the text stays the same
  // and its blocks stay on screen. Without a scope no button is drawn.
  const kindsRevision = useVisibleExternalStore(subscribeReferenceKinds, referenceKindsRevision, referenceKindsRevision, { transition: true });
  const runEnabled = operatorCodeRun != null;
  const [heldNonce] = useState<{ value: string | null }>(() => ({ value: null }));
  if (runEnabled && heldNonce.value === null && typeof globalThis.crypto?.randomUUID === "function") {
    heldNonce.value = globalThis.crypto.randomUUID();
  }
  const runNonce = heldNonce.value;
  const runScope = useMemo(() => runNonce && operatorCodeRun
    ? { nonce: runNonce, transcript: operatorCodeRun }
    : null, [runNonce, operatorCodeRun]);
  const remarkPlugins = useMemo<RemarkPlugins>(() => {
    if (referencesAsText) return PLUGINS_WITHOUT_REFERENCES;
    const original = htmlAsText === "allow-br" ? DISCUSSION_PLUGINS : REMARK_PLUGINS;
    const tagged = unknownTagsAsText ? UNKNOWN_TAG_PLUGINS : original;
    return runNonce ? [...tagged, [remarkOperatorShellFences, runNonce]] : tagged;
  }, [htmlAsText, referencesAsText, runNonce, unknownTagsAsText]);
  if (isPlainStaticParagraph) {
    return <p>{effectiveContent}</p>;
  }
  // Inside a chat row this opens nothing (the row's budget holds); alone, it is this text's budget.
  return (
    <ReferenceBudget>
      <OperatorShellFence.Provider value={runScope}>
      <MarkdownLinkOptionsContext.Provider value={linkOptions}>
      <Streamdown
        key={`${kindsRevision}:${runNonce ?? ""}:${documentPath ?? ""}:${workspaceRoot ?? ""}`}
        components={merged}
        controls={false}
        plugins={plugins}
        remarkPlugins={remarkPlugins}
        remend={unknownTagsAsText ? REMEND_KEEPING_TAGS : REMEND_OPTIONS}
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
