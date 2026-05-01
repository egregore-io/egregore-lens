// Read-only file content viewer. Renders the active tab's file content
// alongside the chat (chat stays visible at all times).
//
// Markdown files (.md/.markdown/.mdx) render with react-markdown so docs
// look like docs, not source. Everything else is shown as raw text in a
// monospaced <pre>.
//
// Wrapped in React.memo + CSS-contained so chat re-renders don't pay for
// re-laying out the (potentially huge) file content. Without this, typing
// in the chat input becomes visibly laggy when a large file is open.

import { memo } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeHighlight from "rehype-highlight";

interface Props {
  path: string;
  content: string | undefined;
  lines?: number;
  tokens?: number;
}

const MARKDOWN_RE = /\.(md|markdown|mdx)$/i;

function FileViewerImpl({ path, content, lines, tokens }: Props) {
  const isMarkdown = MARKDOWN_RE.test(path);
  return (
    <div className="file-viewer" role="document" aria-label={`Viewing ${path}`}>
      <div className="file-viewer-head" title={path}>
        <span className="file-viewer-path mono">{path}</span>
        <span className="file-viewer-meta mono">
          {lines != null && <span>{lines} L</span>}
          {tokens != null && <span>{tokens} tok</span>}
        </span>
      </div>
      {isMarkdown ? (
        <div className="file-viewer-body file-viewer-md markdown-body">
          <ReactMarkdown
            remarkPlugins={[remarkGfm]}
            rehypePlugins={[rehypeHighlight]}
          >
            {content ?? ""}
          </ReactMarkdown>
        </div>
      ) : (
        <pre className="file-viewer-body file-viewer-raw">{content ?? ""}</pre>
      )}
    </div>
  );
}

export const FileViewer = memo(FileViewerImpl);
