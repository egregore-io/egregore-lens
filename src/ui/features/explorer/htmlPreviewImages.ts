import type { LensArtifactsRuntime } from "@/runtime";

export type ArtifactUrlResolver = (
  resolvedPath: string,
  projectRoot: string,
) => Promise<string>;

export type HtmlPreviewArtifactBridge = Pick<
  LensArtifactsRuntime,
  "registerArtifactRoot" | "artifactUrlForPath"
>;

type RefDecision =
  | { kind: "preserve" }
  | { kind: "remote-allowed" }
  | { kind: "remote-blocked" }
  | { kind: "refuse" }
  | { kind: "resolve"; resolvedPath: string };

type RewriteOutcome =
  | { kind: "preserve" }
  | { kind: "refuse" }
  | { kind: "replace"; url: string };

export interface HtmlPreviewImagePlanOptions {
  readonly allowRemote?: boolean;
}

export interface HtmlPreviewImagePlan {
  readonly originalContents: string;
  readonly htmlPath: string;
  readonly projectRoot: string | null;
  readonly allowRemote: boolean;
  readonly html: string;
  readonly pendingPaths: readonly string[];
  readonly needsRewrite: boolean;
  readonly hasRemoteContent: boolean;
  readonly blockedRemoteCount: number;
}

const XLINK_NS = "http://www.w3.org/1999/xlink";

/**
 * Synchronously inspects an HTML document for image and remote references in:
 * - <img src>, <img srcset>, <source srcset>
 * - <svg><image href="..." xlink:href="...">
 * - <input type="image" src="...">
 * - <video poster="...">
 * - inline style="..." and <style> blocks (url(), image-set(), @import, CSS escapes)
 * - <link href>, <source src>, <video src>, <audio src>, <iframe src>
 *
 * Strips <meta http-equiv="refresh">, <base>, and existing CSP <meta> tags before injecting
 * a strict Content-Security-Policy <meta> tag as the first child of <head> with img-src
 * pinned strictly to resolved artifact prefixes (never 127.0.0.1:*).
 */
export function planHtmlPreviewImages(
  contents: string,
  htmlPath: string,
  projectRoot: string | null,
  options?: HtmlPreviewImagePlanOptions,
): HtmlPreviewImagePlan {
  const allowRemote = options?.allowRemote === true;

  if (typeof DOMParser === "undefined") {
    return {
      originalContents: contents,
      htmlPath,
      projectRoot,
      allowRemote,
      html: contents,
      pendingPaths: [],
      needsRewrite: false,
      hasRemoteContent: false,
      blockedRemoteCount: 0,
    };
  }

  const pendingSet = new Set<string>();
  let hasRemoteContent = false;
  let blockedRemoteCount = 0;

  const doc = new DOMParser().parseFromString(contents, "text/html");
  const inspectRef = (rawUrl: string): RefDecision => {
    const decision = classifyImageUrl(rawUrl, htmlPath, projectRoot, allowRemote);
    if (decision.kind === "remote-blocked") {
      hasRemoteContent = true;
      blockedRemoteCount += 1;
    } else if (decision.kind === "remote-allowed") {
      hasRemoteContent = true;
    } else if (decision.kind === "resolve") {
      pendingSet.add(decision.resolvedPath);
    }
    return decision;
  };

  applyRewrites(doc, inspectRef, null);
  const nonImageRemoteCount = countOtherRemoteResources(doc);
  if (nonImageRemoteCount > 0) {
    hasRemoteContent = true;
    if (!allowRemote) {
      blockedRemoteCount += nonImageRemoteCount;
    }
  }
  sanitizeDocumentHead(doc);
  injectCspMeta(doc, allowRemote, []);

  const pendingPaths = Array.from(pendingSet);
  const syncHtml = pendingPaths.length === 0 ? serializeDocument(doc) : "";
  return {
    originalContents: contents,
    htmlPath,
    projectRoot,
    allowRemote,
    html: syncHtml,
    pendingPaths,
    needsRewrite: true,
    hasRemoteContent,
    blockedRemoteCount,
  };
}

/**
 * Resolves all pending in-root local image paths through the artifact server and returns
 * the rewritten HTML string. Any path rejected by the artifact server (e.g. symlink outside
 * projectRoot, dotfile, missing file, non-file, disallowed MIME, or unavailable bridge) is
 * cleanly stripped without rejecting the returned promise.
 */
export async function resolveHtmlPreviewImages(
  plan: HtmlPreviewImagePlan,
  projectRoot: string | null,
  resolver?: ArtifactUrlResolver | HtmlPreviewArtifactBridge | null,
): Promise<string> {
  if (plan.pendingPaths.length === 0) {
    return plan.html;
  }

  const resolvedUrls = new Map<string, string>();
  if (projectRoot && resolver) {
    let resolveArtifactUrl: ArtifactUrlResolver;
    if (typeof resolver === "function") {
      resolveArtifactUrl = resolver;
    } else {
      try {
        await resolver.registerArtifactRoot("project", projectRoot, { mode: "images" });
      } catch {
        // Non-Electron hosts do not expose the artifact server bridge; continue so per-path
        // resolution strips local refs cleanly without throwing.
      }
      resolveArtifactUrl = (targetPath, root) =>
        resolver.artifactUrlForPath("project", targetPath, root, { mode: "images" });
    }
    const entries = await Promise.all(
      plan.pendingPaths.map(async (targetPath): Promise<readonly [string, string | null]> => {
        try {
          const url = await resolveArtifactUrl(targetPath, projectRoot);
          return [targetPath, typeof url === "string" && url.length > 0 ? url : null];
        } catch {
          return [targetPath, null];
        }
      }),
    );
    for (const [targetPath, url] of entries) {
      if (url !== null) {
        resolvedUrls.set(targetPath, url);
      }
    }
  }

  const artifactPrefixes = collectArtifactPrefixes(resolvedUrls.values());

  const doc = new DOMParser().parseFromString(plan.originalContents, "text/html");
  applyRewrites(
    doc,
    (rawUrl) => classifyImageUrl(rawUrl, plan.htmlPath, projectRoot, plan.allowRemote),
    resolvedUrls,
  );
  sanitizeDocumentHead(doc);
  injectCspMeta(doc, plan.allowRemote, artifactPrefixes);
  return serializeDocument(doc);
}

function collectArtifactPrefixes(urls: Iterable<string>): string[] {
  const prefixes = new Set<string>();
  for (const url of urls) {
    const prefix = extractArtifactPrefix(url);
    if (prefix) prefixes.add(prefix);
  }
  return Array.from(prefixes).sort();
}

function extractArtifactPrefix(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" || parsed.hostname !== "127.0.0.1" || !parsed.port) {
      return null;
    }
    const match = /^(\/[^/]+\/files\/)/.exec(parsed.pathname);
    if (!match) return null;
    return `http://127.0.0.1:${parsed.port}${match[1]}`;
  } catch {
    return null;
  }
}

function applyRewrites(
  doc: Document,
  classify: (rawUrl: string) => RefDecision,
  resolvedUrls: ReadonlyMap<string, string> | null,
): void {
  const resolveOutcome = (rawUrl: string): RewriteOutcome => {
    const decision = classify(rawUrl);
    if (decision.kind === "preserve" || decision.kind === "remote-allowed") {
      return { kind: "preserve" };
    }
    if (decision.kind === "refuse" || decision.kind === "remote-blocked") {
      return { kind: "refuse" };
    }
    if (!resolvedUrls) return { kind: "preserve" };
    const url = resolvedUrls.get(decision.resolvedPath);
    return url ? { kind: "replace", url } : { kind: "refuse" };
  };

  for (const img of Array.from(doc.querySelectorAll("img"))) {
    rewriteUrlAttribute(img, "src", resolveOutcome);
    if (img.hasAttribute("srcset")) {
      rewriteSrcsetAttribute(img, resolveOutcome);
    }
  }

  for (const source of Array.from(doc.querySelectorAll("source[srcset]"))) {
    rewriteSrcsetAttribute(source, resolveOutcome);
  }

  for (const svgImage of Array.from(doc.querySelectorAll("image"))) {
    rewriteUrlAttribute(svgImage, "href", resolveOutcome);
    rewriteXlinkHrefAttribute(svgImage, resolveOutcome);
  }

  for (const input of Array.from(doc.querySelectorAll("input"))) {
    if ((input.getAttribute("type") ?? "").trim().toLowerCase() === "image") {
      rewriteUrlAttribute(input, "src", resolveOutcome);
    }
  }

  for (const video of Array.from(doc.querySelectorAll("video[poster]"))) {
    rewriteUrlAttribute(video, "poster", resolveOutcome);
  }

  for (const styled of Array.from(doc.querySelectorAll("[style]"))) {
    const rawStyle = styled.getAttribute("style") ?? "";
    const rewritten = rewriteCssUrls(rawStyle, resolveOutcome);
    if (rewritten !== rawStyle) {
      styled.setAttribute("style", rewritten);
    }
  }

  for (const styleEl of Array.from(doc.querySelectorAll("style"))) {
    const rawCss = styleEl.textContent ?? "";
    const rewritten = rewriteCssUrls(rawCss, resolveOutcome);
    if (rewritten !== rawCss) {
      styleEl.textContent = rewritten;
    }
  }
}

function rewriteUrlAttribute(
  element: Element,
  attrName: string,
  resolveOutcome: (rawUrl: string) => RewriteOutcome,
): void {
  if (!element.hasAttribute(attrName)) return;
  const raw = element.getAttribute(attrName) ?? "";
  const outcome = resolveOutcome(raw);
  if (outcome.kind === "refuse") {
    element.removeAttribute(attrName);
  } else if (outcome.kind === "replace") {
    element.setAttribute(attrName, outcome.url);
  }
}

function rewriteXlinkHrefAttribute(
  element: Element,
  resolveOutcome: (rawUrl: string) => RewriteOutcome,
): void {
  const hasNs = element.hasAttributeNS(XLINK_NS, "href");
  const hasPrefixed = element.hasAttribute("xlink:href");
  if (!hasNs && !hasPrefixed) return;

  const raw = hasNs
    ? (element.getAttributeNS(XLINK_NS, "href") ?? "")
    : (element.getAttribute("xlink:href") ?? "");
  const outcome = resolveOutcome(raw);
  if (outcome.kind === "refuse") {
    if (hasNs) element.removeAttributeNS(XLINK_NS, "href");
    if (hasPrefixed) element.removeAttribute("xlink:href");
  } else if (outcome.kind === "replace") {
    if (hasNs) {
      element.setAttributeNS(XLINK_NS, "xlink:href", outcome.url);
    } else {
      element.setAttribute("xlink:href", outcome.url);
    }
  }
}

function rewriteSrcsetAttribute(
  element: Element,
  resolveOutcome: (rawUrl: string) => RewriteOutcome,
): void {
  const raw = element.getAttribute("srcset") ?? "";
  const candidates = parseSrcset(raw);
  if (candidates.length === 0) return;

  let changed = false;
  const kept: string[] = [];
  for (const candidate of candidates) {
    const outcome = resolveOutcome(candidate.url);
    if (outcome.kind === "preserve") {
      kept.push(candidate.descriptor ? `${candidate.url} ${candidate.descriptor}` : candidate.url);
    } else if (outcome.kind === "replace") {
      changed = true;
      kept.push(candidate.descriptor ? `${outcome.url} ${candidate.descriptor}` : outcome.url);
    } else {
      changed = true;
    }
  }

  if (!changed) return;
  if (kept.length === 0) {
    element.removeAttribute("srcset");
  } else {
    element.setAttribute("srcset", kept.join(", "));
  }
}

interface SrcsetCandidate {
  url: string;
  descriptor: string;
}

function parseSrcset(input: string): SrcsetCandidate[] {
  const results: SrcsetCandidate[] = [];
  let i = 0;
  const len = input.length;

  while (i < len) {
    while (i < len && (isAsciiWhitespace(input[i]) || input[i] === ",")) {
      i += 1;
    }
    if (i >= len) break;

    const urlStart = i;
    while (i < len && !isAsciiWhitespace(input[i])) {
      i += 1;
    }
    let url = input.slice(urlStart, i);

    if (url.endsWith(",")) {
      url = url.replace(/,+$/, "");
      if (url.length > 0) {
        results.push({ url, descriptor: "" });
      }
      continue;
    }

    while (i < len && isAsciiWhitespace(input[i])) {
      i += 1;
    }

    const descStart = i;
    let inParens = false;
    while (i < len) {
      const ch = input[i];
      if (ch === "(") {
        inParens = true;
      } else if (ch === ")") {
        inParens = false;
      } else if (ch === "," && !inParens) {
        break;
      }
      i += 1;
    }
    const descriptor = input.slice(descStart, i).trim();
    if (url.length > 0) {
      results.push({ url, descriptor });
    }
    if (i < len && input[i] === ",") {
      i += 1;
    }
  }

  return results;
}

function rewriteCssUrls(
  rawCss: string,
  resolveOutcome: (rawUrl: string) => RewriteOutcome,
): string {
  const css = normalizeCssEscapes(rawCss);
  let out = "";
  let i = 0;
  const len = css.length;

  while (i < len) {
    // Preserve CSS comments verbatim.
    if (css[i] === "/" && css[i + 1] === "*") {
      const end = css.indexOf("*/", i + 2);
      const stop = end === -1 ? len : end + 2;
      out += css.slice(i, stop);
      i = stop;
      continue;
    }

    // Preserve standalone quoted strings outside url()/image-set()/@import.
    if (css[i] === '"' || css[i] === "'") {
      const end = consumeCssStringEnd(css, i);
      out += css.slice(i, end);
      i = end;
      continue;
    }

    // Handle @import rules (strip after inspecting URL so remote/escaped @import cannot leak).
    if (
      css[i] === "@" &&
      css.slice(i + 1, i + 7).toLowerCase() === "import" &&
      (i + 7 >= len || isAsciiWhitespace(css[i + 7]) || css[i + 7] === '"' || css[i + 7] === "'")
    ) {
      const importEnd = consumeCssAtImportRule(css, i, resolveOutcome);
      i = importEnd;
      continue;
    }

    // Match image-set( or -webkit-image-set( case-insensitively when not preceded by an ident char.
    const imageSetMatch = matchCssFunctionAt(css, i, "image-set") ?? matchCssFunctionAt(css, i, "-webkit-image-set");
    if (imageSetMatch) {
      const { fnName, argsStart } = imageSetMatch;
      const closeIndex = findMatchingParen(css, argsStart);
      if (closeIndex !== -1) {
        const inner = css.slice(argsStart, closeIndex);
        out += rewriteCssImageSet(fnName, inner, resolveOutcome);
        i = closeIndex + 1;
        continue;
      }
    }

    // Match url( case-insensitively when not preceded by an identifier character.
    const urlMatch = matchCssFunctionAt(css, i, "url");
    if (urlMatch) {
      const parsed = parseCssUrlToken(css, i);
      if (parsed.valid) {
        const outcome = resolveOutcome(decodeCssEscapes(parsed.rawUrl));
        if (outcome.kind === "preserve") {
          out += css.slice(i, parsed.end);
        } else if (outcome.kind === "refuse") {
          out += "none";
        } else {
          out += `url("${escapeCssDoubleQuoted(outcome.url)}")`;
        }
        i = parsed.end;
        continue;
      }
      out += css.slice(i, parsed.end);
      i = parsed.end;
      continue;
    }

    out += css[i];
    i += 1;
  }

  return out;
}

function matchCssFunctionAt(
  css: string,
  index: number,
  name: string,
): { fnName: string; argsStart: number } | null {
  if (index > 0 && /[A-Za-z0-9_-]/.test(css[index - 1])) {
    return null;
  }
  const end = index + name.length;
  if (end >= css.length || css[end] !== "(") return null;
  const slice = css.slice(index, end);
  if (slice.toLowerCase() !== name) return null;
  return { fnName: slice, argsStart: end + 1 };
}

function consumeCssAtImportRule(
  css: string,
  start: number,
  resolveOutcome: (rawUrl: string) => RewriteOutcome,
): number {
  const len = css.length;
  let i = start + 7; // after "@import"
  while (i < len && isAsciiWhitespace(css[i])) i += 1;

  if (i < len && (css[i] === '"' || css[i] === "'")) {
    const strEnd = consumeCssStringEnd(css, i);
    const raw = extractCssStringInner(css.slice(i, strEnd));
    resolveOutcome(decodeCssEscapes(raw));
    i = strEnd;
  } else if (matchCssFunctionAt(css, i, "url")) {
    const parsed = parseCssUrlToken(css, i);
    if (parsed.valid) {
      resolveOutcome(decodeCssEscapes(parsed.rawUrl));
    }
    i = parsed.end;
  }

  // Advance to terminating ';' (or end of rule).
  while (i < len) {
    if (css[i] === "/" && css[i + 1] === "*") {
      const end = css.indexOf("*/", i + 2);
      i = end === -1 ? len : end + 2;
      continue;
    }
    if (css[i] === '"' || css[i] === "'") {
      i = consumeCssStringEnd(css, i);
      continue;
    }
    if (css[i] === ";") {
      return i + 1;
    }
    if (css[i] === "}") {
      return i;
    }
    i += 1;
  }
  return len;
}

function rewriteCssImageSet(
  fnName: string,
  inner: string,
  resolveOutcome: (rawUrl: string) => RewriteOutcome,
): string {
  const items = splitCssTopLevelComma(inner);
  const kept: string[] = [];

  for (const rawItem of items) {
    const trimmed = rawItem.trim();
    if (!trimmed) continue;

    if (trimmed[0] === '"' || trimmed[0] === "'") {
      const strEnd = consumeCssStringEnd(trimmed, 0);
      const rawUrl = decodeCssEscapes(extractCssStringInner(trimmed.slice(0, strEnd)));
      const rest = trimmed.slice(strEnd);
      const outcome = resolveOutcome(rawUrl);
      if (outcome.kind === "preserve") {
        kept.push(trimmed);
      } else if (outcome.kind === "replace") {
        kept.push(`"${escapeCssDoubleQuoted(outcome.url)}"${rest}`);
      }
      // "refuse": omit candidate from image-set()
      continue;
    }

    if (matchCssFunctionAt(trimmed, 0, "url")) {
      const parsed = parseCssUrlToken(trimmed, 0);
      if (parsed.valid) {
        const rawUrl = decodeCssEscapes(parsed.rawUrl);
        const rest = trimmed.slice(parsed.end);
        const outcome = resolveOutcome(rawUrl);
        if (outcome.kind === "preserve") {
          kept.push(trimmed);
        } else if (outcome.kind === "replace") {
          kept.push(`url("${escapeCssDoubleQuoted(outcome.url)}")${rest}`);
        }
        continue;
      }
    }

    kept.push(rewriteCssUrls(trimmed, resolveOutcome));
  }

  if (kept.length === 0) {
    return "none";
  }
  return `${fnName}(${kept.join(", ")})`;
}

function splitCssTopLevelComma(input: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  let i = 0;
  const len = input.length;

  while (i < len) {
    if (input[i] === "/" && input[i + 1] === "*") {
      const end = input.indexOf("*/", i + 2);
      i = end === -1 ? len : end + 2;
      continue;
    }
    if (input[i] === '"' || input[i] === "'") {
      i = consumeCssStringEnd(input, i);
      continue;
    }
    if (input[i] === "(") {
      depth += 1;
    } else if (input[i] === ")" && depth > 0) {
      depth -= 1;
    } else if (input[i] === "," && depth === 0) {
      parts.push(input.slice(start, i));
      start = i + 1;
    }
    i += 1;
  }
  parts.push(input.slice(start));
  return parts;
}

function findMatchingParen(css: string, startAfterOpen: number): number {
  let depth = 1;
  let i = startAfterOpen;
  const len = css.length;
  while (i < len) {
    if (css[i] === "/" && css[i + 1] === "*") {
      const end = css.indexOf("*/", i + 2);
      i = end === -1 ? len : end + 2;
      continue;
    }
    if (css[i] === '"' || css[i] === "'") {
      i = consumeCssStringEnd(css, i);
      continue;
    }
    if (css[i] === "(") {
      depth += 1;
    } else if (css[i] === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  return -1;
}

function parseCssUrlToken(
  css: string,
  tokenStart: number,
): { valid: boolean; rawUrl: string; end: number } {
  const len = css.length;
  let i = tokenStart + 4; // after "url("
  while (i < len && isAsciiWhitespace(css[i])) {
    i += 1;
  }

  let rawUrl = "";
  let valid = false;

  if (i < len && (css[i] === '"' || css[i] === "'")) {
    const strEnd = consumeCssStringEnd(css, i);
    rawUrl = extractCssStringInner(css.slice(i, strEnd));
    i = strEnd;
    while (i < len && isAsciiWhitespace(css[i])) {
      i += 1;
    }
    if (i < len && css[i] === ")") {
      i += 1;
      valid = true;
    }
  } else {
    const urlStart = i;
    while (i < len && css[i] !== ")") {
      if (css[i] === "\\" && i + 1 < len) {
        i += 2;
        continue;
      }
      i += 1;
    }
    if (i < len && css[i] === ")") {
      rawUrl = css.slice(urlStart, i).trim();
      i += 1;
      valid = true;
    }
  }

  return { valid, rawUrl, end: i };
}

function consumeCssStringEnd(css: string, start: number): number {
  const quote = css[start];
  const len = css.length;
  let i = start + 1;
  while (i < len) {
    if (css[i] === "\\" && i + 1 < len) {
      i += 2;
      continue;
    }
    if (css[i] === quote) {
      return i + 1;
    }
    i += 1;
  }
  return len;
}

function extractCssStringInner(quoted: string): string {
  if (quoted.length < 2) return quoted;
  const quote = quoted[0];
  if (quoted[quoted.length - 1] === quote) {
    return quoted.slice(1, -1);
  }
  return quoted.slice(1);
}

/**
 * Decodes CSS escape sequences outside comments and quoted strings so obfuscated
 * identifiers/at-rules such as `\75\72\6c(...)`, `\69\6d\61\67\65-set(...)`, and
 * `\@import` are normalized before scanning.
 */
function normalizeCssEscapes(css: string): string {
  if (!css.includes("\\")) return css;
  let out = "";
  let i = 0;
  const len = css.length;

  while (i < len) {
    if (css[i] === "/" && css[i + 1] === "*") {
      const end = css.indexOf("*/", i + 2);
      const stop = end === -1 ? len : end + 2;
      out += css.slice(i, stop);
      i = stop;
      continue;
    }
    if (css[i] === '"' || css[i] === "'") {
      const end = consumeCssStringEnd(css, i);
      out += css.slice(i, end);
      i = end;
      continue;
    }
    if (css[i] === "\\") {
      const decoded = consumeCssEscapeAt(css, i);
      out += decoded.char;
      i = decoded.nextIndex;
      continue;
    }
    out += css[i];
    i += 1;
  }

  return out;
}

function decodeCssEscapes(value: string): string {
  if (!value.includes("\\")) return value;
  let out = "";
  let i = 0;
  const len = value.length;
  while (i < len) {
    if (value[i] === "\\") {
      const decoded = consumeCssEscapeAt(value, i);
      out += decoded.char;
      i = decoded.nextIndex;
      continue;
    }
    out += value[i];
    i += 1;
  }
  return out;
}

function consumeCssEscapeAt(input: string, backslashIndex: number): { char: string; nextIndex: number } {
  const len = input.length;
  let i = backslashIndex + 1;
  if (i >= len) return { char: "\uFFFD", nextIndex: len };

  // Escaped newline inside string acts as line continuation.
  if (input[i] === "\n" || input[i] === "\f") {
    return { char: "", nextIndex: i + 1 };
  }
  if (input[i] === "\r") {
    return { char: "", nextIndex: input[i + 1] === "\n" ? i + 2 : i + 1 };
  }

  // Hex escape: 1 to 6 hex digits followed by optional single whitespace.
  if (isHexDigit(input[i])) {
    const hexStart = i;
    while (i < len && i - hexStart < 6 && isHexDigit(input[i])) {
      i += 1;
    }
    const codePoint = parseInt(input.slice(hexStart, i), 16);
    if (i < len) {
      if (input[i] === "\r" && input[i + 1] === "\n") {
        i += 2;
      } else if (isAsciiWhitespace(input[i])) {
        i += 1;
      }
    }
    const safeChar =
      codePoint === 0 || (codePoint >= 0xd800 && codePoint <= 0xdfff) || codePoint > 0x10ffff
        ? "\uFFFD"
        : String.fromCodePoint(codePoint);
    return { char: safeChar, nextIndex: i };
  }

  return { char: input[i], nextIndex: i + 1 };
}

function isHexDigit(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x46) ||
    (code >= 0x61 && code <= 0x66)
  );
}

function classifyImageUrl(
  rawUrl: string,
  htmlPath: string,
  projectRoot: string | null,
  allowRemote: boolean,
): RefDecision {
  // Strip leading/trailing ASCII whitespace and C0 control chars (matching browser URL parsing).
  const trimmed = rawUrl.replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, "");
  if (!trimmed || trimmed.startsWith("#")) {
    return { kind: "preserve" };
  }

  // Check for explicit URL scheme.
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(trimmed);
  if (schemeMatch) {
    const scheme = schemeMatch[1].toLowerCase();
    if (scheme === "https" || scheme === "http") {
      return allowRemote ? { kind: "remote-allowed" } : { kind: "remote-blocked" };
    }
    if (scheme === "data") {
      return { kind: "preserve" };
    }
    if (scheme === "file") {
      return { kind: "refuse" };
    }
    return { kind: "preserve" };
  }

  // Protocol-relative URL (e.g. //cdn.example.com/img.png) is a remote URL.
  if (trimmed.startsWith("//")) {
    return allowRemote ? { kind: "remote-allowed" } : { kind: "remote-blocked" };
  }

  if (!projectRoot) {
    return { kind: "refuse" };
  }

  // Strip query string and hash fragment before filesystem path resolution.
  const withoutFragment = trimmed.split("#", 1)[0];
  const withoutQuery = withoutFragment.split("?", 1)[0];
  const decoded = safeDecodeURIComponent(withoutQuery);
  if (!decoded || decoded.includes("\0")) {
    return { kind: "refuse" };
  }

  const normalizedRoot = normalizePosixPath(projectRoot);
  if (!normalizedRoot) {
    return { kind: "refuse" };
  }

  const normalizedRef = decoded.replace(/\\/g, "/");
  const candidate = normalizedRef.startsWith("/")
    ? normalizePosixPath(`${normalizedRoot}/${normalizedRef.slice(1)}`)
    : normalizePosixPath(`${dirnamePosix(htmlPath)}/${normalizedRef}`);

  if (!candidate || !isStrictlyInsideRoot(normalizedRoot, candidate)) {
    return { kind: "refuse" };
  }

  const relativeToRoot =
    normalizedRoot === "/"
      ? candidate.slice(1)
      : candidate.slice(normalizedRoot.length + 1);
  if (relativeToRoot.split("/").some((segment) => segment.startsWith("."))) {
    return { kind: "refuse" };
  }

  return { kind: "resolve", resolvedPath: candidate };
}

function isRemoteUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, "");
  if (!trimmed) return false;
  if (trimmed.startsWith("//")) return true;
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(trimmed);
  if (!schemeMatch) return false;
  const scheme = schemeMatch[1].toLowerCase();
  return scheme === "http" || scheme === "https";
}

function countOtherRemoteResources(doc: Document): number {
  let count = 0;
  for (const el of Array.from(doc.querySelectorAll("link[href]"))) {
    if (isRemoteUrl(el.getAttribute("href") ?? "")) count += 1;
  }
  for (const el of Array.from(doc.querySelectorAll("source[src], video[src], audio[src], iframe[src]"))) {
    if (isRemoteUrl(el.getAttribute("src") ?? "")) count += 1;
  }
  return count;
}

function sanitizeDocumentHead(doc: Document): void {
  for (const baseEl of Array.from(doc.querySelectorAll("base"))) {
    baseEl.remove();
  }
  for (const metaEl of Array.from(doc.querySelectorAll("meta[http-equiv]"))) {
    const httpEquiv = (metaEl.getAttribute("http-equiv") ?? "").trim().toLowerCase();
    if (httpEquiv === "refresh" || httpEquiv === "content-security-policy") {
      metaEl.remove();
    }
  }
}

function buildCspContent(allowRemote: boolean, artifactPrefixes: readonly string[]): string {
  const imgSrcTokens = [...artifactPrefixes, "data:"];
  if (allowRemote) {
    imgSrcTokens.push("https:", "http:");
  }
  return `default-src 'none'; img-src ${imgSrcTokens.join(" ")}; style-src 'unsafe-inline'; font-src data:;`;
}

function injectCspMeta(
  doc: Document,
  allowRemote: boolean,
  artifactPrefixes: readonly string[],
): void {
  let head = doc.head;
  if (!head) {
    head = doc.createElement("head");
    const root = doc.documentElement;
    root.insertBefore(head, root.firstChild);
  }
  const meta = doc.createElement("meta");
  meta.setAttribute("http-equiv", "Content-Security-Policy");
  meta.setAttribute("content", buildCspContent(allowRemote, artifactPrefixes));
  head.insertBefore(meta, head.firstChild);
}

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function dirnamePosix(filePath: string): string {
  const normalized = normalizePosixPath(filePath);
  const slash = normalized.lastIndexOf("/");
  if (slash <= 0) return "/";
  return normalized.slice(0, slash);
}

function normalizePosixPath(input: string): string {
  const normalized = input.replace(/\\/g, "/");
  const isAbsolute = normalized.startsWith("/");
  const segments = normalized.split("/");
  const resolved: string[] = [];

  for (const segment of segments) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (resolved.length > 0 && resolved[resolved.length - 1] !== "..") {
        resolved.pop();
      } else if (!isAbsolute) {
        resolved.push("..");
      }
      continue;
    }
    resolved.push(segment);
  }

  const joined = resolved.join("/");
  return isAbsolute ? `/${joined}` : joined;
}

function isStrictlyInsideRoot(normalizedRoot: string, normalizedCandidate: string): boolean {
  if (normalizedRoot === "/") {
    return normalizedCandidate.startsWith("/") && normalizedCandidate.length > 1;
  }
  return normalizedCandidate.startsWith(`${normalizedRoot}/`);
}

function serializeDocument(doc: Document): string {
  const doctype = doc.doctype ? `<!DOCTYPE ${doc.doctype.name}>\n` : "";
  return `${doctype}${doc.documentElement.outerHTML}`;
}

function escapeCssDoubleQuoted(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function isAsciiWhitespace(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f";
}
