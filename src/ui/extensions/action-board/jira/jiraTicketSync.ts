import type { JiraIssueLink } from "@/runtime/types/projects";
import { readJiraLink } from "./readJiraLink";

/**
 * T-1733: what a ticket shows about Jira.
 *
 * - `linked`: a Jira issue exists (synced, pending a push, or last push failed).
 * - `syncing`: a brand-new ticket is queued but has no issue key yet.
 * - `failed`: creating the Jira issue failed, so there is no key; carries the reason.
 * - null: not linked, so no row and no chip.
 *
 * The action item store keeps flat metadata only, so the normalizer reads
 * `metadata.jira` once into `item.jira` with this function.
 */
export type JiraTicketSync =
  | { state: "linked"; link: JiraIssueLink }
  | { state: "syncing" }
  /** The first push failed: no issue key yet. */
  | { state: "failed"; error: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rawJira(metadata: unknown): Record<string, unknown> | null {
  if (!isRecord(metadata)) return null;
  const raw = metadata.jira;
  if (isRecord(raw)) return raw;
  if (typeof raw !== "string" || !raw || raw.length > 8192) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function readJiraTicketSync(item: { metadata?: unknown } | null | undefined): JiraTicketSync | null {
  const link = readJiraLink(item);
  if (link) return { state: "linked", link };
  const raw = rawJira(item?.metadata);
  if (!raw || !(raw.issueKey === "" || raw.issueKey == null)) return null;
  if (raw.syncState === "pending") return { state: "syncing" };
  if (raw.syncState === "error") {
    const error = typeof raw.error === "string" && raw.error ? raw.error.slice(0, 300) : "Jira did not accept the ticket.";
    return { state: "failed", error };
  }
  return null;
}

/** Keep an already-read value when an ActionItem is normalized a second time. */
export function keepJiraTicketSync(value: unknown): JiraTicketSync | null {
  if (!isRecord(value)) return null;
  if (value.state === "syncing") return { state: "syncing" };
  if (value.state === "failed") return { state: "failed", error: typeof value.error === "string" ? value.error : "" };
  if (value.state !== "linked") return null;
  const link = readJiraLink({ metadata: { jira: value.link } });
  return link ? { state: "linked", link } : null;
}
