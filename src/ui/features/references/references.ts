// References in text, recognised and resolved in one place. A reference is
// something text names that Lens can open: a ticket (`T-24`), an absolute
// file path, and whatever kinds are registered. Kinds live in ONE registry:
// core registers tickets and paths here; an owner (a plugin, through its
// declared door) registers its own kinds with `registerReferenceKind`. Every
// surface (agent chats, channels, comment threads, board text, documents)
// links through `linkifyReferences` / `ReferenceText` and opens through
// `openReference`; nothing else in the app carries its own pattern.
import {
  isLinkableLocalPath,
  parseLocalFileLink,
} from "@/ui/features/chat/rendering/MarkdownPathLink";

/** One reference: its kind, the text as written, and the value its kind resolves. */
export type Reference = {
  kind: string;
  text: string;
  /** What the kind opens: the ticket alias, the file path, an agent name... */
  value: string;
  /** For a path: the line it points at. */
  line?: number;
  /** For a ticket: its alias (the same as `value`). */
  alias?: string;
  /** For a path: the path (the same as `value`). */
  path?: string;
};

export type ReferenceSpan = { start: number; end: number; ref: Reference };

/** What `open` needs from the host (a layout to open a tab in, for example). */
export type ReferenceOpenContext = Readonly<Record<string, unknown>>;

export type ReferenceKind = {
  /** Stable id, written into links (`#lens-ref:<id>:<text>`): letters, digits, `.`, `_`, `/`, `-`. */
  id: string;
  /** The whole token (a code span, a header value) is one reference of this kind. */
  exact(token: string): Reference | null;
  /** References of this kind inside prose. A kind another renderer already links in prose has none. */
  scan?(text: string): ReferenceSpan[];
  /** The Markdown link target written for it (default: the `#lens-ref:` form). */
  href?(ref: Reference): string;
  /** Open it (in a tab of its own, never replacing the view). False: could not. */
  open?(ref: Reference, context: ReferenceOpenContext): boolean | void;
  /** A short hover line (title, status, owner), or null. */
  describe?(ref: Reference): string | null;
};

/**
 * The link target prefix for references that are not plain URLs or paths. A
 * fragment, so the Markdown renderer's sanitizer keeps it (it drops hrefs
 * with a scheme it does not know, which then render as "[blocked]").
 */
export const REFERENCE_SCHEME = "#lens-ref:";

const KIND_ID = /^[a-z][a-z0-9._/-]{0,63}$/i;

const TICKET_ALIAS = /^T-[1-9]\d*$/;
const TICKET_IN_TEXT = /(?<![\w-])T-[1-9]\d*(?![\w-])/g;

const ticketKind: ReferenceKind = {
  id: "ticket",
  exact(token) {
    const text = token.trim();
    return TICKET_ALIAS.test(text) ? { kind: "ticket", text, value: text, alias: text } : null;
  },
  scan(text) {
    return [...text.matchAll(TICKET_IN_TEXT)].map((match) => ({
      start: match.index ?? 0,
      end: (match.index ?? 0) + match[0].length,
      ref: { kind: "ticket", text: match[0], value: match[0], alias: match[0] },
    }));
  },
};

const pathKind: ReferenceKind = {
  id: "path",
  exact(token) {
    const text = token.trim();
    if (!text.startsWith("/") || /\s/.test(text) || !isLinkableLocalPath(text)) return null;
    const target = parseLocalFileLink({ href: text, text });
    return target
      ? { kind: "path", text, value: target.path, path: target.path, ...(target.line ? { line: target.line } : {}) }
      : null;
  },
  // Bare paths in prose are already linked by the Markdown renderer's path
  // linker; its link target is the path itself, opened in a Files tab.
  href: (ref) => ref.text,
};

const kinds = new Map<string, ReferenceKind>([[ticketKind.id, ticketKind], [pathKind.id, pathKind]]);
const BUILT_IN = new Set(kinds.keys());
let revision = 0;
const listeners = new Set<() => void>();

/**
 * Add a kind (or add behaviour, such as `open`, to a built-in kind). Returns
 * its removal. A second registration of the same id by someone else is
 * refused: one owner per kind.
 */
export function registerReferenceKind(kind: ReferenceKind): () => void {
  if (!KIND_ID.test(kind.id)) throw new Error(`Invalid reference kind id: ${kind.id}`);
  const existing = kinds.get(kind.id);
  if (existing && !BUILT_IN.has(kind.id)) throw new Error(`Reference kind already registered: ${kind.id}`);
  const next = existing ? { ...existing, ...pickBehaviour(kind) } : kind;
  kinds.set(kind.id, next);
  changed();
  return () => {
    if (kinds.get(kind.id) !== next) return;
    if (existing) kinds.set(kind.id, existing);
    else kinds.delete(kind.id);
    changed();
  };
}

// A built-in kind keeps its recognisers; only how it opens and describes itself is added.
function pickBehaviour(kind: ReferenceKind): Partial<ReferenceKind> {
  return {
    ...(kind.open ? { open: kind.open } : {}),
    ...(kind.describe ? { describe: kind.describe } : {}),
  };
}

function changed() {
  revision += 1;
  for (const listener of listeners) listener();
}

/** For surfaces that re-render when kinds come and go. */
export function subscribeReferenceKinds(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function referenceKindsRevision(): number {
  return revision;
}

export function referenceKind(id: string): ReferenceKind | null {
  return kinds.get(id) ?? null;
}

/** The one reference a whole token names, or null. */
export function referenceFor(token: string): Reference | null {
  for (const kind of kinds.values()) {
    const ref = kind.exact(token);
    if (ref) return ref;
  }
  return null;
}

/** What a rendered link points at, when it is a reference of a registered kind. */
export function referenceFromHref(href: string | undefined): Reference | null {
  if (!href) return null;
  if (href.startsWith(REFERENCE_SCHEME)) {
    const rest = href.slice(REFERENCE_SCHEME.length);
    const colon = rest.indexOf(":");
    if (colon <= 0) return null;
    const kind = kinds.get(rest.slice(0, colon));
    let text: string;
    try {
      text = decodeURIComponent(rest.slice(colon + 1));
    } catch {
      return null;
    }
    return kind?.exact(text) ?? null;
  }
  return pathKind.exact(href);
}

export function hrefForReference(ref: Reference): string {
  const kind = kinds.get(ref.kind);
  if (kind?.href) return kind.href(ref);
  return `${REFERENCE_SCHEME}${ref.kind}:${encodeURIComponent(ref.text)}`;
}

/** Open a reference through its kind. False when its kind cannot open it here. */
export function openReference(ref: Reference, context: ReferenceOpenContext): boolean {
  const open = kinds.get(ref.kind)?.open;
  if (!open) return false;
  return open(ref, context) !== false;
}

export function describeReference(ref: Reference): string | null {
  return kinds.get(ref.kind)?.describe?.(ref) ?? null;
}

/** The references in plain prose, in order, never overlapping. */
export function scanReferences(text: string): ReferenceSpan[] {
  const spans: ReferenceSpan[] = [];
  for (const kind of kinds.values()) {
    if (kind.scan) spans.push(...kind.scan(text));
  }
  spans.sort((a, b) => a.start - b.start || b.end - a.end);
  const kept: ReferenceSpan[] = [];
  let at = 0;
  for (const span of spans) {
    if (span.start < at) continue;
    kept.push(span);
    at = span.end;
  }
  return kept;
}

function escapeDestination(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
}

const FENCE = /^\s*(```+|~~~+)/;
// Spans left as written: code spans, links and images, autolinks and inline HTML.
const PROTECTED = /(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)|!?\[[^\]\n]*\]\([^)\n]*\)|<[^>\n]+>/g;

function linkProse(text: string): string {
  let out = "";
  let at = 0;
  for (const span of scanReferences(text)) {
    out += text.slice(at, span.start) + `[${span.ref.text}](${escapeDestination(hrefForReference(span.ref))})`;
    at = span.end;
  }
  return out + text.slice(at);
}

export type LinkifyOptions = {
  /** A code span that is exactly a file path becomes a link (documents); chat keeps it literal. */
  pathsInCode?: boolean;
};

function linkLine(line: string, options: LinkifyOptions): string {
  let out = "";
  let at = 0;
  PROTECTED.lastIndex = 0;
  for (const match of line.matchAll(PROTECTED)) {
    const start = match.index ?? 0;
    out += linkProse(line.slice(at, start));
    const ticks = match[1];
    let ref = ticks ? referenceFor(match[2].trim()) : null;
    if (ref?.kind === "path" && options.pathsInCode === false) ref = null;
    // A code span that is exactly one reference becomes that link, still code.
    out += ref ? `[${match[0]}](${escapeDestination(hrefForReference(ref))})` : match[0];
    at = start + match[0].length;
  }
  return out + linkProse(line.slice(at));
}

// Linkifying the same text again (a re-render, a long chat) costs a lookup.
const linked = new Map<string, { revision: number; markdown: string }>();
const LINKED_MAX = 5000;

/**
 * The Markdown with every reference made a link: references in prose, and
 * code spans that are exactly one reference. Fenced code, existing links,
 * autolinks and inline HTML are left as written.
 */
export function linkifyReferences(markdown: string, options: LinkifyOptions = {}): string {
  const key = options.pathsInCode === false ? `\u0000${markdown}` : markdown;
  const cached = linked.get(key);
  if (cached && cached.revision === revision) return cached.markdown;
  let inFence = false;
  const result = markdown
    .split(/(\r?\n)/)
    .map((part) => {
      if (part === "\n" || part === "\r\n") return part;
      if (FENCE.test(part)) {
        inFence = !inFence;
        return part;
      }
      return inFence ? part : linkLine(part, options);
    })
    .join("");
  if (linked.size >= LINKED_MAX) linked.delete(linked.keys().next().value!);
  linked.set(key, { revision, markdown: result });
  return result;
}
