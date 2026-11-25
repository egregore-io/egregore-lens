import {
  artifactUrlForPath,
  registerArtifactRoot,
} from "@/runtime/transports/electronArtifactServer";

export type ArtifactUrlResolver = (
  resolvedPath: string,
  projectRoot: string,
) => Promise<string>;

type RefDecision =
  | { kind: "preserve" }
  | { kind: "remote-allowed" }
  | { kind: "remote-blocked" }
  | { kind: "refuse" }
  | { kind: "resolve"; resolvedPath: string };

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

const CSP_BLOCK_REMOTE =
  "default-src 'none'; img-src http://127.0.0.1:* data:; style-src 'unsafe-inline'; font-src data:;";
const CSP_ALLOW_REMOTE_IMAGES =
  "default-src 'none'; img-src http://127.0.0.1:* data: https: http:; style-src 'unsafe-inline'; font-src data:;";

const DEFAULT_RESOLVER: ArtifactUrlResolver = (resolvedPath, projectRoot) =>
  artifactUrlForPath("project", resolvedPath, projectRoot);

/**
 * Synchronously inspects an HTML document for image and remote references in:
 * - <img src>, <img srcset>, <source srcset>, <source src>
 * - inline style="..." CSS url(...), <style> CSS url(...)
 * - <link href>, <video src|poster>, <audio src>, <iframe src>
 *
 * Always injects a strict Content-Security-Policy <meta> tag as the first child of <head>.
 * By default (`allowRemote: false`), remote http:/https: references are blocked and stripped.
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
  injectCspMeta(doc, allowRemote);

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
 * projectRoot, dotfile, missing file, non-file, or unavailable bridge) is cleanly stripped
 * without rejecting the returned promise.
 */
export async function resolveHtmlPreviewImages(
  plan: HtmlPreviewImagePlan,
  projectRoot: string | null,
  resolveArtifactUrl: ArtifactUrlResolver = DEFAULT_RESOLVER,
): Promise<string> {
  if (plan.pendingPaths.length === 0) {
    return plan.html;
  }

  const resolvedUrls = new Map<string, string>();
  if (projectRoot) {
    if (resolveArtifactUrl === DEFAULT_RESOLVER) {
      try {
        await registerArtifactRoot("project", projectRoot);
      } catch {
        // Non-Electron hosts do not expose the artifact server bridge; continue so per-path
        // resolution strips local refs cleanly without throwing.
      }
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

  const doc = new DOMParser().parseFromString(plan.originalContents, "text/html");
  applyRewrites(
    doc,
    (rawUrl) => classifyImageUrl(rawUrl, plan.htmlPath, projectRoot, plan.allowRemote),
    resolvedUrls,
  );
  injectCspMeta(doc, plan.allowRemote);
  return serializeDocument(doc);
}

function applyRewrites(
  doc: Document,
  classify: (rawUrl: string) => RefDecision,
  resolvedUrls: ReadonlyMap<string, string> | null,
): void {
  const resolveOutcome = (rawUrl: string): { kind: "preserve" } | { kind: "refuse" } | { kind: "replace"; url: string } => {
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
    if (img.hasAttribute("src")) {
      const rawSrc = img.getAttribute("src") ?? "";
      const outcome = resolveOutcome(rawSrc);
      if (outcome.kind === "refuse") {
        img.removeAttribute("src");
      } else if (outcome.kind === "replace") {
        img.setAttribute("src", outcome.url);
      }
    }
    if (img.hasAttribute("srcset")) {
      rewriteSrcsetAttribute(img, resolveOutcome);
    }
  }

  for (const source of Array.from(doc.querySelectorAll("source[srcset]"))) {
    rewriteSrcsetAttribute(source, resolveOutcome);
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

function rewriteSrcsetAttribute(
  element: Element,
  resolveOutcome: (rawUrl: string) => { kind: "preserve" } | { kind: "refuse" } | { kind: "replace"; url: string },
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

    // If URL ends with a comma, it has no descriptor (e.g. "a.png, b.png").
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
  css: string,
  resolveOutcome: (rawUrl: string) => { kind: "preserve" } | { kind: "refuse" } | { kind: "replace"; url: string },
): string {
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

    // Preserve standalone quoted strings outside url(...).
    if (css[i] === '"' || css[i] === "'") {
      const quote = css[i];
      const start = i;
      i += 1;
      while (i < len) {
        if (css[i] === "\\") {
          i += 2;
          continue;
        }
        if (css[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      out += css.slice(start, i);
      continue;
    }

    // Match url( case-insensitively when not preceded by an identifier character.
    if (
      (css[i] === "u" || css[i] === "U") &&
      (css[i + 1] === "r" || css[i + 1] === "R") &&
      (css[i + 2] === "l" || css[i + 2] === "L") &&
      css[i + 3] === "(" &&
      (i === 0 || !/[A-Za-z0-9_-]/.test(css[i - 1]))
    ) {
      const tokenStart = i;
      i += 4;
      while (i < len && isAsciiWhitespace(css[i])) {
        i += 1;
      }

      let rawUrl = "";
      let valid = false;

      if (i < len && (css[i] === '"' || css[i] === "'")) {
        const quote = css[i];
        i += 1;
        while (i < len) {
          if (css[i] === "\\" && i + 1 < len) {
            rawUrl += css[i + 1];
            i += 2;
            continue;
          }
          if (css[i] === quote) {
            i += 1;
            break;
          }
          rawUrl += css[i];
          i += 1;
        }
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

      const originalToken = css.slice(tokenStart, i);
      if (!valid) {
        out += originalToken;
        continue;
      }

      const outcome = resolveOutcome(rawUrl);
      if (outcome.kind === "preserve") {
        out += originalToken;
      } else if (outcome.kind === "refuse") {
        out += "none";
      } else {
        out += `url("${escapeCssDoubleQuoted(outcome.url)}")`;
      }
      continue;
    }

    out += css[i];
    i += 1;
  }

  return out;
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
  for (const el of Array.from(doc.querySelectorAll("video[poster]"))) {
    if (isRemoteUrl(el.getAttribute("poster") ?? "")) count += 1;
  }
  return count;
}

function injectCspMeta(doc: Document, allowRemote: boolean): void {
  let head = doc.head;
  if (!head) {
    head = doc.createElement("head");
    const root = doc.documentElement;
    root.insertBefore(head, root.firstChild);
  }
  const meta = doc.createElement("meta");
  meta.setAttribute("http-equiv", "Content-Security-Policy");
  meta.setAttribute("content", allowRemote ? CSP_ALLOW_REMOTE_IMAGES : CSP_BLOCK_REMOTE);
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
