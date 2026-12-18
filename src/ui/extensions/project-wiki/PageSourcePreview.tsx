// Read only. Editing never mounts the app's plugin registry, comment actions,
// executable code blocks, resource links or remote image loaders.
import { createElement, Fragment, memo, type ReactNode } from "react";
import { Lexer, type Token, type Tokens } from "marked";
import { ProjectPageBody } from "./ProjectPageRenderer";
import { pageBlockAnchors, stripLeadingH1 } from "./projectDocumentModel";
import { registerBriefBodyComponents } from "./pageComponents/briefBody";
import { registerDocumentExamples } from "./pageComponents/documentExamples";
import { registerLocalComponents } from "./pageComponents/local";
import { createPageComponentRegistry, PageComponentRegistryProvider } from "./pageComponents/registry";
import type { PageNode, ParsedPage } from "./pageFormat/types";
import "./PageSourcePreview.css";
import "./HistoryComparison.css";

const previewRegistry = createPageComponentRegistry();
registerBriefBodyComponents(previewRegistry);
registerDocumentExamples(previewRegistry);
registerLocalComponents(previewRegistry);

// Translate only the presentation tokens into React. No HTML string from
// the source is inserted into the DOM. Images and links keep their labels.
function content(tokens: Token[]): ReactNode {
  return tokens.map((token, index) => <Fragment key={index}>{renderToken(token)}</Fragment>);
}

function renderToken(token: Token): ReactNode {
  const children = () => "tokens" in token && token.tokens ? content(token.tokens) : "text" in token ? token.text : token.raw;
  switch (token.type) {
    case "space":
    case "def": return null;
    case "heading": return createElement(`h${token.depth}`, null, children());
    case "paragraph": return <p>{children()}</p>;
    case "em": return <em>{children()}</em>;
    case "strong": return <strong>{children()}</strong>;
    case "del": return <del>{children()}</del>;
    case "blockquote": return <blockquote>{children()}</blockquote>;
    case "br": return <br />;
    case "hr": return <hr />;
    case "link": return <span className="lens-preview-reference">{children()}</span>;
    case "image": return <span>{token.text || "Image"}</span>;
    case "list": {
      const List = token.ordered ? "ol" : "ul";
      return <List start={typeof token.start === "number" ? token.start : undefined}>
        {token.items.map((item: Tokens.ListItem, i: number) => <li key={i}>{content(item.tokens)}</li>)}
      </List>;
    }
    case "checkbox": return <input type="checkbox" disabled checked={token.checked} />;
    case "table": return <div className="lens-preview-table"><table>
      <thead><tr>{token.header.map((cell: Tokens.TableCell, i: number) => <th key={i}>{content(cell.tokens)}</th>)}</tr></thead>
      <tbody>{token.rows.map((row: Tokens.TableCell[], i: number) => <tr key={i}>
        {row.map((cell, j) => <td key={j}>
          <span className="lens-preview-cell-title" aria-hidden="true">{content(token.header[j]?.tokens ?? [])}</span>
          <span>{content(cell.tokens)}</span>
        </td>)}
      </tr>)}</tbody>
    </table></div>;
    case "code": return <pre><code>{token.text}</code></pre>;
    case "codespan": return <code>{token.text}</code>;
    case "text": return children();
    case "escape": return token.text;
    default: return token.raw;
  }
}

function previewMarkdown(markdown: string, startLine: number, changed?: ReadonlySet<number>) {
  try {
    const tokens = Lexer.lex(markdown, { gfm: true });
    if (!changed?.size) return content(tokens);
    // A Markdown node may contain an entire chapter. Pair each top-level
    // token with its own source lines so unchanged neighbours stay neutral.
    let line = startLine;
    return tokens.map((token, index) => {
      let highlight = false;
      const lines = token.raw.split("\n");
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].trim() && changed.has(line + i)) highlight = true;
      }
      line += lines.length - 1;
      const body = renderToken(token);
      return highlight && body != null
        ? <div key={index} className="lens-history-change">{body}</div>
        : <Fragment key={index}>{body}</Fragment>;
    });
  } catch {
    return <pre>{markdown}</pre>;
  }
}

function previewNodesForPage(page: ParsedPage): readonly PageNode[] {
  if (!page.frontmatter.title) return page.nodes;
  const out: PageNode[] = [];
  let stripped = false;
  for (const node of page.nodes) {
    if (!stripped && node.type === "markdown") {
      stripped = true;
      const markdown = stripLeadingH1(node.markdown).replace(/^\s*\n/, "");
      if (!markdown.trim()) continue;
      if (markdown !== node.markdown) {
        const dropped = node.markdown.split("\n").length - markdown.split("\n").length;
        out.push({ ...node, markdown, range: { startLine: node.range.startLine + dropped, endLine: node.range.endLine } });
        continue;
      }
    }
    stripped = true;
    out.push(node);
  }
  return out;
}

function frontmatterTitleChanged(comparison?: { source: string; changed: ReadonlySet<number> }): boolean {
  if (!comparison?.changed.size) return false;
  const lines = comparison.source.split(/\r?\n/);
  if ((lines[0] ?? "").trim() !== "---") return false;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i].trim() === "---") break;
    if (/^title\s*:/i.test(lines[i].trim())) return comparison.changed.has(i + 1);
  }
  return false;
}

export const PageSourcePreview = memo(function PageSourcePreview({ page, label = "Live preview", comparison }: {
  page: ParsedPage;
  label?: string;
  comparison?: { source: string; changed: ReadonlySet<number> };
}) {
  const frontmatterTitle = page.frontmatter.title;
  const previewNodes = previewNodesForPage(page);
  const hasContent = Boolean(frontmatterTitle || previewNodes.length);
  const titleElement = frontmatterTitle ? (
    frontmatterTitleChanged(comparison)
      ? <div className="lens-history-change"><h1>{frontmatterTitle}</h1></div>
      : <h1>{frontmatterTitle}</h1>
  ) : null;
  return (
    <section className="lens-page-preview" aria-label={label}>
      <div className="lens-source-label">{label}</div>
      <div className="lens-page-preview-body" tabIndex={0}>
        {hasContent ? (
          <PageComponentRegistryProvider registry={previewRegistry}>
            {titleElement}
            {previewNodes.length ? (
              <ProjectPageBody page={page} nodes={previewNodes} mode="edit"
                blocks={comparison ? pageBlockAnchors(previewNodes, comparison.source) : []}
                renderBlockFrame={comparison ? (block, children) => {
                  if (block.kind === "markdown") return children;
                  for (let line = block.range.startLine; line <= block.range.endLine; line++) {
                    if (comparison.changed.has(line)) return <div className="lens-history-change">{children}</div>;
                  }
                  return children;
                } : undefined}
                projectId="" pagePath="" pageSlug="" showComponents={false} renderMarkdown={(text, _key, line) => previewMarkdown(text, line, comparison?.changed)} />
            ) : null}
          </PageComponentRegistryProvider>
        ) : <p>{comparison ? "No page content." : "Write Markdown to preview this page."}</p>}
      </div>
    </section>
  );
});
