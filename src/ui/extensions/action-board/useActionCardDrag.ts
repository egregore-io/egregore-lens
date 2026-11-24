import { useState, type DragEvent } from "react";
import type { ActionItem, ActionStatus } from "./actionBoardModel";
import { captureBoardIntent, itemScope, type BoardIntent } from "./actionBoardColumns";

/**
 * Only a drag started on this board may move one of its visible tasks. The
 * drag carries the intent taken when it STARTED (its visit, the task's
 * project and the task), held through rerenders: a drop after a runtime
 * switch or a project move is refused by the dispatch, never sent to the new
 * owner (board successor 2, Bob 2026-11-24).
 */
export function useActionCardDrag(
  items: readonly ActionItem[],
  onMove: (item: ActionItem, status: ActionStatus, started: BoardIntent) => void,
) {
  const [dragged, setDragged] = useState<{ id: string; started: BoardIntent } | null>(null);
  const [target, setTarget] = useState<ActionStatus | null>(null);
  const draggedId = dragged?.id ?? null;

  function clear() {
    setDragged(null);
    setTarget(null);
  }

  function cardProps(id: string) {
    return {
      draggable: true,
      "data-dragging": draggedId === id,
      onDragStart(event: DragEvent<HTMLElement>) {
        if (event.target !== event.currentTarget) return;
        const item = items.find((candidate) => candidate.id === id);
        if (!item) return;
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData("text/plain", id);
        setDragged({ id, started: captureBoardIntent(itemScope(item), id) });
      },
      onDragEnd: clear,
    };
  }

  function columnProps(status: ActionStatus) {
    return {
      "data-drag-over": target === status,
      onDragOver(event: DragEvent<HTMLElement>) {
        if (!draggedId) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        setTarget(status);
      },
      onDragLeave(event: DragEvent<HTMLElement>) {
        if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
        setTarget((current) => current === status ? null : current);
      },
      onDrop(event: DragEvent<HTMLElement>) {
        if (!dragged) return;
        event.preventDefault();
        const item = items.find((candidate) => candidate.id === dragged.id);
        if (item && event.dataTransfer.getData("text/plain") === item.id) onMove(item, status, dragged.started);
        clear();
      },
    };
  }

  return { cardProps, columnProps };
}
