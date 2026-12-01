import {
  useEffect,
  useRef,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import type { TileDirection } from "@/ui/workbench/protocol";
import { setPanelDragActive } from "@/ui/workbench/routing/panelDragSignals";

// Generic split resize handle. Computes the new ratio from the pointer position
// relative to the PARENT split element, throttled to animation frames so a drag
// never recomputes unrelated regions. It reports a single ratio; the caller maps
// it to LayoutPort.resizeSplit(splitId, [ratio, 1 - ratio]).
//
// Drag start is wired to BOTH mousedown and pointerdown (deduped): pointer is
// the modern path, mouse is the fallback for environments / synthetic-input
// automation that emit mouse events but not pointer events.
export function SplitHandle({
  axis,
  onResizeRatio,
}: {
  axis: TileDirection;
  onResizeRatio: (ratio: number) => void;
}) {
  const rafId = useRef<number | null>(null);
  const draggingRef = useRef(false);
  const cleanupDragRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return () => {
      cleanupDragRef.current?.();
    };
  }, []);

  const beginDrag = (handle: HTMLElement, pointerId?: number) => {
    if (draggingRef.current) return;
    const container = handle.parentElement;
    if (!container) return;
    draggingRef.current = true;
    if (pointerId !== undefined && typeof handle.setPointerCapture === "function") {
      try {
        handle.setPointerCapture(pointerId);
      } catch {
        // Synthetic pointer events without an active pointer ID may throw.
      }
    }
    setPanelDragActive(true, axis === "row" ? "vertical" : "horizontal");

    let cachedRect = container.getBoundingClientRect();
    const refreshRect = () => {
      cachedRect = container.getBoundingClientRect();
    };
    const ratioFor = (clientX: number, clientY: number): number => {
      const rect = cachedRect.width > 0 || cachedRect.height > 0 ? cachedRect : container.getBoundingClientRect();
      const raw =
        axis === "row"
          ? (clientX - rect.left) / rect.width
          : (clientY - rect.top) / rect.height;
      if (!Number.isFinite(raw)) return 0.5;
      return Math.min(0.98, Math.max(0.02, raw));
    };

    let lastX = 0;
    let lastY = 0;
    let lastRatio = 0.5;
    let moved = false;

    const writeLiveRatio = (ratio: number) => {
      const previous = handle.previousElementSibling;
      const next = handle.nextElementSibling;
      if (!(previous instanceof HTMLElement) || !(next instanceof HTMLElement)) {
        return;
      }

      if (previous.classList.contains("lens-tiled-rail")) {
        previous.style.flex = `0 0 ${ratio * 100}%`;
        return;
      }
      if (next.classList.contains("lens-tiled-side")) {
        next.style.flex = `0 0 ${(1 - ratio) * 100}%`;
        return;
      }
      if (next.classList.contains("lens-tiled-dock")) {
        next.style.flex = `0 0 ${(1 - ratio) * 100}%`;
        return;
      }

      previous.style.flex = `${ratio} 1 0%`;
      next.style.flex = `${1 - ratio} 1 0%`;
    };

    const onMove = (moveEvent: PointerEvent | MouseEvent) => {
      if (moveEvent.buttons === 0) {
        onUp();
        return;
      }
      lastX = moveEvent.clientX;
      lastY = moveEvent.clientY;
      moved = true;
      if (rafId.current != null) return;
      rafId.current = window.requestAnimationFrame(() => {
        rafId.current = null;
        lastRatio = ratioFor(lastX, lastY);
        writeLiveRatio(lastRatio);
      });
    };

    const teardownDrag = () => {
      if (!draggingRef.current) return false;
      draggingRef.current = false;
      cleanupDragRef.current = null;
      if (
        pointerId !== undefined &&
        typeof handle.hasPointerCapture === "function" &&
        handle.hasPointerCapture(pointerId)
      ) {
        try {
          handle.releasePointerCapture(pointerId);
        } catch {
          // Ignore release failures when detached mid-drag.
        }
      }
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      window.removeEventListener("resize", refreshRect);
      setPanelDragActive(false, axis === "row" ? "vertical" : "horizontal");
      if (rafId.current != null) {
        window.cancelAnimationFrame(rafId.current);
        rafId.current = null;
      }
      return true;
    };

    const onUp = () => {
      if (!teardownDrag()) return;
      // Flush the final position synchronously so a release always commits the
      // last drag location (also makes the resize deterministic under test).
      if (moved) {
        lastRatio = ratioFor(lastX, lastY);
        writeLiveRatio(lastRatio);
        onResizeRatio(lastRatio);
      }
    };

    cleanupDragRef.current = () => {
      teardownDrag();
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    window.addEventListener("resize", refreshRect);
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    beginDrag(event.currentTarget, event.pointerId);
  };

  const handleMouseDown = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    beginDrag(event.currentTarget);
  };

  return (
    <div
      className={`lens-tile-split-handle lens-tile-split-handle-${axis}`}
      role="separator"
      aria-orientation={axis === "row" ? "vertical" : "horizontal"}
      tabIndex={0}
      onPointerDown={handlePointerDown}
      onMouseDown={handleMouseDown}
    />
  );
}
