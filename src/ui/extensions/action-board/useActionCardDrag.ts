import { useState, type DragEvent } from "react";
import type { ActionItem, ActionStatus } from "./actionBoardModel";
import { captureBoardIntent, itemScope, type BoardIntent } from "./actionBoardColumns";

/**
 * Only a drag started on this board may move one of its visible tasks. The
 * drag carries the intent taken when it STARTED (its visit, the task's
 * project and the task), held through rerenders: a drop after a runtime
 * switch or a project move is refused by the dispatch, never sent to the new
 * owner (board successor 2, Bravo 2026-11-24).
 */
export function useActionCardDrag(
  items: readonly ActionItem[],
  onMove: (item: ActionItem, status: ActionStatus, started: BoardIntent) => void,
) {
  const [dragged, setDragged] = useState<{ id: string; started: BoardIntent } | null>(null);
  const [target, setTarget] = useState<ActionStatus | null>(null);
  // The last drop: which card went to which column (a new seq per drop), so
  // the board can keep that column in view once the card is in it.
  const [landed, setLanded] = useState<{ id: string; status: ActionStatus; seq: number } | null>(null);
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
      // Both dragenter and dragover are accepted: when an element under the
      // pointer changes (an empty column opening as the target puts another
      // one there), Chromium decides whether a drop is allowed from that
      // dragenter alone, so a quick release right after it must find it
      // accepted.
      onDragEnter(event: DragEvent<HTMLElement>) {
        if (!draggedId) return;
        event.preventDefault();
        setTarget((current) => (current === status ? current : status));
      },
      onDragOver(event: DragEvent<HTMLElement>) {
        if (!draggedId) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        setTarget((current) => (current === status ? current : status));
      },
      onDragLeave(event: DragEvent<HTMLElement>) {
        if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
        // Chromium gives a dragleave no relatedTarget, and an empty column
        // that opens as the drop target puts another element under the
        // pointer: a leave whose pointer is still inside the column's own box
        // is a move within it, not a leave (closing it there collapsed the
        // column again and the drop never came).
        const box = event.currentTarget.getBoundingClientRect();
        if (event.clientX >= box.left && event.clientX < box.right && event.clientY >= box.top && event.clientY < box.bottom) return;
        setTarget((current) => current === status ? null : current);
      },
      onDrop(event: DragEvent<HTMLElement>) {
        if (!dragged) return;
        event.preventDefault();
        const item = items.find((candidate) => candidate.id === dragged.id);
        if (item && event.dataTransfer.getData("text/plain") === item.id) {
          onMove(item, status, dragged.started);
          setLanded((last) => ({ id: item.id, status, seq: (last?.seq ?? 0) + 1 }));
        }
        clear();
      },
    };
  }

  return { cardProps, columnProps, landed };
}
