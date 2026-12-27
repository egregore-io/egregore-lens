import { isOpen } from "./actionBoardColumns";
import type { ActionItem } from "./actionBoardModel";

const DAY = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short" });

/** The day a ticket is due, in a few words, and whether it has passed while the ticket is still open. */
export function ticketDue(item: Pick<ActionItem, "dueDate" | "status" | "egregoreProjectId">, now: number): { label: string; late: boolean } | null {
  const day = new Date(`${item.dueDate}T00:00`);
  if (!item.dueDate || Number.isNaN(day.getTime())) return null;
  return { label: `Due ${DAY.format(day)}`, late: isOpen(item) && day.getTime() + 86_400_000 <= now };
}
