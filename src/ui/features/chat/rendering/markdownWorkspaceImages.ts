import { addressPathOf, pathOfAddress } from "@/files/paths";

export type MarkdownImageDecision =
  | { kind: "https"; url: string }
  | { kind: "workspace"; resolvedPath: string; root: string }
  | { kind: "block" };

export const WORKSPACE_IMAGE_SENTINEL_PREFIX = "https://lens-workspace-image.invalid/";

function normalizePosixPath(input: string): string | null {
  if (!input || !input.startsWith("/")) return null;
  const segments = input.split("/");
  const stack: string[] = [];
  for (const segment of segments) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (stack.length === 0) return null;
      stack.pop();
      continue;
    }
    stack.push(segment);
  }
  return `/${stack.join("/")}`;
}

function dirnamePosix(path: string): string {
  const normalized = normalizePosixPath(path);
  if (!normalized || normalized === "/") return "/";
  const idx = normalized.lastIndexOf("/");
  return idx <= 0 ? "/" : normalized.slice(0, idx);
}

function isStrictlyInsideRoot(root: string, candidate: string): boolean {
  if (root === "/") {
    return candidate.startsWith("/") && candidate.length > 1;
  }
  return candidate.startsWith(`${root}/`);
}

function safeDecodeURIComponent(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

/**
 * Classify an image `src` inside a rendered Markdown document:
 * - Explicit `https://` URLs are allowed.
 * - Relative (or workspace-contained absolute) paths that resolve strictly inside
 *   `workspaceRoot` (or `dirname(documentPath)` when no containing workspace root
 *   is provided) are resolved as workspace images to be served through the
 *   confined Electron artifact server.
 * - Everything else (workspace escapes via `../`, `file://`, `javascript:`,
 *   `data:`, `http://`, protocol-relative `//`, `.git` paths, NUL bytes) is blocked.
 */
export function resolveMarkdownImageTarget(
  rawSrc: string,
  documentPath: string,
  workspaceRoot?: string | null,
): MarkdownImageDecision {
  const decision = resolveImageAddress(addressPathOf(rawSrc.trim()), addressPathOf(documentPath), workspaceRoot && addressPathOf(workspaceRoot));
  return decision.kind === "workspace"
    ? { ...decision, resolvedPath: pathOfAddress(decision.resolvedPath), root: pathOfAddress(decision.root) }
    : decision;
}

function resolveImageAddress(rawSrc: string, documentPath: string, workspaceRoot?: string | null): MarkdownImageDecision {
  const trimmed = rawSrc.replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, "");
  if (!trimmed || /[\u0000-\u001f]/.test(trimmed)) return { kind: "block" };

  // Protocol-relative URLs (e.g. //cdn.example.com/a.png) are not explicit https.
  if (trimmed.startsWith("//")) return { kind: "block" };

  // Explicit URL scheme check.
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(trimmed);
  if (schemeMatch) {
    const scheme = schemeMatch[1]!.toLowerCase();
    if (scheme === "https") {
      try {
        const parsed = new URL(trimmed);
        if (parsed.protocol === "https:" && parsed.hostname) {
          return { kind: "https", url: trimmed };
        }
      } catch {
        return { kind: "block" };
      }
    }
    return { kind: "block" };
  }

  const normalizedDoc = normalizePosixPath(documentPath);
  if (!normalizedDoc) return { kind: "block" };

  const docDir = dirnamePosix(normalizedDoc);
  const normalizedWorkspace = workspaceRoot ? normalizePosixPath(workspaceRoot) : null;
  const effectiveRoot =
    normalizedWorkspace && isStrictlyInsideRoot(normalizedWorkspace, normalizedDoc)
      ? normalizedWorkspace
      : docDir;

  const withoutFragment = trimmed.split("#", 1)[0] ?? "";
  const withoutQuery = withoutFragment.split("?", 1)[0] ?? "";
  const decoded = safeDecodeURIComponent(withoutQuery);
  if (!decoded || decoded.includes("\0")) return { kind: "block" };

  const normalizedRef = decoded.replace(/\\/g, "/");
  const candidate = normalizedRef.startsWith("/")
    ? normalizePosixPath(normalizedRef)
    : normalizePosixPath(`${docDir}/${normalizedRef}`);

  if (!candidate || !isStrictlyInsideRoot(effectiveRoot, candidate)) {
    return { kind: "block" };
  }

  const relativeToRoot =
    effectiveRoot === "/" ? candidate.slice(1) : candidate.slice(effectiveRoot.length + 1);
  if (relativeToRoot.split("/").some((segment) => segment === ".git")) {
    return { kind: "block" };
  }

  return { kind: "workspace", resolvedPath: candidate, root: effectiveRoot };
}
