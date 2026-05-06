// Drag handle that emits delta-based resize callbacks. Used between IDE
// regions (left/center/right gutters, bottom panel header).
//
// Captures the pointer on mousedown so the user can drag past the bar
// without losing it; emits {delta} relative to the starting position.

import { useEffect, useRef } from "react";

interface Props {
  direction: "vertical" | "horizontal";
  // delta is "px the cursor moved on the active axis since drag start"
  // direction=vertical → positive delta means dragged right
  // direction=horizontal → positive delta means dragged down
  onResize: (delta: number) => void;
  onResizeEnd?: () => void;
  // Optional extra class — used for explicit grid placement
  // (e.g. "resizer-pos-left", "resizer-pos-right", "resizer-pos-bottom")
  className?: string;
}

export function Resizer({ direction, onResize, onResizeEnd, className = "" }: Props) {
  const startRef = useRef<{ x: number; y: number } | null>(null);

  // Cleanup if unmounted mid-drag
  useEffect(() => {
    return () => {
      window.removeEventListener("mousemove", handleMove);
      window.removeEventListener("mouseup", handleUp);
      document.body.style.userSelect = "";
      document.body.style.cursor = "";
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function handleMove(e: MouseEvent) {
    if (!startRef.current) return;
    const delta =
      direction === "vertical"
        ? e.clientX - startRef.current.x
        : e.clientY - startRef.current.y;
    onResize(delta);
  }

  function handleUp() {
    startRef.current = null;
    window.removeEventListener("mousemove", handleMove);
    window.removeEventListener("mouseup", handleUp);
    document.body.style.userSelect = "";
    document.body.style.cursor = "";
    onResizeEnd?.();
  }

  function handleDown(e: React.MouseEvent) {
    startRef.current = { x: e.clientX, y: e.clientY };
    window.addEventListener("mousemove", handleMove);
    window.addEventListener("mouseup", handleUp);
    document.body.style.userSelect = "none";
    document.body.style.cursor = direction === "vertical" ? "col-resize" : "row-resize";
    e.preventDefault();
  }

  return (
    <div
      className={`resizer resizer-${direction} ${className}`.trim()}
      onMouseDown={handleDown}
      role="separator"
      aria-orientation={direction === "vertical" ? "vertical" : "horizontal"}
    />
  );
}
