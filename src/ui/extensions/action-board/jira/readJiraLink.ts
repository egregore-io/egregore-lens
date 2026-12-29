import type {
  JiraConflictField,
  JiraExternalAssignee,
  JiraExternalReporter,
  JiraIssueLink,
  JiraSyncConflict,
} from "@/runtime/types/projects";

/**
 * a ticket's Jira link from `item.metadata.jira`, or null.
 *
 * Fails closed: anything that is not exactly the wire shape (wrong types, an
 * unknown sync state, a non-http(s) URL, a key that is not `ABC-123`) reads as
 * "not linked", never as a crash. The backend may store the link as a nested
 * object or as a JSON string (action item metadata is flat primitives), so both
 * are accepted. `null` optional fields read as absent.
 */
const ISSUE_KEY = /^[A-Z][A-Z0-9_]*-[1-9]\d*$/;
const SYNC_STATES = new Set<JiraIssueLink["syncState"]>(["synced", "pending", "error"]);
const MAX_ENCODED = 32768;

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

function webUrl(value: unknown, requireHttps = false): string | null {
  if (typeof value !== "string" || !value) return null;
  try {
    const url = new URL(value);
    if (url.protocol === "https:") return url.href;
    if (url.protocol === "http:") {
      if (!requireHttps || url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]") {
        return url.href;
      }
    }
    return null;
  } catch {
    return null;
  }
}

function parseExternalReporter(raw: unknown): JiraExternalReporter | null {
  if (!isRecord(raw) || raw.source !== "jira") return null;
  const site = typeof raw.site === "string" ? raw.site.trim() : "";
  const accountId = typeof raw.accountId === "string" ? raw.accountId.trim() : "";
  const displayName = typeof raw.displayName === "string" ? raw.displayName.trim() : "";
  if (!accountId && !displayName) return null;
  const avatarUrl = webUrl(raw.avatarUrl, true);
  return {
    source: "jira",
    site,
    accountId,
    displayName,
    ...(avatarUrl ? { avatarUrl } : {}),
  };
}

function parseExternalAssignee(raw: unknown): JiraExternalAssignee | null {
  if (!isRecord(raw) || raw.source !== "jira") return null;
  const accountId = typeof raw.accountId === "string" ? raw.accountId.trim() : "";
  const displayName = typeof raw.displayName === "string" ? raw.displayName.trim() : "";
  if (!accountId && !displayName) return null;
  const avatarUrl = webUrl(raw.avatarUrl, true);
  return {
    source: "jira",
    accountId,
    displayName: displayName || "Jira user",
    ...(avatarUrl ? { avatarUrl } : {}),
  };
}

function parseConflict(raw: unknown): JiraSyncConflict | null {
  if (!isRecord(raw) || !isRecord(raw.fields)) return null;
  const issueKey = typeof raw.issueKey === "string" ? raw.issueKey.trim() : "";
  if (!issueKey || !ISSUE_KEY.test(issueKey)) return null;
  const detectedAt = typeof raw.detectedAt === "number" && Number.isFinite(raw.detectedAt) ? raw.detectedAt : 0;
  const fields: Record<string, JiraConflictField> = {};
  for (const [fname, entry] of Object.entries(raw.fields)) {
    if (!isRecord(entry)) continue;
    if (typeof entry.local !== "string" || typeof entry.remote !== "string") continue;
    fields[fname] = {
      local: entry.local,
      remote: entry.remote,
      ...(typeof entry.localOwnerId === "string" ? { localOwnerId: entry.localOwnerId } : {}),
      ...(typeof entry.remoteOwnerId === "string" ? { remoteOwnerId: entry.remoteOwnerId } : {}),
      ...(typeof entry.remoteAccountId === "string" ? { remoteAccountId: entry.remoteAccountId } : {}),
    };
  }
  if (!Object.keys(fields).length) return null;
  return { detectedAt, issueKey, fields };
}

export function readExternalAssignee(
  item: { metadata?: unknown; jira?: { state?: string; link?: JiraIssueLink } | null } | null | undefined,
): JiraExternalAssignee | null {
  try {
    if (item?.jira?.state === "linked" && item.jira.link?.externalAssignee) {
      return item.jira.link.externalAssignee;
    }
    const metadata = item?.metadata;
    if (!isRecord(metadata)) return null;
    const jira = decode(metadata.jira);
    return jira ? parseExternalAssignee(jira.externalAssignee) : null;
  } catch {
    return null;
  }
}

export function formatExternalReporterLabel(reporter: JiraExternalReporter | null | undefined): string {
  if (!reporter) return "";
  const name = reporter.displayName.trim();
  return name ? `${name}, Jira` : "Jira";
}

export function readExternalReporter(
  item: { metadata?: unknown; jira?: { state?: string; link?: JiraIssueLink } | null } | null | undefined,
): JiraExternalReporter | null {
  try {
    if (item?.jira?.state === "linked" && item.jira.link?.externalReporter) {
      return item.jira.link.externalReporter;
    }
    const metadata = item?.metadata;
    if (!isRecord(metadata)) return null;
    if (metadata.externalReporterSource === "jira") {
      return parseExternalReporter({
        source: "jira",
        site: metadata.externalReporterSite,
        accountId: metadata.externalReporterAccountId,
        displayName: metadata.externalReporterName,
        avatarUrl: metadata.externalReporterAvatarUrl,
      });
    }
    const jira = decode(metadata.jira);
    return jira ? parseExternalReporter(jira.externalReporter) : null;
  } catch {
    return null;
  }
}

export function readJiraDeleted(
  item: { metadata?: unknown } | null | undefined,
): { issueKey: string; deletedAt?: number } | null {
  try {
    const metadata = item?.metadata;
    if (!isRecord(metadata)) return null;
    const key = typeof metadata.jiraDeletedKey === "string" ? metadata.jiraDeletedKey.trim() : "";
    if (!key || !ISSUE_KEY.test(key)) return null;
    const at = typeof metadata.jiraDeletedAt === "number" && Number.isFinite(metadata.jiraDeletedAt)
      ? metadata.jiraDeletedAt
      : undefined;
    return at !== undefined ? { issueKey: key, deletedAt: at } : { issueKey: key };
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
    const conflict = parseConflict(jira.conflict);
    if (conflict) link.conflict = conflict;
    const reporter = parseExternalReporter(jira.externalReporter);
    if (reporter) {
      link.externalReporter = reporter;
      link.externalReporterLabel = formatExternalReporterLabel(reporter);
    }
    const externalAssignee = parseExternalAssignee(jira.externalAssignee);
    if (externalAssignee) link.externalAssignee = externalAssignee;
    return link;
  } catch {
    return null;
  }
}
