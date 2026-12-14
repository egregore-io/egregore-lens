import type { ActionItemUpdate, BoardEvent, BoardActivityEvent } from "@/runtime/types/projects";

/** §10.11. Hook summaries arrive pre-redacted and condensed by their producer.
 * Never stringify the event payload or take arbitrary tool input as summary. */
export type TicketEvent = BoardActivityEvent;

export const filters = ["All", "Edits", "Commands", "Tests", "Git", "Builds"] as const;
export function activityGroup(kind: string) {
  if (/^(file\.(edit|write)|doc\.upsert)$/.test(kind)) return "Edits";
  if (kind === "cmd.exec" || /^(command|shell|tool\.command)(\.|$)/.test(kind)) return "Commands";
  if (/^test(\.|$)/.test(kind)) return "Tests";
  if (/^git\./.test(kind)) return "Git";
  if (/^build(\.|$)/.test(kind)) return "Builds";
  return null;
}

function field(input: unknown, key: string) {
  const value: unknown = input && typeof input === "object" ? Reflect.get(input, key) : null;
  return typeof value === "string" ? value : "";
}

function boardRow(event: BoardEvent): TicketEvent | null {
  const { payload, type } = event;
  const base = {
    eventId: "board:" + event.id,
    agentId: field(payload, "actor"),
    timestampMs: Math.round(event.createdAt * 1000),
  };
  switch (type) {
    case "review.started":
      return { ...base, kind: type, summary: `Review requested${payload.reviewerId ? " · " + field(payload, "reviewerId") : ""}` };
    case "review.verdict":
      return { ...base, kind: type, summary: [field(payload, "verdict"), field(payload, "body")].filter(Boolean).join(" · ") };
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
    case "item.status_changed":
    case "item.priority_changed": {
      const status = type === "item.status_changed";
      const key = status ? "status" : "priority";
      return { ...base, kind: status ? "status_change" : type,
        summary: `${status ? "Status" : "Priority"}: ${field(payload.before, key) || "none"} -> ${field(payload.after, key)}` };
    }
    case "link.added":
    case "link.removed":
      return { ...base, kind: type, summary: [type === "link.added" ? "Linked" : "Unlinked",
        field(payload.link, "toRef"), field(payload.link, "toVersion")].filter(Boolean).join(" ") };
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
    const eventId = "update:" + update.id;
    rows.set(eventId, {
      eventId, kind: update.kind, timestampMs: update.createdAt, agentId: update.author,
      summary: update.body, detailLines: update.findings,
    });
    if (update.auto) {
      const key = update.kind + ":" + update.body;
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
    const times = automatic.get(row.kind + ":" + row.summary);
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
