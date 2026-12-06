import {
  Children,
  isValidElement,
  useState,
  type ComponentPropsWithoutRef,
  type ReactNode,
} from "react";
import { Check, Copy, ExternalLink, Globe, PanelRight } from "lucide-react";
import {
  Button,
  HoverCard,
  HoverCardContent,
  HoverCardTrigger,
} from "@/ui/design/primitives";
import { cn } from "@/lib/utils";
import { useLensRuntimeOptional } from "@/runtime";
import { toast } from "@/stores/toasts";
import { requestBrowserUrlOpen } from "@/stores/workbench/browser";
import { useLayoutPortOptional } from "@/stores/workbench/layout/layoutStore";
import { surfaceIdsInTree } from "@/ui/workbench/protocol";
import { requestPaneActivation } from "@/ui/workbench/routing";
import { BROWSER_SURFACE_ID } from "@/ui/features/browser/browserSurface";
import { FileChip } from "@/ui/features/references/chips/kindChips";
import {
  exactLocalFileCandidates,
  parseLocalFileLink,
  sanitizeTrailingPathPunctuation,
} from "./localFileLink";

export {
  decodeBarePathProvenanceTitle,
  decodeGeneratedTrailingPunct,
  encodeGeneratedTrailingPunct,
  exactLocalFileCandidates,
  isLinkableLocalPath,
  linkifyBareLocalFilePaths,
  localizeMarkdownFileUrls,
  parseLocalFileLink,
  sanitizeTrailingPathPunctuation,
  splitTrailingPathPunctuation,
  type LocalFileLinkTarget,
} from "./localFileLink";

type MarkdownAnchorProps = ComponentPropsWithoutRef<"a"> & {
  node?: unknown;
  "data-trailing-punct"?: string;
  rawTrailing?: string;
};

export function MarkdownPathLink({
  children,
  className,
  href,
  node,
  onClick,
  "data-trailing-punct": rawTrailingPunct,
  rawTrailing,
  ...props
}: MarkdownAnchorProps) {
  void node;
  const layout = useLayoutPortOptional();
  const runtime = useLensRuntimeOptional();
  const [copiedLink, setCopiedLink] = useState(false);
  const trailingPunct = sanitizeTrailingPathPunctuation(rawTrailingPunct);
  const safeRawTrailing = sanitizeTrailingPathPunctuation(rawTrailing);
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
    // v23 A-130: locate an existing right-rail Browser by actual tree
    // membership (never regionAffinity) and always reveal/open through the
    // canonical pane-activation door (never raw unbranded layout.openSurface
    // into main, which fails the navigation conformance guard).
    const findRailBrowserId = (): string | null => {
      if (!layout) return null;
      const right = layout.state.regions.right;
      if (right.mode !== "open" || !right.tree) return null;
      const found = surfaceIdsInTree(right.tree).find(
        (id) => layout.state.surfaces[id]?.kind === "browser",
      );
      return found ?? null;
    };
    const openInBrowserDefault = () => {
      const activatedSurfaceId = requestPaneActivation(BROWSER_SURFACE_ID, { reveal: true });
      const targetSurfaceId = activatedSurfaceId ?? findRailBrowserId() ?? undefined;
      if (targetSurfaceId) {
        requestBrowserUrlOpen(webUrl, { targetSurfaceId });
      } else {
        requestBrowserUrlOpen(webUrl);
      }
    };
    const openInRail = () => {
      const activatedSurfaceId = requestPaneActivation(BROWSER_SURFACE_ID, {
        reveal: true,
        slot: "right",
      });
      const targetSurfaceId = activatedSurfaceId ?? findRailBrowserId() ?? undefined;
      if (targetSurfaceId) {
        requestBrowserUrlOpen(webUrl, { targetSurfaceId });
      } else {
        requestBrowserUrlOpen(webUrl);
      }
    };
    const copyLink = () => {
      void navigator.clipboard?.writeText(webUrl).then(() => {
        setCopiedLink(true);
        window.setTimeout(() => setCopiedLink(false), 1400);
      }).catch(() => {});
    };
    const openExternal = () => {
      const opener = runtime?.workspace?.openDefaultApplication
        ? runtime.workspace.openDefaultApplication(webUrl)
        : window.lensElectron?.openExternal?.(webUrl);
      if (!opener) {
        toast({ kind: "error", message: "Could not open the link in your system browser." });
        return;
      }
      void Promise.resolve(opener).catch((error) => {
        const message = error instanceof Error && error.message.trim()
          ? error.message.trim()
          : "Could not open the link in your system browser.";
        toast({ kind: "error", message });
      });
    };
    const host = hostnameOf(webUrl);
    const local = isLocalHost(host);
    const labelText = textFromChildren(children).trim();
    const titleText = labelText && labelText !== webUrl ? labelText : host;
    return (
      <>
        <HoverCard>
          <HoverCardTrigger asChild>
            <a
              className={cn("lens-markdown-link lens-markdown-link-web", className)}
              href={href}
              onClick={(event) => {
                onClick?.(event);
                if (event.defaultPrevented) return;
                event.preventDefault();
                openInBrowserDefault();
              }}
              {...props}
            >
              <Globe aria-hidden="true" className="lens-web-link-globe" />
              <span>{children}</span>
            </a>
          </HoverCardTrigger>
          <HoverCardContent className="lens-path-link-hovercard" data-testid="web-link-peek">
            <div className="lens-web-peek-thumb" aria-hidden="true">
              <div className="lens-web-peek-thumb-bar" />
              <div className="lens-web-peek-thumb-title">{titleText}</div>
              <div className="lens-web-peek-thumb-line" />
              <div className="lens-web-peek-thumb-line is-short" />
            </div>
            <div className="lens-path-link-hovercard-body">
              <div className="lens-path-link-hovercard-head">
                <span className="lens-path-link-hovercard-title">
                  <Globe aria-hidden="true" className="lens-path-link-hovercard-icon" />
                  <span>{titleText}</span>
                </span>
                <span className="lens-path-link-hovercard-meta">
                  {host}
                  {local ? " · local" : ""}
                </span>
              </div>
              <div className="lens-path-link-hovercard-path" title={webUrl}>
                {webUrl}
              </div>
            </div>
            <div className="lens-path-link-hovercard-actions">
              <Button
                className="lens-path-link-hovercard-action"
                onClick={openExternal}
                size="xs"
                variant="secondary"
              >
                <Globe
                  aria-hidden="true"
                  className="lens-path-link-hovercard-icon"
                />
                Open in Browser
              </Button>
              <Button
                className="lens-path-link-hovercard-action"
                onClick={openInRail}
                size="xs"
                variant="outline"
              >
                <PanelRight
                  aria-hidden="true"
                  className="lens-path-link-hovercard-icon"
                />
                Open in rail
              </Button>
              <Button
                className="lens-path-link-hovercard-action"
                onClick={copyLink}
                size="xs"
                variant="outline"
              >
                {copiedLink ? (
                  <Check aria-hidden="true" className="lens-path-link-hovercard-icon" />
                ) : (
                  <Copy aria-hidden="true" className="lens-path-link-hovercard-icon" />
                )}
                {copiedLink ? "Copied" : "Copy link"}
              </Button>
              <Button
                className="lens-path-link-hovercard-action-icon"
                onClick={openExternal}
                size="xs"
                variant="ghost"
                aria-label="Open external"
                title="Open in external browser"
              >
                <ExternalLink
                  aria-hidden="true"
                  className="lens-path-link-hovercard-icon"
                />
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
  const exactCandidates = exactLocalFileCandidates(
    target.raw,
    target.path,
    trailingPunct,
    safeRawTrailing,
  );
  return (
    <FileChip
      path={target.path}
      {...(target.line ? { line: target.line } : {})}
      written={written}
      {...(authored ? { label: authored } : {})}
      {...(href ? { href } : {})}
      {...(exactCandidates.length ? { exactCandidates } : {})}
      {...(safeRawTrailing ? { rawTrailing: safeRawTrailing } : {})}
      {...(trailingPunct ? { trailingPunct } : {})}
      {...(className ? { className } : {})}
      {...(onClick ? { onClick } : {})}
    />
  );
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

function isLocalHost(host: string): boolean {
  const normalized = host.toLowerCase();
  return (
    normalized === "localhost" ||
    normalized === "127.0.0.1" ||
    normalized === "::1" ||
    normalized === "[::1]" ||
    normalized.endsWith(".local")
  );
}
