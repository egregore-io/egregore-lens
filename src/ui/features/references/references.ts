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
  /**
   * Its span is a whole word (a local address, a `~/` path): it is not
   * dropped for containing a slash, as a reference inside a path would be.
   */
  ownsWord?: boolean;
};

/**
 * The surface a reference appears in: the exact Gateway it reads and the
 * project it belongs to, with that project's authorized runtime links when the
 * surface has them. A plugin kind resolves only against this, never against
 * the current tab, a global roster or the text alone. Null: no scope (plain).
 */
export type ReferenceScope = Readonly<{
  gateway?: string;
  projectId?: string;
  links?: readonly ReferenceScopeLink[];
}>;

/** One of the project's runtime links (C35), as stored: who stamped it, what it names, on which source. */
export type ReferenceScopeLink = Readonly<{ kind: string; source: string | null; targetId: string; provider: string | null }>;

/**
 * Host-defined token grammars a plugin kind may declare (no plugin scanner,
 * no regular expression of its own): `@name` / `#name`, or an id with a fixed
 * prefix and 16 to 64 lowercase hex digits.
 */
export type ReferenceGrammar =
  | Readonly<{ type: "sigil-name"; sigil: "@" | "#" }>
  | Readonly<{ type: "prefixed-hex"; prefix: string }>;

/** What an owner resolved a token to in one scope: its identity and label. */
export type ScopedReferenceEntry = Readonly<{ id: string; label: string }>;

/** The owner of a plugin kind: an index per scope, and a check before opening. */
export type ScopedReferenceProvider = {
  /** Token (without its sigil or prefix) -> entry, for this scope; null: nothing resolves here. */
  index(scope: ReferenceScope): ReadonlyMap<string, ScopedReferenceEntry> | null;
  /** On click: the same identity, still valid in this scope -> the typed params to open; null refuses. */
  confirm(token: string, entry: ScopedReferenceEntry, scope: ReferenceScope): Readonly<Record<string, unknown>> | null;
  /** Called when what `index` answers may have changed (members loaded, a message arrived). */
  subscribe?(listener: () => void): () => void;
};

/**
 * The link target prefix for references that are not plain URLs or paths. A
 * fragment, so the Markdown renderer's sanitizer keeps it (it drops hrefs
 * with a scheme it does not know, which then render as "[blocked]").
 */
export const REFERENCE_SCHEME = "#lens-ref:";

const KIND_ID = /^[a-z][a-z0-9._/-]{0,63}$/i;

/** A store-wide alias (`T-24`, `D-8`): the alias is the identity the store looks up on click. */
function aliasKind(id: string, letter: string): ReferenceKind {
  const exact = new RegExp(`^${letter}-[1-9]\\d*$`);
  const inText = new RegExp(`(?<![\\w-])${letter}-[1-9]\\d*(?![\\w-])`, "g");
  const ref = (text: string): Reference => ({ kind: id, text, value: text, alias: text });
  return {
    id,
    exact(token) {
      const text = token.trim();
      return exact.test(text) ? ref(text) : null;
    },
    scan(text, limit) {
      const spans: ReferenceSpan[] = [];
      for (const match of text.matchAll(inText)) {
        if (spans.length >= limit) break;
        const start = match.index ?? 0;
        spans.push({ start, end: start + match[0].length, ref: ref(match[0]) });
      }
      return spans;
    },
  };
}

const ticketKind = aliasKind("ticket", "T");
/** A decision (`D-24`): opens that decision in its project's Decisions tab. */
const decisionKind = aliasKind("decision", "D");

// A `~/` path, with an optional `:line[:column]` or `#L<line>` (as absolute paths are read).
const HOME_PATH = /^~\/[^\s`<>"'[\]{}()]+$/;
const HOME_PATH_IN_TEXT = /(?<![\w~./:-])~\/[^\s`<>"'[\]{}()]+/g;
const HOME_LOCATION = /^(.*?)(?::(\d+)(?::\d+)?|#L(\d+)(?:C\d+)?(?:-L?\d+(?:C\d+)?)?)?$/;

function homePathReference(text: string): Reference | null {
  if (!HOME_PATH.test(text)) return null;
  const match = HOME_LOCATION.exec(text);
  const path = match?.[1] ?? text;
  const line = Number(match?.[2] ?? match?.[3] ?? 0);
  if (path.length <= 2 || path.endsWith("/")) return null;
  return { kind: "path", text, value: path, path, ...(line > 0 ? { line } : {}) };
}

/** Whether a path reference is under the user's home (`~/`): it opens once this runtime's home is known. */
export function isHomePath(ref: Reference): boolean {
  return ref.kind === "path" && ref.text.startsWith("~/");
}

const pathKind: ReferenceKind = {
  id: "path",
  ownsWord: true,
  exact(token) {
    const text = token.trim();
    if (text.startsWith("~/")) return homePathReference(text);
    if (!text.startsWith("/") || /\s/.test(text) || !isLinkableLocalPath(text)) return null;
    const target = parseLocalFileLink({ href: text, text });
    return target
      ? { kind: "path", text, value: target.path, path: target.path, ...(target.line ? { line: target.line } : {}) }
      : null;
  },
  // Absolute paths in prose are linked by the Markdown renderer's path
  // linker; `~/` paths are found here (the home is resolved when drawn).
  scan(text, limit) {
    const spans: ReferenceSpan[] = [];
    for (const match of text.matchAll(HOME_PATH_IN_TEXT)) {
      if (spans.length >= limit) break;
      const written = match[0].replace(/[),.;:!?]+$/, "");
      const ref = homePathReference(written);
      if (!ref) continue;
      const start = match.index ?? 0;
      spans.push({ start, end: start + written.length, ref });
    }
    return spans;
  },
  // An absolute path's link target is the path itself, opened in a Files tab.
  href: (ref) => (isHomePath(ref) ? `${REFERENCE_SCHEME}path:${encodeURIComponent(ref.text)}` : ref.text),
};

// A local address without its scheme (`nexus.localhost`, `lens.localhost:1463/x`,
// `localhost:4100`, `127.0.0.1:4100`; a bare `localhost` or IP needs its port).
// With a scheme, an http(s) URL is already a link (opened in the in-app browser).
// A real port only (1 to 65535), never the start of a longer number.
const PORT = "(?:6553[0-5]|655[0-2]\\d|65[0-4]\\d{2}|6[0-4]\\d{3}|[1-5]\\d{4}|[1-9]\\d{0,3})(?!\\d)";
const LOCAL_HOST =
  `(?:(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.)+localhost(?::${PORT}|(?![:\\w]))|(?:localhost|127\\.0\\.0\\.1):${PORT})`;
const LOCAL_ADDRESS = new RegExp(`^${LOCAL_HOST}(?:/[^\\s<>"'\`]*)?$`, "i");
const LOCAL_ADDRESS_IN_TEXT = new RegExp(`(?<![\\w.@/:-])${LOCAL_HOST}(?:/[^\\s<>"'\`()[\\]{}]*)?`, "gi");

const addressKind: ReferenceKind = {
  id: "address",
  ownsWord: true,
  exact(token) {
    const text = token.trim();
    return LOCAL_ADDRESS.test(text) ? { kind: "address", text, value: `http://${text}` } : null;
  },
  scan(text, limit) {
    const spans: ReferenceSpan[] = [];
    for (const match of text.matchAll(LOCAL_ADDRESS_IN_TEXT)) {
      if (spans.length >= limit) break;
      const written = match[0].replace(/[),.;:!?]+$/, "");
      const start = match.index ?? 0;
      spans.push({ start, end: start + written.length, ref: { kind: "address", text: written, value: `http://${written}` } });
    }
    return spans;
  },
  // Opened as the web link it names, in the in-app browser.
  href: (ref) => ref.value,
};

const kinds = new Map<string, ReferenceKind>([
  [ticketKind.id, ticketKind],
  [decisionKind.id, decisionKind],
  [pathKind.id, pathKind],
  [addressKind.id, addressKind],
]);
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

// ---- Plugin kinds: a declared grammar, resolved per surface scope ---------

type ScopedBehaviour = {
  grammar: ReferenceGrammar;
  provider: ScopedReferenceProvider;
  open(params: Readonly<Record<string, unknown>>, entry: ScopedReferenceEntry): boolean | void;
};

const scoped = new Map<string, ScopedBehaviour>();
let scopedRevision = 0;
const scopedListeners = new Set<() => void>();

function scopedChanged() {
  scopedRevision += 1;
  for (const listener of scopedListeners) listener();
}

/** For a drawn plugin reference: what its owner resolves may have changed. */
export function subscribeScopedReferences(listener: () => void): () => void {
  scopedListeners.add(listener);
  return () => scopedListeners.delete(listener);
}

export function scopedReferencesRevision(): number {
  return scopedRevision;
}

const NAME = "[A-Za-z][A-Za-z0-9_-]{0,63}(?:\\.[A-Za-z0-9_-]{1,63}){0,3}";
const PREFIX = /^[a-z]{1,8}_$/;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function grammarPatterns(grammar: ReferenceGrammar): { exact: RegExp; inText: RegExp } {
  if (grammar.type === "sigil-name") {
    const sigil = escapeRegExp(grammar.sigil);
    // Not after a word, a sigil, a slash, a dot or `&` (an address, `@@x`,
    // a URL fragment, `C#`); not followed by `@` (an e-mail's local part).
    return {
      exact: new RegExp(`^${sigil}(${NAME})$`),
      inText: new RegExp(`(?<![\\w@#/.&-])${sigil}(${NAME})(?![\\w@-])`, "g"),
    };
  }
  const prefix = escapeRegExp(grammar.prefix);
  return {
    exact: new RegExp(`^${prefix}([0-9a-f]{16,64})$`),
    inText: new RegExp(`(?<![\\w-])${prefix}([0-9a-f]{16,64})(?![\\w-])`, "g"),
  };
}

function sameGrammar(a: ReferenceGrammar, b: ReferenceGrammar): boolean {
  return a.type === "sigil-name"
    ? b.type === "sigil-name" && a.sigil === b.sigil
    : b.type === "prefixed-hex" && a.prefix === b.prefix;
}

/**
 * Bind a plugin's declared kind (the host does this for a manifest
 * `contributes.referenceKinds` entry while its plugin is bound). Its tokens
 * are found by the host grammar; whether one is a reference, and what it
 * opens, is the owner's answer for the surface's scope, re-validated on click.
 * Returns its unbinding (which never removes a successor).
 */
export function registerScopedReferenceKind(input: {
  id: string;
  grammar: ReferenceGrammar;
  provider: ScopedReferenceProvider;
  open(params: Readonly<Record<string, unknown>>, entry: ScopedReferenceEntry): boolean | void;
}): () => void {
  const { id, grammar, provider, open } = input;
  if (grammar.type === "sigil-name" ? grammar.sigil !== "@" && grammar.sigil !== "#" : !PREFIX.test(grammar.prefix)) {
    throw new Error(`Invalid reference grammar for ${id}`);
  }
  for (const [other, behaviour] of scoped) {
    if (other !== id && sameGrammar(behaviour.grammar, grammar)) {
      throw new Error(`Reference grammar already owned by ${other}`);
    }
  }
  const patterns = grammarPatterns(grammar);
  const ref = (text: string, token: string): Reference => ({ kind: id, text, value: token });
  const kind: ReferenceKind = {
    id,
    exact(token) {
      const text = token.trim();
      const match = patterns.exact.exec(text);
      return match ? ref(text, match[1]) : null;
    },
    scan(text, limit) {
      const spans: ReferenceSpan[] = [];
      for (const match of text.matchAll(patterns.inText)) {
        if (spans.length >= limit) break;
        const start = match.index ?? 0;
        spans.push({ start, end: start + match[0].length, ref: ref(match[0], match[1]) });
      }
      return spans;
    },
  };
  const unregister = registerReferenceKind(kind);
  const behaviour: ScopedBehaviour = { grammar, provider, open };
  scoped.set(id, behaviour);
  let bound = true;
  // The owner's notifications count only while bound.
  const notify = () => {
    if (bound) scopedChanged();
  };
  let unsubscribe: (() => void) | undefined;
  try {
    const result = provider.subscribe?.(notify);
    unsubscribe = typeof result === "function" ? result : undefined;
  } catch {
    unsubscribe = undefined;
  }
  scopedChanged();
  return () => {
    if (!bound) return;
    bound = false;
    try {
      unsubscribe?.();
    } catch {
      // An owner's failing cleanup stays with the owner: the grammar is given back regardless.
    } finally {
      if (scoped.get(id) === behaviour) scoped.delete(id);
      unregister();
      scopedChanged();
    }
  };
}

/** Whether a kind is a plugin kind (resolved per scope). */
export function isScopedReferenceKind(kind: string): boolean {
  return scoped.has(kind);
}

/**
 * What a plugin kind's owner resolves this reference to in this scope, as a
 * frozen snapshot (a non-empty string id and a string label, read once);
 * anything else, or an owner that throws, is null: plain text.
 */
export function resolveScopedReference(ref: Reference, scope: ReferenceScope | null): ScopedReferenceEntry | null {
  const behaviour = scoped.get(ref.kind);
  if (!behaviour || !scope) return null;
  try {
    const raw: unknown = behaviour.provider.index(scope)?.get(ref.value);
    if (!raw || typeof raw !== "object") return null;
    const { id, label } = raw as { id?: unknown; label?: unknown };
    if (typeof id !== "string" || id.length === 0 || typeof label !== "string") return null;
    return Object.freeze({ id, label });
  } catch {
    return null;
  }
}

/**
 * Open a plugin kind's reference: the token must still resolve to the SAME
 * identity in the same scope, and the owner must confirm it; then the owner's
 * declared surface opens with the confirmed params. Never retargeted.
 */
export function openScopedReference(ref: Reference, entry: ScopedReferenceEntry, scope: ReferenceScope | null): boolean {
  const behaviour = scoped.get(ref.kind);
  if (!behaviour || !scope) return false;
  const now = resolveScopedReference(ref, scope);
  if (!now || now.id !== entry.id) return false;
  let params: Readonly<Record<string, unknown>> | null;
  try {
    params = behaviour.provider.confirm(ref.value, now, scope);
  } catch {
    return false;
  }
  return params ? behaviour.open(params, now) !== false : false;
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
    if (span.start < at) continue;
    if (!kinds.get(span.ref.kind)?.ownsWord && insideWord(text, span.start, span.end)) continue;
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
 * A code span that is exactly one reference: a ticket, a decision or a
 * registered kind, an absolute or `~/` path (with `:line` or `#L`; a `~/` path
 * opens under the drawing runtime's home), a local address, or one http(s)
 * URL. Null for anything else (other schemes, prose).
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
