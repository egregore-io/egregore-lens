// Plan-comment counts (shown in the Documents index) and the Action Board
// item that asks for replies, shared by the index and the document tabs.
import {
  actionColumnsFor,
  actionColumnsState,
  actionItemKind,
  createActionItem,
  createExtensionStorage,
  doneColumnOf,
  listActionItems,
  updateActionItem,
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
  status,
}: {
  doc: ProjectDoc;
  openCount: number;
  projectId: string;
  /** Its board's fallback column, resolved from the loaded columns (never the literal "todo"). */
  status: string;
}): PersistedActionItem {
  const now = Date.now();
  const id = planCommentActionId(projectId, doc.slug);
  return {
    id,
    title: planCommentActionTitle(openCount),
    description: `${doc.title} has ${openCount} open plan comment${openCount === 1 ? "" : "s"}.`,
    status,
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

/** What one plan-comment sync did. */
export type PlanCommentSyncResult =
  | "created"
  | "reopened"
  | "updated"
  | "closed"
  | "skipped"
  /** The board's columns are not read, or it has no column of the needed kind: nothing written. */
  | "unavailable"
  /** The project or visit it started on is gone: nothing written. */
  | "stopped"
  /** The ticket now belongs to another project: nothing written. */
  | "moved";

/**
 * Keep a plan's "reply to N plan comments" ticket on its project's board
 * (board successor 2, Bob 2026-11-24): completion by column KIND for writers.
 * - Open comments, no ticket: created in the board's fallback column.
 * - Open comments, a ticket in a done-kind column: reopened into the fallback
 *   column. Any other column: its text is refreshed, its column kept.
 * - No open comment, a ticket not in a done-kind column: closed into the
 *   board's done-kind column. Already done-kind: skipped.
 * - The board's columns not read, or no column of the needed kind: nothing
 *   is written (no literal "todo" or "done" as a substitute).
 * - `live` is the project and visit it started on: checked after the read
 *   and before each write; once it is false nothing is written.
 */
export async function syncPlanCommentActionItem({
  doc,
  openCount,
  projectId,
  live,
}: {
  doc: ProjectDoc;
  openCount: number;
  projectId: string;
  live: () => boolean;
}): Promise<PlanCommentSyncResult> {
  if (actionColumnsState(projectId) !== "loaded") return "unavailable";
  const actionId = planCommentActionId(projectId, doc.slug);
  const { items } = await listActionItems();
  if (!live()) return "stopped";
  // The board as it is NOW (after the await): its fallback and done-kind columns.
  if (actionColumnsState(projectId) !== "loaded") return "unavailable";
  const fallback = actionColumnsFor(projectId).fallback_id;
  const existing = items.find((item) => item.id === actionId);
  // The ticket's CURRENT project is checked before any patch: a ticket moved
  // to another project gets no write from this one (no completion with this
  // board's columns and no text), even with identical column ids.
  if (existing && (existing.egregoreProjectId || "") !== projectId) return "moved";
  const done = existing ? actionItemKind(existing) === "done" : false;
  if (openCount > 0) {
    const next = buildPlanCommentActionItem({ doc, openCount, projectId, status: fallback });
    if (!existing) {
      await createActionItem(next);
      return "created";
    }
    await updateActionItem(actionId, {
      title: next.title,
      description: next.description,
      ...(done ? { status: fallback, completedAt: null } : {}),
      linkedFile: next.linkedFile,
      metadata: next.metadata,
      updatedAt: Date.now(),
    });
    return done ? "reopened" : "updated";
  }
  if (!existing || done) return "skipped";
  const doneTo = doneColumnOf(projectId);
  if (!doneTo) return "unavailable";
  await updateActionItem(actionId, {
    status: doneTo,
    completedAt: Date.now(),
    metadata: { ...existing.metadata, open_comments: 0 },
    updatedAt: Date.now(),
  });
  return "closed";
}
