// Local file links in text, as plain functions (no React): which absolute
// paths and file URLs Lens links, where their line is, and the Markdown
// rewrite that links bare paths. The references registry and the link
// renderer both read these.
import { addressPathOf, isAbsolutePath, pathOfAddress } from "@/files/paths";
import { readMarkdownCodeRanges } from "@/ui/features/references/markdownCodeRanges";
import {
  parseProjectPageLink,
  projectPageRefHref,
} from "@/ui/features/projects/projectPageUri";
import {
  commitRefHref,
  parseCommitLink,
} from "@/ui/features/projects/commitUri";
import {
  parseSymbolLink,
  symbolRefHref,
} from "@/ui/features/projects/symbolUri";

export interface LocalFileLinkTarget {
  anchor?: string;
  column?: number;
  line?: number;
  path: string;
  raw: string;
}


const LOCATION_RE = /^(.*?)(?::(\d+)(?::(\d+))?:?)$/;
const FILE_HASH_LOCATION_RE = /^#L(\d+)(?:C(\d+))?(?:-L?\d+(?:C\d+)?)?$/i;
const SCHEME_RE = /^[a-zA-Z][a-zA-Z\d+.-]*:/;
/** `C:\folder` or `C:/folder` (never `c://`), also as an address carries it: `/C:/folder`. */
const WINDOWS_PATH_RE = /^\/?[A-Za-z]:(?:\\|\/(?!\/))/;
const GENERATED_PATH_NONCE =
  typeof globalThis.crypto?.randomUUID === "function"
    ? globalThis.crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
const BARE_PATH_TITLE_PREFIX = `lens-bare-path:${GENERATED_PATH_NONCE}:`;
const GENERATED_PUNCT_PREFIX = `${GENERATED_PATH_NONCE}:`;

function posixDirname(filePath: string): string {
  const idx = filePath.lastIndexOf("/");
  if (idx <= 0) return "/";
  return filePath.slice(0, idx);
}

function normalizePosixPath(rawPath: string): string {
  const parts = rawPath.split("/");
  const stack: string[] = [];
  for (const part of parts) {
    const lower = part.toLowerCase();
    if (!part || part === "." || lower === "%2e") continue;
    if (
      part === ".." ||
      lower === "%2e%2e" ||
      lower === ".%2e" ||
      lower === "%2e."
    ) {
      if (stack.length > 0) stack.pop();
      continue;
    }
    stack.push(part);
  }
  return `/${stack.join("/")}`;
}

/**
 * Resolve a relative local file href (`./tickets.md`, `../other.md`, `sub/note.md`,
 * `./tickets.md#status`, `../dir/a%20b.md`) against the document's folder.
 * Leaves absolute paths, `#fragment` links, `~/` paths, and URL schemes untouched
 * so security sanitizers (`rehype-harden`) continue to block dangerous schemes.
 */
export function resolveDocumentRelativeHref(
  href: string,
  document: string,
): string | null {
  const documentPath = document && addressPathOf(document);
  if (!documentPath || !documentPath.startsWith("/")) return null;
  // In a document on Windows a backslash separates folders too.
  const onWindows = documentPath !== document;
  const trimmed = onWindows ? href.trim().replace(/\\/g, "/") : href.trim();
  if (
    !trimmed ||
    trimmed.startsWith("#") ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("?") ||
    trimmed === "~" ||
    trimmed.startsWith("~/")
  ) {
    return null;
  }

  const hashIdx = trimmed.indexOf("#");
  const rawPath = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
  const fragment = hashIdx >= 0 ? trimmed.slice(hashIdx) : "";
  if (!rawPath) return null;

  const colonIdx = rawPath.indexOf(":");
  if (colonIdx >= 0 && SCHEME_RE.test(rawPath)) {
    const beforeColon = rawPath.slice(0, colonIdx);
    const afterColon = rawPath.slice(colonIdx + 1);
    const looksLikeRelativeFileLine =
      (beforeColon.includes("/") || beforeColon.includes(".")) &&
      /^\d+(?::\d+)?:?$/.test(afterColon);
    if (!looksLikeRelativeFileLine) return null;
  }

  const baseDir = posixDirname(documentPath);
  const resolved = normalizePosixPath(
    baseDir === "/" ? `/${rawPath}` : `${baseDir}/${rawPath}`,
  );
  // Never above the root of its disk.
  if (onWindows && !WINDOWS_PATH_RE.test(resolved)) return null;
  return `${resolved}${fragment}`;
}

export function parseLocalFileLink({
  documentPath,
  href,
  text,
}: {
  documentPath?: string | null;
  href?: string;
  text?: string;
}): LocalFileLinkTarget | null {
  const hrefTarget = parseRawLocalFileLink(href, documentPath);
  if (hrefTarget) return hrefTarget;
  const trimmedHref = href?.trim();
  if (trimmedHref && (trimmedHref.startsWith("#") || SCHEME_RE.test(trimmedHref))) {
    return null;
  }
  return parseRawLocalFileLink(text);
}

const HTML_COMMENT_SPAN = "<!--[\\s\\S]*?-->";
const HTML_CLOSE_TAG_RE = /^<\/([A-Za-z][A-Za-z0-9-]*)\s*>$/;
const HTML_OPEN_TAG_NAME_RE = /^<([A-Za-z][A-Za-z0-9-]*)(?=[\s/>])/;
const OPAQUE_HTML_TAGS = new Set([
  "a",
  "pre",
  "code",
  "kbd",
  "samp",
  "script",
  "style",
  "textarea",
  "svg",
  "math",
]);
// HTML5 only honors self-closing `/>` on foreign elements (svg, math);
// standard HTML elements like <pre /> and <a /> stay open until their closing tag.
const FOREIGN_OPAQUE_HTML_TAGS = new Set(["svg", "math"]);
// Rawtext / RCDATA elements do not parse `<!-- ... -->` comments before their closing tag.
const RAWTEXT_OPAQUE_HTML_TAGS = new Set(["script", "style", "textarea"]);

type HtmlOpenTagAttrState =
  | "beforeAttr"
  | "attrName"
  | "afterAttrName"
  | "beforeAttrValue"
  | "quotedDouble"
  | "quotedSingle"
  | "unquotedValue";

/** Parse an HTML open tag span and determine HTML5 self-closing status outside quotes/unquoted values. */
function parseHtmlOpenTag(
  span: string,
): { tag: string; selfClosing: boolean } | null {
  if (!span.endsWith(">")) return null;
  const open = HTML_OPEN_TAG_NAME_RE.exec(span);
  if (!open) return null;
  const tag = open[1].toLowerCase();
  const end = span.length - 1;
  let state: HtmlOpenTagAttrState = "beforeAttr";
  let selfClosing = false;
  for (let i = open[0].length; i < end; i += 1) {
    const ch = span[i];
    const isSpace = /\s/.test(ch);
    switch (state) {
      case "beforeAttr":
        if (isSpace) break;
        if (ch === "/") {
          if (i === end - 1) selfClosing = true;
          break;
        }
        state = "attrName";
        break;
      case "attrName":
        if (isSpace) state = "afterAttrName";
        else if (ch === "=") state = "beforeAttrValue";
        else if (ch === "/") {
          if (i === end - 1) selfClosing = true;
          else state = "beforeAttr";
        }
        break;
      case "afterAttrName":
        if (isSpace) break;
        if (ch === "=") state = "beforeAttrValue";
        else if (ch === "/") {
          if (i === end - 1) selfClosing = true;
          else state = "beforeAttr";
        } else state = "attrName";
        break;
      case "beforeAttrValue":
        if (isSpace) break;
        if (ch === '"') state = "quotedDouble";
        else if (ch === "'") state = "quotedSingle";
        else state = "unquotedValue";
        break;
      case "quotedDouble":
        if (ch === '"') state = "beforeAttr";
        break;
      case "quotedSingle":
        if (ch === "'") state = "beforeAttr";
        break;
      case "unquotedValue":
        if (isSpace) state = "beforeAttr";
        break;
    }
  }
  return { tag, selfClosing };
}

/**
 * Every raw HTML tag in one parsed HTML node, in order, applied to an opaque
 * region stack (the source pass's own decision, for `remarkReferences`).
 */
export function applyRawHtmlToOpaqueStack(html: string, stack: string[]): void {
  for (const match of html.matchAll(new RegExp(HTML_TAG_SPAN, "g"))) {
    updateOpaqueHtmlStack(match[0], stack);
  }
}

/** The bytes of a bare path token at the start of `text` (up to its first stopper). */
export function barePathTokenStart(text: string): string {
  return /^[^\s`<>"'\u201c\u2018\u201d\u2019\u00bb]*/.exec(text)?.[0] ?? "";
}

/** One raw HTML tag or comment: whether a link/code region opens or closes (HTML5 rules). Shared with `remarkReferences`. */
export function updateOpaqueHtmlStack(span: string, stack: string[]): void {
  if (span.startsWith("<!--")) return;
  const close = HTML_CLOSE_TAG_RE.exec(span);
  if (close) {
    const tag = close[1].toLowerCase();
    if (!OPAQUE_HTML_TAGS.has(tag)) return;
    const idx = stack.lastIndexOf(tag);
    if (idx >= 0) stack.length = idx;
    return;
  }
  const open = parseHtmlOpenTag(span);
  if (!open || !OPAQUE_HTML_TAGS.has(open.tag)) return;
  if (open.selfClosing && FOREIGN_OPAQUE_HTML_TAGS.has(open.tag)) return;
  stack.push(open.tag);
}

const MARKDOWN_LINK_DEST =
  "(?:<[^>\n]+>|(?:\\\\.|[^()\\n\\\\]|\\((?:\\\\.|[^()\\n\\\\])*\\))+)";
const MARKDOWN_LINK_LABEL = "(?:\\\\.|[^\\]\\n\\\\])+";
const HTML_TAG_SPAN = `(?:${HTML_COMMENT_SPAN}|<[A-Za-z][A-Za-z0-9-]*(?:\\s(?:[^"'>]|"[^"]*"|'[^']*')*)?\\/?>|<\\/[A-Za-z][A-Za-z0-9-]*\\s*>)`;
const MARKDOWN_PROTECTED_SPAN_RE = new RegExp(
  `(\`+[^\`]*\`+|!?\\[${MARKDOWN_LINK_LABEL}\\]\\(${MARKDOWN_LINK_DEST}\\)|${HTML_TAG_SPAN})`,
  "g",
);
// A Windows path (its names hold no `*` or `|`) may also stand right after a Markdown delimiter:
// the source pass must find it there, since the parser takes the backslash of `\.config` as an escape.
const BARE_LOCAL_PATH_RE =
  /(^|[\s([<{'"\u201c\u2018]|[*_~|](?=[a-z]:[\\/]))((?:(?:file:\/\/(?:localhost)?)?\/[^\s`<>"'\u201c\u2018\u201d\u2019\u00bb]+|[a-z]:(?:\\|\/(?!\/))[^\s`<>"'*|\u201c\u2018\u201d\u2019\u00bb]+)(?:[>"'\u201d\u2019\u00bb]+[),.;:!?\]}]*)?)/gi;
/** A cheap look before the search. */
export const mayHoldLocalPath = (text: string) => /\/|[a-z]:\\/i.test(text);

/**
 * On the Markdown SOURCE a `*`, `_`, `~` or `|` touching a path may be a
 * delimiter (emphasis, strikethrough, a table cell) or a filename byte; only
 * the parsed tree knows. Such a token is left for the parsed pass
 * (`remarkReferences`), which sees real delimiters already removed: it never
 * guesses, so a closing `**` is never linked and `/repo/draft_` is never
 * shortened to `/repo/draft`.
 */
function sourceDelimiterAmbiguous(candidate: string): boolean {
  return /[*|]/.test(candidate) || /[_~]$/.test(candidate);
}

/** In parsed text a `*` or `|` in a path is literal and not a file a reader opens: left as text. */
function parsedPathUnlinkable(candidate: string): boolean {
  return /[*|]/.test(candidate);
}
export interface BareLocalFilePathMatch {
  start: number;
  end: number;
  path: string;
  trailingPunct: string;
  /** Where the written token ends in the text (after any punctuation not kept). */
  tokenEnd: number;
}

export function localizeMarkdownFileUrls(content: string): string {
  if (!/(?:file:\/\/|lens:\/\/project\/|\]\(<?[a-z]:[\\/])/i.test(content)) return content;
  return transformMarkdownContent(content, false, false);
}

function processMarkdownSegment(
  line: string,
  linkifyBare: boolean,
  provenance: boolean,
  opaqueStack: string[],
): string {
  let next = "";
  let index = 0;
  MARKDOWN_PROTECTED_SPAN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = MARKDOWN_PROTECTED_SPAN_RE.exec(line)) !== null) {
    const start = match.index;
    const span = match[0];
    if (
      span.startsWith("<!--") &&
      opaqueStack.length > 0 &&
      RAWTEXT_OPAQUE_HTML_TAGS.has(opaqueStack[opaqueStack.length - 1])
    ) {
      next += line.slice(index, start + 4);
      index = start + 4;
      MARKDOWN_PROTECTED_SPAN_RE.lastIndex = index;
      continue;
    }
    const gap = line.slice(index, start);
    next +=
      linkifyBare && opaqueStack.length === 0
        ? linkifyPlainTextLocalPaths(gap, provenance)
        : gap;
    const wasOpaque = opaqueStack.length > 0;
    updateOpaqueHtmlStack(span, opaqueStack);
    next +=
      !wasOpaque && opaqueStack.length === 0 ? localizeMarkdownLink(span) : span;
    index = start + span.length;
  }
  const tail = line.slice(index);
  next +=
    linkifyBare && opaqueStack.length === 0
      ? linkifyPlainTextLocalPaths(tail, provenance)
      : tail;
  return next;
}

function transformMarkdownContent(
  content: string,
  linkifyBare: boolean,
  provenance: boolean,
  ranges = readMarkdownCodeRanges(content).ranges,
  opaqueStack: string[] = [],
): string {
  let result = "";
  let at = 0;
  for (const { start, end } of ranges) {
    result += processMarkdownSegment(
      content.slice(at, start),
      linkifyBare,
      provenance,
      opaqueStack,
    );
    const codeSpan = content.slice(start, end);
    result +=
      opaqueStack.length === 0 ? localizeMarkdownLink(codeSpan) : codeSpan;
    at = end;
  }
  return (
    result +
    processMarkdownSegment(
      content.slice(at),
      linkifyBare,
      provenance,
      opaqueStack,
    )
  );
}

export function scanBareLocalFilePaths(text: string): BareLocalFilePathMatch[] {
  if (!mayHoldLocalPath(text)) return [];
  const matches: BareLocalFilePathMatch[] = [];
  BARE_LOCAL_PATH_RE.lastIndex = 0;
  for (const match of text.matchAll(BARE_LOCAL_PATH_RE)) {
    const fullStart = match.index ?? 0;
    const prefix = match[1] ?? "";
    const token = match[2] ?? "";
    const [candidate, rawTrailing] = splitTrailingPathPunctuation(token);
    // Parsed text: delimiters are already gone, so what is left is spelled.
    if (parsedPathUnlinkable(token)) continue;
    const localized = localizedBareLocalCandidate(candidate);
    if (!localized) continue;
    const trailingPunct = sanitizeTrailingPathPunctuation(rawTrailing.slice(0, 16)) ?? "";
    const start = fullStart + prefix.length;
    matches.push({
      start,
      end: start + candidate.length + trailingPunct.length,
      path: localized,
      trailingPunct,
      tokenEnd: start + token.length,
    });
  }
  return matches;
}

export function linkifyBareLocalFilePaths(
  content: string,
  options?: { provenance?: boolean },
): string {
  if (!mayHoldLocalPath(content)) return content;
  return transformMarkdownContent(content, true, Boolean(options?.provenance));
}

/**
 * `linkifyBareLocalFilePaths` for a text that is still being written: what lies before the last
 * finished block is kept, and only the rest is read again. Every answer is exactly what the
 * whole text gives. Where later text could still change the part before, the whole text is read.
 */
export function growingLocalFilePaths(options?: { provenance?: boolean }): (content: string) => string {
  const provenance = Boolean(options?.provenance);
  let done = "";
  let doneLinked = "";
  return (content) => {
    if (!mayHoldLocalPath(content)) return content;
    // A link's address may be given further down, for a link anywhere above it.
    if (content.includes("]:") || /[\r\ufeff]/.test(content)) {
      done = doneLinked = "";
      return transformMarkdownContent(content, true, provenance);
    }
    if (!content.startsWith(done)) done = doneLinked = "";
    const rest = content.slice(done.length);
    const { ranges, blockStarts } = readMarkdownCodeRanges(rest);
    const linked = doneLinked + transformMarkdownContent(rest, true, provenance, ranges);
    const end = finishedBlocksEnd(rest, blockStarts);
    if (end > 0) {
      const before = ranges.filter((range) => range.end <= end);
      const open: string[] = [];
      const head = transformMarkdownContent(rest.slice(0, end), true, provenance, before, open);
      // A tag, a comment or a code mark that is still open can close in what follows.
      if (!open.length && !/[`<]/.test(rest.slice(before.at(-1)?.end ?? 0, end))) {
        done += rest.slice(0, end);
        doneLinked += head;
      }
    }
    return linked;
  };
}

/** Where the last block starts that no later text can join to the ones before: after an empty line, its first line whole. */
function finishedBlocksEnd(text: string, blockStarts: readonly number[]): number {
  for (let index = blockStarts.length - 1; index > 0; index -= 1) {
    const start = blockStarts[index]!;
    const line = text.lastIndexOf("\n", start - 1) + 1;
    if (text.indexOf("\n", start) >= 0 && !text.slice(line, start).trim() && /\n[ \t]*\n$/.test(text.slice(Math.max(0, line - 200), line))) return line;
  }
  return 0;
}

const MARKDOWN_LINK_RE = new RegExp(
  `^(\\[${MARKDOWN_LINK_LABEL}\\]\\()(${MARKDOWN_LINK_DEST})(\\))$`,
);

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
  const projectPage = parseProjectPageLink(destination);
  if (projectPage) {
    return `${open}${projectPageRefHref(projectPage)}${close}`;
  }
  const commit = parseCommitLink(destination);
  if (commit) {
    return `${open}${commitRefHref(commit)}${close}`;
  }
  const symbol = parseSymbolLink(destination);
  if (symbol) {
    return `${open}${symbolRefHref(symbol)}${close}`;
  }
  const target = /^file:\/\//i.test(destination) ? parseLocalFileUrl(destination)
    : WINDOWS_PATH_RE.test(destination) ? parseRawLocalFileLink(destination) : null;
  if (!target) return span;
  const located = addressPathOf(formatLocalizedTarget(target));
  // Spaces and brackets survive only in the angle form of a destination.
  const written = /[\s()<>]/.test(located) ? `<${located}>` : located;
  return `${open}${written}${close}`;
}

function formatLocalizedTarget(target: LocalFileLinkTarget): string {
  return `${target.path}${
    target.line
      ? `:${target.line}${target.column ? `:${target.column}` : ""}`
      : target.anchor
        ? `#${target.anchor}`
        : ""
  }`;
}

function localizedBareLocalCandidate(candidate: string): string | null {
  if (/^file:\/\//i.test(candidate)) {
    const target = parseLocalFileUrl(candidate);
    if (!target || !shouldLinkifyBareLocalPath(target.path)) return null;
    return formatLocalizedTarget(target);
  }
  return shouldLinkifyBareLocalPath(candidate) ? candidate : null;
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

function linkifyPlainTextLocalPaths(text: string, provenance: boolean): string {
  BARE_LOCAL_PATH_RE.lastIndex = 0;
  return text.replace(BARE_LOCAL_PATH_RE, (full, prefix: string, token: string) => {
    const [candidate, suffix] = splitTrailingPathPunctuation(token);
    if (sourceDelimiterAmbiguous(candidate)) return full;
    const localized = localizedBareLocalCandidate(candidate);
    if (!localized) return full;
    const title = provenance ? ` "${BARE_PATH_TITLE_PREFIX}"` : "";
    return `${prefix}[${escapeMarkdownLinkText(candidate)}](${escapeMarkdownLinkDestination(addressPathOf(localized))}${title})${suffix}`;
  });
}

/** An absolute local path Lens links (a file a reader can open), by the same rule as bare paths. */
export function isLinkableLocalPath(candidate: string): boolean {
  return shouldLinkifyBareLocalPath(candidate);
}

function shouldLinkifyBareLocalPath(candidate: string): boolean {
  const target = parseLocalFileLink({ href: candidate, text: candidate });
  if (!target) return false;
  if (WINDOWS_PATH_RE.test(target.path)) return /^..\\[^<>:"|?*\u0000-\u001f]+$/.test(target.path);
  return /^(?:\/home|\/tmp|\/var|\/etc|\/mnt|\/opt|\/usr|\/workspace|\/repo)\//.test(
    candidate,
  );
}

const TRAILING_ALWAYS_STRIP = new Set([
  ":",
  ",",
  ".",
  ";",
  "!",
  "?",
  '"',
  "'",
  "\u201d",
  "\u2019",
  "\u00bb",
]);

const MATCHING_OPEN_BRACKET: Record<string, string> = {
  ")": "(",
  "]": "[",
  "}": "{",
  ">": "<",
};

function countChar(text: string, ch: string, end: number): number {
  let count = 0;
  for (let i = 0; i < end; i += 1) {
    if (text[i] === ch) count += 1;
  }
  return count;
}

export function splitTrailingPathPunctuation(token: string): [string, string] {
  let end = token.length;
  while (end > 0) {
    const ch = token[end - 1];
    if (TRAILING_ALWAYS_STRIP.has(ch)) {
      end -= 1;
      continue;
    }
    const open = MATCHING_OPEN_BRACKET[ch];
    if (open && countChar(token, ch, end) > countChar(token, open, end)) {
      end -= 1;
      continue;
    }
    break;
  }
  return [token.slice(0, end), token.slice(end)];
}

const VALID_TRAILING_PATH_PUNCT_RE = /^[),.;:!?\]}>"'\u201d\u2019\u00bb]{1,16}$/;

export function sanitizeTrailingPathPunctuation(value: unknown): string | undefined {
  return typeof value === "string" && VALID_TRAILING_PATH_PUNCT_RE.test(value)
    ? value
    : undefined;
}

export function exactLocalFileCandidates(
  raw: string,
  parsedPath: string,
  trailingPunct?: string,
  rawTrailing?: string,
): string[] {
  const source = raw.trim();
  if (!source) return [];
  const safeTrailing = sanitizeTrailingPathPunctuation(trailingPunct) ?? "";
  const safeRawTrailing = sanitizeTrailingPathPunctuation(rawTrailing) ?? "";
  const combinedTrailing = `${safeRawTrailing}${safeTrailing}`;
  if (!combinedTrailing) return [];
  if (source.startsWith("file://")) {
    const parsed = parseFileUrl(source);
    if (
      !parsed ||
      parsed.path !== parsedPath ||
      parsed.line !== undefined ||
      parsed.column !== undefined ||
      parsed.anchor !== undefined
    ) {
      return [];
    }
  } else {
    if (pathOfAddress(safeDecode(source)) !== parsedPath) return [];
  }
  const max = Math.min(combinedTrailing.length, 16);
  const seen = new Set<string>();
  const candidates: string[] = [];
  for (let len = max; len >= 1; len -= 1) {
    const candidate = `${parsedPath}${combinedTrailing.slice(0, len)}`;
    if (candidate !== parsedPath && !seen.has(candidate)) {
      seen.add(candidate);
      candidates.push(candidate);
    }
  }
  return candidates;
}

export function encodeGeneratedTrailingPunct(punct: string): string | undefined {
  const safe = sanitizeTrailingPathPunctuation(punct);
  return safe ? `${GENERATED_PUNCT_PREFIX}${safe}` : undefined;
}

export function decodeGeneratedTrailingPunct(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.startsWith(GENERATED_PUNCT_PREFIX)) return undefined;
  return sanitizeTrailingPathPunctuation(value.slice(GENERATED_PUNCT_PREFIX.length));
}

export function decodeBarePathProvenanceTitle(
  title: string | null | undefined,
): { trailingPunct: string } | null {
  if (typeof title !== "string" || !title.startsWith(BARE_PATH_TITLE_PREFIX)) return null;
  const raw = title.slice(BARE_PATH_TITLE_PREFIX.length);
  if (!raw) return { trailingPunct: "" };
  try {
    const decoded = decodeURIComponent(raw);
    const safe = sanitizeTrailingPathPunctuation(decoded);
    return safe ? { trailingPunct: safe } : null;
  } catch {
    return null;
  }
}

function escapeMarkdownLinkText(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/\[/g, "\\[")
    .replace(/\]/g, "\\]")
    .replace(/_/g, "\\_")
    .replace(/\*/g, "\\*")
    .replace(/~/g, "\\~");
}

function escapeMarkdownLinkDestination(value: string): string {
  if (/[\s<>]/.test(value)) {
    return `<${value.replace(/\\/g, "\\\\").replace(/</g, "\\<").replace(/>/g, "\\>")}>`;
  }
  return value.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
}

function parseRawLocalFileLink(
  raw: string | undefined,
  documentPath?: string | null,
): LocalFileLinkTarget | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith("file://")) {
    return parseFileUrl(trimmed);
  }

  const resolved =
    documentPath && !trimmed.startsWith("#") && !isAbsolutePath(trimmed)
      ? resolveDocumentRelativeHref(trimmed, documentPath)
      : null;
  const source = resolved ?? trimmed;

  if (SCHEME_RE.test(source) && !WINDOWS_PATH_RE.test(source)) return null;

  const normalized = safeDecode(source);
  // `/abs/file.ts#L42` (or `#L42C5`, `#L42-L50`), or `/abs/file.md#heading`.
  const hash = normalized.indexOf("#");
  if (hash > 0) {
    const fragment = normalized.slice(hash);
    const location = FILE_HASH_LOCATION_RE.exec(fragment);
    const target = parseAbsolutePath(normalized.slice(0, hash), trimmed);
    if (!target) return null;
    if (location) {
      return {
        ...target,
        line: Number(location[1]) || undefined,
        column: Number(location[2]) || undefined,
      };
    }
    const anchor = fragment.slice(1);
    return anchor ? { ...target, anchor } : target;
  }
  return parseAbsolutePath(normalized, trimmed);
}

function parseFileUrl(source: string): LocalFileLinkTarget | null {
  try {
    const url = new URL(source);
    if (url.protocol !== "file:") return null;
    // URL.pathname collapses dot steps before the filesystem sees them.
    // `file://C:/folder` is written by hand; the drive is not a host.
    const spelled = /^file:\/\/([a-z]:[\\/][^?#]*)/i.exec(source)?.[1] ?? /^file:\/\/[^/?#]*(\/[^?#]*)/i.exec(source)?.[1];
    if (!spelled || (url.host && url.host !== "localhost")) return null;
    const fromPath = parseAbsolutePath(decodeURIComponent(spelled), source);
    if (!fromPath) return null;
    if (!url.hash) return fromPath;
    const location = FILE_HASH_LOCATION_RE.exec(url.hash);
    if (location) {
      return {
        ...fromPath,
        column: Number(location[2]) || undefined,
        line: Number(location[1]) || undefined,
      };
    }
    const anchor = safeDecode(url.hash.slice(1));
    return anchor ? { ...fromPath, anchor } : fromPath;
  } catch {
    return null;
  }
}

function parseAbsolutePath(
  written: string,
  raw: string,
): LocalFileLinkTarget | null {
  const source = pathOfAddress(written);
  if (!source.startsWith("/") && !WINDOWS_PATH_RE.test(source)) return null;
  const location = LOCATION_RE.exec(source);
  if (!location) {
    return { path: source, raw };
  }

  const [, path, line, column] = location;
  if (!path.startsWith("/") && !WINDOWS_PATH_RE.test(path)) return { path: source, raw };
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
