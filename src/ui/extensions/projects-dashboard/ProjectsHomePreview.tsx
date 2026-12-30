// C-127: a project card's peek. Its purpose and up to four of its active
// tickets, each with Open (the ticket as an overlay), above the
// project's Needs you list. Done, dropped and subtask rows never show here.
import {
  actionItemKind,
  openReferenceOverlay,
  countedActionItems,
  isActionItemOpen,
  useLayoutPortOptional,
  type PersistedActionItem,
} from "@/ui/extensions/host";

export const PREVIEW_TICKET_LIMIT = 4;

const KIND_ORDER: Record<string, number> = { active: 0, review: 1, waiting: 2, not_started: 3 };
export const KIND_LABEL: Record<string, string> = { active: "In progress", review: "In review", waiting: "Waiting", not_started: "Not started" };

/** The project's open tickets (stories and standalone tickets), most active first. */
export function previewTickets(projectId: string, items: readonly PersistedActionItem[]): PersistedActionItem[] {
  const mine = items.filter((item) => item.egregoreProjectId === projectId);
  return countedActionItems(mine.filter(isActionItemOpen), mine)
    .slice()
    .sort((a, b) =>
      (KIND_ORDER[actionItemKind(a)] ?? 9) - (KIND_ORDER[actionItemKind(b)] ?? 9) ||
      (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
    .slice(0, PREVIEW_TICKET_LIMIT);
}

type OpenTicket = (taskRef: string) => void;

export function useOpenTicket(): OpenTicket | null {
  const layout = useLayoutPortOptional();
  if (!layout) return null;
  return (taskRef) => {
    if (openReferenceOverlay({ kind: "ticket", alias: taskRef })) return;
    void import("@/plugin/taskDiscussionSideOpen").then(({ openTaskDiscussionSide }) => {
      try {
        openTaskDiscussionSide(layout, "lens.action-board", "action-board-task", { taskRef });
      } catch {
        // The Action Board can be unregistered between rendering and this click.
      }
    });
  };
}
