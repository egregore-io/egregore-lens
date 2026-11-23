// Plan-comment counts (shown in the Documents index) and the Action Board
// item that asks for replies, shared by the index and the document tabs.
import {
  createExtensionStorage,
  type PersistedActionItem,
  type ProjectDoc,
} from "@/ui/extensions/host";
import { normalizePlanCommentCounts, normalizeWikiTarget } from "./projectWikiModel";

export const commentCountStorage = createExtensionStorage("project-comments");

export const planCommentCountsKey = (projectId: string) =>
  `plan-comment-counts:v1:${projectId}`;

export function writePlanCommentCount(projectId: string, slug: string, openCount: number) {
  if (!projectId || !slug) return;
  const key = planCommentCountsKey(projectId);
  const counts = normalizePlanCommentCounts(commentCountStorage.readJson<unknown>(key, null));
  const normalizedSlug = normalizeWikiTarget(slug);
  if (openCount > 0) {
    counts[normalizedSlug] = openCount;
  } else {
    delete counts[normalizedSlug];
  }
  commentCountStorage.writeJson(key, counts);
}

export function planCommentActionId(projectId: string, slug: string) {
  return `comment:${normalizeWikiTarget(projectId)}:plans:${normalizeWikiTarget(slug)}`;
}

function planCommentActionTitle(count: number) {
  return `Reply to ${count} plan comment${count === 1 ? "" : "s"}`;
}

export function buildPlanCommentActionItem({
  doc,
  openCount,
  projectId,
}: {
  doc: ProjectDoc;
  openCount: number;
  projectId: string;
}): PersistedActionItem {
  const now = Date.now();
  const id = planCommentActionId(projectId, doc.slug);
  return {
    id,
    title: planCommentActionTitle(openCount),
    description: `${doc.title} has ${openCount} open plan comment${openCount === 1 ? "" : "s"}.`,
    status: "todo",
    owner: doc.owner || "user",
    executionMode: "manual",
    priority: "medium",
    source: "project-wiki",
    project: doc.title,
    egregoreProjectId: projectId,
    assignee: { type: "user", id: "" },
    acceptance_criteria: "All open plan comments are replied to or resolved.",
    origin: { type: "comment", id },
    parent_id: null,
    labels: ["plan-comments"],
    dueDate: "",
    scheduledStart: "",
    scheduledEnd: "",
    estimateMinutes: null,
    repo: doc.repo || "",
    repoUrl: "",
    branch: "",
    linkedFile: doc.path,
    linkedSessionIds: [],
    linkedPullRequest: "",
    linkedIssue: "",
    linearKey: "",
    linearUrl: "",
    externalId: "",
    runId: "",
    sessionId: "",
    lastAgentStatus: "",
    lastAgentError: "",
    lastAgentEventAt: null,
    createdAt: now,
    updatedAt: now,
    completedAt: null,
    metadata: {
      project_id: projectId,
      kind: "plans",
      slug: doc.slug,
      open_comments: openCount,
    },
  };
}

export function formatDocDate(value: number) {
  if (!value) return "not dated";
  return new Date(value).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

export function errorMessage(error: unknown, fallback: string) {
  if (error instanceof Error && error.message) return error.message;
  return fallback;
}
