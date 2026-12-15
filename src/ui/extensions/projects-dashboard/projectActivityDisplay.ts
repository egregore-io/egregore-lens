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
