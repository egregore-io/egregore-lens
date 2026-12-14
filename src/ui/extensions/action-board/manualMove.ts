import { columnsFor } from "./actionBoardColumns";
import type { ActionItem } from "./actionBoardModel";

// Compare IDs and kinds: a project can repurpose a built-in column.
export function canPlan(from: string, to: string, scope = "") {
  if (!((from === "backlog" && to === "todo") || (from === "todo" && to === "backlog"))) return false;
  const { columns } = columnsFor(scope);
  return [from, to].every(id => columns.some(c => c.id === id && c.kind === "not_started"));
}

export function checkMove(item: ActionItem, to: string, items: readonly ActionItem[]) {
  if (items.some(child => child.parent_id === item.id))
    throw new Error("The subtasks determine this ticket’s status.");
  if (!canPlan(item.status, to, item.egregoreProjectId || ""))
    throw new Error("Only Backlog and To do allow manual moves. Other statuses follow ticket updates.");
}
