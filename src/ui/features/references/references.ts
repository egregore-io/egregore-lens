// References in text, recognised and resolved in one place. A reference is
// something a document (or any text) names that Lens can open: phase 1 knows
// tickets (`T-24`) and absolute file paths. Another kind (documents, agents,
// channels, commits) is one more entry in REFERENCE_KINDS; nothing else in
// the app should carry its own pattern for them.
import {
  isLinkableLocalPath,
  parseLocalFileLink,
} from "@/ui/features/chat/rendering/MarkdownPathLink";

export type Reference =
  | { kind: "ticket"; text: string; alias: string }
  | { kind: "path"; text: string; path: string; line?: number };

type Span = { start: number; end: number; ref: Reference };

type ReferenceKind = {
  /** The whole token (a code span, a header value) is one reference of this kind. */
  exact(token: string): Reference | null;
  /** References of this kind inside prose. A kind another renderer already links in prose has none. */
  scan?(text: string): Span[];
  /** The Markdown link target written for it. */
  href(ref: Reference): string;
};

/**
 * The link target prefix for references that are not plain URLs or paths. A
 * fragment, so the Markdown renderer's sanitizer keeps it (it drops hrefs
 * with a scheme it does not know, which then render as "[blocked]").
 */
export const REFERENCE_SCHEME = "#lens-ref:";

const TICKET_ALIAS = /^T-[1-9]\d*$/;
const TICKET_IN_TEXT = /(?<![\w-])T-[1-9]\d*(?![\w-])/g;

const ticketKind: ReferenceKind = {
  exact(token) {
    const text = token.trim();
    return TICKET_ALIAS.test(text) ? { kind: "ticket", text, alias: text } : null;
  },
  scan(text) {
    return [...text.matchAll(TICKET_IN_TEXT)].map((match) => ({
      start: match.index ?? 0,
      end: (match.index ?? 0) + match[0].length,
      ref: { kind: "ticket", text: match[0], alias: match[0] },
    }));
  },
  href: (ref) => `${REFERENCE_SCHEME}ticket:${ref.text}`,
};

const pathKind: ReferenceKind = {
  exact(token) {
    const text = token.trim();
    if (!text.startsWith("/") || /\s/.test(text) || !isLinkableLocalPath(text)) return null;
    const target = parseLocalFileLink({ href: text, text });
    return target ? { kind: "path", text, path: target.path, ...(target.line ? { line: target.line } : {}) } : null;
  },
  // Bare paths in prose are already linked by the Markdown renderer's path
  // linker; its link target is the path itself, opened in a Files tab.
  href: (ref) => ref.text,
};

export const REFERENCE_KINDS: readonly ReferenceKind[] = [ticketKind, pathKind];

/** The one reference a whole token names, or null. */
export function referenceFor(token: string): Reference | null {
  for (const kind of REFERENCE_KINDS) {
    const ref = kind.exact(token);
    if (ref) return ref;
  }
  return null;
}

/** What a rendered link points at, when it is a reference. */
export function referenceFromHref(href: string | undefined): Reference | null {
  if (!href) return null;
  if (href.startsWith(REFERENCE_SCHEME)) {
    const rest = href.slice(REFERENCE_SCHEME.length);
    const colon = rest.indexOf(":");
    return colon > 0 ? referenceFor(decodeURIComponent(rest.slice(colon + 1))) : null;
  }
  return pathKind.exact(href);
}

function hrefFor(ref: Reference): string {
  for (const kind of REFERENCE_KINDS) {
    if (kind.exact(ref.text)?.kind === ref.kind) return kind.href(ref);
  }
  return ref.text;
}

function escapeDestination(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
}

const FENCE = /^\s*(```+|~~~+)/;
// Spans left as written: code spans, links and images, autolinks and inline HTML.
const PROTECTED = /(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)|!?\[[^\]\n]*\]\([^)\n]*\)|<[^>\n]+>/g;

function linkProse(text: string): string {
  const spans = REFERENCE_KINDS.flatMap((kind) => kind.scan?.(text) ?? [])
    .sort((a, b) => a.start - b.start);
  let out = "";
  let at = 0;
  for (const span of spans) {
    if (span.start < at) continue;
    out += text.slice(at, span.start) + `[${span.ref.text}](${escapeDestination(hrefFor(span.ref))})`;
    at = span.end;
  }
  return out + text.slice(at);
}

function linkLine(line: string): string {
  let out = "";
  let at = 0;
  PROTECTED.lastIndex = 0;
  for (const match of line.matchAll(PROTECTED)) {
    const start = match.index ?? 0;
    out += linkProse(line.slice(at, start));
    const ticks = match[1];
    const ref = ticks ? referenceFor(match[2].trim()) : null;
    // A code span that is exactly one reference becomes that link, still code.
    out += ref ? `[${match[0]}](${escapeDestination(hrefFor(ref))})` : match[0];
    at = start + match[0].length;
  }
  return out + linkProse(line.slice(at));
}

/**
 * The Markdown with every reference made a link: references in prose, and
 * code spans that are exactly one reference. Fenced code, existing links,
 * autolinks and inline HTML are left as written.
 */
export function linkifyReferences(markdown: string): string {
  let inFence = false;
  return markdown
    .split(/(\r?\n)/)
    .map((part) => {
      if (part === "\n" || part === "\r\n") return part;
      if (FENCE.test(part)) {
        inFence = !inFence;
        return part;
      }
      return inFence ? part : linkLine(part);
    })
    .join("");
}
