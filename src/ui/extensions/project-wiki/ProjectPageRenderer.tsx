// A Nerve Center page's body (iteration 6, rows C-044 to C-047): Markdown blocks go
// through the app's Markdown renderer (the caller's renderMarkdown), component tags are
// drawn from the page component registry. A tag no loaded plugin draws, or one whose
// plugin the page does not declare, shows a placeholder and the rest of the page still
// reads. With the components outline on, every component is outlined and named with
// the plugin that draws it.
import { useMemo, type ReactNode } from "react";
import { Puzzle } from "lucide-react";
import type { PageComponentNode, PageNode, ParsedPage } from "./pageFormat/types";
import {
  pageComponentAllowed,
  pagePluginLabel,
  usePageComponentRegistry,
  type PageComponentContext,
  type PageComponentRegistry,
} from "./pageComponents/registry";
import type { PageBlockAnchor } from "./pageSlots";
import { PageComponentBoundary } from "./pageComponentBoundary";
import { ProjectDecisionsProvider } from "../projects-dashboard/ProjectNeedsYouPanel";

function hasDecisionComponent(nodes: readonly PageNode[]): boolean {
  for (const node of nodes) {
    if (node.type === "component") {
      if (node.tag === "Decision") return true;
      if (node.children?.length && hasDecisionComponent(node.children)) return true;
    }
  }
  return false;
}

export type ProjectPageBodyProps = {
  page: ParsedPage;
  /** Top-level nodes to draw (the page's, perhaps without its title line). */
  nodes: readonly PageNode[];
  /** Absolute first node index. Keep table preferences distinct between chapters. */
  offset?: number;
  /** A source list before the first chapter follows its text in reading mode. */
  trailingSources?: boolean;
  /** Anchors for the top-level nodes, same order (pageBlockAnchors). */
  blocks: readonly PageBlockAnchor[];
  projectId: string;
  pagePath: string;
  pageSlug: string;
  mode: "read" | "edit";
  /** Components outline (C-047). */
  showComponents: boolean;
  renderMarkdown(markdown: string, key: string, startLine: number): ReactNode;
  /** Drawn inside every top-level part (lane A4's comment action). */
  renderBlockAction?(block: PageBlockAnchor): ReactNode;
  /** Wraps what every top-level part draws (lane A4's comment frame). */
  renderBlockFrame?(block: PageBlockAnchor, children: ReactNode): ReactNode;
};

export function ProjectPageBody(props: ProjectPageBodyProps) {
  const registry = usePageComponentRegistry();
  const { nodes, blocks, showComponents, renderBlockAction, renderBlockFrame } = props;
  const renderer = useMemo(() => new NodeRenderer(props, registry), [props, registry]);
  const order = nodes.map((_, index) => index);
  if (props.trailingSources && order.length > 1) order.push(order.shift()!);
  const body = (
    <div className="lens-page-body" data-outline={showComponents ? "true" : "false"}>
      {order.map(index => {
        const node = nodes[index];
        const anchor = blocks[index];
        // A part that draws nothing here gets no frame and no comment button.
        if (componentDrawsNothing(registry, node, props.page)) {
          return showComponents ? (
            <PageFragment key={anchor?.id ?? index}>{renderer.outlineOnly(node as PageComponentNode)}</PageFragment>
          ) : null;
        }
        return (
          <div
            key={anchor?.id ?? index}
            className="lens-page-block"
            data-page-block={anchor?.id}
            data-block-kind={node.type}
            data-start-line={node.range.startLine}
            data-end-line={node.range.endLine}
          >
            {anchor && renderBlockFrame
              ? renderBlockFrame(anchor, renderer.node(node, `top:${(props.offset ?? 0) + index}`))
              : renderer.node(node, `top:${(props.offset ?? 0) + index}`)}
            {anchor && renderBlockAction ? <div className="lens-page-block-action">{renderBlockAction(anchor)}</div> : null}
          </div>
        );
      })}
    </div>
  );
  if (props.projectId && hasDecisionComponent(nodes)) {
    return <ProjectDecisionsProvider projectId={props.projectId}>{body}</ProjectDecisionsProvider>;
  }
  return body;
}

class NodeRenderer {
  constructor(
    private readonly props: ProjectPageBodyProps,
    private readonly registry: PageComponentRegistry,
  ) {}

  node(node: PageNode, key: string): ReactNode {
    if (node.type === "markdown") return this.props.renderMarkdown(node.markdown, key, node.range.startLine);
    return this.component(node, key);
  }

  children(node: PageComponentNode, key: string): ReactNode {
    return node.children.map((child, index) => (
      <PageFragment key={`${key}/${index}`}>{this.node(child, `${key}/${index}`)}</PageFragment>
    ));
  }

  /** A component that draws nothing here: only its name, while the outline is on. */
  outlineOnly(node: PageComponentNode): ReactNode {
    if (!this.props.showComponents) return null;
    const provider = this.registry.get(node.tag)?.provider ?? null;
    return (
      <div className="lens-page-component" data-component={node.tag} data-provider={provider ?? undefined} data-state="empty">
        <span className="lens-page-component-tag">
          &lt;{node.tag}&gt; · {provider ? pagePluginLabel(provider) : "no plugin"}
        </span>
      </div>
    );
  }

  component(node: PageComponentNode, key: string): ReactNode {
    const { page, projectId, pagePath, pageSlug, mode, showComponents } = this.props;
    if (componentDrawsNothing(this.registry, node, page)) return this.outlineOnly(node);
    const definition = this.registry.get(node.tag);
    const plugins = page.frontmatter.plugins;
    const outlineLabel = (provider: string | null) =>
      showComponents ? (
        <span className="lens-page-component-tag">
          &lt;{node.tag}&gt; · {provider ? pagePluginLabel(provider) : "no plugin"}
        </span>
      ) : null;
    if (!definition) {
      return (
        <div className="lens-page-component" data-component={node.tag} data-state="missing">
          {outlineLabel(null)}
          <MissingPlugin tag={node.tag} reason="No loaded plugin draws this part. The rest of the page still reads." />
        </div>
      );
    }
    if (!pageComponentAllowed(definition, plugins)) {
      const label = pagePluginLabel(definition.provider);
      return (
        <div className="lens-page-component" data-component={node.tag} data-state="undeclared">
          {outlineLabel(definition.provider)}
          <MissingPlugin
            tag={node.tag}
            title="Plugin not on this page"
            reason={`This part comes from ${label}. Add ${label} to the page's plugins to show it.`}
          />
        </div>
      );
    }
    const Render = definition.render;
    const context: PageComponentContext = {
      mode,
      pagePath,
      pageSlug,
      renderChildren: (child) => this.children(child, key),
    };
    return (
      <div className="lens-page-component" data-component={node.tag} data-provider={definition.provider} data-state="ready">
        {outlineLabel(definition.provider)}
        <PageComponentBoundary
          fallback={<MissingPlugin tag={node.tag} title="Could not draw" reason="This part failed to draw. The rest of the page still reads." />}
        >
          <Render node={node} page={page} projectId={projectId} context={context} />
        </PageComponentBoundary>
      </div>
    );
  }
}

/**
 * True when a registered, allowed component says it draws nothing where it stands
 * (PageComponentDefinition.drawsNothing). A missing or undeclared plugin still shows
 * its placeholder, and a check that throws counts as drawing.
 */
export function componentDrawsNothing(registry: PageComponentRegistry, node: PageNode, page: ParsedPage): boolean {
  if (node.type !== "component") return false;
  const definition = registry.get(node.tag);
  if (!definition?.drawsNothing || !pageComponentAllowed(definition, page.frontmatter.plugins)) return false;
  try {
    return definition.drawsNothing({ node, page });
  } catch {
    return false;
  }
}

function PageFragment({ children }: { children: ReactNode }) {
  return <>{children}</>;
}

/** The placeholder for a component Lens cannot draw here. */
export function MissingPlugin({ tag, title = "Missing plugin", reason }: { tag: string; title?: string; reason: string }) {
  return (
    <div className="lens-page-missing" role="note" aria-label={`${title}: <${tag}>`}>
      <Puzzle aria-hidden="true" className="lens-page-icon" />
      <span className="lens-page-missing-text">
        <span className="lens-page-missing-title">
          {title} <code>&lt;{tag}&gt;</code>
        </span>
        <span>{reason}</span>
      </span>
    </div>
  );
}
