// References in text, recognised and resolved in one place. A reference is
// something text names that Lens can open: a ticket (`T-24`), an absolute
// file path, and whatever kinds are registered. Kinds live in ONE registry:
// core registers tickets and paths here; an owner (a plugin, through its
// declared door) registers its own kinds with `registerReferenceKind`. Every
// surface (agent chats, channels, comment threads, board text, documents)
// links through `remarkReferences` (on the parsed Markdown tree, never the
// source string) or `ReferenceText` (plain text), and opens through
// `openReference`; nothing else in the app carries its own pattern.
import type { ChatMediaAttachment } from "@/runtime/types/chat";
import { addressPathOf, isHomePath as writtenFromHome } from "@/files/paths";
import { parseEntryAddress } from "@/threads/entryAddress";
import type { PeekProvider } from "./peekProtocol";
import {
  decodeBarePathProvenanceTitle,
  encodeGeneratedTrailingPunct,
  isLinkableLocalPath,
  parseLocalFileLink,
  applyRawHtmlToOpaqueStack,
  barePathTokenStart,
  scanBareLocalFilePaths,
  splitTrailingPathPunctuation,
} from "@/ui/features/chat/rendering/localFileLink";
import {
  formatProjectPageLink,
  parseProjectPageLink,
  projectPageRefHref,
} from "@/ui/features/projects/projectPageUri";
import {
  commitRefHref,
  formatCommitLink,
  parseCommitLink,
  parseCommitShorthand,
  parseCommitUri,
} from "@/ui/features/projects/commitUri";
import {
  formatSymbolLink,
  parseSymbolLink,
  parseSymbolShorthand,
  parseSymbolUri,
  symbolRefHref,
} from "@/ui/features/projects/symbolUri";
import type { CommentMentionControl } from "@/ui/features/comments/CommentMentions";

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
  /** Lookup-only seat for peer agent references in a stored project's comment body. */
  allowPeerAgentLookup?: boolean;
  /**
   * Lookup-only seat for every non-human agent known to the local Nexus store
   * on a document surface (chips and hover peeks only; never grants project
   * authority, writes, channels, or messages).
   */
  allowAgentRosterLookup?: boolean;
  /**
   * Lookup only: the agent links a surface that owns no project (a
   * projectless comment thread) may resolve @mentions against, with the
   * project they are stored in. Never project authority: it sets no
   * `projectId`, so file chips stay metadata-only and tickets,
   * channels and messages do not resolve through it.
   */
  agentLinks?: Readonly<{ projectId: string; links: readonly ReferenceScopeLink[] }>;
}>;

/** One of the project's runtime links (C35), as stored: who stamped it, what it names, on which source. */
export type ReferenceScopeLink = Readonly<{ kind: string; source: string | null; targetId: string; provider: string | null }>;

/**
 * Host-defined token grammars a plugin kind may declare (no plugin scanner,
 * no regular expression of its own): `@name` / `@name@node`, `#name`, or an
 * id with a fixed prefix and 16 to 64 lowercase hex digits.
 */
export type ReferenceGrammar =
  | Readonly<{ type: "sigil-name"; sigil: "@" | "#" }>
  | Readonly<{ type: "prefixed-hex"; prefix: string }>;

/** What an owner resolved a token to in one scope: its identity and label. */
export type ScopedReferenceEntry = Readonly<{
  id: string;
  label: string;
  jobRole?: string | null;
}>;

/** The owner of a plugin kind: an index per scope, and a check before opening. */
export type ScopedReferenceProvider = {
  /** Token (without its sigil or prefix) -> entry, for this scope; null: nothing resolves here. */
  index(scope: ReferenceScope): ReadonlyMap<string, ScopedReferenceEntry> | null;
  /** Reconfirm the identity for this scope. Return flat params, a C35 `{ sideChat: target }`, or null to refuse. */
  confirm(token: string, entry: ScopedReferenceEntry, scope: ReferenceScope): Readonly<Record<string, unknown>> | null;
  /** Called when what `index` answers may have changed (members loaded, a message arrived). */
  subscribe?(listener: () => void): () => void;
  /**
   * What the hover peek shows for this identity, read when the peek opens
   * (never before): plain values only, which the host draws as text. Null:
   * nothing to show. The signal aborts when the peek closes first.
   */
  peek?(
    token: string,
    entry: ScopedReferenceEntry,
    scope: ReferenceScope,
    signal: AbortSignal,
  ): ReferencePeekData | null | Promise<ReferencePeekData | null>;
  /**
   * A message kind's overlay: the message with a few before and after it,
   * and where it was said. Plain values only, drawn as text. Null: nothing.
   */
  context?(
    token: string,
    entry: ScopedReferenceEntry,
    scope: ReferenceScope,
    signal: AbortSignal,
  ): ReferenceMessageContext | null | Promise<ReferenceMessageContext | null>;
  /**
   * Optional live session for an interactive agent peek (small + expanded
   * chat in place). Only opened while the peek card is mounted; disposing
   * its subscription releases any lane/hook watches.
   */
  openPeekSession?(
    token: string,
    entry: ScopedReferenceEntry,
    scope: ReferenceScope,
  ): AgentPeekSession | null;
  /**
   * Optional live session for interactive channel peeks (latest messages plus
   * reply in place). Only opened while the peek card is mounted.
   */
  openChannelPeekSession?(
    token: string,
    entry: ScopedReferenceEntry,
    scope: ReferenceScope,
  ): ChannelPeekSession | null;
  /**
   * Shared peek protocol provider: when present alongside a manifest
   * `contributes.peeks` entry, the host dispatches once through this provider
   * instead of falling back to legacy `peek()`.
   */
  peekProvider?: PeekProvider;
};

/** One message row in an agent peek's conversation. */
export type AgentPeekMessage = Readonly<{
  id: string;
  mine: boolean;
  author: string;
  body: string;
  when?: number | null;
  streaming?: boolean;
  /** True when the source bridge already decoded protocol envelopes once. */
  decoded?: boolean;
  /** Nobody wrote it: a program said it by itself, such as a finished command. One quiet line. */
  aside?: boolean;
}>;

/** Pending permission or question request surfaced on an agent peek card. */
export type AgentPeekWaitingRequest =
  | Readonly<{
      id: string;
      kind: "permission";
      title: string;
      command?: string | null;
      cwd?: string | null;
      alwaysLabel?: string | null;
      submitting?: boolean;
      allowOnce?: () => Promise<void>;
      alwaysAllow?: () => Promise<void>;
      deny?: () => Promise<void>;
    }>
  | Readonly<{
      id: string;
      kind: "question";
      title: string;
      text?: string | null;
      options: readonly Readonly<{ key: string; label: string; description?: string | null }>[];
      allowCustom?: boolean;
      submitting?: boolean;
      answer?: (choiceOrText: string, isCustom?: boolean) => Promise<void>;
      decline?: () => Promise<void>;
    }>;

/** Confirmation line after an inline request settles. */
export type AgentPeekSettledNotice = Readonly<{
  text: string;
  at: number;
}>;

/** Live state projected by an agent peek session. */
export type AgentPeekLiveState = Readonly<{
  name: string;
  model?: string | null;
  usage?: string | null;
  turnActive?: boolean;
  harness?: string | null;
  jobRole?: string | null;
  authRole?: string | null;
  state?: string | null;
  work?: string | null;
  liveTool?: Readonly<{ name: string; title: string }> | null;
  messages: readonly AgentPeekMessage[];
  waitingRequest?: AgentPeekWaitingRequest | null;
  settledNotice?: AgentPeekSettledNotice | null;
  canSend?: boolean;
  cannotSendReason?: string | null;
  send?: (text: string, attachments?: readonly ChatMediaAttachment[]) => Promise<void>;
  openMain?: () => void;
  openRail?: () => void;
}>;

/** Live subscription handle owned by an agent peek while the card is open. */
export type AgentPeekSession = Readonly<{
  getSnapshot(): AgentPeekLiveState | null;
  subscribe(listener: () => void): () => void;
}>;

/** Live state projected by an interactive channel peek session. */
export type ChannelPeekLiveState = Readonly<{
  name: string;
  mentions?: CommentMentionControl;
  members: number;
  memberNames?: readonly string[];
  messages: readonly ReferencePeekMessage[];
  canSend?: boolean;
  cannotSendReason?: string | null;
  send?: (text: string) => Promise<void>;
  openMain?: () => void;
  openRail?: () => void;
}>;

/** Live subscription handle owned by an interactive channel peek while the card is open. */
export type ChannelPeekSession = Readonly<{
  getSnapshot(): ChannelPeekLiveState | null;
  subscribe(listener: () => void): () => void;
  setExpanded?(expanded: boolean): void;
}>;

/** A message in its conversation: the rows around it (one of them `focus`), and where. */
export type ReferenceMessageContext = Readonly<{
  where: string;
  messages: readonly (ReferencePeekMessage & Readonly<{ focus?: boolean }>)[];
}>;

/** One message line in a peek. `when`: epoch milliseconds (or seconds). */
export type ReferencePeekMessage = Readonly<{
  from: string;
  when?: number | null;
  text: string;
  /** True when the source bridge already decoded protocol envelopes once. */
  decoded?: boolean;
}>;

/** What a plugin kind's peek shows (C-references peek): plain data, never markup. */
export type ReferencePeekData =
  | Readonly<{
      type: "agent";
      name: string;
      harness?: string | null;
      jobRole?: string | null;
      authRole?: string | null;
      state?: string | null;
      work?: string | null;
      messages?: readonly AgentPeekMessage[];
    }>
  | Readonly<{ type: "channel"; name: string; members?: number | null; messages: readonly ReferencePeekMessage[] }>
  | Readonly<{ type: "message"; from: string; where: string; when?: number | null; text: string }>;

/**
 * The link target prefix for references that are not plain URLs or paths. A
 * fragment, so the Markdown renderer's sanitizer keeps it (it drops hrefs
 * with a scheme it does not know, which then render as "[blocked]").
 */
export const REFERENCE_SCHEME = "#lens-ref:";

const KIND_ID = /^[a-z][a-z0-9._/-]{0,63}$/i;

function aliasSpans(text: string, pattern: RegExp, limit: number, reference: (value: string) => Reference): ReferenceSpan[] {
  const spans: ReferenceSpan[] = [];
  for (const match of text.matchAll(pattern)) {
    if (spans.length >= limit) break;
    const start = match.index ?? 0;
    spans.push({ start, end: start + match[0].length, ref: reference(match[0]) });
  }
  return spans;
}

/**
 * A store-wide alias (`T-24`, `D-8`): the alias is the identity the store
 * looks up on click. Written with or without the `!` prefix (Operator
 * "for now we parse all"): `!T-24` names T-24; the text keeps
 * the prefix (copying a chip gives what was written), the value never has it.
 */
function aliasKind(id: string, pattern: string): ReferenceKind {
  const exact = new RegExp(`^!?(?:${pattern})$`);
  // The `!` only when it starts a word (`wow!T-2` is the bare `T-2`).
  const inText = new RegExp(`(?:(?<![\\w!])!)?(?<![\\w-])(?:${pattern})(?![\\w/-])`, "g");
  const ref = (text: string): Reference => {
    const alias = text.startsWith("!") ? text.slice(1) : text;
    return { kind: id, text, value: alias, alias };
  };
  return {
    id,
    exact(token) {
      const text = token.trim();
      return exact.test(text) ? ref(text) : null;
    },
    scan: (text, limit) => aliasSpans(text, inText, limit, ref),
  };
}

const ticketKind = aliasKind("ticket", "T-[1-9]\\d*");
/** Candidate transcript IDs resolve in the owning chat before they become chips. */
const questionKind = aliasKind("question", "Q-[1-9]\\d*|ask_[A-Za-z0-9_-]{1,60}");
/** A decision (`D-24`): opens that decision in its project's Decisions tab. */
const decisionKind = aliasKind("decision", "D-[1-9]\\d*");

// projects.ref_lookup accepts positive aliases of up to 16 digits. A thread
// entry (TH-3#2) is a different address and cannot be shortened to its thread.
const DISCUSSION_NUMBER = "[1-9]\\d{0,15}";
// One message in a discussion has more after a colon. parseEntryAddress says whether it is one.
const DISCUSSION = `(?:[TD]-${DISCUSSION_NUMBER}/)?TH-${DISCUSSION_NUMBER}(?::\\w+)*`;
const DISCUSSION_EXACT = new RegExp(`^${DISCUSSION}$`);
const DISCUSSION_IN_TEXT = new RegExp(`(?<![\\w@#!/-])${DISCUSSION}(?![\\w#/-])`, "g");
const PRECEDING_DISCUSSIONS = new RegExp(`(?<![\\w@#!/-]|\\w\\.)(?:${DISCUSSION}[—–,;])+$`);
const FOLLOWING_DISCUSSIONS = new RegExp(`^(?:[—–,;]${DISCUSSION})+(?![\\w#/-]|\\.\\w)`);
const discussionRef = (text: string): Reference => ({ kind: "discussion", text, value: text });
/** What people see of a reference to one message: its discussion. */
export const shownDiscussion = (written: string) => written.replace(/:.*$/s, "");
function namesMessage(text: string): boolean {
  try {
    parseEntryAddress(text);
    return true;
  } catch {
    return false;
  }
}
const discussionKind: ReferenceKind = {
  id: "discussion",
  exact(token) {
    const text = token.trim();
    return DISCUSSION_EXACT.test(text) && (!text.includes(":") || namesMessage(text)) ? discussionRef(text) : null;
  },
  scan: (text, limit) => aliasSpans(text, DISCUSSION_IN_TEXT, limit, discussionRef).map((span) => {
    if (!span.ref.text.includes(":") || namesMessage(span.ref.text)) return span;
    // `TH-12:30` is the discussion, and then something else.
    const ref = discussionRef(shownDiscussion(span.ref.text));
    return { ...span, end: span.start + ref.text.length, ref };
  }),
};

// A `~/` path (`~\` on Windows), with an optional `:line[:column]` or `#L<line>` (as absolute paths are read).
const HOME_PATH = /^~[\\/][^\s`<>"'\u201c\u2018\u201d\u2019\u00bb]+$/;
const HOME_PATH_IN_TEXT =
  /(?<![\w~./:-])~[\\/][^\s`<>"'\u201c\u2018\u201d\u2019\u00bb]+(?:[>"'\u201d\u2019\u00bb]+[),.;:!?\]}]*)?/g;
const HOME_LOCATION = /^(.*?)(?::(\d+)(?::\d+)?|#L(\d+)(?:C\d+)?(?:-L?\d+(?:C\d+)?)?)?$/;

function homePathReference(raw: string): Reference | null {
  const text = raw.trim();
  const [normalized] = splitTrailingPathPunctuation(text);
  if (!HOME_PATH.test(normalized)) return null;
  const match = HOME_LOCATION.exec(normalized);
  const path = match?.[1] ?? normalized;
  const line = Number(match?.[2] ?? match?.[3] ?? 0);
  if (path.length <= 2 || /[\\/]$/.test(path)) return null;
  return { kind: "path", text, value: path, path, ...(line > 0 ? { line } : {}) };
}

/** Whether a path reference is under the user's home (`~/`): it opens once this runtime's home is known. */
export function isHomePath(ref: Reference): boolean {
  return ref.kind === "path" && writtenFromHome(ref.text);
}

const FILE_URL_IN_TEXT =
  /(?<![\w:/.])file:\/\/(?:localhost)?\/[^\s`<>"'\u201c\u2018\u201d\u2019\u00bb]+(?:[>"'\u201d\u2019\u00bb]+[),.;:!?\]}]*)?/gi;

/** `C:\Users\Ana Maria\notes.md`: on Windows a person's name is often in the folder. Not a command (`C:\bin\node.exe a\b.js`). */
function spacesOnlyInFolders(text: string): boolean {
  const parts = text.split(/[\\/]/);
  const file = parts.pop()!;
  return /^[a-z]:$/i.test(parts.shift() ?? "") && !/\s/.test(file) &&
    parts.every((part) => !/[\t\r\n:"'`<>|*?]|\s\s|\s-|\.\w+\s|\s$/.test(part));
}

const pathKind: ReferenceKind = {
  id: "path",
  ownsWord: true,
  exact(token) {
    const text = token.trim();
    if (writtenFromHome(text)) return homePathReference(text);
    if (!/^(?:(?:file:\/\/(?:localhost)?)?\/|[a-z]:(?:\\|\/(?!\/)))/i.test(text) || (/\s/.test(text) && !spacesOnlyInFolders(text))) return null;
    const target = parseLocalFileLink({ href: text, text });
    if (!target || !isLinkableLocalPath(target.path)) return null;
    return { kind: "path", text, value: target.path, path: target.path, ...(target.line ? { line: target.line } : {}) };
  },
  // Absolute paths in prose are linked by the Markdown renderer's path
  // linker; `~/` paths and bare local `file://` URLs are found here.
  scan(text, limit) {
    const spans: ReferenceSpan[] = [];
    for (const match of text.matchAll(HOME_PATH_IN_TEXT)) {
      if (spans.length >= limit) break;
      const [written] = splitTrailingPathPunctuation(match[0]);
      const ref = homePathReference(written);
      if (!ref) continue;
      const start = match.index ?? 0;
      spans.push({ start, end: start + written.length, ref });
    }
    if (spans.length < limit && /file:\/\//i.test(text)) {
      for (const match of text.matchAll(FILE_URL_IN_TEXT)) {
        if (spans.length >= limit) break;
        const [written] = splitTrailingPathPunctuation(match[0]);
        const target = parseLocalFileLink({ href: written, text: written });
        if (!target || !isLinkableLocalPath(target.path)) continue;
        const start = match.index ?? 0;
        spans.push({
          start,
          end: start + written.length,
          ref: {
            kind: "path",
            text: written,
            value: target.path,
            path: target.path,
            ...(target.line ? { line: target.line } : {}),
          },
        });
      }
    }
    spans.sort((a, b) => a.start - b.start || b.end - a.end);
    return spans.slice(0, limit);
  },
  // An absolute path's link target is the path itself (never raw `file://`,
  // which rehype-harden drops), opened in Files or Nerve Center.
  href: (ref) => {
    if (isHomePath(ref)) return `${REFERENCE_SCHEME}path:${encodeURIComponent(ref.text)}`;
    if (/^file:\/\//i.test(ref.text)) {
      return addressPathOf(`${ref.value}${ref.line ? `:${ref.line}` : ""}`);
    }
    return addressPathOf(ref.text);
  },
};

const PROJECT_PAGE_IN_TEXT =
  /(?<![\w:/.])lens:\/\/project\/[^\s`<>"'\u201c\u2018\u201d\u2019\u00bb]+/gi;

const projectPageKind: ReferenceKind = {
  id: "project-page",
  ownsWord: true,
  exact(token) {
    const text = token.trim();
    const [normalized] = splitTrailingPathPunctuation(text);
    const parsed = parseProjectPageLink(normalized);
    if (!parsed) return null;
    return { kind: "project-page", text: normalized, value: formatProjectPageLink(parsed) };
  },
  scan(text, limit) {
    if (!/lens:\/\/project\//i.test(text)) return [];
    const spans: ReferenceSpan[] = [];
    for (const match of text.matchAll(PROJECT_PAGE_IN_TEXT)) {
      if (spans.length >= limit) break;
      const [written] = splitTrailingPathPunctuation(match[0]);
      const parsed = parseProjectPageLink(written);
      if (!parsed) continue;
      const start = match.index ?? 0;
      spans.push({
        start,
        end: start + written.length,
        ref: { kind: "project-page", text: written, value: formatProjectPageLink(parsed) },
      });
    }
    return spans;
  },
  href: (ref) => {
    const parsed = parseProjectPageLink(ref.value);
    return parsed ? projectPageRefHref(parsed) : `${REFERENCE_SCHEME}project-page:${encodeURIComponent(ref.value)}`;
  },
};

const COMMIT_URI_IN_TEXT =
  /(?<![\w:/.])lens:\/\/project\/[^\s`<>"'\u201c\u2018\u201d\u2019\u00bb]+\/commit\/[^\s`<>"'\u201c\u2018\u201d\u2019\u00bb]+/gi;
const COMMIT_SHORTHAND_IN_TEXT =
  /(?<![A-Za-z0-9_./:-])commit:(?:[A-Za-z0-9][A-Za-z0-9._-]{0,127}@)?[a-f0-9]{7,40}(?![A-Za-z0-9_/-])/gi;

const commitKind: ReferenceKind = {
  id: "commit",
  ownsWord: true,
  exact(token) {
    const text = token.trim();
    const [normalized] = splitTrailingPathPunctuation(text);
    const parsed = parseCommitLink(normalized);
    if (!parsed) return null;
    return { kind: "commit", text: normalized, value: formatCommitLink(parsed) };
  },
  scan(text, limit) {
    const hasUri = /lens:\/\/project\//i.test(text) && /\/commit\//i.test(text);
    const hasShort = /commit:/i.test(text);
    if (!hasUri && !hasShort) return [];
    const spans: ReferenceSpan[] = [];
    if (hasUri) {
      for (const match of text.matchAll(COMMIT_URI_IN_TEXT)) {
        const [written] = splitTrailingPathPunctuation(match[0]);
        const parsed = parseCommitUri(written);
        if (!parsed) continue;
        const start = match.index ?? 0;
        spans.push({
          start,
          end: start + written.length,
          ref: { kind: "commit", text: written, value: formatCommitLink(parsed) },
        });
      }
    }
    if (hasShort) {
      for (const match of text.matchAll(COMMIT_SHORTHAND_IN_TEXT)) {
        const written = match[0];
        const parsed = parseCommitShorthand(written);
        if (!parsed) continue;
        const start = match.index ?? 0;
        spans.push({
          start,
          end: start + written.length,
          ref: { kind: "commit", text: written, value: formatCommitLink(parsed) },
        });
      }
    }
    spans.sort((a, b) => a.start - b.start || b.end - a.end);
    return spans.slice(0, limit);
  },
  href: (ref) => {
    const parsed = parseCommitLink(ref.value);
    return parsed ? commitRefHref(parsed) : `${REFERENCE_SCHEME}commit:${encodeURIComponent(ref.value)}`;
  },
};

const SYMBOL_URI_IN_TEXT =
  /(?<![\w:/.])lens:\/\/project\/[^\s`<>"'\u201c\u2018\u201d\u2019\u00bb]+\/symbol\/[^\s`<>"'\u201c\u2018\u201d\u2019\u00bb]+/gi;
const SYMBOL_SHORTHAND_IN_TEXT =
  /(?<![A-Za-z0-9_./:-])symbol:(?:[A-Za-z0-9._/-]+#[A-Za-z_][A-Za-z0-9_$.:-]{0,127}|(?:[A-Za-z0-9][A-Za-z0-9._-]{0,127}@)?[A-Za-z_][A-Za-z0-9_$.:-]{0,127})(?![A-Za-z0-9_/-])/g;

const symbolKind: ReferenceKind = {
  id: "symbol",
  ownsWord: true,
  exact(token) {
    const text = token.trim();
    const [normalized] = splitTrailingPathPunctuation(text);
    const parsed = parseSymbolLink(normalized);
    if (!parsed) return null;
    return { kind: "symbol", text: normalized, value: formatSymbolLink(parsed) };
  },
  scan(text, limit) {
    const hasUri = /lens:\/\/project\//i.test(text) && /\/symbol\//i.test(text);
    const hasShort = text.includes("symbol:");
    if (!hasUri && !hasShort) return [];
    const spans: ReferenceSpan[] = [];
    if (hasUri) {
      for (const match of text.matchAll(SYMBOL_URI_IN_TEXT)) {
        const [written] = splitTrailingPathPunctuation(match[0]);
        const parsed = parseSymbolUri(written);
        if (!parsed) continue;
        const start = match.index ?? 0;
        spans.push({
          start,
          end: start + written.length,
          ref: { kind: "symbol", text: written, value: formatSymbolLink(parsed) },
        });
      }
    }
    if (hasShort) {
      for (const match of text.matchAll(SYMBOL_SHORTHAND_IN_TEXT)) {
        const [written] = splitTrailingPathPunctuation(match[0]);
        const parsed = parseSymbolShorthand(written);
        if (!parsed) continue;
        const start = match.index ?? 0;
        spans.push({
          start,
          end: start + written.length,
          ref: { kind: "symbol", text: written, value: formatSymbolLink(parsed) },
        });
      }
    }
    spans.sort((a, b) => a.start - b.start || b.end - a.end);
    return spans.slice(0, limit);
  },
  href: (ref) => {
    const parsed = parseSymbolLink(ref.value);
    return parsed ? symbolRefHref(parsed) : `${REFERENCE_SCHEME}symbol:${encodeURIComponent(ref.value)}`;
  },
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
  [questionKind.id, questionKind],
  [decisionKind.id, decisionKind],
  [discussionKind.id, discussionKind],
  [projectPageKind.id, projectPageKind],
  [commitKind.id, commitKind],
  [symbolKind.id, symbolKind],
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
  activation: number;
  grammar: ReferenceGrammar;
  provider: ScopedReferenceProvider;
  open(params: Readonly<Record<string, unknown>>, entry: ScopedReferenceEntry, destination?: "main" | "rail"): boolean | void;
};

const scoped = new Map<string, ScopedBehaviour>();
let scopedRevision = 0;
let nextScopedActivation = 0;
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
const NODE = "[a-z0-9][a-z0-9._-]{0,63}";
// A terminal period in prose is punctuation. Exact references (such as a
// whole code span) still support the full node slug grammar.
const PROSE_NODE = "[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9_-])?";
const SIGIL_PREFIX = "[\\w@#/.&-]";
const NODE_CONTINUATION = "[\\w@-]|\\.+[\\w@-]";
const precedingSigilName = new RegExp(SIGIL_PREFIX);
const continuingNodeName = new RegExp(`^(?:${NODE_CONTINUATION})`);

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function grammarPatterns(grammar: ReferenceGrammar): { exact: RegExp; inText: RegExp } {
  if (grammar.type === "sigil-name") {
    if (grammar.sigil === "@") {
      return {
        exact: new RegExp(`^@(${NAME}(?:@${NODE})?)$`),
        inText: new RegExp(`(?<!${SIGIL_PREFIX})@(${NAME}(?:@${PROSE_NODE}(?!${NODE_CONTINUATION}))?)(?![\\w@-])`, "g"),
      };
    }
    // A channel is written `#name` now and `&name` in earlier messages (Operator:
    // "for now we parse all"): the `#` grammar reads both.
    // An HTML entity (`&amp;`, `&lt;`) is never a channel.
    const sigil = "(?:#|&(?![A-Za-z0-9]+;))";
    // Not after a word, a sigil, a slash, a dot or `&` (an address, `@@x`,
    // a URL fragment, `C#`); not followed by `@` (an e-mail's local part).
    return {
      exact: new RegExp(`^${sigil}(${NAME})$`),
      inText: new RegExp(`(?<!${SIGIL_PREFIX})${sigil}(${NAME})(?![\\w@-])`, "g"),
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
  open(params: Readonly<Record<string, unknown>>, entry: ScopedReferenceEntry, destination?: "main" | "rail"): boolean | void;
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
  const behaviour: ScopedBehaviour = { activation: ++nextScopedActivation, grammar, provider, open };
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

/** Entry IDs belong to the activation that supplied them, including after a plugin restart. */
export function scopedPeekKey(kind: string, entry: ScopedReferenceEntry): string | null {
  const owner = scoped.get(kind);
  return owner ? `peek:${owner.activation}:${kind}:${entry.id}` : null;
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
    const { id, label, jobRole } = raw as { id?: unknown; label?: unknown; jobRole?: unknown };
    if (typeof id !== "string" || id.length === 0 || typeof label !== "string") return null;
    const cleanJobRole = typeof jobRole === "string" && jobRole.trim() ? jobRole.trim() : null;
    return Object.freeze(cleanJobRole ? { id, label, jobRole: cleanJobRole } : { id, label });
  } catch {
    return null;
  }
}

/**
 * Open a plugin kind's reference: the token must still resolve to the SAME
 * identity in the same scope, and the owner must confirm it; then the owner's
 * declared surface opens with the confirmed params. Never retargeted.
 */
export function openScopedReference(ref: Reference, entry: ScopedReferenceEntry, scope: ReferenceScope | null, destination?: "main" | "rail"): boolean {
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
  if (!params) return false;
  return (destination ? behaviour.open(params, now, destination) : behaviour.open(params, now)) !== false;
}

/** How a plugin kind is drawn: an `@name` is a person or agent, a `#name`/`&name` a channel, an id a quiet Nexus link. */
export function scopedReferenceStyle(kind: string): "agent" | "channel" | "link" | null {
  const grammar = scoped.get(kind)?.grammar;
  if (!grammar) return null;
  if (grammar.type === "prefixed-hex") return "link";
  return grammar.sigil === "@" ? "agent" : "channel";
}

/**
 * A name the app shows on its own (an assignee, a sender) read as a plugin
 * kind of this style in this scope (`@name`): the reference and what its
 * owner resolves it to, or null when no owner knows that name here.
 */
export function resolveScopedName(
  style: "agent" | "channel",
  name: string,
  scope: ReferenceScope | null,
  provider?: string,
): { reference: Reference; entry: ScopedReferenceEntry } | null {
  const token = name.trim();
  if (!token || !scope) return null;
  for (const [kind, behaviour] of scoped) {
    if (provider && !kind.startsWith(`${provider}/`)) continue;
    if (behaviour.grammar.type !== "sigil-name") continue;
    if ((behaviour.grammar.sigil === "@") !== (style === "agent")) continue;
    const reference: Reference = { kind, text: `${style === "agent" ? "@" : "#"}${token}`, value: token };
    const entry = resolveScopedReference(reference, scope);
    if (entry) return { reference, entry };
  }
  return null;
}

const PEEK_TEXT = 1200;
const PEEK_NAME = 160;

function peekString(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  return text ? text.slice(0, max) : null;
}

function peekWhen(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

/** An owner's peek answer, read once into plain, bounded values; anything else is null. */
export function cleanReferencePeek(raw: unknown): ReferencePeekData | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  if (value.type === "agent") {
    const name = peekString(value.name, PEEK_NAME);
    if (!name) return null;
    const rawMessages = Array.isArray(value.messages) ? value.messages.slice(-30) : null;
    const messages: AgentPeekMessage[] = [];
    if (rawMessages) {
      for (const row of rawMessages) {
        if (!row || typeof row !== "object") continue;
        const record = row as Record<string, unknown>;
        const id = peekString(record.id, PEEK_NAME) ?? `${messages.length}`;
        const author = peekString(record.author, PEEK_NAME) ?? name;
        const body = peekString(record.body, PEEK_TEXT);
        if (!body) continue;
        messages.push(Object.freeze({
          id,
          mine: record.mine === true,
          author,
          body,
          when: peekWhen(record.when),
          streaming: record.streaming === true,
        }));
      }
    }
    return Object.freeze({
      type: "agent",
      name,
      harness: peekString(value.harness, PEEK_NAME),
      jobRole: peekString(value.jobRole, PEEK_NAME),
      authRole: peekString(value.authRole, PEEK_NAME),
      state: peekString(value.state, PEEK_NAME),
      work: peekString(value.work, PEEK_TEXT),
      ...(rawMessages ? { messages: Object.freeze(messages) } : {}),
    });
  }
  if (value.type === "channel") {
    const name = peekString(value.name, PEEK_NAME);
    if (!name) return null;
    const rows = Array.isArray(value.messages) ? value.messages.slice(-2) : [];
    const messages: ReferencePeekMessage[] = [];
    for (const row of rows) {
      if (!row || typeof row !== "object") continue;
      const from = peekString((row as Record<string, unknown>).from, PEEK_NAME);
      const text = peekString((row as Record<string, unknown>).text, PEEK_TEXT);
      if (from && text) messages.push(Object.freeze({ from, text, when: peekWhen((row as Record<string, unknown>).when) }));
    }
    const members = typeof value.members === "number" && Number.isInteger(value.members) && value.members >= 0 ? value.members : null;
    return Object.freeze({ type: "channel", name, members, messages: Object.freeze(messages) });
  }
  if (value.type === "message") {
    const from = peekString(value.from, PEEK_NAME);
    const where = peekString(value.where, PEEK_NAME);
    const text = peekString(value.text, PEEK_TEXT);
    if (!from || !where || !text) return null;
    return Object.freeze({ type: "message", from, where, text, when: peekWhen(value.when) });
  }
  return null;
}

/**
 * The peek for a plugin kind's reference: only while the token still names
 * the SAME identity in this scope, and only what its owner answers (cleaned).
 * An owner without `peek`, one that throws or answers nonsense: null.
 */
export async function peekScopedReference(
  ref: Reference,
  entry: ScopedReferenceEntry,
  scope: ReferenceScope | null,
  signal: AbortSignal,
): Promise<ReferencePeekData | null> {
  const behaviour = scoped.get(ref.kind);
  if (!behaviour?.provider.peek || !scope) return null;
  const now = resolveScopedReference(ref, scope);
  if (!now || now.id !== entry.id) return null;
  try {
    const raw = await behaviour.provider.peek(ref.value, now, scope, signal);
    return signal.aborted || scoped.get(ref.kind) !== behaviour ? null : cleanReferencePeek(raw);
  } catch {
    return null;
  }
}

/**
 * Open a live peek session for a scoped reference (e.g. an interactive agent
 * peek with live messages, requests, and send). Re-validates identity against `scope`.
 */
export function openScopedPeekSession(
  ref: Reference,
  entry: ScopedReferenceEntry,
  scope: ReferenceScope | null,
): AgentPeekSession | null {
  const behaviour = scoped.get(ref.kind);
  if (!behaviour?.provider.openPeekSession || !scope) return null;
  const now = resolveScopedReference(ref, scope);
  if (!now || now.id !== entry.id) return null;
  try {
    return behaviour.provider.openPeekSession(ref.value, now, scope) ?? null;
  } catch {
    return null;
  }
}

/** Whether the registered provider for `ref` supports an interactive channel peek session. */
export function hasScopedChannelPeekSession(ref: Reference): boolean {
  return Boolean(scoped.get(ref.kind)?.provider.openChannelPeekSession);
}

/**
 * Open a live peek session for an interactive channel reference (latest messages
 * plus reply in place). Re-validates identity against `scope`.
 */
export function openScopedChannelPeekSession(
  ref: Reference,
  entry: ScopedReferenceEntry,
  scope: ReferenceScope | null,
): ChannelPeekSession | null {
  const behaviour = scoped.get(ref.kind);
  if (!behaviour?.provider.openChannelPeekSession || !scope) return null;
  const now = resolveScopedReference(ref, scope);
  if (!now || now.id !== entry.id) return null;
  try {
    return behaviour.provider.openChannelPeekSession(ref.value, now, scope) ?? null;
  } catch {
    return null;
  }
}

/** An owner's message context, read once into plain, bounded values (at most 9 rows); else null. */
export function cleanMessageContext(raw: unknown): ReferenceMessageContext | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  const where = peekString(value.where, PEEK_NAME);
  if (!where || !Array.isArray(value.messages)) return null;
  const messages: (ReferencePeekMessage & { focus?: boolean })[] = [];
  for (const row of value.messages.slice(0, 9)) {
    if (!row || typeof row !== "object") continue;
    const record = row as Record<string, unknown>;
    const from = peekString(record.from, PEEK_NAME);
    const text = peekString(record.text, PEEK_TEXT);
    if (from && text) messages.push(Object.freeze({ from, text, when: peekWhen(record.when), focus: record.focus === true }));
  }
  return messages.length ? Object.freeze({ where, messages: Object.freeze(messages) }) : null;
}

/** A message reference's context for the overlay, re-validated like a peek. */
export async function contextScopedReference(
  ref: Reference,
  entry: ScopedReferenceEntry,
  scope: ReferenceScope | null,
  signal: AbortSignal,
): Promise<ReferenceMessageContext | null> {
  const behaviour = scoped.get(ref.kind);
  if (!behaviour?.provider.context || !scope) return null;
  const now = resolveScopedReference(ref, scope);
  if (!now || now.id !== entry.id) return null;
  try {
    const raw = await behaviour.provider.context(ref.value, now, scope, signal);
    return signal.aborted ? null : cleanMessageContext(raw);
  } catch {
    return null;
  }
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

/**
 * Split a manifest-scoped reference kind id (`"<pluginId>/<kind>"`) into its
 * owning plugin id and local kind id, or null for non-scoped built-in kinds.
 */
export function parseScopedReferenceKindOwner(
  kindId: string,
): { pluginId: string; localKind: string } | null {
  const idx = kindId.indexOf("/");
  if (idx <= 0 || idx === kindId.length - 1) return null;
  return { pluginId: kindId.slice(0, idx), localKind: kindId.slice(idx + 1) };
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

/** The agent grammar a WHOLE unsigilled code span could name. Its owner's
 * scoped roster still decides whether the renderer makes a chip. */
export function bareCodeAgent(value: string): Reference | null {
  const ref = referenceFor(`@${value.trim()}`);
  return ref && scopedReferenceStyle(ref.kind) === "agent" ? ref : null;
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

function qualifiedAgent(ref: Reference): boolean {
  return scopedReferenceStyle(ref.kind) === "agent" && ref.value.includes("@");
}

/** True when the span sits inside a URL, a file path, an e-mail or a file name. */
function insideWord(text: string, { start, end, ref }: ReferenceSpan): boolean {
  // Link-shaped source the renderer did not resolve here (`[T-1][spec]`, `[T-1](`): left as written.
  if (text[start - 1] === "[" && /^\]\s?[[(]/.test(text.slice(end, end + 3))) return true;
  let from = start;
  while (from > 0 && start - from < WORD_REACH && !WORD_EDGE.test(text[from - 1])) from -= 1;
  let to = end;
  while (to < text.length && to - end < WORD_REACH && !WORD_EDGE.test(text[to])) to += 1;
  const word = text.slice(from, to);
  // The last component of a relative path can contain several addresses and
  // an extension, e.g. T-7/TH-42—D-2/TH-43—summary.md. Check it before
  // discounting any slash as a discussion's subject separator.
  const slash = word.lastIndexOf("/");
  if (ref.kind === "discussion" && slash >= 0 && /\.[\p{L}\p{N}_]/u.test(word.slice(slash + 1))) return true;
  // Adjacent discussion addresses can share one punctuation-delimited word.
  // Their subject separators are allowed; any surrounding path still owns the word.
  const pathText = ref.kind === "discussion"
    ? text.slice(from, start).replace(PRECEDING_DISCUSSIONS, "") + text.slice(end, to).replace(FOLLOWING_DISCUSSIONS, "")
    : word;
  // Only the internal @ of a complete, host-parsed qualified agent is not
  // an email boundary. Keep inspecting both of the written edges as before.
  const qualifier = qualifiedAgent(ref) ? start - from + ref.text.lastIndexOf("@") : -1;
  const addressText = qualifier < 0 ? word : `${word.slice(0, qualifier)} ${word.slice(qualifier + 1)}`;
  if (/[/\\]/.test(pathText) || /\w@/.test(addressText) || /^www\./i.test(word) ||
    (qualifier >= 0 && /^mailto:/i.test(word))) return true;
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
    if (!kinds.get(span.ref.kind)?.ownsWord && insideWord(text, span)) continue;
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
  /**
   * A bare absolute local path left in prose text (inside bold, em, a list
   * item or a table cell, where the source-level pass cannot see its edge)
   * becomes the same file link a plain paragraph gets.
   */
  barePaths?: boolean;
};

// The parsed Markdown (mdast), as much of it as this needs.
type MdNode = {
  type: string;
  value?: string;
  url?: string;
  title?: string | null;
  children?: MdNode[];
  position?: { start: { offset?: number }; end: { offset?: number } };
  data?: { hName?: string; hProperties?: Record<string, string> };
};

// Never looked into: links (inline, reference-style and autolinks, whose text
// is the URL), images, definitions, code blocks, math and raw HTML. (An inline
// code span is handled on its own: only its references link, still code.)
const OPAQUE = new Set([
  "link", "linkReference", "image", "imageReference", "definition", "footnoteReference",
  "code", "inlineCode", "html", "math", "inlineMath", "yaml", "toml",
]);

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

/** One link inside an inline code span: where it sits in the span's text, and what it opens. */
export type CodeSpanLink = { start: number; end: number; url: string; kind: string; ref: Reference | null };

// An absolute path or an http(s) address as a word of code: at the start, or
// after a space, an opening bracket or a quote (as bare paths are found in prose).
const CODE_WORD =
  /(^|[\s([<{'"\u201c\u2018])((?:\/|[a-z]:(?:\\|\/(?!\/))|https?:\/\/)[^\s`<>"'\u201c\u2018\u201d\u2019\u00bb]+(?:[>"'\u201d\u2019\u00bb]+[),.;:!?\]}]*)?)/gi;

/**
 * The links inside one INLINE code span's text (never a fenced block): a span
 * that is exactly one reference is that one link, whole; otherwise each
 * reference prose would link (a ticket, a decision, a registered kind, a `~/`
 * path, a local address), and each word that is an absolute path or an
 * http(s) address, links on its own, in order, never overlapping, at most
 * `limit`. Anything else in the span stays code.
 */
export function codeSpanReferences(value: string, limit = REFERENCE_LINK_LIMIT, pathsInCode = true): CodeSpanLink[] {
  const text = value.trim();
  if (limit <= 0 || !text) return [];
  const exact = codeSpanReference(text, pathsInCode);
  if (exact) {
    const start = value.indexOf(text);
    return [{ start, end: start + text.length, ...exact }];
  }
  const found: CodeSpanLink[] = [];
  for (const span of scanReferences(value, limit)) {
    if (span.ref.kind === "path" && !pathsInCode) continue;
    found.push({ start: span.start, end: span.end, url: hrefForReference(span.ref), kind: span.ref.kind, ref: span.ref });
  }
  for (const match of value.matchAll(CODE_WORD)) {
    const [written] = splitTrailingPathPunctuation(match[2]);
    const link = codeSpanReference(written, pathsInCode);
    if (!link) continue;
    const start = (match.index ?? 0) + match[1].length;
    found.push({ start, end: start + written.length, ...link });
  }
  found.sort((a, b) => a.start - b.start || b.end - a.end);
  const kept: CodeSpanLink[] = [];
  let at = 0;
  for (const link of found) {
    if (kept.length >= limit) break;
    if (link.start < at) continue;
    kept.push(link);
    at = link.end;
  }
  return kept;
}

/**
 * Marks an inline code span the streaming repair closed: the span is still
 * being written, so nothing in it links yet (`T-24` may become ``). The
 * renderer's repair step writes it just before the closing backtick it adds
 * (a zero-width no-break space: whitespace to the repair's own tests); this
 * plugin removes it. Never shown.
 */
export const OPEN_CODE_MARK = "\uFEFF";

/**
 * The source ends inside the last node of the parsed tree. Where the
 * streaming repair marked an open code span, the mark is taken out; the open
 * code node, if it is one, is returned so nothing in it links.
 */
function settleOpenCode(tree: MdNode): MdNode | null {
  let node = tree;
  while (node.children?.length) node = node.children[node.children.length - 1];
  if ((node.type !== "inlineCode" && node.type !== "text") || !node.value?.includes(OPEN_CODE_MARK)) return null;
  node.value = node.value.split(OPEN_CODE_MARK).join("");
  return node.type === "inlineCode" ? node : null;
}

const TRAILING_PATH_PUNCT_START = /^[),.;:!?\]}>"'\u201d\u2019\u00bb]{1,16}/;

/**
 * An inline code span with links inside it: still one `<code>` element (the
 * code look), its text split around the references, each a marked link.
 */
function codeWithLinks(value: string, links: CodeSpanLink[]): MdNode {
  const children: MdNode[] = [];
  let at = 0;
  for (let i = 0; i < links.length; i += 1) {
    const link = links[i];
    if (link.start < at) continue;
    if (link.start > at) children.push({ type: "text", value: value.slice(at, link.start) });
    const nextStart = i + 1 < links.length ? links[i + 1].start : value.length;
    let trailingPunct: string | undefined;
    if (link.kind === "path") {
      const punctMatch = TRAILING_PATH_PUNCT_START.exec(value.slice(link.end, nextStart));
      if (punctMatch) trailingPunct = punctMatch[0];
    }
    const node = markedLink(link.url, link.kind, [{ type: "text", value: value.slice(link.start, link.end) }]);
    const encodedPunct = trailingPunct ? encodeGeneratedTrailingPunct(trailingPunct) : undefined;
    children.push(
      encodedPunct
        ? { ...node, data: { ...(node.data ?? {}), hProperties: { "data-lens-generated-punct": encodedPunct } } }
        : node,
    );
    at = link.end + (trailingPunct?.length ?? 0);
  }
  if (at < value.length) children.push({ type: "text", value: value.slice(at) });
  return { type: "lensCodeReferences", data: { hName: "code" }, children };
}

type LinkBudget = { left: number; open: MdNode | null };

function pushScannedSegment(
  segment: string,
  segmentOffset: number,
  inLabel: (from: number, to: number) => boolean,
  budget: LinkBudget,
  out: MdNode[],
  originalNode?: MdNode,
): void {
  if (!segment) return;
  if (budget.left <= 0) {
    out.push(originalNode ?? { type: "text", value: segment });
    return;
  }
  const spans = scanReferences(segment, budget.left);
  let at = 0;
  for (let i = 0; i < spans.length; i += 1) {
    const span = spans[i];
    if (span.start < at) continue;
    if (inLabel(segmentOffset + span.start, segmentOffset + span.end)) continue;
    if (span.start > at) out.push({ type: "text", value: segment.slice(at, span.start) });
    const nextStart = i + 1 < spans.length ? spans[i + 1].start : segment.length;
    let trailingPunct: string | undefined;
    if (isHomePath(span.ref)) {
      const punctMatch = TRAILING_PATH_PUNCT_START.exec(segment.slice(span.end, nextStart));
      if (punctMatch) trailingPunct = punctMatch[0];
    }
    const link = linkNode(span.ref, [{ type: "text", value: segment.slice(span.start, span.end) }]);
    const encodedPunct = trailingPunct ? encodeGeneratedTrailingPunct(trailingPunct) : undefined;
    out.push(
      encodedPunct
        ? { ...link, data: { ...(link.data ?? {}), hProperties: { "data-lens-generated-punct": encodedPunct } } }
        : link,
    );
    budget.left -= 1;
    at = span.end + (trailingPunct?.length ?? 0);
  }
  if (at === 0) out.push(originalNode ?? { type: "text", value: segment });
  else if (at < segment.length) out.push({ type: "text", value: segment.slice(at) });
}

/**
 * Source-order facts about the parsed tree that one parent's children cannot
 * see (Reviewer's hold on 0c997e04):
 * - `opaque`: every node inside a raw HTML link or code region (`<a>`,
 *   `<code>`, `<pre>`, ...), by the source pass's own HTML5 open/close rules,
 *   carried across the whole walk, so an open tag inside bold text and its
 *   close among the enclosing siblings still enclose the text between them.
 * - `place`: where each text node sits in its block's inline text with the
 *   Markdown delimiters removed (a paragraph, heading or table cell), so a
 *   path cut by a formatting boundary is seen as the written token it is.
 */
type InlineContext = {
  opaque: WeakSet<MdNode>;
  place: WeakMap<MdNode, { block: { text: string }; offset: number }>;
};

const INLINE_BLOCKS = new Set(["paragraph", "heading", "tableCell"]);

function inlineContext(tree: MdNode): InlineContext {
  const opaque = new WeakSet<MdNode>();
  const place: InlineContext["place"] = new WeakMap();
  const stack: string[] = [];
  const visit = (node: MdNode, block: { parts: string[]; length: number; text: string } | null) => {
    if (stack.length > 0) opaque.add(node);
    const add = (piece: string) => {
      if (!block) return;
      block.parts.push(piece);
      block.length += piece.length;
    };
    if (node.type === "html") {
      applyRawHtmlToOpaqueStack(node.value ?? "", stack);
      add(" ");
      return;
    }
    if (node.type === "text") {
      if (block) place.set(node, { block, offset: block.length });
      add(node.value ?? "");
      return;
    }
    if (node.type === "break") return add("\n");
    if (node.type === "inlineCode") return add(node.value ? "\u0000".repeat(node.value.length) : "");
    if (!node.children) {
      // Any other inline atom (an image, a footnote) is written content, never a token edge.
      add("\u0000");
      return;
    }
    if (INLINE_BLOCKS.has(node.type)) {
      const own = { parts: [] as string[], length: 0, text: "" };
      for (const child of node.children) visit(child, own);
      own.text = own.parts.join("");
      return;
    }
    for (const child of node.children) visit(child, block);
  };
  visit(tree, null);
  return { opaque, place };
}

const PATH_PREFIX_EDGE = /[\s([<{'"\u201c\u2018]/;

/**
 * True when the written token around this path is exactly the path: a token
 * the parser cut at a formatting boundary (a bold run inside the name, or a
 * bold path glued to a word) is never linked by a prefix or a tail; it stays
 * text.
 */
function wholePathToken(
  context: InlineContext | null,
  node: MdNode | undefined,
  sliceAt: number,
  text: string,
  match: { start: number; path: string; tokenEnd: number },
): boolean {
  const where = context && node ? context.place.get(node) : undefined;
  if (!where) return true;
  const flat = where.block.text;
  const base = where.offset + sliceAt;
  if (match.start === 0) {
    const before = flat[base - 1];
    if (before !== undefined && !PATH_PREFIX_EDGE.test(before)) return false;
  }
  if (match.tokenEnd < text.length) return true;
  const continued = barePathTokenStart(flat.slice(base + text.length));
  if (!continued) return true;
  const [candidate] = splitTrailingPathPunctuation(text.slice(match.start, match.tokenEnd) + continued);
  return candidate === match.path;
}

/**
 * Prose text: each bare absolute local path in it is a file link (exactly the
 * link the source-level pass writes for a plain paragraph: the spelled path,
 * its trailing punctuation outside), and the text around them is scanned for
 * references as before. The source pass sees a path's edge only after a
 * space, bracket or quote; on the tree a path in bold, em, a list item or a
 * table cell starts its own text node, so it is found here.
 */
function pushTextWithBarePaths(
  text: string,
  textOffset: number,
  inLabel: (from: number, to: number) => boolean,
  budget: LinkBudget,
  out: MdNode[],
  originalNode: MdNode | undefined,
  barePaths: { context: InlineContext | null; node: MdNode; sliceAt: number } | null,
): void {
  const paths = barePaths
    ? scanBareLocalFilePaths(text).filter(
      (match) => !inLabel(textOffset + match.start, textOffset + match.end) &&
        text.slice(match.start, match.start + match.path.length) === match.path &&
        wholePathToken(barePaths.context, barePaths.node, barePaths.sliceAt, text, match),
    )
    : [];
  if (!paths.length) {
    pushScannedSegment(text, textOffset, inLabel, budget, out, originalNode);
    return;
  }
  let at = 0;
  for (const match of paths) {
    if (match.start < at) continue;
    // References before the path are found first (document order), then the
    // limit is checked: over it, the path stays its text (punctuation and all).
    pushScannedSegment(text.slice(at, match.start), textOffset + at, inLabel, budget, out);
    at = match.start;
    if (budget.left <= 0) break;
    const encodedPunct = match.trailingPunct ? encodeGeneratedTrailingPunct(match.trailingPunct) : undefined;
    // A marked link: it counts in the row's budget (ReferenceBudget) like
    // every generated reference, so many paths never mount many live chips.
    const link = markedLink(addressPathOf(match.path), "path", [{ type: "text", value: match.path }]);
    out.push(encodedPunct ? { ...link, data: { hProperties: { "data-lens-generated-punct": encodedPunct } } } : link);
    budget.left -= 1;
    at = match.end;
  }
  pushScannedSegment(text.slice(at), textOffset + at, inLabel, budget, out);
}

/**
 * GFM splits a dotted `@name@node` into text ending in `@` and a literal
 * email autolink. Recover only the exact adjacent source spelling. The
 * autolink's sole text child has the same source span as the link itself,
 * unlike an explicit angle autolink or a Markdown link with a mailto target.
 */
function literalEmailLabel(link: MdNode | undefined): MdNode | null {
  if (link?.type !== "link" || link.title != null || link.children?.length !== 1) return null;
  const label = link.children[0];
  return label.type === "text" && label.value && link.url === `mailto:${label.value}` ? label : null;
}

function gfmQualifiedAgent(
  leading: MdNode,
  link: MdNode | undefined,
  context: InlineContext,
  source: string | undefined,
  verifyLiteralBlock: () => boolean,
): Reference | null {
  if (!leading.value?.endsWith("@") || !link || context.opaque.has(link)) return null;
  const label = literalEmailLabel(link);
  if (!label?.value) return null;
  const linkStart = link.position?.start.offset;
  const linkEnd = link.position?.end.offset;
  const written = `@${label.value}`;
  if (linkStart === undefined || linkEnd === undefined) {
    // GFM's fallback autolink pass can make positionless nodes. Require the
    // containing block to be the exact literal spelling of its inline nodes.
    if (leading.position || link.position || label.position || !verifyLiteralBlock()) return null;
  } else if (leading.position?.end.offset !== linkStart ||
    label.position?.start.offset !== linkStart || label.position?.end.offset !== linkEnd ||
    linkEnd - linkStart !== label.value.length ||
    (source !== undefined && (source.slice(linkStart - 1, linkEnd) !== written || source[linkStart - 2] === "\\"))) {
    return null;
  }

  const ref = referenceFor(written);
  if (!ref || !qualifiedAgent(ref)) return null;
  const where = context.place.get(leading);
  if (!where) return null;
  const flat = where.block.text;
  const start = where.offset + leading.value.length - 1;
  const end = start + written.length;
  if (flat.slice(start, end) !== written || precedingSigilName.test(flat[start - 1] ?? "") ||
    continuingNodeName.test(flat.slice(end, end + WORD_REACH)) || insideWord(flat, { start, end, ref })) return null;
  return ref;
}

function linkChildren(parent: MdNode, budget: LinkBudget, options: ReferenceMarkdownOptions, context: InlineContext, source: string | undefined): void {
  const children = parent.children;
  if (!children?.length) return;
  const next: MdNode[] = [];
  let literalBlock: boolean | undefined;
  const verifyLiteralBlock = () => {
    if (literalBlock !== undefined) return literalBlock;
    const start = parent.position?.start.offset;
    const end = parent.position?.end.offset;
    if (source === undefined || start === undefined || end === undefined) return literalBlock = false;
    const parts: string[] = [];
    for (const child of children) {
      const piece = child.type === "text" ? child.value : literalEmailLabel(child)?.value;
      if (piece === undefined) return literalBlock = false;
      parts.push(piece);
    }
    return literalBlock = source.slice(start, end) === parts.join("");
  };
  // Link-shaped source the parser did not resolve here (a reference-style
  // link whose definition is in another streamed block: `[label][ref]`,
  // `[label](`): everything inside its label stays as written, whatever the
  // nodes (text, code, emphasis), so it never acquires another action.
  const labels = unresolvedLabels(children);
  const inLabel = (from: number, to: number) => labels.some(([start, end]) => from >= start && to <= end);
  let offset = 0;
  let stripLeading = 0;
  for (let i = 0; i < children.length; i += 1) {
    const child = children[i];
    const width = child.type === "text" ? (child.value ?? "").length : 1;
    const at0 = offset;
    offset += width;
    if (child.type !== "text" && inLabel(at0, at0 + width)) {
      stripLeading = 0;
      next.push(child);
      continue;
    }
    // Inside a raw HTML link or code region (by the whole tree's source
    // order): written as is. A formatting parent is still entered, since the
    // region can close inside it.
    if (child.type === "html" || (context.opaque.has(child) && !(child.children && !OPAQUE.has(child.type)))) {
      stripLeading = 0;
      next.push(child);
      continue;
    }
    if (child.type === "link") {
      stripLeading = 0;
      const provenance = decodeBarePathProvenanceTitle(child.title);
      if (provenance !== null) {
        let trailingPunct = provenance.trailingPunct;
        const sibling = i + 1 < children.length ? children[i + 1] : undefined;
        if (!trailingPunct && sibling?.type === "text" && sibling.value) {
          const punctMatch = TRAILING_PATH_PUNCT_START.exec(sibling.value);
          if (punctMatch) {
            trailingPunct = punctMatch[0];
            stripLeading = trailingPunct.length;
          }
        }
        const encodedPunct = trailingPunct ? encodeGeneratedTrailingPunct(trailingPunct) : undefined;
        const hProperties = encodedPunct
          ? { ...(child.data?.hProperties ?? {}), "data-lens-generated-punct": encodedPunct }
          : child.data?.hProperties;
        next.push({
          ...child,
          title: undefined,
          ...(hProperties ? { data: { ...(child.data ?? {}), hProperties } } : {}),
        });
        continue;
      }
    }
    if (child.type === "text" && child.value) {
      const sliceAt = stripLeading;
      stripLeading = 0;
      const textValue = sliceAt > 0 ? child.value.slice(sliceAt) : child.value;
      if (textValue) {
        const peer = textValue.endsWith("@") && children[i + 1]?.type === "link" &&
          !inLabel(at0 + child.value.length - 1, offset + 1)
          ? gfmQualifiedAgent(child, children[i + 1], context, source, verifyLiteralBlock)
          : null;
        pushTextWithBarePaths(
          peer ? textValue.slice(0, -1) : textValue,
          at0 + sliceAt,
          inLabel,
          budget,
          next,
          peer || sliceAt > 0 ? undefined : child,
          options.barePaths === true ? { context, node: child, sliceAt } : null,
        );
        if (peer) {
          const text = { type: "text", value: peer.text };
          if (budget.left > 0) {
            next.push(linkNode(peer, [text]));
            budget.left -= 1;
          } else next.push(text);
          i += 1; // the email autolink has been consumed, not nested
          offset += 1;
        }
      }
      continue;
    }
    stripLeading = 0;
    if (child.type === "inlineCode") {
      if (budget.left <= 0) {
        next.push(child);
        continue;
      }
      // An inline code span links what prose would (Operator: agents backtick
      // ticket numbers and paths): a span that is exactly one reference is
      // that link around the code; a longer span links only its references,
      // inside the code. A span still being streamed links nothing yet.
      const value = child.value ?? "";
      const links = child === budget.open ? [] : codeSpanReferences(value, budget.left, options.pathsInCode !== false);
      if (!links.length) {
        const agent = child !== budget.open && bareCodeAgent(value);
        next.push(agent ? markedLink(hrefForReference(agent), "bare-agent", [child]) : child);
      }
      else if (links.length === 1 && value.slice(links[0].start, links[0].end) === value.trim()) {
        next.push(markedLink(links[0].url, links[0].kind, [child]));
      } else next.push(codeWithLinks(value, links));
      budget.left -= links.length;
      continue;
    }
    if (!OPAQUE.has(child.type)) linkChildren(child, budget, options, context, source);
    next.push(child);
  }
  if (next.length !== children.length || next.some((node, index) => node !== children[index])) {
    parent.children = next;
  }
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

/**
 * A remark plugin (runs after GFM, on the parsed tree): references in prose
 * text become links, and so do the references inside an inline code span
 * (still code). Source bytes are never rewritten. A literal email autolink
 * can be rejoined only when it is part of an explicit qualified mention;
 * ordinary URLs, links, code blocks, images, math and raw HTML are untouched.
 */
export function remarkReferences(options: ReferenceMarkdownOptions = {}) {
  return (tree: MdNode, file?: { value?: unknown }) => {
    const open = settleOpenCode(tree);
    const source = typeof file?.value === "string" ? file.value : undefined;
    linkChildren(tree, { left: options.limit ?? REFERENCE_LINK_LIMIT, open }, options, inlineContext(tree), source);
  };
}
