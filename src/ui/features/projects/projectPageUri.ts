// Pure, dependency-free parser/formatter for canonical Nerve Center page links
// (`lens://project/<project_id>/<kind>/<slug>[#<anchor>]`) and structural
// project-data-dir file path candidates. Safe to import from low-level
// Markdown/reference modules without creating UI circular dependencies.

export const PROJECT_PAGE_SCHEME = "lens:";
export const PROJECT_PAGE_REF_PREFIX = "#lens-ref:project-page:";

export type ProjectPageKind = "plans" | "docs" | "reports";

const PROJECT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,96}$/;
const PROJECT_PAGE_KINDS = new Set<ProjectPageKind>(["plans", "docs", "reports"]);
const LINE_HASH_RE = /^L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?$/i;

export type ProjectPageLinkTarget = Readonly<{
  projectId: string;
  kind: ProjectPageKind;
  slug: string;
  anchor?: string;
}>;

export type ProjectDataFilePathCandidate = Readonly<
  ProjectPageLinkTarget & {
    path: string;
  }
>;

export function defaultSectionForKind(kind: ProjectPageKind): string {
  if (kind === "plans") return "plans";
  if (kind === "reports") return "reports";
  return "documents";
}

export function projectPageKindLabel(kind: ProjectPageKind): string {
  if (kind === "plans") return "Plan";
  if (kind === "reports") return "Report";
  return "Document";
}

/**
 * Fallback human title when a Nerve Center page's stored title has not loaded yet:
 * converts kebab/snake slugs like `delivery-spec` into sentence-case `Delivery spec`.
 */
export function humanizeProjectPageSlug(slug: string): string {
  const words = slug
    .trim()
    .replace(/\.md$/i, "")
    .split(/[-_]+/)
    .filter(Boolean);
  if (!words.length) return slug.trim();
  const [first, ...rest] = words;
  const head = first!.charAt(0).toUpperCase() + first!.slice(1);
  return [head, ...rest].join(" ");
}

function normalizeSlug(value: string): string {
  const raw = String(value || "").trim().replace(/\.md$/i, "");
  return raw
    .split("")
    .map((char) => (/[a-z0-9]/i.test(char) ? char.toLowerCase() : "-"))
    .join("")
    .split("-")
    .filter(Boolean)
    .join("-")
    .slice(0, 120);
}

/**
 * Format the ONE canonical, rename-safe Nerve Center page URI:
 * `lens://project/<project_id>/<kind>/<slug>[#<anchor>]`.
 */
export function formatProjectPageLink(target: ProjectPageLinkTarget): string {
  const base = `lens://project/${target.projectId}/${target.kind}/${target.slug}`;
  return target.anchor ? `${base}#${encodeURIComponent(target.anchor)}` : base;
}

/**
 * Encode a canonical project page link into the sanitizer-safe internal
 * `#lens-ref:project-page:` href so Markdown hardening never strips `lens://`.
 */
export function projectPageRefHref(target: ProjectPageLinkTarget): string {
  return `${PROJECT_PAGE_REF_PREFIX}${encodeURIComponent(formatProjectPageLink(target))}`;
}

function safeDecodeComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function parsePageParts(
  rawProjectId: string,
  rawKind: string,
  rawSlug: string,
  rawAnchor?: string,
): ProjectPageLinkTarget | null {
  const projectId = rawProjectId.trim();
  if (!PROJECT_ID_RE.test(projectId)) return null;
  const kind = rawKind.trim().toLowerCase() as ProjectPageKind;
  if (!PROJECT_PAGE_KINDS.has(kind)) return null;
  const decodedSlug = safeDecodeComponent(rawSlug.trim());
  if (!decodedSlug || decodedSlug.startsWith(".") || decodedSlug.includes("/") || decodedSlug.includes("\\")) {
    return null;
  }
  const slug = normalizeSlug(decodedSlug);
  if (!slug || (kind === "plans" && slug === "index")) return null;
  const anchor = rawAnchor ? safeDecodeComponent(rawAnchor).trim() : "";
  return {
    projectId,
    kind,
    slug,
    ...(anchor ? { anchor } : {}),
  };
}

/**
 * Parse a canonical Nerve Center page URI:
 * `lens://project/<project_id>/<kind>/<slug>[#<anchor>]`.
 * Rejects traversal, query strings, unknown kinds, and malformed IDs.
 */
export function parseProjectPageLink(raw: string | undefined | null): ProjectPageLinkTarget | null {
  const trimmed = raw?.trim();
  if (!trimmed || !/^lens:\/\/project\//i.test(trimmed)) return null;
  const hashIdx = trimmed.indexOf("#");
  const withoutHash = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
  const rawAnchor = hashIdx >= 0 ? trimmed.slice(hashIdx + 1) : undefined;
  if (withoutHash.includes("?")) return null;
  const rest = withoutHash.slice("lens://project/".length);
  const parts = rest.split("/");
  if (parts.length !== 3) return null;
  const [projectId, kind, slug] = parts;
  if (!projectId || !kind || !slug) return null;
  if (projectId === "." || projectId === ".." || kind === "." || kind === ".." || slug === "." || slug === "..") {
    return null;
  }
  return parsePageParts(projectId, kind, slug, rawAnchor);
}

/** Parse either a raw `lens://project/...` URI or an internal `#lens-ref:project-page:...` href. */
export function parseProjectPageHref(href: string | undefined | null): ProjectPageLinkTarget | null {
  const trimmed = href?.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith(PROJECT_PAGE_REF_PREFIX)) {
    const encoded = trimmed.slice(PROJECT_PAGE_REF_PREFIX.length);
    return parseProjectPageLink(safeDecodeComponent(encoded));
  }
  return parseProjectPageLink(trimmed);
}

export function normalizePosixExact(rawPath: string): string | null {
  if (!rawPath.startsWith("/")) return null;
  const parts = rawPath.split("/");
  const clean: string[] = [];
  for (const part of parts) {
    if (!part) continue;
    const lower = part.toLowerCase();
    if (part === "." || part === ".." || lower === "%2e" || lower === "%2e%2e" || lower === ".%2e" || lower === "%2e.") {
      return null;
    }
    clean.push(part);
  }
  return clean.length > 0 ? `/${clean.join("/")}` : null;
}

/**
 * Detect whether a local absolute path or `file://` URL has the shape of a
 * Nerve Center page inside a project's data directory:
 * `<data-dir>/projects/<project_id>/<kind>/<slug>.md`.
 *
 * This is only a structural candidate; callers MUST verify ownership against
 * the backend (`resolveProjectPageFromFilePath`) before routing away from Files.
 */
export function parseProjectDataFilePath(
  rawPath: string | undefined | null,
): ProjectDataFilePathCandidate | null {
  const trimmed = rawPath?.trim();
  if (!trimmed) return null;
  let pathPart = trimmed;
  let rawAnchor: string | undefined;

  if (/^file:\/\//i.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      if (url.protocol !== "file:" || (url.host && url.host !== "localhost")) return null;
      const spelled = /^file:\/\/[^/?#]*(\/[^?#]*)/i.exec(trimmed)?.[1];
      if (!spelled) return null;
      pathPart = safeDecodeComponent(spelled);
      if (url.hash) {
        const frag = url.hash.slice(1);
        if (frag && !LINE_HASH_RE.test(frag)) rawAnchor = frag;
      }
    } catch {
      return null;
    }
  } else {
    const hashIdx = trimmed.indexOf("#");
    if (hashIdx > 0) {
      pathPart = trimmed.slice(0, hashIdx);
      const frag = trimmed.slice(hashIdx + 1);
      if (frag && !LINE_HASH_RE.test(frag)) rawAnchor = frag;
    }
    pathPart = safeDecodeComponent(pathPart);
  }

  const normalized = normalizePosixExact(pathPart);
  if (!normalized) return null;
  const segments = normalized.slice(1).split("/");
  if (segments.length < 4) return null;
  const [projectsDir, projectId, kind, filename] = segments.slice(-4);
  if (projectsDir !== "projects") return null;
  if (!filename || filename.startsWith(".") || !/\.md$/i.test(filename)) return null;
  const parsed = parsePageParts(projectId, kind, filename, rawAnchor);
  if (!parsed) return null;
  return { ...parsed, path: normalized };
}
