// Pure, dependency-free parser/formatter for canonical Lens function & symbol links
// (`lens://project/<project_id>/symbol/<name>`, `.../symbol/<repo>/<name>`,
// `.../symbol/<path>#<name>`) and shorthand tokens (`symbol:<name>`,
// `symbol:<repo>@<name>`, `symbol:<path>#<name>`).

export const SYMBOL_REF_PREFIX = "#lens-ref:symbol:";

const PROJECT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,96}$/;
const REPO_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const REL_PATH_RE = /^[A-Za-z0-9._/-]{1,260}$/;
const SYMBOL_NAME_RE = /^[A-Za-z_][A-Za-z0-9_$.:-]{0,127}$/;
const SYMBOL_SHORTHAND_PATH_RE = /^symbol:([A-Za-z0-9._/-]+)#([A-Za-z_][A-Za-z0-9_$.:-]{0,127})$/;
const SYMBOL_SHORTHAND_REPO_RE = /^symbol:(?:([A-Za-z0-9][A-Za-z0-9._-]{0,127})@)?([A-Za-z_][A-Za-z0-9_$.:-]{0,127})$/;

export type SymbolLinkTarget = Readonly<{
  projectId?: string;
  repo?: string;
  path?: string;
  name: string;
}>;

function safeDecodeComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function isSafeRelativePath(path: string): boolean {
  if (!path || path.startsWith("/") || !REL_PATH_RE.test(path)) return false;
  const segments = path.split("/");
  return segments.every((seg) => Boolean(seg) && seg !== "." && seg !== "..");
}

/** Human-readable short chip label (`name`, or `file#name` / `repo@name` when qualified). */
export function shortSymbolLabel(target: Pick<SymbolLinkTarget, "name" | "repo" | "path">): string {
  return target.name;
}

/** Format a canonical symbol URI when `projectId` is present, or `symbol:...` shorthand otherwise. */
export function formatSymbolLink(target: SymbolLinkTarget): string {
  if (target.projectId) {
    if (target.path) {
      return `lens://project/${target.projectId}/symbol/${target.path}#${encodeURIComponent(target.name)}`;
    }
    if (target.repo) {
      return `lens://project/${target.projectId}/symbol/${encodeURIComponent(target.repo)}/${encodeURIComponent(target.name)}`;
    }
    return `lens://project/${target.projectId}/symbol/${encodeURIComponent(target.name)}`;
  }
  if (target.path) return `symbol:${target.path}#${target.name}`;
  if (target.repo) return `symbol:${target.repo}@${target.name}`;
  return `symbol:${target.name}`;
}

/** Sanitizer-safe internal `#lens-ref:symbol:` href so Markdown hardening preserves it. */
export function symbolRefHref(target: SymbolLinkTarget): string {
  return `${SYMBOL_REF_PREFIX}${encodeURIComponent(formatSymbolLink(target))}`;
}

/**
 * Parse canonical symbol URIs:
 * - `lens://project/<project_id>/symbol/<name>`
 * - `lens://project/<project_id>/symbol/<repo>/<name>`
 * - `lens://project/<project_id>/symbol/<rel/path>#<name>`
 */
export function parseSymbolUri(raw: string | undefined | null): SymbolLinkTarget | null {
  const trimmed = raw?.trim();
  if (!trimmed || !/^lens:\/\/project\//i.test(trimmed) || trimmed.includes("?")) return null;
  const rest = trimmed.slice("lens://project/".length);
  const hashIdx = rest.indexOf("#");
  const base = hashIdx >= 0 ? rest.slice(0, hashIdx) : rest;
  const rawFrag = hashIdx >= 0 ? rest.slice(hashIdx + 1) : undefined;
  const parts = base.split("/");
  if (parts.length < 3 || (parts[1] ?? "").toLowerCase() !== "symbol") return null;
  const projectId = parts[0] ?? "";
  if (!PROJECT_ID_RE.test(projectId) || projectId === "." || projectId === "..") return null;
  const tail = parts.slice(2);
  if (rawFrag !== undefined) {
    const relPath = tail.map(safeDecodeComponent).join("/");
    const name = safeDecodeComponent(rawFrag);
    if (!isSafeRelativePath(relPath) || !SYMBOL_NAME_RE.test(name)) return null;
    return { projectId, path: relPath, name };
  }
  if (tail.length === 1) {
    const name = safeDecodeComponent(tail[0] ?? "");
    if (!SYMBOL_NAME_RE.test(name)) return null;
    return { projectId, name };
  }
  if (tail.length === 2) {
    const repo = safeDecodeComponent(tail[0] ?? "");
    const name = safeDecodeComponent(tail[1] ?? "");
    if (!REPO_NAME_RE.test(repo) || repo === "." || repo === ".." || !SYMBOL_NAME_RE.test(name)) {
      return null;
    }
    return { projectId, repo, name };
  }
  return null;
}

/** Parse `symbol:<name>`, `symbol:<repo>@<name>`, or `symbol:<path>#<name>`. */
export function parseSymbolShorthand(raw: string | undefined | null): SymbolLinkTarget | null {
  const trimmed = raw?.trim();
  if (!trimmed || !trimmed.startsWith("symbol:")) return null;
  const byPath = SYMBOL_SHORTHAND_PATH_RE.exec(trimmed);
  if (byPath) {
    const relPath = byPath[1] ?? "";
    const name = byPath[2] ?? "";
    if (!isSafeRelativePath(relPath) || !SYMBOL_NAME_RE.test(name)) return null;
    return { path: relPath, name };
  }
  const byRepo = SYMBOL_SHORTHAND_REPO_RE.exec(trimmed);
  if (byRepo) {
    const repo = byRepo[1];
    const name = byRepo[2] ?? "";
    if (repo && (repo === "." || repo === "..")) return null;
    if (!SYMBOL_NAME_RE.test(name)) return null;
    return { ...(repo ? { repo } : {}), name };
  }
  return null;
}

/** Parse either a canonical symbol URI or a `symbol:...` shorthand. */
export function parseSymbolLink(raw: string | undefined | null): SymbolLinkTarget | null {
  return parseSymbolUri(raw) ?? parseSymbolShorthand(raw);
}

/** Parse either a raw symbol URI or an internal `#lens-ref:symbol:...` href. */
export function parseSymbolHref(href: string | undefined | null): SymbolLinkTarget | null {
  const trimmed = href?.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith(SYMBOL_REF_PREFIX)) {
    const encoded = trimmed.slice(SYMBOL_REF_PREFIX.length);
    return parseSymbolLink(safeDecodeComponent(encoded));
  }
  return parseSymbolUri(trimmed);
}
