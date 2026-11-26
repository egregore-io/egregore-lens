// Local file links in text, as plain functions (no React): which absolute
// paths and file URLs Lens links, where their line is, and the Markdown
// rewrite that links bare paths. The references registry and the link
// renderer both read these.
import { markdownCodeRanges } from "@/ui/features/references/markdownCodeRanges";

export interface LocalFileLinkTarget {
  column?: number;
  line?: number;
  path: string;
  raw: string;
}


const LOCATION_RE = /^(.*?)(?::(\d+)(?::(\d+))?:?)$/;
const FILE_HASH_LOCATION_RE = /^#L(\d+)(?:C(\d+))?(?:-L?\d+(?:C\d+)?)?$/i;
const SCHEME_RE = /^[a-zA-Z][a-zA-Z\d+.-]*:/;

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
export function linkifyBareLocalFilePaths(content: string): string {
  if (!content.includes("/")) return content;
  let result = "";
  let at = 0;
  for (const { start, end } of markdownCodeRanges(content)) {
    result += linkifyMarkdownLine(content.slice(at, start));
    result += localizeMarkdownLink(content.slice(start, end));
    at = end;
  }
  return result + linkifyMarkdownLine(content.slice(at));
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
    // URL.pathname collapses dot steps before the filesystem sees them.
    const spelled = /^file:\/\/[^/?#]*(\/[^?#]*)/i.exec(source)?.[1];
    if (!spelled || (url.host && url.host !== "localhost")) return null;
    const fromPath = parseAbsolutePath(decodeURIComponent(spelled), source);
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
