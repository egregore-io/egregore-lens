import { isActionItemOpen, type ProjectResource } from "@/ui/extensions/host";
import type { FileTreeNode } from "@/lib/types";
import { isShortenedText } from "@/lib/transportTruncation";

export type CodingGitChangeLike = {
  path: string;
  status: string;
  additions?: number;
  deletions?: number;
};

export type CodingDiffLine = {
  key: string;
  kind: "add" | "context" | "delete" | "header" | "meta";
  lineNumber: number | null;
  oldLine: number | null;
  newLine: number | null;
  side: "old" | "new" | "meta";
  text: string;
};

export type CodingPlanTask = {
  id: string;
  checked: boolean;
  line: number;
  title: string;
};

export type CodingActionItemLike = {
  id: string;
  title: string;
  status: string;
  owner?: string;
  sessionId?: string;
  linkedSessionIds?: string[];
  egregoreProjectId?: string;
};

export type CodingShellCommandLike = {
  input?: string;
  output?: string;
  error?: string;
  exit_code?: number;
};

export function hasCodingSaveConflict({
  latestContent,
  latestUpdatedAt,
  loadedUpdatedAt,
  savedContent,
}: {
  latestContent: string;
  latestUpdatedAt: number;
  loadedUpdatedAt: number;
  savedContent: string;
}): boolean {
  return latestUpdatedAt !== loadedUpdatedAt && latestContent !== savedContent;
}

export function codingRepoResources(
  resources: ProjectResource[],
): ProjectResource[] {
  return resources.filter((resource) => {
    const kind = String(resource.kind || "").toLowerCase();
    const role = String(resource.role || "").toLowerCase();
    if (role === "internal" || role === "session_internal") return false;
    if (resource.metadata?.lens_internal === true) return false;
    return (
      (kind === "repo" || kind === "workspace" || kind === "folder") &&
      Boolean(resource.path || resource.uri)
    );
  });
}

export function defaultCodingRepoResource(
  resources: ProjectResource[],
  preferredId?: string | null,
): ProjectResource | null {
  const repos = codingRepoResources(resources);
  return (
    repos.find((resource) => resource.id === preferredId) ??
    repos.find((resource) => resource.role === "primary") ??
    repos[0] ??
    null
  );
}

export function codingResourceIsReadOnly(
  resource: Pick<ProjectResource, "trust_level"> | null | undefined,
): boolean {
  const trust = String(resource?.trust_level || "").toLowerCase();
  return trust === "read-only" || trust === "readonly" || trust === "untrusted";
}

export function codingResourcePath(resource: ProjectResource | null): string {
  if (!resource) return "";
  return resource.path || resource.uri.replace(/^file:\/\//, "") || "";
}

export function codingSurfaceParams(
  contractParams?: Record<string, unknown>,
  paneParams?: Record<string, unknown>,
): Record<string, unknown> {
  return {
    ...(paneParams ?? {}),
    ...(contractParams ?? {}),
  };
}

export function codingStringParam(
  ...values: unknown[]
): string {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value;
  }
  return "";
}

export function codingTreeForResource(
  tree: FileTreeNode | null,
  resourcePath: string,
): FileTreeNode | null {
  if (!tree) return null;
  const root = normalizePath(resourcePath);
  if (!root) return tree;
  const treePath = normalizePath(tree.path);
  if (treePath === root || treePath.startsWith(`${root}/`)) return tree;
  return findTreeNodeByPath(tree, root);
}

export function codingPathWithinResource(path: string, resourcePath: string): boolean {
  const target = normalizePath(path);
  const root = normalizePath(resourcePath);
  if (!target || !root) return true;
  return target === root || target.startsWith(`${root}/`);
}

export function countModifiedTreeFiles(tree: FileTreeNode | null): number {
  if (!tree) return 0;
  let count = tree.is_dir || !tree.vcs_status ? 0 : 1;
  for (const child of tree.children ?? []) {
    count += countModifiedTreeFiles(child);
  }
  return count;
}

export type CodingPreviewFileLike = {
  truncated?: boolean | null;
  binary?: boolean | null;
};

/** Preview-only files (truncated by the workspace reader's byte cap, or
 * binary) must never round-trip through the editor: saving the buffer back
 * would overwrite the full file on disk with the truncated preview. */
export function codingFileIsPreviewOnly(
  file: CodingPreviewFileLike | null | undefined,
): boolean {
  return Boolean(file && (file.truncated || file.binary));
}

export function codingPreviewOnlyReason(
  file: CodingPreviewFileLike | null | undefined,
): string {
  if (!file) return "";
  if (file.binary) return "Binary file — preview only.";
  if (file.truncated) {
    return "File is larger than the editor preview limit — editing is disabled so a save can never truncate it.";
  }
  return "";
}

export const CODING_SHORTENED_TEXT_REASON =
  "This text is a shortened preview, not the whole file, so it was not saved. Use an external editor for this file.";

/** A plan or file buffer that must never reach a writer: it carries the
 * Electron bridge's truncation note (T-517). Neither baseline here was
 * verified by a door, so a note in the baseline refuses too. */
export function codingTextIsShortened(savedContent: string, nextContent: string): boolean {
  return isShortenedText(savedContent, nextContent);
}

export function hasCodingTextSaveConflict({
  latestContent,
  savedContent,
}: {
  latestContent: string;
  savedContent: string;
}): boolean {
  return latestContent !== savedContent;
}

export function codingAgentTabLabel({
  activeProfileName,
  activeSession,
  fallback,
  sessionId,
}: {
  activeProfileName?: string | null;
  activeSession?: {
    id?: string | null;
    agent_id?: string | null;
    agent_name?: string | null;
    profile_id?: string | null;
    profile_name?: string | null;
    provider?: string | null;
  } | null;
  fallback?: string | null;
  sessionId?: string | null;
}): string {
  const matchedSession = activeSession?.id === sessionId ? activeSession : null;
  if (matchedSession) {
    return (
      matchedSession.profile_name ||
      matchedSession.agent_name ||
      matchedSession.profile_id ||
      matchedSession.agent_id ||
      matchedSession.provider ||
      fallback ||
      "agent"
    );
  }
  return activeProfileName || fallback || "agent";
}

export function codingChangeStatusLabel(status: string): string {
  const normalized = String(status || "").trim().toUpperCase();
  if (normalized === "M") return "Modified";
  if (normalized === "A") return "Added";
  if (normalized === "D") return "Deleted";
  if (normalized === "R") return "Renamed";
  if (normalized === "C") return "Copied";
  if (normalized === "?") return "Untracked";
  if (normalized === "U") return "Conflict";
  return normalized || "Changed";
}

export function codingChangeTone(status: string): "add" | "delete" | "warn" | "muted" {
  const normalized = String(status || "").trim().toUpperCase();
  if (normalized === "A" || normalized === "?") return "add";
  if (normalized === "D") return "delete";
  if (normalized === "U") return "warn";
  return "muted";
}

export function sortCodingChanges<T extends CodingGitChangeLike>(changes: T[]): T[] {
  return [...changes].sort((left, right) => {
    const statusRank = codingChangeRank(left.status) - codingChangeRank(right.status);
    if (statusRank !== 0) return statusRank;
    return left.path.localeCompare(right.path, undefined, { sensitivity: "base" });
  });
}

export function codingChangeStats(change: CodingGitChangeLike): string {
  const additions = Math.max(0, change.additions ?? 0);
  const deletions = Math.max(0, change.deletions ?? 0);
  if (!additions && !deletions) return "+0 -0";
  return `+${additions} -${deletions}`;
}

export function codingCodeCommentSlug(path: string): string {
  const normalized = normalizePath(path) || "file";
  const name = normalized
    .split("/")
    .filter(Boolean)
    .slice(-2)
    .join("-")
    .replace(/[^a-zA-Z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase() || "file";
  return `code-${stablePathHash(normalized)}-${name}`.slice(0, 120);
}

export function codingDiffAnchor({
  file,
  line,
  quote,
  side,
}: {
  file: string;
  line: number | null;
  quote: string;
  side: "old" | "new" | "meta";
}): string {
  return JSON.stringify({
    file,
    line,
    quote,
    side,
  });
}

export function parseCodingDiffLines(diff: string): CodingDiffLine[] {
  let oldLine = 0;
  let newLine = 0;
  return String(diff || "")
    .split("\n")
    .filter((line, index, lines) => index < lines.length - 1 || line.length > 0)
    .map((line, index) => {
      const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (hunk) {
        oldLine = Number(hunk[1]);
        newLine = Number(hunk[2]);
        return diffLine(index, "header", "meta", null, null, null, line);
      }
      if (
        line.startsWith("diff --git") ||
        line.startsWith("index ") ||
        line.startsWith("new file mode") ||
        line.startsWith("deleted file mode") ||
        line.startsWith("\\ ") ||
        line.startsWith("--- ") ||
        line.startsWith("+++ ")
      ) {
        return diffLine(index, "meta", "meta", null, null, null, line);
      }
      if (line.startsWith("+")) {
        const current = newLine;
        newLine += 1;
        return diffLine(index, "add", "new", current, null, current, line);
      }
      if (line.startsWith("-")) {
        const current = oldLine;
        oldLine += 1;
        return diffLine(index, "delete", "old", current, current, null, line);
      }
      const currentOld = oldLine;
      const currentNew = newLine;
      oldLine += 1;
      newLine += 1;
      return diffLine(index, "context", "new", currentNew, currentOld, currentNew, line);
    });
}

export function codingPlanTasksFromMarkdown(markdown: string): CodingPlanTask[] {
  return String(markdown || "")
    .split("\n")
    .map((line, index) => {
      const match = /^(\s*)(?:[-*]|\d+\.)\s+\[([ xX])\]\s+(.+?)\s*$/.exec(line);
      if (!match) return null;
      return {
        id: `plan-line-${index + 1}`,
        checked: match[2].toLowerCase() === "x",
        line: index,
        title: match[3],
      };
    })
    .filter((task): task is CodingPlanTask => task !== null);
}

export function toggleCodingPlanTask(markdown: string, task: CodingPlanTask): string {
  const lines = String(markdown || "").split("\n");
  const line = lines[task.line];
  if (line === undefined) return markdown;
  lines[task.line] = line.replace(
    /^(\s*(?:[-*]|\d+\.)\s+\[)([ xX])(\]\s+)/,
    (_match, before: string, _mark: string, after: string) =>
      `${before}${task.checked ? " " : "x"}${after}`,
  );
  return lines.join("\n");
}

export function codingScaffoldTaskIdFromResult(result: unknown): string | null {
  const direct = scaffoldTaskIdFromValue(result);
  if (direct) return direct;
  const message =
    result && typeof result === "object" && "message" in result
      ? String((result as { message?: unknown }).message || "")
      : typeof result === "string"
        ? result
        : "";
  return /\bAdded\s+(t\d+):/.exec(message)?.[1] ?? null;
}

export function codingScaffoldResultFailed(result: unknown): boolean {
  if (!result || typeof result !== "object" || !("success" in result)) {
    return false;
  }
  return (result as { success?: unknown }).success === false;
}

export function codingSessionActionItems<T extends CodingActionItemLike>(
  items: T[],
  sessionId: string,
  projectId: string,
): T[] {
  const targetSession = String(sessionId || "");
  const targetProject = String(projectId || "");
  return items.filter((item) => {
    if (targetProject && item.egregoreProjectId && item.egregoreProjectId !== targetProject) {
      return false;
    }
    if (!isActionItemOpen(item)) return false;
    if (item.sessionId && item.sessionId === targetSession) return true;
    if ((item.linkedSessionIds ?? []).includes(targetSession)) return true;
    return item.owner === "agent";
  });
}

export function codingLanguageLabel(path: string | null | undefined): string {
  const basename = String(path || "").split(/[\\/]/).pop() ?? "";
  if (!basename.includes(".")) return "Plain text";
  const extension = basename.split(".").pop()?.toLowerCase();
  if (!extension) return "Plain text";
  const labels: Record<string, string> = {
    cjs: "JavaScript",
    css: "CSS",
    html: "HTML",
    js: "JavaScript",
    json: "JSON",
    jsx: "React JSX",
    md: "Markdown",
    mdx: "MDX",
    mjs: "JavaScript",
    py: "Python",
    rs: "Rust",
    ts: "TypeScript",
    tsx: "React TSX",
    toml: "TOML",
    yaml: "YAML",
    yml: "YAML",
  };
  return labels[extension] ?? extension.toUpperCase();
}

export function codingGateStatus(
  commands: CodingShellCommandLike[],
): string {
  const gate = [...commands].reverse().find((entry) => {
    const input = String(entry.input || "").toLowerCase();
    return /\b(npm|pnpm|yarn|bun|poetry|pytest|cargo|make|python|uv)\b/.test(input)
      && /\b(test|build|typecheck|check|lint|pytest)\b/.test(input);
  });
  if (!gate) return "gates not run";
  const input = String(gate.input || "").trim();
  const name = input.length > 28 ? `${input.slice(0, 25)}...` : input;
  if (typeof gate.exit_code === "number") {
    return gate.exit_code === 0 ? `${name} passed` : `${name} failed`;
  }
  const output = `${gate.output || ""}\n${gate.error || ""}`.toLowerCase();
  if (/\b(failed|error|traceback|exception)\b/.test(output)) return `${name} failed`;
  if (/\b(pass|passed|ok|built|success)\b/.test(output)) return `${name} passed`;
  return `${name} ran`;
}

function codingChangeRank(status: string): number {
  const normalized = String(status || "").trim().toUpperCase();
  if (normalized === "U") return 0;
  if (normalized === "?") return 1;
  if (normalized === "A") return 2;
  if (normalized === "M") return 3;
  if (normalized === "D") return 4;
  return 5;
}

function scaffoldTaskIdFromValue(value: unknown): string | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  for (const key of ["id", "task_id", "taskId"]) {
    const candidate = record[key];
    if (typeof candidate === "string" && /^t\d+$/.test(candidate)) {
      return candidate;
    }
  }
  return scaffoldTaskIdFromValue(record.task);
}

function diffLine(
  index: number,
  kind: CodingDiffLine["kind"],
  side: CodingDiffLine["side"],
  lineNumber: number | null,
  oldLine: number | null,
  newLine: number | null,
  text: string,
): CodingDiffLine {
  return {
    key: `${index}:${oldLine ?? ""}:${newLine ?? ""}:${text}`,
    kind,
    lineNumber,
    oldLine,
    newLine,
    side,
    text,
  };
}

function stablePathHash(path: string): string {
  let hash = 2166136261;
  for (let index = 0; index < path.length; index += 1) {
    hash ^= path.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

function findTreeNodeByPath(
  node: FileTreeNode,
  targetPath: string,
): FileTreeNode | null {
  if (normalizePath(node.path) === targetPath) return node;
  for (const child of node.children ?? []) {
    const found = findTreeNodeByPath(child, targetPath);
    if (found) return found;
  }
  return null;
}

function normalizePath(path: string | null | undefined): string {
  return String(path || "")
    .replace(/^file:\/\//, "")
    .replace(/\\/g, "/")
    .replace(/\/+$/, "");
}
