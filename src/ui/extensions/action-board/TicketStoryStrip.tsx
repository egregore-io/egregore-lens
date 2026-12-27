// The story strip above a subtask (ticket dialog and rail tab, C-120):
// "Subtask of <story ref> <title>", the story's progress, and this ticket's
// place among the story's subtasks ("2 of 5", in the order the story lists
// them). It reads the board's items for the siblings; the path itself comes
// from the detail.
import { useMemo } from "react";
import "./TicketStoryStrip.css";
import { taskChildren, type ActionItem } from "./actionBoardModel";
import { useCachedActionBoardItems, usePersistentActionItems } from "./actionBoardStore";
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

type TicketStoryStripProps = {
  ticketId: string;
  /** The tickets above this one, root first; the last is its story. */
  path: readonly ActionItem[];
  progress?: { done: number; total: number } | null;
  outsideBoard?: boolean;
  onOpen: (item: ActionItem) => void;
};

function TicketStoryStripView({
  items,
  ticketId,
  path,
  progress = null,
  onOpen,
}: Omit<TicketStoryStripProps, "outsideBoard"> & { items: readonly ActionItem[] }) {
  const story = path.at(-1);
  const position = useMemo(() => storyPosition(items, story, ticketId), [items, story, ticketId]);
  return <TaskPath path={path} progress={progress} position={position} onOpen={onOpen} />;
}

function TicketStoryStripCached(props: Omit<TicketStoryStripProps, "outsideBoard">) {
  const items = useCachedActionBoardItems();
  return <TicketStoryStripView {...props} items={items} />;
}

function TicketStoryStripBoard(props: Omit<TicketStoryStripProps, "outsideBoard">) {
  const [items] = usePersistentActionItems();
  return <TicketStoryStripView {...props} items={items} />;
}

export function TicketStoryStrip({ outsideBoard = false, ...props }: TicketStoryStripProps) {
  return outsideBoard ? <TicketStoryStripCached {...props} /> : <TicketStoryStripBoard {...props} />;
}
