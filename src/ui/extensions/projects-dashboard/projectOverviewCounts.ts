import { countedActionItems, knownActionItemKind, type PersistedActionItem } from "@/ui/extensions/host";

type Ticket = Pick<PersistedActionItem, "id" | "parent_id" | "egregoreProjectId" | "status" | "blocked">;

export function projectOverviewTicketCounts(projectId: string, tickets: readonly Ticket[]) {
  const scoped = tickets.filter(ticket => ticket.egregoreProjectId === projectId);
  let blocked = 0, review = 0, partial = false;
  for (const ticket of countedActionItems(scoped)) {
    const kind = knownActionItemKind(ticket);
    if (kind === null) {
      partial = true;
      continue;
    }
    if (kind === "done" || kind === "dropped") continue;
    if (kind === "waiting" || ticket.blocked) blocked++;
    if (kind === "review") review++;
  }
  return { blocked, review, partial };
}
