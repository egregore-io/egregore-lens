import {
  Children,
  isValidElement,
  type ComponentPropsWithoutRef,
  type ReactNode,
} from "react";
import { ExternalLink, Globe } from "lucide-react";
import {
  Button,
  HoverCard,
  HoverCardContent,
  HoverCardTrigger,
} from "@/ui/design/primitives";
import { cn } from "@/lib/utils";
import { requestBrowserUrlOpen } from "@/stores/workbench/browser";
import { requestPaneActivation } from "@/ui/workbench/routing";
import { BROWSER_SURFACE_ID } from "@/ui/features/browser/browserSurface";
import { FileChip } from "@/ui/features/references/chips/kindChips";
import {
  exactLocalFileCandidates,
  parseLocalFileLink,
  splitTrailingPathPunctuation,
} from "./localFileLink";

export {
  exactLocalFileCandidates,
  isLinkableLocalPath,
  linkifyBareLocalFilePaths,
  parseLocalFileLink,
  splitTrailingPathPunctuation,
  type LocalFileLinkTarget,
} from "./localFileLink";

type MarkdownAnchorProps = ComponentPropsWithoutRef<"a"> & {
  node?: unknown;
  "data-trailing-punct"?: string;
};

export function MarkdownPathLink({
  children,
  className,
  href,
  node,
  onClick,
  "data-trailing-punct": rawTrailingPunct,
  ...props
}: MarkdownAnchorProps) {
  void node;
  const trailingPunct = typeof rawTrailingPunct === "string" && rawTrailingPunct ? rawTrailingPunct : undefined;
  const target = parseLocalFileLink({ href, text: textFromChildren(children) });

  if (!target) {
    const webUrl = parseWebLink(href);
    if (!webUrl) {
      return (
        <>
          <a
            className={cn("lens-markdown-link", className)}
            href={href}
            onClick={onClick}
            {...props}
          >
            {children}
          </a>
          {trailingPunct}
        </>
      );
    }
    // Web links mirror the local-file affordance (Earl): default click opens
    // the IN-APP browser surface; the hover card offers both actions.
    const openInApp = () => {
      requestPaneActivation(BROWSER_SURFACE_ID, { reveal: true });
      requestBrowserUrlOpen(webUrl);
    };
    const openExternal = () => {
      void window.lensElectron?.openExternal?.(webUrl);
    };
    return (
      <>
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
        {trailingPunct}
      </>
    );
  }

  // A local file is a file chip with its peek (the approved reference
  // styles): its name and telling folder, the lines at the reference or a
  // thumbnail on hover, Files on click. An author's own link text stays its label.
  const written = textFromChildren(children) || target.raw;
  const authored = /^(?:\/|~\/|file:)/i.test(written.trim()) ? undefined : written;
  const exactCandidates = authored ? [] : exactLocalFileCandidates(target.raw, target.path, trailingPunct);
  const rawTrailing = authored ? undefined : rawTrailingSuffix(target.raw, target.path);
  return (
    <FileChip
      path={target.path}
      {...(target.line ? { line: target.line } : {})}
      written={written}
      {...(authored ? { label: authored } : {})}
      {...(href ? { href } : {})}
      {...(exactCandidates.length ? { exactCandidates } : {})}
      {...(rawTrailing ? { rawTrailing } : {})}
      {...(trailingPunct ? { trailingPunct } : {})}
      {...(className ? { className } : {})}
      {...(onClick ? { onClick } : {})}
    />
  );
}

function rawTrailingSuffix(raw: string, parsedPath: string): string | undefined {
  const source = raw.trim();
  if (!source || source.startsWith("file://")) return undefined;
  let decoded = source;
  try {
    decoded = decodeURI(source);
  } catch {
    decoded = source;
  }
  const [withoutPunct, trailing] = splitTrailingPathPunctuation(decoded);
  return withoutPunct === parsedPath && trailing ? trailing : undefined;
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
