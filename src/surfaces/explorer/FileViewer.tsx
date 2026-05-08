import {
  memo,
  useCallback,
  useEffect,
  useState,
} from "react";
import { Code2, FileText } from "lucide-react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeHighlight from "rehype-highlight";
import rehypeKatex from "rehype-katex";
import rehypeRaw from "rehype-raw";
import { convertFileSrc } from "@tauri-apps/api/core";
import { PretextText } from "@/components/PretextText";

// Read-only viewer. Markdown files render via react-markdown by default
// — that's the most useful representation for docs (README, internal
// notes, etc.). The toggle in the header opts out to a raw monospace
// `<pre>` view when the user wants to see the source verbatim.
//
// `rehype-raw` lets inline HTML (e.g. <picture>, <details>, <source>)
// pass through — common in real-world READMEs.
//
// Relative `src` / `href` / `srcset` URLs are resolved against the file's
// directory and run through Tauri's `convertFileSrc` so images and links
// inside the markdown actually load. Tauri's asset protocol must be
// enabled in tauri.conf.json (security.assetProtocol).

interface Props {
  path: string;
  content: string | undefined;
  lines?: number;
  tokens?: number;
  loading?: boolean;
  error?: string | null;
  truncated?: boolean;
  binary?: boolean;
}

const MARKDOWN_RE = /\.(md|markdown|mdx)$/i;

function FileViewerImpl({
  path,
  content,
  lines,
  tokens,
  loading,
  error,
  truncated,
  binary,
}: Props) {
  const isMarkdownFile = MARKDOWN_RE.test(path);
  // Raw mode is the OPT-OUT: defaults to false (markdown rendered) for
  // markdown files, true (raw pre) for everything else.
  const [raw, setRaw] = useState(!isMarkdownFile);
  useEffect(() => {
    setRaw(!isMarkdownFile);
  }, [isMarkdownFile, path]);
  const showMarkdown = isMarkdownFile && !raw;

  const baseDir = path.includes("/")
    ? path.substring(0, path.lastIndexOf("/"))
    : "";

  const transformUrl = useCallback(
    (url: string) => resolveLocalUrl(url, baseDir),
    [baseDir],
  );
  const scrollingBodyClass = "min-h-0 flex-1 overflow-auto";

  return (
    <div
      role="document"
      aria-label={`Viewing ${path}`}
      className="flex h-full min-h-0 flex-col"
    >
      <div className="flex h-7 shrink-0 items-center gap-3 border-b border-border px-3 text-[11px]">
        <span className="truncate font-mono text-muted-foreground" title={path}>
          {path}
        </span>
        <span className="ml-auto flex items-center gap-2 font-mono text-muted-foreground">
          {lines != null && <span>{lines} L</span>}
          {tokens != null && <span>{tokens} tok</span>}
          {isMarkdownFile && (
            <button
              type="button"
              onClick={() => setRaw((v) => !v)}
              title={raw ? "Render as markdown" : "Show raw source"}
              aria-pressed={raw}
              className={`flex h-5 items-center gap-1 rounded px-1.5 text-[10px] uppercase tracking-wider hover:bg-accent ${
                raw
                  ? "bg-secondary text-foreground"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              {raw ? (
                <Code2 className="size-3" />
              ) : (
                <FileText className="size-3" />
              )}
              <span>{raw ? "Raw" : "MD"}</span>
            </button>
          )}
        </span>
      </div>
      {loading ? (
        <ViewerState message="Loading file..." />
      ) : error ? (
        <ViewerState message="Unable to load file" detail={error} />
      ) : showMarkdown ? (
        <div
          className={`markdown-body ${scrollingBodyClass} px-4 py-3 text-sm`}
        >
          {(truncated || binary) && (
            <PreviewNotice truncated={truncated} binary={binary} />
          )}
          <ReactMarkdown
            remarkPlugins={[remarkGfm, remarkMath]}
            rehypePlugins={[rehypeRaw, rehypeKatex, rehypeHighlight]}
            urlTransform={transformUrl}
            components={{
              // <source> in <picture> uses srcset which urlTransform
              // doesn't handle (multiple URLs + descriptors). Rewrite
              // by hand here so dark/light theme variants resolve.
              source: ({ srcSet, src, ...props }) => (
                <source
                  {...props}
                  src={
                    typeof src === "string" ? transformUrl(src) : src
                  }
                  srcSet={
                    typeof srcSet === "string"
                      ? rewriteSrcSet(srcSet, baseDir)
                      : srcSet
                  }
                />
              ),
              // <img> with srcset (responsive images) — same handling.
              img: ({ srcSet, src, ...props }) => (
                <img
                  {...props}
                  src={
                    typeof src === "string" ? transformUrl(src) : src
                  }
                  srcSet={
                    typeof srcSet === "string"
                      ? rewriteSrcSet(srcSet, baseDir)
                      : srcSet
                  }
                />
              ),
            }}
          >
            {content ?? ""}
          </ReactMarkdown>
        </div>
      ) : (
        <div className={`${scrollingBodyClass} px-4 py-3`}>
          {(truncated || binary) &&
            <PreviewNotice truncated={truncated} binary={binary} />}
          <PretextText
            as="pre"
            mode="wrap"
            className="m-0 min-w-0 whitespace-pre-wrap break-normal font-mono text-xs leading-5"
          >
            {content ?? ""}
          </PretextText>
        </div>
      )}
    </div>
  );
}

export const FileViewer = memo(FileViewerImpl);

function ViewerState({
  message,
  detail,
}: {
  message: string;
  detail?: string | null;
}) {
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-1 px-4 text-center text-sm text-muted-foreground">
      <span>{message}</span>
      {detail && <span className="max-w-md text-xs">{detail}</span>}
    </div>
  );
}

function PreviewNotice({
  truncated,
  binary,
}: {
  truncated?: boolean;
  binary?: boolean;
}) {
  return (
    <div className="mb-3 rounded-md border border-border bg-card px-3 py-2 text-xs text-muted-foreground">
      {binary && "Binary-looking file decoded as UTF-8 with replacement characters."}
      {binary && truncated && " "}
      {truncated && "Preview truncated."}
    </div>
  );
}

// Resolve a URL appearing in markdown to something the webview can
// actually load. Local relative / absolute paths get joined with the
// file's directory and passed through Tauri's asset protocol;
// http(s)/data/blob URLs are returned untouched.
function resolveLocalUrl(url: string, baseDir: string): string {
  if (!url) return url;
  if (/^(https?:|data:|blob:|mailto:|#)/i.test(url)) return url;
  // Already absolute file path → asset-protocol convert directly.
  if (url.startsWith("/")) {
    return window.lensElectron?.convertFileSrc(url) ?? convertFileSrc(url);
  }
  // Relative — join with baseDir and normalize "./", "../" segments.
  const joined = baseDir ? `${baseDir}/${url}` : url;
  const normalized = normalizePath(joined);
  return window.lensElectron?.convertFileSrc(normalized) ?? convertFileSrc(normalized);
}

function normalizePath(p: string): string {
  const parts = p.split("/");
  const out: string[] = [];
  for (const seg of parts) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      out.pop();
      continue;
    }
    out.push(seg);
  }
  return (p.startsWith("/") ? "/" : "") + out.join("/");
}

// `srcset` is a comma-separated list of `<url> [<descriptor>]` pairs.
// Rewrite each URL while preserving the descriptor (e.g. `2x`, `300w`).
function rewriteSrcSet(srcset: string, baseDir: string): string {
  return srcset
    .split(",")
    .map((part) => {
      const trimmed = part.trim();
      if (!trimmed) return "";
      const spaceIdx = trimmed.search(/\s/);
      if (spaceIdx === -1) return resolveLocalUrl(trimmed, baseDir);
      const url = trimmed.substring(0, spaceIdx);
      const desc = trimmed.substring(spaceIdx);
      return resolveLocalUrl(url, baseDir) + desc;
    })
    .filter(Boolean)
    .join(", ");
}
