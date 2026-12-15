// Pure, dependency-free parser/formatter for canonical Lens commit links
// (`lens://project/<project_id>/commit/[<repo>/]<sha>`) and commit shorthand
// tokens (`commit:<sha>`, `commit:<repo>@<sha>`). Safe to import from
// low-level Markdown/reference modules without creating UI circular dependencies.

export const COMMIT_REF_PREFIX = "#lens-ref:commit:";

const PROJECT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,96}$/;
const REPO_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const COMMIT_SHA_RE = /^[a-f0-9]{7,40}$/i;
const COMMIT_SHORTHAND_RE = /^commit:(?:([A-Za-z0-9][A-Za-z0-9._-]{0,127})@)?([a-f0-9]{7,40})$/i;

export type CommitLinkTarget = Readonly<{
  projectId?: string;
  repo?: string;
  sha: string;
}>;

function safeDecodeComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** Short human-readable commit label (8-char SHA, prefixed with repo when present). */
export function shortCommitLabel(target: Pick<CommitLinkTarget, "repo" | "sha">): string {
  const shortSha = target.sha.slice(0, 8).toLowerCase();
  return target.repo ? `${target.repo}@${shortSha}` : shortSha;
}

/**
 * Format a canonical commit URI when `projectId` is present
 * (`lens://project/<project_id>/commit/[<repo>/]<sha>`), or the compact
 * `commit:[<repo>@]<sha>` form otherwise.
 */
export function formatCommitLink(target: CommitLinkTarget): string {
  const sha = target.sha.toLowerCase();
  if (target.projectId) {
    return target.repo
      ? `lens://project/${target.projectId}/commit/${encodeURIComponent(target.repo)}/${sha}`
      : `lens://project/${target.projectId}/commit/${sha}`;
  }
  return target.repo ? `commit:${target.repo}@${sha}` : `commit:${sha}`;
}

/**
 * Encode a commit reference into the sanitizer-safe internal `#lens-ref:commit:`
 * href so Markdown hardening never strips `lens://`.
 */
export function commitRefHref(target: CommitLinkTarget): string {
  return `${COMMIT_REF_PREFIX}${encodeURIComponent(formatCommitLink(target))}`;
}

/**
 * Parse a canonical commit URI:
 * `lens://project/<project_id>/commit/<sha>` or
 * `lens://project/<project_id>/commit/<repo>/<sha>`.
 */
export function parseCommitUri(raw: string | undefined | null): CommitLinkTarget | null {
  const trimmed = raw?.trim();
  if (!trimmed || !/^lens:\/\/project\//i.test(trimmed)) return null;
  if (trimmed.includes("?") || trimmed.includes("#")) return null;
  const rest = trimmed.slice("lens://project/".length);
  const parts = rest.split("/");
  if (parts.length !== 3 && parts.length !== 4) return null;
  const projectId = parts[0] ?? "";
  const kind = (parts[1] ?? "").toLowerCase();
  if (kind !== "commit") return null;
  if (!PROJECT_ID_RE.test(projectId) || projectId === "." || projectId === "..") return null;
  let repo: string | undefined;
  let rawSha: string;
  if (parts.length === 3) {
    rawSha = parts[2] ?? "";
  } else {
    const decodedRepo = safeDecodeComponent(parts[2] ?? "");
    if (!REPO_NAME_RE.test(decodedRepo) || decodedRepo === "." || decodedRepo === "..") {
      return null;
    }
    repo = decodedRepo;
    rawSha = parts[3] ?? "";
  }
  if (!COMMIT_SHA_RE.test(rawSha)) return null;
  return {
    projectId,
    ...(repo ? { repo } : {}),
    sha: rawSha.toLowerCase(),
  };
}

/** Parse a `commit:<sha>` or `commit:<repo>@<sha>` shorthand token. */
export function parseCommitShorthand(raw: string | undefined | null): CommitLinkTarget | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  const match = COMMIT_SHORTHAND_RE.exec(trimmed);
  if (!match) return null;
  const repo = match[1];
  const sha = match[2];
  if (!sha) return null;
  if (repo && (repo === "." || repo === "..")) return null;
  return {
    ...(repo ? { repo } : {}),
    sha: sha.toLowerCase(),
  };
}

/** Parse either a canonical `lens://project/.../commit/...` URI or a `commit:...` shorthand. */
export function parseCommitLink(raw: string | undefined | null): CommitLinkTarget | null {
  return parseCommitUri(raw) ?? parseCommitShorthand(raw);
}

/** Parse either a raw commit URI/shorthand or an internal `#lens-ref:commit:...` href. */
export function parseCommitHref(href: string | undefined | null): CommitLinkTarget | null {
  const trimmed = href?.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith(COMMIT_REF_PREFIX)) {
    const encoded = trimmed.slice(COMMIT_REF_PREFIX.length);
    return parseCommitLink(safeDecodeComponent(encoded));
  }
  return parseCommitUri(trimmed);
}
