import type { ActionItemUpdate, BoardEvent, BoardActivityEvent } from "@/runtime/types/projects";
import { isLegacyCliDuplicateNote, PRIORITY_LABEL, shortSha, STATUS_LABEL, statusLabel, type ActionStatus } from "./actionBoardModel";
import { columnsFor } from "./actionBoardColumns";

/** §10.11. Hook summaries arrive pre-redacted and condensed by their producer.
 * Never stringify the event payload or take arbitrary tool input as summary. */
export type TicketEvent = BoardActivityEvent & { auto?: boolean };

export const filters = ["All", "Edits", "Commands", "Tests", "Git", "Builds"] as const;
export function activityGroup(kind: string) {
  if (/^(file\.(edit|write)|doc\.upsert)$/.test(kind)) return "Edits";
  if (kind === "cmd.exec" || /^(command|shell|tool\.command)(\.|$)/.test(kind)) return "Commands";
  if (/^test(\.|$)/.test(kind)) return "Tests";
  if (/^git\./.test(kind)) return "Git";
  if (/^build(\.|$)/.test(kind)) return "Builds";
  return null;
}

const EVENT_KIND_LABELS: Record<string, string> = {
  started: "Started",
  sent_to_review: "Sent to review",
  held: "Held",
  passed: "Passed",
  shipped: "Merged or shipped",
  blocked: "Blocked",
  note: "Note",
  status_change: "Status",
  assignee_change: "Assignment",
  "item.created": "Created",
  "item.priority_changed": "Priority",
  "review.started": "Review requested",
  "review.verdict": "Review verdict",
  "inbox.queued": "Queued in inbox",
  "link.added": "Linked",
  "link.removed": "Unlinked",
  "file.edit": "File edit",
  "file.write": "File edit",
  "doc.upsert": "Document updated",
  "cmd.exec": "Command",
  "test.run": "Tests",
  "git.commit": "Git commit",
  "git.push": "Git push",
  "git.branch": "Git branch",
  "git.worktree": "Git worktree",
  "git.merge": "Git merge",
  "build.run": "Build",
};

export function ticketEventKindLabel(kind: string): string {
  const clean = (kind ?? "").trim();
  if (!clean) return "Update";
  const mapped = EVENT_KIND_LABELS[clean] ?? EVENT_KIND_LABELS[clean.toLowerCase()];
  if (mapped) return mapped;
  const words = clean.split(/[._-]+/).filter(Boolean);
  if (!words.length) return "Update";
  return words
    .map((word, index) => (index === 0 ? `${word[0]!.toUpperCase()}${word.slice(1).toLowerCase()}` : word.toLowerCase()))
    .join(" ");
}

function field(input: unknown, key: string) {
  const value: unknown = input && typeof input === "object" ? Reflect.get(input, key) : null;
  return typeof value === "string" ? value : "";
}

function normalizeStatusKey(raw: string): string {
  return raw.trim().toLowerCase().replace(/[\s-]+/g, "_");
}

/** A written status (an id or a column's name) as the scope's column id, or null. */
function statusIdOf(raw: string, scope: string): ActionStatus | null {
  const clean = raw.trim();
  if (!clean) return null;
  const key = normalizeStatusKey(clean);
  const columns = columnsFor(scope).columns;
  const column = columns.find(c => c.id === clean) ?? columns.find(c => c.id === key) ??
    columns.find(c => c.name.trim().toLowerCase() === clean.toLowerCase());
  if (column) return column.id;
  const builtIn = Object.entries(STATUS_LABEL as Record<string, string>)
    .find(([id, label]) => id === key || label.toLowerCase() === clean.toLowerCase());
  return builtIn ? builtIn[0] : null;
}

/**
 * A status change's two statuses (T-1665: drawn as the header's status chips),
 * read from its summary ("Todo → In Progress", "Status: todo -> in_review",
 * "Moved to Done"); null when either side is not a known status.
 */
export function statusChangeOf(summary: string, scope: string): { from: ActionStatus | null; to: ActionStatus } | null {
  const text = (summary ?? "").trim();
  const moved = /^Moved to\s+(.+)$/i.exec(text);
  if (moved) {
    const to = statusIdOf(moved[1]!, scope);
    return to ? { from: null, to } : null;
  }
  const match = /^(?:Status:?\s+)?(.+?)\s*(?:->|→)\s*(.+)$/.exec(text);
  if (!match) return null;
  const before = match[1]!.trim();
  const to = statusIdOf(match[2]!, scope);
  if (!to) return null;
  if (!before || before === "-" || before.toLowerCase() === "none") return { from: null, to };
  const from = statusIdOf(before, scope);
  return from ? { from, to } : null;
}

function autoDedupKey(kind: string, summary: string): string {
  if (kind === "status_change") {
    const match = /^(?:Status:?\s+)?(.+?)\s*(?:->|→)\s*(.+)$/.exec(summary.trim());
    if (match) {
      return `status_change:${normalizeStatusKey(match[1]!)}->${normalizeStatusKey(match[2]!)}`;
    }
  }
  return `${kind}:${summary.trim()}`;
}

function humanPriority(raw: string): string {
  const clean = raw.trim().toLowerCase();
  if (!clean || clean === "none") return "";
  return (PRIORITY_LABEL as Record<string, string>)[clean] ?? `${clean[0]!.toUpperCase()}${clean.slice(1)}`;
}

function boardRow(event: BoardEvent): TicketEvent | null {
  const { payload, type } = event;
  const base = {
    eventId: "board:" + event.id,
    agentId: field(payload, "actor"),
    timestampMs: Math.round(event.createdAt * 1000),
    auto: true,
  };
  switch (type) {
    case "review.started":
      return { ...base, kind: type, summary: `Review requested${payload.reviewerId ? " · " + field(payload, "reviewerId") : ""}` };
    case "review.verdict": {
      const rawVerdict = field(payload, "verdict").trim().toUpperCase();
      const verdict = rawVerdict === "PASS" ? "Passed" : rawVerdict === "HOLD" ? "Held" : field(payload, "verdict");
      return { ...base, kind: type, summary: [verdict, field(payload, "body")].filter(Boolean).join(" · ") };
    }
    case "item.created":
      return { ...base, kind: type, summary: "Ticket created" };
    case "inbox.queued": {
      // Acknowledged by the inbox transaction, not inferred from skipInbox:
      // coalescing with urgent notices may still have bypassed the inbox.
      const recipient = field(payload, "recipientId");
      if (payload.queuedInInbox !== true || payload.itemId !== event.key || !recipient ||
          !field(payload, "rule").split(",").includes("assigned")) return null;
      return { ...base, kind: type, summary: `Assignment to ${recipient} · queued in inbox` };
    }
    case "item.assigned":
    case "item.reassigned": {
      const owner = field(payload.after, "owner");
      return { ...base, kind: "assignee_change", summary: owner ? "Assigned to " + owner : "Unassigned" };
    }
    case "item.status_changed": {
      const before = field(payload.before, "status");
      const after = field(payload.after, "status");
      const beforeLabel = before && before !== "none" ? statusLabel(before) : "";
      const afterLabel = statusLabel(after) || after;
      return {
        ...base,
        kind: "status_change",
        summary: beforeLabel ? `${beforeLabel} → ${afterLabel}` : `Moved to ${afterLabel}`,
      };
    }
    case "item.priority_changed": {
      const before = humanPriority(field(payload.before, "priority"));
      const after = humanPriority(field(payload.after, "priority")) || field(payload.after, "priority");
      return {
        ...base,
        kind: type,
        summary: before ? `Priority: ${before} → ${after}` : `Priority: ${after}`,
      };
    }
    case "link.added":
    case "link.removed": {
      const ref = shortSha(field(payload.link, "toRef"));
      const version = shortSha(field(payload.link, "toVersion"));
      return { ...base, kind: type, summary: [type === "link.added" ? "Linked" : "Unlinked", ref, version].filter(Boolean).join(" ") };
    }
    default:
      return null;
  }
}

export function ticketEvents(
  itemId: string,
  updates: readonly ActionItemUpdate[],
  history: readonly BoardEvent[],
  tools: readonly TicketEvent[] = [],
): TicketEvent[] {
  const rows = new Map<string, TicketEvent>();
  const automatic = new Map<string, number[]>();
  for (const update of updates) {
    if (update.itemId !== itemId) continue;
    if (isLegacyCliDuplicateNote(update)) continue;
    const eventId = "update:" + update.id;
    rows.set(eventId, {
      eventId,
      kind: update.kind,
      timestampMs: update.createdAt,
      agentId: update.author,
      summary: update.body,
      detailLines: update.findings,
      auto: Boolean(update.auto || update.kind === "status_change" || update.kind === "assignee_change"),
    });
    if (update.auto) {
      const key = autoDedupKey(update.kind, update.body);
      const times = automatic.get(key) ?? [];
      times.push(update.createdAt);
      automatic.set(key, times);
    }
  }
  for (const event of history) {
    if (event.key !== itemId) continue;
    const row = boardRow(event);
    if (!row) continue;
    // Legacy writes also publish a board event from the same transaction.
    const times = automatic.get(autoDedupKey(row.kind, row.summary));
    const match = times?.findIndex(at => Math.abs(at - row.timestampMs) < 1000) ?? -1;
    if (times && match !== -1) times.splice(match, 1);
    else rows.set(row.eventId, row);
  }
  for (const tool of tools) {
    const { eventId: id, kind, timestampMs, agentId, summary, detailLines, exitCode, durationMs, testTotals } = tool;
    const group = activityGroup(kind);
    if (!group || !id || !Number.isFinite(timestampMs) || !summary) continue;
    // Only the producer's condensed fields belong in the display projection.
    // A hook envelope may also carry raw input, output or receipt data.
    const eventId = "tool:" + id;
    const row: TicketEvent = {
      eventId, kind, timestampMs, agentId,
      summary: group === "Commands" ? summary.slice(0, 240) : summary,
    };
    if (detailLines?.length) row.detailLines = detailLines;
    if (exitCode != null) row.exitCode = exitCode;
    if (durationMs != null) row.durationMs = durationMs;
    if (testTotals) row.testTotals = { passed: testTotals.passed, failed: testTotals.failed };
    rows.set(eventId, row);
  }
  return [...rows.values()].sort((a, b) => b.timestampMs - a.timestampMs);
}
