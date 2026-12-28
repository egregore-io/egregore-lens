// The web link's and the path peek's styles ship with the link, so a surface
// that draws it outside chat (ticket text) gets chat's look too.
import "./rendering.css";
import {
  Children,
  createContext,
  isValidElement,
  useContext,
  useState,
  type ComponentPropsWithoutRef,
  type MouseEvent,
  type ReactNode,
} from "react";
import { Check, Copy, ExternalLink, Globe, PanelRight, ChartColumn, FileText, ListChecks } from "lucide-react";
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
import { isPhoneWorkbench, setPhoneFilesDrawer } from "@/stores/workbench/layout/phoneFilesDrawer";
import { useLayoutPortOptional } from "@/stores/workbench/layout/layoutStore";
import { useNavigationOptional } from "@/stores/workbench/navigation/NavigationProvider";
import { surfaceIdsInTree } from "@/ui/workbench/protocol";
import { requestPaneActivation } from "@/ui/workbench/routing";
import { BROWSER_SURFACE_ID } from "@/ui/features/browser/browserSurface";
import {
  formatProjectPageLink,
  humanizeProjectPageSlug,
  openProjectPageInNerveCenter,
  parseProjectPageHref,
  projectPageKindLabel,
  type ProjectPageLinkTarget,
} from "@/ui/features/projects/projectPageLink";
import {
  formatCommitLink,
  parseCommitHref,
} from "@/ui/features/projects/commitUri";
import {
  formatSymbolLink,
  parseSymbolHref,
} from "@/ui/features/projects/symbolUri";
import { useProjectPageTitle } from "@/ui/features/projects/projectPageTitle";
import { CommitReferenceChip, FileChip, ReferenceMenu, SymbolReferenceChip } from "@/ui/features/references/chips/kindChips";
import { PeekHeaderTools } from "@/ui/features/references/chips/PeekFoot";
import { ReferenceChip } from "@/ui/features/references/chips/ReferenceChip";
import { dismissAllReferencePeeks, ReferencePeek } from "@/ui/features/references/chips/ReferencePeek";
import {
  exactLocalFileCandidates,
  parseLocalFileLink,
  sanitizeTrailingPathPunctuation,
} from "./localFileLink";
import { openLinkFromPhone } from "./phoneLinkOpener";

export {
  decodeBarePathProvenanceTitle,
  decodeGeneratedTrailingPunct,
  encodeGeneratedTrailingPunct,
  exactLocalFileCandidates,
  isLinkableLocalPath,
  linkifyBareLocalFilePaths,
  localizeMarkdownFileUrls,
  parseLocalFileLink,
  resolveDocumentRelativeHref,
  sanitizeTrailingPathPunctuation,
  splitTrailingPathPunctuation,
  type LocalFileLinkTarget,
} from "./localFileLink";

export type MarkdownWebLinkTarget = "in-app" | "external";

export type MarkdownLinkOptions = {
  documentPath?: string | null;
  webLinkTarget?: MarkdownWebLinkTarget;
};

export const MarkdownLinkOptionsContext = createContext<MarkdownLinkOptions>({
  documentPath: null,
  webLinkTarget: "in-app",
});

type MarkdownAnchorProps = ComponentPropsWithoutRef<"a"> & {
  node?: unknown;
  "data-trailing-punct"?: string;
  rawTrailing?: string;
  webLinkTarget?: MarkdownWebLinkTarget;
};

const RAW_RELATIVE_PROJECT_PAGE_RE = /^(?:\.?\/)?(?:plans|docs|reports)\/[^\s]+$/i;

function ProjectPageLinkChip({
  projectPage,
  written,
  href,
  className,
  trailingPunct,
  onClick,
  onAuxClick,
  onMouseDown,
}: {
  projectPage: ProjectPageLinkTarget;
  written: string;
  href?: string;
  className?: string;
  trailingPunct?: string;
  onClick?: MarkdownAnchorProps["onClick"];
  onAuxClick?: MarkdownAnchorProps["onAuxClick"];
  onMouseDown?: MarkdownAnchorProps["onMouseDown"];
}) {
  const navigation = useNavigationOptional();
  const canonical = formatProjectPageLink(projectPage);
  const isRawRef = /^lens:\/\//i.test(written) || RAW_RELATIVE_PROJECT_PAGE_RE.test(written);
  const authored = isRawRef ? undefined : written;
  const resolvedTitle = useProjectPageTitle(authored ? null : projectPage);
  const displayLabel = authored ?? resolvedTitle ?? humanizeProjectPageSlug(projectPage.slug);
  const Icon =
    projectPage.kind === "reports"
      ? ChartColumn
      : projectPage.kind === "plans"
        ? ListChecks
        : FileText;
  const docKind =
    projectPage.kind === "reports"
      ? "report"
      : projectPage.kind === "plans"
        ? "plan"
        : "brief";
  const activateProjectPage = (event: MouseEvent<HTMLElement>) => {
    onClick?.(event as MouseEvent<HTMLAnchorElement>);
    if (event.defaultPrevented) return;
    event.preventDefault();
    event.stopPropagation();
    dismissAllReferencePeeks();
    openProjectPageInNerveCenter(projectPage, navigation);
  };
  return (
    <>
      <ReferencePeek
        target={{ kind: "project-page", page: projectPage }}
        actions={{ open: () => openProjectPageInNerveCenter(projectPage, navigation) }}
        label={`${displayLabel} preview`}
        anchor="text"
      >
      <ReferenceMenu
        source={{ kind: "project-page", target: projectPage }}
        link={canonical}
        id={canonical}
        idLabel="Copy link"
      >
        <ReferenceChip
          as="a"
          kind="file"
          written={written}
          label={displayLabel}
          data-document-kind={docKind}
          data-lens-project-page-link={canonical}
          mark={<Icon className="lens-refchip-icon" aria-hidden="true" strokeWidth={1.75} />}
          description={`${projectPageKindLabel(projectPage.kind)} · Nerve Center`}
          className={["lens-markdown-link lens-markdown-link-local lens-markdown-link-project-page", className]
            .filter(Boolean)
            .join(" ")}
          href={href ?? canonical}
          onClick={activateProjectPage}
          onAuxClick={(event: MouseEvent<HTMLElement>) => {
            onAuxClick?.(event as MouseEvent<HTMLAnchorElement>);
            if (event.button === 1) activateProjectPage(event);
          }}
          onMouseDown={(event: MouseEvent<HTMLElement>) => {
            onMouseDown?.(event as MouseEvent<HTMLAnchorElement>);
            if (event.button === 1) event.preventDefault();
          }}
        />
      </ReferenceMenu>
      </ReferencePeek>
      {trailingPunct}
    </>
  );
}

export function MarkdownPathLink({
  children,
  className,
  href,
  node,
  onAuxClick,
  onClick,
  onMouseDown,
  "data-trailing-punct": rawTrailingPunct,
  rawTrailing,
  webLinkTarget: propWebLinkTarget,
  ...props
}: MarkdownAnchorProps) {
  void node;
  const linkOptions = useContext(MarkdownLinkOptionsContext);
  const effectiveWebLinkTarget = propWebLinkTarget ?? linkOptions.webLinkTarget ?? "in-app";
  const layout = useLayoutPortOptional();
  const runtime = useLensRuntimeOptional();
  const [peekOpen, setPeekOpen] = useState(false);
  const [peekExpanded, setPeekExpanded] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);
  const trailingPunct = sanitizeTrailingPathPunctuation(rawTrailingPunct);
  const safeRawTrailing = sanitizeTrailingPathPunctuation(rawTrailing);
  const projectPage = parseProjectPageHref(href);
  if (projectPage) {
    const canonical = formatProjectPageLink(projectPage);
    const written = textFromChildren(children).trim() || canonical;
    return (
      <ProjectPageLinkChip
        projectPage={projectPage}
        written={written}
        href={href}
        className={className}
        trailingPunct={trailingPunct}
        onClick={onClick}
        onAuxClick={onAuxClick}
        onMouseDown={onMouseDown}
      />
    );
  }
  const commit = parseCommitHref(href);
  if (commit) {
    const canonical = formatCommitLink(commit);
    const written = textFromChildren(children).trim() || canonical;
    return (
      <CommitReferenceChip
        commit={commit}
        written={written}
        href={href}
        className={className}
      />
    );
  }
  const symbol = parseSymbolHref(href);
  if (symbol) {
    const canonical = formatSymbolLink(symbol);
    const written = textFromChildren(children).trim() || canonical;
    return (
      <SymbolReferenceChip
        symbol={symbol}
        written={written}
        href={href}
        className={className}
        trailingPunct={trailingPunct}
        onClick={onClick as ((event: MouseEvent<HTMLElement>) => void) | undefined}
        onAuxClick={onAuxClick as ((event: MouseEvent<HTMLElement>) => void) | undefined}
        onMouseDown={onMouseDown as ((event: MouseEvent<HTMLElement>) => void) | undefined}
      />
    );
  }
  const target = parseLocalFileLink({
    documentPath: linkOptions.documentPath,
    href,
    text: textFromChildren(children),
  });

  if (!target) {
    const webUrl = parseWebLink(href);
    if (!webUrl) {
      const trimmedHref = href?.trim() ?? "";
      const isFragment = trimmedHref.startsWith("#");
      const isUnhandledLocal = isFragment || isUnhandledLocalHref(trimmedHref);
      const { target: rawTarget, rel: rawRel, ...restAnchorProps } = props;
      const safeAnchorProps = isUnhandledLocal
        ? restAnchorProps
        : {
            ...restAnchorProps,
            ...(rawTarget !== undefined ? { target: rawTarget } : {}),
            ...(rawRel !== undefined ? { rel: rawRel } : {}),
          };
      const handleFallbackActivate = (event: MouseEvent<HTMLAnchorElement>) => {
        onClick?.(event);
        if (isFragment) {
          event.preventDefault();
          const heading = findDocumentAnchorTarget(event.currentTarget, trimmedHref);
          heading?.scrollIntoView?.({ behavior: "smooth", block: "start" });
          return;
        }
        // The phone never follows a raw href: it would navigate the app away.
        if (openLinkFromPhone(event, trimmedHref)) return;
        if (isUnhandledLocal) {
          event.preventDefault();
        }
      };
      return (
        <>
          <a
            className={cn("lens-markdown-link", className)}
            href={href}
            onClick={handleFallbackActivate}
            onAuxClick={(event) => {
              onAuxClick?.(event);
              if (event.button === 1) {
                event.preventDefault();
                event.stopPropagation();
                if (isFragment) {
                  const heading = findDocumentAnchorTarget(event.currentTarget, trimmedHref);
                  heading?.scrollIntoView?.({ behavior: "smooth", block: "start" });
                }
              }
            }}
            onMouseDown={(event) => {
              onMouseDown?.(event);
              if (event.button === 1) event.preventDefault();
            }}
            {...safeAnchorProps}
          >
            {children}
          </a>
          {trailingPunct}
        </>
      );
    }
    // A-130: locate an existing right-rail Browser by actual tree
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
        if (isPhoneWorkbench()) setPhoneFilesDrawer(targetSurfaceId);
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
      if (openLinkFromPhone(null, webUrl)) return;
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
    const openWebLinkDefault = () => {
      if (isPhoneWorkbench()) {
        openInRail();
      } else if (effectiveWebLinkTarget === "external") {
        openExternal();
      } else {
        openInBrowserDefault();
      }
    };
    const host = hostnameOf(webUrl);
    const local = isLocalHost(host);
    const labelText = textFromChildren(children).trim();
    const titleText = labelText && labelText !== webUrl ? labelText : host;
    return (
      <>
        <HoverCard open={peekOpen} onOpenChange={open => {
          setPeekOpen(open);
          if (!open) setPeekExpanded(false);
        }}>
          <HoverCardTrigger asChild>
            <a
              className={cn("lens-markdown-link lens-markdown-link-web", className)}
              href={href}
              title={props.title ?? webUrl}
              onClick={(event) => {
                onClick?.(event);
                if (event.defaultPrevented) return;
                event.preventDefault();
                if (openLinkFromPhone(event, webUrl)) return;
                openWebLinkDefault();
              }}
              onAuxClick={(event) => {
                onAuxClick?.(event);
                if (event.button === 1) {
                  event.preventDefault();
                  event.stopPropagation();
                  openWebLinkDefault();
                }
              }}
              onMouseDown={(event) => {
                onMouseDown?.(event);
                if (event.button === 1) event.preventDefault();
              }}
              {...props}
            >
              <Globe aria-hidden="true" className="lens-web-link-globe" />
              <span>{children}</span>
            </a>
          </HoverCardTrigger>
          <HoverCardContent className="lens-path-link-hovercard" data-expanded={peekExpanded} data-testid="web-link-peek">
            <div className="lens-peek-v2-header">
              <div className="lens-peek-v2-bar">
                <Globe aria-hidden="true" /> Web link
                {local && <span className="lens-peek-scope">Local</span>}
                <PeekHeaderTools
                  expanded={peekExpanded}
                  onExpand={() => setPeekExpanded(value => !value)}
                  onClose={() => { setPeekExpanded(false); setPeekOpen(false); }}
                />
              </div>
              <div className="lens-peek-title">{titleText}</div>
              <div className="lens-path-link-hovercard-path" title={webUrl}>{webUrl}</div>
            </div>
            <div className="lens-path-link-hovercard-actions">
              <Button
                className="lens-path-link-hovercard-action"
                onClick={openExternal}
                size="xs"
                variant="secondary"
              >
                Open in Browser
              </Button>
              <Button
                className="lens-path-link-hovercard-action"
                aria-label="Open in rail" title="Open in rail"
                data-desktop-rail-action=""
                onClick={openInRail}
                size="xs"
                variant="outline"
              >
                <PanelRight
                  aria-hidden="true"
                  className="lens-path-link-hovercard-icon"
                />
              </Button>
              <Button
                className="lens-path-link-hovercard-action"
                aria-label={copiedLink ? "Copied" : "Copy link"} title={copiedLink ? "Copied" : "Copy link"}
                onClick={copyLink}
                size="xs"
                variant="outline"
              >
                {copiedLink ? (
                  <Check aria-hidden="true" className="lens-path-link-hovercard-icon" />
                ) : (
                  <Copy aria-hidden="true" className="lens-path-link-hovercard-icon" />
                )}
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
  const authored = /^(?:\/|~[\\/]|file:|[a-z]:[\\/])/i.test(written.trim()) ? undefined : written;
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

/** The http(s) URL a link opens as a web link (chat's scheme allowlist), or null. */
export function parseWebLink(href: string | undefined): string | null {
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

function isUnhandledLocalHref(href: string): boolean {
  if (!href) return true;
  if (
    href.startsWith("#") ||
    href.startsWith("/") ||
    href.startsWith("./") ||
    href.startsWith("../") ||
    /^file:/i.test(href)
  ) {
    return true;
  }
  return !/^[a-zA-Z][a-zA-Z\d+.-]*:/.test(href);
}

function slugifyHeading(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_\s-]/gu, "")
    .replace(/\s/g, "-");
}

function findDocumentAnchorTarget(
  anchorEl: HTMLElement,
  rawHref: string,
): HTMLElement | null {
  const rawFragment = rawHref.trim().slice(1);
  if (!rawFragment) return null;
  let decoded = rawFragment;
  try {
    decoded = decodeURIComponent(rawFragment);
  } catch {
    // keep rawFragment
  }
  const container =
    anchorEl.closest(".markdown-file-preview") ??
    anchorEl.ownerDocument?.body ??
    null;
  if (!container) return null;

  for (const el of container.querySelectorAll<HTMLElement>("[id]")) {
    if (el.id === rawFragment || el.id === decoded) return el;
  }

  const targetSlug = decoded.toLowerCase();
  const seen = new Map<string, number>();
  for (const heading of container.querySelectorAll<HTMLElement>(
    "h1, h2, h3, h4, h5, h6",
  )) {
    const base = slugifyHeading(heading.textContent ?? "");
    if (!base) continue;
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    const slug = count === 0 ? base : `${base}-${count}`;
    if (slug === targetSlug) return heading;
  }
  return null;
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
