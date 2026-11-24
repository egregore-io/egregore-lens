// References in text, recognised and resolved in one place. A reference is
// something text names that Lens can open: a ticket (`T-24`), an absolute
// file path, and whatever kinds are registered. Kinds live in ONE registry:
// core registers tickets and paths here; an owner (a plugin, through its
// declared door) registers its own kinds with `registerReferenceKind`. Every
// surface (agent chats, channels, comment threads, board text, documents)
// links through `remarkReferences` (on the parsed Markdown tree, never the
// source string) or `ReferenceText` (plain text), and opens through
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
  /**
   * References of this kind inside prose, in order; it may stop after `limit`
   * (only that many are used). A kind another renderer already links in prose has none.
   */
  scan?(text: string, limit: number): ReferenceSpan[];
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
  scan(text, limit) {
    const spans: ReferenceSpan[] = [];
    for (const match of text.matchAll(TICKET_IN_TEXT)) {
      if (spans.length >= limit) break;
      const start = match.index ?? 0;
      spans.push({ start, end: start + match[0].length, ref: { kind: "ticket", text: match[0], value: match[0], alias: match[0] } });
    }
    return spans;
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

/**
 * At most this many references become links in one text (one plain text, one
 * rendered Markdown block). The work stops there; the rest stays plain text,
 * never dropped.
 */
export const REFERENCE_LINK_LIMIT = 500;

// How far a word is followed either side of a reference to see whether it is
// part of a URL, a path or an address (bounded, so a huge word costs little).
const WORD_REACH = 2048;
const WORD_EDGE = /[\s()[\]{}<>"'`]/;

/** True when the span sits inside a URL, a file path, an e-mail or a file name. */
function insideWord(text: string, start: number, end: number): boolean {
  // Link-shaped source the renderer did not resolve here (`[T-1][spec]`, `[T-1](`): left as written.
  if (text[start - 1] === "[" && /^\]\s?[[(]/.test(text.slice(end, end + 3))) return true;
  let from = start;
  while (from > 0 && start - from < WORD_REACH && !WORD_EDGE.test(text[from - 1])) from -= 1;
  let to = end;
  while (to < text.length && to - end < WORD_REACH && !WORD_EDGE.test(text[to])) to += 1;
  const word = text.slice(from, to);
  // A slash (URL, path), an address's `x@`; a leading `@` (a mention) is fine.
  if (/[/\\]|\w@/.test(word) || /^www\./i.test(word)) return true;
  // A file name or a host (`T-1.md`, `T-1.example.test`), not a sentence's full stop.
  return /^\.\w/.test(text.slice(end, end + 2)) || /\w\.$/.test(text.slice(Math.max(0, start - 2), start));
}

/**
 * The references in plain prose, in order, never overlapping, at most
 * `limit`. A reference inside a URL, a path or an address is part of that
 * word, not a reference.
 */
export function scanReferences(text: string, limit = REFERENCE_LINK_LIMIT): ReferenceSpan[] {
  if (limit <= 0 || !text) return [];
  const spans: ReferenceSpan[] = [];
  // A kind that stopped at the limit has not looked past its last span: nothing after it is known.
  let horizon = Infinity;
  for (const kind of kinds.values()) {
    if (!kind.scan) continue;
    const found = kind.scan(text, limit);
    const count = Math.min(found.length, limit);
    for (let index = 0; index < count; index += 1) spans.push(found[index]);
    if (found.length >= limit && count > 0) horizon = Math.min(horizon, found[count - 1].end);
  }
  spans.sort((a, b) => a.start - b.start || b.end - a.end);
  const kept: ReferenceSpan[] = [];
  let at = 0;
  for (const span of spans) {
    if (kept.length >= limit || span.end > horizon) break;
    if (span.start < at || insideWord(text, span.start, span.end)) continue;
    kept.push(span);
    at = span.end;
  }
  return kept;
}

export type ReferenceMarkdownOptions = {
  /** A code span that is exactly a file path becomes a link (documents); chat keeps it literal. */
  pathsInCode?: boolean;
  /** Links per rendered block (default REFERENCE_LINK_LIMIT). */
  limit?: number;
};

// The parsed Markdown (mdast), as much of it as this needs.
type MdNode = {
  type: string;
  value?: string;
  url?: string;
  title?: string | null;
  children?: MdNode[];
  data?: { hProperties?: Record<string, string> };
};

// Never looked into: links (inline, reference-style and autolinks, whose text
// is the URL), images, definitions, code of every kind, math and raw HTML.
const OPAQUE = new Set([
  "link", "linkReference", "image", "imageReference", "definition", "footnoteReference",
  "code", "inlineCode", "html", "math", "inlineMath", "yaml", "toml",
]);
// Raw inline HTML whose content is a link or code: what follows its open tag stays as written.
const RAW_OPEN = /^<(a|code|pre|kbd|samp|script|style|textarea|svg|math)(?=[\s>/])/i;
const RAW_CLOSE = /^<\/(a|code|pre|kbd|samp|script|style|textarea|svg|math)\s*>/i;

/**
 * Marks a link this plugin made (the row's budget counts exactly these): its
 * title, which the Markdown sanitizer keeps (a data attribute it drops). The
 * renderer reads and removes it; it is never shown.
 */
// A nonce made when this module loads: an author cannot write it, so an
// authored title is never taken as proof that a link was generated.
const MARK_NONCE =
  typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
export const REFERENCE_TITLE = `lens-reference:${MARK_NONCE}:`;

/** The kind a marked link carries, or null for an author's own link. */
export function referenceMark(title: unknown): string | null {
  return typeof title === "string" && title.startsWith(REFERENCE_TITLE) ? title.slice(REFERENCE_TITLE.length) : null;
}

function linkNode(ref: Reference, children: MdNode[]): MdNode {
  return markedLink(hrefForReference(ref), ref.kind, children);
}

function markedLink(url: string, kind: string, children: MdNode[]): MdNode {
  return { type: "link", url, title: `${REFERENCE_TITLE}${kind}`, children };
}

const WEB_URL = /^https?:\/\/[^\s<>"'`]+$/i;


/**
 * A code span that is exactly one reference: a ticket or registered kind, an
 * absolute path (with `:line` or `#L` as the path parser reads it; no `~/`
 * shorthand: it would need a home directory per runtime),
 * or one http(s) URL. Null for anything else (other schemes, prose).
 */
export function codeSpanReference(value: string, pathsInCode = true): { url: string; kind: string; ref: Reference | null } | null {
  const text = value.trim();
  if (!text) return null;
  const ref = referenceFor(text);
  if (ref && (ref.kind !== "path" || pathsInCode)) return { url: hrefForReference(ref), kind: ref.kind, ref };
  if (WEB_URL.test(text)) {
    try {
      const url = new URL(text);
      if (url.protocol === "http:" || url.protocol === "https:") return { url: text, kind: "url", ref: null };
    } catch {
      return null;
    }
  }
  return null;
}

function linkChildren(parent: MdNode, budget: { left: number }, options: ReferenceMarkdownOptions): void {
  const children = parent.children;
  if (!children?.length) return;
  const next: MdNode[] = [];
  let raw = 0;
  // Link-shaped source the parser did not resolve here (a reference-style
  // link whose definition is in another streamed block: `[label][ref]`,
  // `[label](`): everything inside its label stays as written, whatever the
  // nodes (text, code, emphasis), so it never acquires another action.
  const labels = unresolvedLabels(children);
  const inLabel = (from: number, to: number) => labels.some(([start, end]) => from >= start && to <= end);
  let offset = 0;
  for (const child of children) {
    const width = child.type === "text" ? (child.value ?? "").length : 1;
    const at0 = offset;
    offset += width;
    if (child.type !== "text" && inLabel(at0, at0 + width)) {
      next.push(child);
      continue;
    }
    if (budget.left <= 0 || raw > 0) {
      if (child.type === "html") raw = rawDepth(raw, child.value ?? "");
      next.push(child);
      continue;
    }
    if (child.type === "text" && child.value) {
      let at = 0;
      for (const span of scanReferences(child.value, budget.left)) {
        if (inLabel(at0 + span.start, at0 + span.end)) continue;
        if (span.start > at) next.push({ type: "text", value: child.value.slice(at, span.start) });
        next.push(linkNode(span.ref, [{ type: "text", value: child.value.slice(span.start, span.end) }]));
        budget.left -= 1;
        at = span.end;
      }
      next.push(at === 0 ? child : { type: "text", value: child.value.slice(at) });
      continue;
    }
    if (child.type === "inlineCode") {
      // The intended exception: a code span that is exactly one reference (a
      // ticket or kind, a path, an http(s) URL) is that link, still code.
      const exact = codeSpanReference(child.value ?? "", options.pathsInCode !== false);
      if (exact) {
        next.push(markedLink(exact.url, exact.kind, [child]));
        budget.left -= 1;
      } else {
        next.push(child);
      }
      continue;
    }
    if (child.type === "html") raw = rawDepth(raw, child.value ?? "");
    else if (!OPAQUE.has(child.type)) linkChildren(child, budget, options);
    next.push(child);
  }
  if (next.length !== children.length || next.some((node, index) => node !== children[index])) parent.children = next;
}

/**
 * The label ranges of unresolved link-shaped source among sibling nodes, in a
 * flattened view (a text node is its characters, any other node one
 * placeholder): from `[` to the `]` directly followed by `[` or `(`.
 */
function unresolvedLabels(children: MdNode[]): Array<[number, number]> {
  const flat = children.map((child) => (child.type === "text" ? child.value ?? "" : "\u0000")).join("");
  if (!flat.includes("[")) return [];
  const ranges: Array<[number, number]> = [];
  for (const match of flat.matchAll(/\[[^[\]]*\](?=\s?[[(])/g)) {
    const start = match.index ?? 0;
    ranges.push([start, start + match[0].length]);
  }
  return ranges;
}

// Inline HTML arrives one tag per node: an open tag deepens, its close tag ends it.
function rawDepth(depth: number, html: string): number {
  const tag = html.trim();
  if (RAW_CLOSE.test(tag)) return Math.max(0, depth - 1);
  return RAW_OPEN.test(tag) && !tag.endsWith("/>") ? depth + 1 : depth;
}

/**
 * A remark plugin (runs after GFM, on the parsed tree): references in prose
 * text become links, and a code span that is exactly one reference becomes
 * that link. Source bytes are never rewritten: URLs, autolinks, existing
 * links, code, images, math and raw HTML are left as parsed.
 */
export function remarkReferences(options: ReferenceMarkdownOptions = {}) {
  return (tree: MdNode) => {
    linkChildren(tree, { left: options.limit ?? REFERENCE_LINK_LIMIT }, options);
  };
}
