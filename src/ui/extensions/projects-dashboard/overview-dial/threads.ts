// The project's discussions in one list: on tickets, on decisions, and on its files and pages.
import { isOpaqueAgentId } from "@/ui/extensions/host";
import type { CommentThreadRow, ProjectDecisionThreads } from "../ProjectCommentThreads";

type Latest = CommentThreadRow["latest"];
type SurfaceRow = { threadId: string; alias: string; title: string; state: "open" | "closed"; count: number; latest: Latest; createdAt: number };

export type OverviewThread = Readonly<{
  key: string; title: string; ref: string | null; open: boolean; by: string | null; at: number;
  /** Where it is read. Without a ticket or a decision the Threads tab has it. */
  ticket?: { id: string; threadId: string }; decision?: string;
}>;

function author(latest: Latest): string | null {
  if (!latest) return null;
  if (latest.author.kind === "user") return "You";
  const name = "label" in latest.author ? latest.author.label.trim() : "";
  return !name ? null : isOpaqueAgentId(name) ? "An agent" : name;
}

/** Null while one of the three could not be read or is still being read. */
export function overviewThreads(
  tickets: readonly CommentThreadRow[] | null, decisions: ProjectDecisionThreads["rows"], surfaces: readonly SurfaceRow[] | null,
): OverviewThread[] | null {
  if (!tickets || !decisions || !surfaces) return null;
  return [
    ...tickets.map((row): OverviewThread => ({
      key: `ticket:${row.threadId}`, title: row.task.title, ref: row.task.ref ?? null, open: row.state === "open",
      by: author(row.latest), at: row.activityAt, ticket: { id: row.task.id, threadId: row.threadId },
    })),
    ...decisions.map((row): OverviewThread => ({
      key: `decision:${row.decisionId}`, title: row.title ?? "Decision", ref: row.decisionRef, open: row.openThreads > 0,
      by: author(row.latest), at: row.latest?.createdAt ?? 0, ...(row.decisionRef && { decision: row.decisionRef }),
    })),
    ...surfaces.map((row): OverviewThread => ({
      key: `surface:${row.threadId}`, title: row.title, ref: null, open: row.state === "open",
      by: author(row.latest), at: row.latest?.createdAt ?? row.createdAt,
    })),
  ].sort((a, b) => Number(b.open) - Number(a.open) || b.at - a.at);
}
