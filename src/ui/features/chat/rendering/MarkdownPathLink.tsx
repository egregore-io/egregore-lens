import {
  Children,
  isValidElement,
  type ComponentPropsWithoutRef,
  type ReactNode,
} from "react";
import { ExternalLink, FolderOpen, Globe } from "lucide-react";
import {
  Button,
  HoverCard,
  HoverCardContent,
  HoverCardTrigger,
} from "@/ui/design/primitives";
import { cn } from "@/lib/utils";
import { openExternalEditor } from "@/runtime/implementations/tauriCommands";
import { requestBrowserUrlOpen } from "@/stores/workbench/browser";
import { requestExplorerFileOpen } from "@/stores/workbench/explorer";
import { requestPaneActivation } from "@/ui/workbench/routing";
import { BROWSER_SURFACE_ID } from "@/ui/features/browser/browserSurface";
import { FILES_SURFACE_ID } from "@/ui/features/files/filesSurface";

export interface LocalFileLinkTarget {
  column?: number;
  line?: number;
  path: string;
  raw: string;
}

type MarkdownAnchorProps = ComponentPropsWithoutRef<"a"> & {
  node?: unknown;
};

const LOCATION_RE = /^(.*?)(?::(\d+)(?::(\d+))?:?)$/;
const FILE_HASH_LOCATION_RE = /^#L(\d+)(?:C(\d+))?(?:-L?\d+(?:C\d+)?)?$/i;
const SCHEME_RE = /^[a-zA-Z][a-zA-Z\d+.-]*:/;

export function MarkdownPathLink({
  children,
  className,
  href,
  node,
  onClick,
  ...props
}: MarkdownAnchorProps) {
  void node;
  const target = parseLocalFileLink({ href, text: textFromChildren(children) });

  if (!target) {
    const webUrl = parseWebLink(href);
    if (!webUrl) {
      return (
        <a
          className={cn("lens-markdown-link", className)}
          href={href}
          onClick={onClick}
          {...props}
        >
          {children}
        </a>
      );
    }
    // Web links mirror the local-file affordance (Owner): default click opens
    // the IN-APP browser surface; the hover card offers both actions.
    const openInApp = () => {
      requestPaneActivation(BROWSER_SURFACE_ID, { reveal: true });
      requestBrowserUrlOpen(webUrl);
    };
    const openExternal = () => {
      void window.lensElectron?.openExternal?.(webUrl);
    };
    return (
      <HoverCard>
        <HoverCardTrigger asChild>
          <a
            className={cn("lens-markdown-link", className)}
            href={href}
            onClick={(event) => {
              onClick?.(event);
              if (event.defaultPrevented) return;
              event.preventDefault();
              openInApp();
            }}
            {...props}
          >
            {children}
          </a>
        </HoverCardTrigger>
        <HoverCardContent className="lens-path-link-hovercard">
          <div className="lens-path-link-hovercard-head">
            <span className="lens-path-link-hovercard-kicker">Web link</span>
            <span className="lens-path-link-hovercard-meta">
              {hostnameOf(webUrl)}
            </span>
          </div>
          <div className="lens-path-link-hovercard-path" title={webUrl}>
            {webUrl}
          </div>
          <div className="lens-path-link-hovercard-actions">
            <Button
              className="lens-path-link-hovercard-action"
              onClick={openInApp}
              size="xs"
              variant="secondary"
            >
              <Globe
                aria-hidden="true"
                className="lens-path-link-hovercard-icon"
              />
              Open in app
            </Button>
            <Button
              className="lens-path-link-hovercard-action"
              onClick={openExternal}
              size="xs"
              variant="outline"
            >
              <ExternalLink
                aria-hidden="true"
                className="lens-path-link-hovercard-icon"
              />
              Open external
            </Button>
          </div>
        </HoverCardContent>
      </HoverCard>
    );
  }

  const openInApp = () => {
    requestPaneActivation(FILES_SURFACE_ID, { reveal: true });
    requestExplorerFileOpen(target.path);
  };

  const openExternal = () => {
    void openExternalEditor(target.path).catch((error: unknown) => {
      console.error("Failed to open local path externally", error);
    });
  };

  return (
    <HoverCard>
      <HoverCardTrigger asChild>
        <a
          className={cn(
            "lens-markdown-link lens-markdown-link-local",
            className,
          )}
          data-lens-local-path-link="true"
          href={href}
          onClick={(event) => {
            onClick?.(event);
            if (event.defaultPrevented) return;
            event.preventDefault();
            openInApp();
          }}
          {...props}
        >
          {children}
        </a>
      </HoverCardTrigger>
      <HoverCardContent className="lens-path-link-hovercard">
        <div className="lens-path-link-hovercard-head">
          <span className="lens-path-link-hovercard-kicker">Local file</span>
          <span className="lens-path-link-hovercard-meta">
            {target.line ? `line ${target.line}` : "path target"}
            {target.column ? `:${target.column}` : ""}
          </span>
        </div>
        <div className="lens-path-link-hovercard-path" title={target.path}>
          {target.path}
        </div>
        <div className="lens-path-link-hovercard-actions">
          <Button
            className="lens-path-link-hovercard-action"
            onClick={openInApp}
            size="xs"
            variant="secondary"
          >
            <FolderOpen
              aria-hidden="true"
              className="lens-path-link-hovercard-icon"
            />
            Open in app
          </Button>
          <Button
            className="lens-path-link-hovercard-action"
            onClick={openExternal}
            size="xs"
            variant="outline"
          >
            <ExternalLink
              aria-hidden="true"
              className="lens-path-link-hovercard-icon"
            />
            Open external
          </Button>
        </div>
      </HoverCardContent>
    </HoverCard>
  );
}

export function parseLocalFileLink({
  href,
  text,
}: {
  href?: string;
  text?: string;
}): LocalFileLinkTarget | null {
  for (const raw of [href, text]) {
    const target = parseRawLocalFileLink(raw);
    if (target) return target;
  }
  return null;
}

const MARKDOWN_PROTECTED_SPAN_RE =
  /(`+[^`]*`+|!?\[[^\]\n]+\]\([^\)\n]+\))/g;
const BARE_LOCAL_PATH_RE = /(^|[\s([{])(\/[^\s`<>"'[\]{}]+)/g;
const FENCE_RE = /^\s*(```+|~~~+)/;

export function linkifyBareLocalFilePaths(content: string): string {
  if (!content.includes("/")) return content;
  const parts = content.split(/(\r?\n)/);
  let inFence = false;
  return parts
    .map((part) => {
      if (part === "\n" || part === "\r\n") return part;
      if (FENCE_RE.test(part)) {
        inFence = !inFence;
        return part;
      }
      if (inFence) return part;
      return linkifyMarkdownLine(part);
    })
    .join("");
}

function linkifyMarkdownLine(line: string): string {
  let next = "";
  let index = 0;
  MARKDOWN_PROTECTED_SPAN_RE.lastIndex = 0;
  for (const match of line.matchAll(MARKDOWN_PROTECTED_SPAN_RE)) {
    const start = match.index ?? 0;
    next += linkifyPlainTextLocalPaths(line.slice(index, start));
    next += localizeMarkdownLink(match[0]);
    index = start + match[0].length;
  }
  next += linkifyPlainTextLocalPaths(line.slice(index));
  return next;
}

const MARKDOWN_LINK_RE = /^(\[[^\]\n]+\]\()([^\)\n]+)(\))$/;

/**
 * A Markdown link to a local file written as a file URL (agy writes
 * `[router.ts](file:///abs/router.ts#L190)`) is rewritten to the absolute
 * path form (`/abs/router.ts:190`) before rendering. The renderer's sanitizer
 * drops hrefs with a scheme it does not allow (file: among them) and shows
 * "[blocked]", so the path link below would never see them. Only local file
 * URLs change; every other link, safe or not, reaches the sanitizer as written.
 */
function localizeMarkdownLink(span: string): string {
  const match = MARKDOWN_LINK_RE.exec(span);
  if (!match) return span;
  const [, open, rawDestination, close] = match;
  const angled = rawDestination.startsWith("<") && rawDestination.endsWith(">");
  const destination = angled ? rawDestination.slice(1, -1) : rawDestination;
  if (!/^file:\/\//i.test(destination)) return span;
  const target = parseLocalFileUrl(destination);
  if (!target) return span;
  const located = `${target.path}${target.line ? `:${target.line}${target.column ? `:${target.column}` : ""}` : ""}`;
  // Spaces and brackets survive only in the angle form of a destination.
  const written = /[\s()<>]/.test(located) ? `<${located}>` : located;
  return `${open}${written}${close}`;
}

/** A file URL on this machine (no host, or localhost); never a remote file share. */
function parseLocalFileUrl(source: string): LocalFileLinkTarget | null {
  try {
    const url = new URL(source);
    if (url.protocol !== "file:" || (url.host && url.host !== "localhost")) return null;
  } catch {
    return null;
  }
  return parseFileUrl(source);
}

function linkifyPlainTextLocalPaths(text: string): string {
  BARE_LOCAL_PATH_RE.lastIndex = 0;
  return text.replace(BARE_LOCAL_PATH_RE, (full, prefix: string, token: string) => {
    const [candidate, suffix] = splitTrailingPathPunctuation(token);
    if (!shouldLinkifyBareLocalPath(candidate)) return full;
    return `${prefix}[${escapeMarkdownLinkText(candidate)}](${escapeMarkdownLinkDestination(candidate)})${suffix}`;
  });
}

/** An absolute local path Lens links (a file a reader can open), by the same rule as bare paths. */
export function isLinkableLocalPath(candidate: string): boolean {
  return shouldLinkifyBareLocalPath(candidate);
}

function shouldLinkifyBareLocalPath(candidate: string): boolean {
  if (!parseLocalFileLink({ href: candidate, text: candidate })) return false;
  return /^(?:\/home|\/tmp|\/var|\/etc|\/mnt|\/opt|\/usr|\/workspace|\/repo)\//.test(
    candidate,
  );
}

function splitTrailingPathPunctuation(token: string): [string, string] {
  const match = /^(.*?)([),.;]*)$/u.exec(token);
  if (!match) return [token, ""];
  return [match[1] ?? token, match[2] ?? ""];
}

function escapeMarkdownLinkText(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/\[/g, "\\[").replace(/\]/g, "\\]");
}

function escapeMarkdownLinkDestination(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
}

function parseRawLocalFileLink(
  raw: string | undefined,
): LocalFileLinkTarget | null {
  const source = raw?.trim();
  if (!source) return null;

  if (source.startsWith("file://")) {
    return parseFileUrl(source);
  }

  if (SCHEME_RE.test(source)) return null;

  const normalized = safeDecode(source).replace(/[),.;]+$/u, "");
  // `/abs/file.ts#L42` (or `#L42C5`, `#L42-L50`): the line is in the fragment.
  const hash = normalized.indexOf("#");
  if (hash > 0) {
    const location = FILE_HASH_LOCATION_RE.exec(normalized.slice(hash));
    const target = location ? parseAbsolutePath(normalized.slice(0, hash), source) : null;
    if (target && location) {
      return { ...target, line: Number(location[1]) || undefined, column: Number(location[2]) || undefined };
    }
  }
  return parseAbsolutePath(normalized, source);
}

function parseFileUrl(source: string): LocalFileLinkTarget | null {
  try {
    const url = new URL(source);
    if (url.protocol !== "file:") return null;
    const fromPath = parseAbsolutePath(decodeURIComponent(url.pathname), source);
    if (!fromPath) return null;
    const location = FILE_HASH_LOCATION_RE.exec(url.hash);
    if (!location) return fromPath;
    return {
      ...fromPath,
      column: Number(location[2]) || undefined,
      line: Number(location[1]) || undefined,
    };
  } catch {
    return null;
  }
}

function parseAbsolutePath(
  source: string,
  raw: string,
): LocalFileLinkTarget | null {
  if (!source.startsWith("/")) return null;
  const location = LOCATION_RE.exec(source);
  if (!location) {
    return { path: source, raw };
  }

  const [, path, line, column] = location;
  if (!path.startsWith("/")) return { path: source, raw };
  return {
    column: Number(column) || undefined,
    line: Number(line) || undefined,
    path,
    raw,
  };
}

function safeDecode(source: string): string {
  try {
    return decodeURI(source);
  } catch {
    return source;
  }
}

function textFromChildren(children: ReactNode): string {
  let text = "";
  Children.forEach(children, (child) => {
    if (typeof child === "string" || typeof child === "number") {
      text += String(child);
      return;
    }
    if (Array.isArray(child)) {
      text += textFromChildren(child);
      return;
    }
    if (isValidElement<{ children?: ReactNode }>(child)) {
      text += textFromChildren(child.props.children);
    }
  });
  return text;
}

function parseWebLink(href: string | undefined): string | null {
  const source = href?.trim();
  if (!source) return null;
  try {
    const url = new URL(source);
    if (url.protocol === "http:" || url.protocol === "https:") return url.href;
    return null;
  } catch {
    return null;
  }
}

function hostnameOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return "web target";
  }
}
