import { useEffect, useRef, type KeyboardEvent, type PointerEvent } from "react";
import { setPanelDragActive } from "@/ui/workbench/routing/panelDragSignals";

/** Pushed under this width, a column or drawer goes away. */
const GOES_AWAY_PX = 110;
const BY_KEY_PX = 20;

/** A border inside a pane: drag it, move it with the arrow keys, or double-click for the usual width. */
export function PaneEdge({ label, side, className, width, limits, onWidth, onDone, onReset, onGone }: {
  label: string;
  /** The side the part stands on: a list at the start, an aside at the end. */
  side: "start" | "end";
  className: string;
  width: () => number;
  /** The narrowest and the widest it may be now. */
  limits: () => readonly [number, number];
  /** Every width on the way. */
  onWidth: (px: number) => void;
  onDone: (px: number) => void;
  onReset: () => void;
  onGone: () => void;
}) {
  // Ends the pull that runs now. The border can go away under the pointer.
  const letGo = useRef<(() => void) | null>(null);
  useEffect(() => () => letGo.current?.(), []);
  const within = (px: number) => {
    const [least, most] = limits();
    return Math.max(least, Math.min(px, Math.max(least, most)));
  };
  const start = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || letGo.current) return;
    event.preventDefault();
    const edge = event.currentTarget;
    const { pointerId, clientX: from } = event;
    const was = width();
    let wanted = was;
    try { edge.setPointerCapture(pointerId); } catch { /* A made-up pointer cannot be captured. */ }
    setPanelDragActive(true, "vertical");
    edge.dataset.pulled = "";
    const move = (next: globalThis.PointerEvent) => {
      if (next.pointerId !== pointerId) return;
      wanted = was + (next.clientX - from) * (side === "start" ? 1 : -1);
      onWidth(within(wanted));
    };
    const stop = () => {
      letGo.current = null;
      edge.removeEventListener("pointermove", move);
      edge.removeEventListener("pointerup", end);
      edge.removeEventListener("pointercancel", end);
      delete edge.dataset.pulled;
      setPanelDragActive(false, "vertical");
    };
    const end = (last: globalThis.PointerEvent) => {
      if (last.pointerId !== pointerId) return;
      stop();
      if (last.type === "pointercancel") onWidth(was);
      else if (wanted < GOES_AWAY_PX) {
        // It comes back at the width it had.
        onWidth(was);
        onGone();
      } else if (wanted !== was) onDone(within(wanted));
    };
    letGo.current = () => {
      stop();
      onWidth(was);
    };
    edge.addEventListener("pointermove", move);
    edge.addEventListener("pointerup", end);
    edge.addEventListener("pointercancel", end);
  };
  const byKey = (event: KeyboardEvent) => {
    const way = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (!way) return;
    event.preventDefault();
    event.stopPropagation();
    onDone(within(width() + way * BY_KEY_PX * (side === "start" ? 1 : -1)));
  };
  return (
    <div className={`list-pane-edge ${className}`} role="separator" aria-orientation="vertical" aria-label={label}
      title="Drag to resize. Double-click for the usual width" tabIndex={0}
      onPointerDown={start} onDoubleClick={onReset} onKeyDown={byKey} />
  );
}
