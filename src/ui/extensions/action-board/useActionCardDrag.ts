import { useCallback, useEffect, useRef, useState, type DragEvent } from "react";
import type { ActionItem, ActionStatus } from "./actionBoardModel";
import { clearLanding, landsAt } from "@/ui/design/motion/landing";
import { captureBoardIntent, itemScope, type BoardIntent } from "./actionBoardColumns";

/**
 * Only a drag started on this board may move one of its visible tasks. The
 * drag carries the intent taken when it STARTED (its visit, the task's
 * project and the task), held through rerenders: a drop after a runtime
 * switch or a project move is refused by the dispatch, never sent to the new
 * owner (board successor 2).
 */
export function useActionCardDrag(
  items: readonly ActionItem[],
  onMove: (item: ActionItem, status: ActionStatus, started: BoardIntent) => void,
  /** One area glides from stage to stage to where the card would land. */
  lands = false,
) {
  const [dragged, setDragged] = useState<{ id: string; started: BoardIntent } | null>(null);
  const [target, setTarget] = useState<ActionStatus | null>(null);
  // The last drop: which card went to which column (a new seq per drop), so
  // the board can keep that column in view once the card is in it.
  const [landed, setLanded] = useState<{ id: string; status: ActionStatus; seq: number; x: number; y: number; when: number } | null>(null);
  const draggedId = dragged?.id ?? null;
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const onMoveRef = useRef(onMove);
  onMoveRef.current = onMove;
  const draggedRef = useRef(dragged);
  draggedRef.current = dragged;
  const landingOwner = useRef({}).current;

  useEffect(() => {
    if (!lands) return;
    return () => clearLanding(landingOwner);
  }, [lands, landingOwner]);

  const clear = useCallback(() => {
    if (lands) landsAt(null, landingOwner);
    setDragged(null);
    setTarget(null);
  }, [lands, landingOwner]);

  const handleCardDragStart = useCallback((id: string, event: DragEvent<HTMLElement>) => {
    if (event.target !== event.currentTarget) return;
    const item = itemsRef.current.find((candidate) => candidate.id === id);
    if (!item) return;
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", id);
    setDragged({ id, started: captureBoardIntent(itemScope(item), id) });
  }, []);

  const cardProps = useCallback((id: string) => ({
    draggable: true,
    "data-dragging": draggedId === id,
    onDragStart(event: DragEvent<HTMLElement>) {
      handleCardDragStart(id, event);
    },
    onDragEnd: clear,
  }), [clear, draggedId, handleCardDragStart]);

  const columnProps = useCallback((status: ActionStatus) => ({
    "data-drag-over": target === status,
    // Both dragenter and dragover are accepted: when an element under the
    // pointer changes (an empty column opening as the target puts another
    // one there), Chromium decides whether a drop is allowed from that
    // dragenter alone, so a quick release right after it must find it
    // accepted.
    onDragEnter(event: DragEvent<HTMLElement>) {
      if (!draggedRef.current) return;
      event.preventDefault();
      if (lands) landsAt(event.currentTarget, landingOwner);
      setTarget((current) => (current === status ? current : status));
    },
    onDragOver(event: DragEvent<HTMLElement>) {
      if (!draggedRef.current) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
      if (lands) landsAt(event.currentTarget, landingOwner);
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
      if (lands) landsAt(null, landingOwner);
      setTarget((current) => current === status ? null : current);
    },
    onDrop(event: DragEvent<HTMLElement>) {
      const currentDragged = draggedRef.current;
      if (!currentDragged) return;
      event.preventDefault();
      const item = itemsRef.current.find((candidate) => candidate.id === currentDragged.id);
      if (item && event.dataTransfer.getData("text/plain") === item.id) {
        onMoveRef.current(item, status, currentDragged.started);
        setLanded((last) => ({ id: item.id, status, seq: (last?.seq ?? 0) + 1, x: event.clientX, y: event.clientY, when: performance.now() }));
      }
      clear();
    },
  }), [clear, lands, landingOwner, target]);

  return { cardProps, columnProps, landed, draggedId, handleCardDragStart, clear };
}
