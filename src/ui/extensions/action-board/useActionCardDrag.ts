import { useState, type DragEvent } from "react";
import type { ActionItem, ActionStatus } from "./actionBoardModel";

/** Only a drag started on this board may move one of its visible tasks. */
export function useActionCardDrag(
  items: readonly ActionItem[],
  onMove: (item: ActionItem, status: ActionStatus) => void,
) {
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const [target, setTarget] = useState<ActionStatus | null>(null);

  function clear() {
    setDraggedId(null);
    setTarget(null);
  }

  function cardProps(id: string) {
    return {
      draggable: true,
      "data-dragging": draggedId === id,
      onDragStart(event: DragEvent<HTMLElement>) {
        if (event.target !== event.currentTarget) return;
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData("text/plain", id);
        setDraggedId(id);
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
        if (!draggedId) return;
        event.preventDefault();
        const item = items.find((candidate) => candidate.id === draggedId);
        if (item && event.dataTransfer.getData("text/plain") === item.id) onMove(item, status);
        clear();
      },
    };
  }

  return { cardProps, columnProps };
}
