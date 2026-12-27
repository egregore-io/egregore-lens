// Plan-comment counts (shown in the Documents index) and the Action Board
// item that asks for replies, shared by the index and the document tabs.
import { humanErrorMessage } from "@/lib/humanErrors";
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
  return humanErrorMessage(error, fallback);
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
  /** The ticket now belongs to another project, or is gone: nothing written. */
  | "moved";

/** The store's refusal of a write whose ticket is not in the expected project (action_items.py). */
const PROJECT_MISMATCH = /(^|[\s:'])action_item_project_mismatch:/;
const refusalWords = (error: unknown): string =>
  error instanceof Error && error.message ? error.message : String(error || "");

/**
 * Keep a plan's "reply to N plan comments" ticket on its project's board
 * (board successor 2): completion by column KIND for writers.
 * - Open comments, no ticket: created in the board's fallback column.
 * - Open comments, a ticket in a done-kind column: reopened into the fallback
 *   column. Any other column: its text is refreshed, its column kept.
 * - No open comment, a ticket not in a done-kind column: closed into the
 *   board's done-kind column. Already done-kind: skipped.
 * - The board's columns not read, or no column of the needed kind: nothing
 *   is written (no literal "todo" or "done" as a substitute).
 * - `live` is the project and visit it started on: checked after the read
 *   and before each write; once it is false nothing is written.
 * - Every update asserts the project it is made for (board successor 4):
 *   the STORE checks it inside its write transaction and refuses a ticket
 *   that moved (or was moved in) with `action_item_project_mismatch`, which
 *   reads as "moved". A fresh read right before the update skips a write
 *   already known to be refused; it does not close the interval itself,
 *   the store's check does.
 * - The patch-or-skip decision (create, reopen, refresh, close, skip; the
 *   fallback and done-kind columns) is made from the LATEST ticket and the
 *   columns' kinds as they are after the FINAL await, never carried over
 *   from an earlier read (board successor 5).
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
  type Decision =
    | { write: "create"; item: PersistedActionItem }
    | { write: "update"; patch: Partial<PersistedActionItem>; result: "reopened" | "updated" | "closed" }
    | { write: null; result: PlanCommentSyncResult };
  // What to do, from a read taken just now and the board's columns NOW.
  const decide = (items: readonly PersistedActionItem[]): Decision => {
    if (actionColumnsState(projectId) !== "loaded") return { write: null, result: "unavailable" };
    const fallback = actionColumnsFor(projectId).fallback_id;
    const existing = items.find((item) => item.id === actionId);
    // A ticket on another project gets no write from this one (no completion
    // with this board's columns and no text), even with identical column ids.
    if (existing && (existing.egregoreProjectId || "") !== projectId) return { write: null, result: "moved" };
    const done = existing ? actionItemKind(existing) === "done" : false;
    if (openCount > 0) {
      const next = buildPlanCommentActionItem({ doc, openCount, projectId, status: fallback });
      if (!existing) return { write: "create", item: { ...next, metadata: { ...next.metadata, ticketType: "issue" } } };
      return {
        write: "update",
        result: done ? "reopened" : "updated",
        patch: {
          title: next.title,
          description: next.description,
          ...(done ? { status: fallback, completedAt: null } : {}),
          linkedFile: next.linkedFile,
          metadata: { ...existing.metadata, ...next.metadata },
          updatedAt: Date.now(),
        },
      };
    }
    if (!existing || done) return { write: null, result: "skipped" };
    const doneTo = doneColumnOf(projectId);
    if (!doneTo) return { write: null, result: "unavailable" };
    return {
      write: "update",
      result: "closed",
      patch: {
        status: doneTo,
        completedAt: Date.now(),
        metadata: { ...existing.metadata, open_comments: 0 },
        updatedAt: Date.now(),
      },
    };
  };
  const { items } = await listActionItems();
  if (!live()) return "stopped";
  const first = decide(items);
  if (first.write === null) return first.result;
  if (first.write === "create") {
    await createActionItem(first.item);
    return "created";
  }
  // An update of THIS project's ticket: read again, decide again from that
  // latest ticket and the kinds as they are now (after this final await),
  // and send only that decision, with the store's expected-project check.
  const { items: now } = await listActionItems();
  if (!live()) return "stopped";
  const latest = decide(now);
  if (latest.write === null) return latest.result;
  // The ticket was there at the first read and is gone now: nothing written.
  if (latest.write === "create") return "moved";
  try {
    await updateActionItem(actionId, latest.patch, { expectedProjectId: projectId });
  } catch (error) {
    if (PROJECT_MISMATCH.test(refusalWords(error))) return "moved";
    throw error;
  }
  return latest.result;
}
