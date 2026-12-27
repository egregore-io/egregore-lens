// Canonical change URI (`lens://project/<project_id>/change/<repo_id>/<kind>/<target>`).
// Keeps branch slashes intact after `<kind>/` while rejecting traversal, queries, and fragments.

export type ChangeLinkKind = "branch" | "merge" | "commit";

export type ChangeLinkTarget = Readonly<{
  projectId: string;
  repoId: string;
  kind: ChangeLinkKind;
  target: string;
  changeKey: string;
}>;

const PREFIX = "lens://project/";
const VALID_KINDS: ReadonlySet<string> = new Set(["branch", "merge", "commit"]);

export function formatChangeUri(
  projectId: string,
  repoId: string,
  kind: ChangeLinkKind,
  target: string,
): string {
  return `${PREFIX}${projectId}/change/${repoId}/${kind}/${target}`;
}

export function parseChangeUri(raw: string | null | undefined): ChangeLinkTarget | null {
  const trimmed = (raw ?? "").trim();
  if (!trimmed.toLowerCase().startsWith(PREFIX) || trimmed.includes("?") || trimmed.includes("#")) {
    return null;
  }
  const rest = trimmed.slice(PREFIX.length);
  const first = rest.indexOf("/");
  if (first <= 0) return null;
  const projectId = rest.slice(0, first);
  const afterProject = rest.slice(first + 1);
  if (!afterProject.startsWith("change/")) return null;
  const afterChange = afterProject.slice("change/".length);
  const second = afterChange.indexOf("/");
  if (second <= 0) return null;
  const repoId = afterChange.slice(0, second);
  const afterRepo = afterChange.slice(second + 1);
  const third = afterRepo.indexOf("/");
  if (third <= 0) return null;
  const kind = afterRepo.slice(0, third);
  const target = afterRepo.slice(third + 1);
  if (!VALID_KINDS.has(kind) || !target) return null;
  if (target.split("/").includes("..")) return null;
  return {
    projectId,
    repoId,
    kind: kind as ChangeLinkKind,
    target,
    changeKey: `${repoId}:${kind}:${target}`,
  };
}

const CHANGE_URI_IN_TEXT = /lens:\/\/project\/[^\s<>()"'`]+/gi;

/** Find the first valid canonical change URI inside prose (for example decision context). */
export function findChangeUriInText(raw: string | null | undefined): ChangeLinkTarget | null {
  if (!raw) return null;
  CHANGE_URI_IN_TEXT.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = CHANGE_URI_IN_TEXT.exec(raw)) !== null) {
    const candidate = match[0].replace(/[.,;:!?\]}]+$/, "");
    const parsed = parseChangeUri(candidate);
    if (parsed) return parsed;
  }
  return null;
}
