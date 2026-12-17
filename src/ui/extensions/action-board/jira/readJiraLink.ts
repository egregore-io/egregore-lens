import type { JiraIssueLink } from "@/runtime/types/projects";

/**
 * T-1733: a ticket's Jira link from `item.metadata.jira`, or null.
 *
 * Fails closed: anything that is not exactly the wire shape (wrong types, an
 * unknown sync state, a non-http(s) URL, a key that is not `ABC-123`) reads as
 * "not linked", never as a crash. The backend may store the link as a nested
 * object or as a JSON string (action item metadata is flat primitives), so both
 * are accepted. `null` optional fields read as absent.
 */
const ISSUE_KEY = /^[A-Z][A-Z0-9_]*-[1-9]\d*$/;
const SYNC_STATES = new Set<JiraIssueLink["syncState"]>(["synced", "pending", "error"]);
const MAX_ENCODED = 8192;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function decode(raw: unknown): Record<string, unknown> | null {
  if (isRecord(raw)) return raw;
  if (typeof raw !== "string" || !raw || raw.length > MAX_ENCODED) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function webUrl(value: unknown): string | null {
  if (typeof value !== "string" || !value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch {
    return null;
  }
}

export function readJiraLink(item: { metadata?: unknown } | null | undefined): JiraIssueLink | null {
  try {
    const metadata = item?.metadata;
    if (!isRecord(metadata)) return null;
    const jira = decode(metadata.jira);
    if (!jira) return null;

    const { issueKey, syncState, lastSyncedAt, error } = jira;
    if (typeof issueKey !== "string" || !ISSUE_KEY.test(issueKey)) return null;
    const url = webUrl(jira.url);
    if (!url) return null;
    if (typeof syncState !== "string" || !SYNC_STATES.has(syncState as JiraIssueLink["syncState"])) return null;

    const link: JiraIssueLink = { issueKey, url, syncState: syncState as JiraIssueLink["syncState"] };
    if (lastSyncedAt != null) {
      if (typeof lastSyncedAt !== "number" || !Number.isFinite(lastSyncedAt) || lastSyncedAt < 0) return null;
      link.lastSyncedAt = lastSyncedAt;
    }
    if (error != null) {
      if (typeof error !== "string") return null;
      if (error) link.error = error;
    }
    return link;
  } catch {
    return null;
  }
}
