import type { ToolCallChip } from "@/lib/types";

export type SessionArtifactSource = "tool_call";

export type SessionArtifactRecord = {
  id: string;
  source: SessionArtifactSource;
  sourceToolCallId: string;
  sourceToolName: string;
  name: string;
  kind: string;
  path: string;
  turn?: number;
  sub?: string;
  createdAtMs: number;
};

const WRITE_TOOL_NAMES = new Set([
  "write",
  "file_manager_write",
  "filemanager_write",
]);

const EDIT_TOOL_NAMES = new Set([
  "edit",
  "file_manager_edit",
  "filemanager_edit",
]);

const PATH_PARAM_KEYS = [
  "path",
  "file",
  "file_path",
  "filename",
  "target",
  "target_path",
];

const EXPLICIT_RESULT_PATH_PATTERNS = [
  /\b(?:saved|wrote|created|generated|exported|rendered)\s+(?:artifact|file|screenshot|image|html|log)?\s*:?\s*([~\/][^\s`"'<>),;]+)/gi,
  /\b(?:artifact|artifact_path|output|output_path|file|path)=["']?([~\/][^\s`"'<>),;]+)/gi,
];

export function inferArtifactsFromToolCalls(
  calls: readonly ToolCallChip[],
): SessionArtifactRecord[] {
  const artifacts: SessionArtifactRecord[] = [];
  const seen = new Set<string>();

  for (const call of calls) {
    if (call.status === "running") continue;

    const toolName = normalizeToolName(call.name);
    const paths = artifactPathsForToolCall(call, toolName);
    for (const path of paths) {
      const key = `${call.id}:${path}`;
      if (seen.has(key)) continue;
      seen.add(key);
      artifacts.push({
        id: `artifact:${call.id}:${path}`,
        source: "tool_call",
        sourceToolCallId: call.id,
        sourceToolName: call.name,
        name: basename(path),
        kind: artifactKindForCallPath(toolName, path),
        path,
        ...(typeof call.anchorMessageCount === "number"
          ? { turn: call.anchorMessageCount }
          : {}),
        ...artifactSubForCall(call, toolName),
        createdAtMs: call.endedAtMs ?? call.timestamp,
      });
    }
  }

  return artifacts.sort((left, right) => right.createdAtMs - left.createdAtMs);
}

export function artifactKindForPath(path: string): string {
  const ext = extension(path);
  if (!ext) return "file";
  if (ext === "patch") return "diff";
  return ext;
}

function artifactPathsForToolCall(
  call: ToolCallChip,
  toolName: string,
): string[] {
  const paths = new Set<string>();
  if (WRITE_TOOL_NAMES.has(toolName) || EDIT_TOOL_NAMES.has(toolName)) {
    const paramPath = pathFromParams(call.params);
    if (paramPath) paths.add(paramPath);
    return [...paths];
  }

  if (isShellTool(toolName)) {
    for (const path of explicitArtifactPathsFromResult(call.result)) {
      paths.add(path);
    }
  }
  return [...paths];
}

function artifactKindForCallPath(toolName: string, path: string): string {
  if (EDIT_TOOL_NAMES.has(toolName)) return "diff";
  return artifactKindForPath(path);
}

function artifactSubForCall(
  call: ToolCallChip,
  toolName: string,
): Pick<SessionArtifactRecord, "sub"> {
  if (!EDIT_TOOL_NAMES.has(toolName)) return {};
  const summary = editSummaryFromResult(call.result);
  return summary ? { sub: summary } : {};
}

function pathFromParams(params: Record<string, unknown>): string | null {
  for (const key of PATH_PARAM_KEYS) {
    const value = params[key];
    if (typeof value === "string" && value.trim()) {
      return normalizePath(value);
    }
  }
  return null;
}

function explicitArtifactPathsFromResult(result: unknown): string[] {
  if (typeof result !== "string") return [];
  const paths = new Set<string>();
  for (const pattern of EXPLICIT_RESULT_PATH_PATTERNS) {
    for (const match of result.matchAll(pattern)) {
      const path = match[1];
      if (path) paths.add(normalizePath(path));
    }
  }
  return [...paths];
}

function editSummaryFromResult(result: unknown): string | null {
  if (typeof result !== "string") return null;
  const match = result.match(/\+(\d+)\s+[-−](\d+)/);
  if (!match) return null;
  return `+${match[1]} -${match[2]}`;
}

function normalizeToolName(name: string): string {
  return name.trim().replace(/[.:/]/g, "_").toLowerCase();
}

function isShellTool(toolName: string): boolean {
  return (
    toolName === "shell" ||
    toolName === "shell_execute" ||
    toolName === "shell_run" ||
    toolName === "exec_command" ||
    toolName === "bash"
  );
}

function normalizePath(path: string): string {
  return path.trim().replace(/\\/g, "/").replace(/\/+/g, "/").replace(/\/$/, "");
}

function basename(path: string): string {
  const normalized = normalizePath(path);
  const index = normalized.lastIndexOf("/");
  return index >= 0 ? normalized.slice(index + 1) : normalized;
}

function extension(path: string): string {
  const name = basename(path);
  const index = name.lastIndexOf(".");
  if (index <= 0 || index === name.length - 1) return "";
  return name.slice(index + 1).toLowerCase();
}
