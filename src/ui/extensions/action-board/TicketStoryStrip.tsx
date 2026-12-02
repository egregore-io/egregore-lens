// The story strip above a subtask (v27 ticket dialog and rail tab, C-120):
// "Subtask of <story ref> <title>", the story's progress, and this ticket's
// place among the story's subtasks ("2 of 5", in the order the story lists
// them). It reads the board's items for the siblings; the path itself comes
// from the detail.
import { useMemo } from "react";
import "./TicketStoryStrip.css";
import { taskChildren, type ActionItem } from "./actionBoardModel";
import { usePersistentActionItems } from "./actionBoardStore";
import { TaskPath } from "./ActionBoardTaskOpen";

/** This ticket's place among its story's subtasks, 1-based, or null when it is not listed there. */
export function storyPosition(
  items: readonly ActionItem[],
  story: ActionItem | undefined,
  ticketId: string,
): { index: number; total: number } | null {
  if (!story) return null;
  const siblings = taskChildren(items, story.id);
  const index = siblings.findIndex((sibling) => sibling.id === ticketId);
  return index >= 0 ? { index: index + 1, total: siblings.length } : null;
}

export function TicketStoryStrip({ ticketId, path, progress = null, onOpen }: {
  ticketId: string;
  /** The tickets above this one, root first; the last is its story. */
  path: readonly ActionItem[];
  progress?: { done: number; total: number } | null;
  onOpen: (item: ActionItem) => void;
}) {
  const [items] = usePersistentActionItems();
  const story = path.at(-1);
  const position = useMemo(() => storyPosition(items, story, ticketId), [items, story, ticketId]);
  return <TaskPath path={path} progress={progress} position={position} onOpen={onOpen} />;
}
