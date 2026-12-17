import type { PersistedActionItem, ProjectActivityEntry } from "@/ui/extensions/host";

export function projectAuthor(label: string | undefined, local: boolean, operator?: string) {
  const name = label?.trim();
  if (name && !/^(user|unknown|unassigned)$/i.test(name)) return name;
  if (!local) return undefined;
  const verified = operator?.trim();
  return verified && !/^(user|unknown|unassigned)$/i.test(verified) ? verified : "You";
}

// The full feed needs the original comment for classification and detail.
// The compact card links to it without repeating the body.
export function activityCaption(entry: ProjectActivityEntry, actions: readonly PersistedActionItem[]) {
  if (entry.source_kind !== "comment_entry") return entry.summary;
  const ticket = entry.ticket_id ? actions.find(item => item.id === entry.ticket_id) : undefined;
  return ["Note", entry.ticket_ref ?? ticket?.ref ?? entry.target_ref, ticket?.title]
    .filter(Boolean).join(" · ");
}

const activityLabels = new Map([
  ["verdict", "Passed review"], ["held", "Review held"], ["ready", "Build ready"],
  ["blocked", "Blocked"], ["done", "Closed"], ["review", "Sent for review"],
  ["column_review", "In review"], ["column_done", "Done"], ["column_waiting", "Waiting"],
]);

export function decoActivityCaption(entry: ProjectActivityEntry, tickets: readonly PersistedActionItem[]) {
  if (entry.target_kind !== "ticket" || entry.source_kind === "comment_entry") {
    return activityCaption(entry, tickets);
  }
  const label = activityLabels.get(entry.kind)
    ?? (entry.kind === "minor" && entry.source_kind === "action_item_update" ? "Updated" : undefined);
  if (!label) return entry.summary;
  const ticket = tickets.find(item => entry.ticket_id ? item.id === entry.ticket_id : item.ref === entry.ticket_ref);
  return [label, ticket?.title || entry.ticket_ref || entry.target_ref].filter(Boolean).join(" · ");
}
