import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import type { TileDirection } from "@/ui/workbench/protocol";
import { setPanelDragActive } from "@/ui/workbench/routing/panelDragSignals";
import { edgeMoved } from "./edgeMoves";
import { holdPanes } from "./heldPanes";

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
  onDoubleClick,
  grip,
}: {
  axis: TileDirection;
  /** `false` refuses the new ratio: both sides go back to where they were. */
  onResizeRatio: (ratio: number) => void | false;
  onDoubleClick?: () => void;
  /** Shows where to take hold, also at rest. */
  grip?: boolean;
}) {
  const handleRef = useRef<HTMLDivElement | null>(null);
  const rafId = useRef<number | null>(null);
  const draggingRef = useRef(false);
  const cleanupDragRef = useRef<(() => void) | null>(null);
  const [valueNow, setValueNow] = useState(50);

  const readCurrentRatio = useCallback((handle: HTMLElement): number => {
    const container = handle.parentElement;
    if (!container) return 0.5;
    const prevEl = handle.previousElementSibling;
    const rect = container.getBoundingClientRect();
    const handleRect = handle.getBoundingClientRect();
    const mirrored = Boolean(
      axis === "row" &&
        prevEl instanceof HTMLElement &&
        prevEl.classList.contains("lens-tiled-rail") &&
        prevEl.getBoundingClientRect().left > handleRect.left,
    );
    if (axis === "row" && rect.width > 0) {
      const raw = (handleRect.left - rect.left) / rect.width;
      return Math.min(0.98, Math.max(0.02, mirrored ? 1 - raw : raw));
    }
    if (axis === "column" && rect.height > 0) {
      return Math.min(0.98, Math.max(0.02, (handleRect.top - rect.top) / rect.height));
    }
    return 0.5;
  }, [axis]);

  const syncValueNow = useCallback(() => {
    const handle = handleRef.current;
    if (!handle) return;
    const next = Math.round(readCurrentRatio(handle) * 100);
    setValueNow((prev) => (prev === next ? prev : next));
  }, [readCurrentRatio]);

  useEffect(() => {
    const handle = handleRef.current;
    const container = handle?.parentElement;
    if (!handle || !container) return;
    syncValueNow();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(syncValueNow);
    observer.observe(container);
    if (handle.previousElementSibling) observer.observe(handle.previousElementSibling);
    if (handle.nextElementSibling) observer.observe(handle.nextElementSibling);
    return () => observer.disconnect();
  }, [syncValueNow]);

  useEffect(() => {
    return () => {
      cleanupDragRef.current?.();
    };
  }, []);

  const beginDrag = (
    handle: HTMLElement,
    pointerId?: number,
    initialX?: number,
    initialY?: number,
  ) => {
    if (draggingRef.current) return;
    const container = handle.parentElement;
    if (!container) return;
    draggingRef.current = true;
    const previousSibling = handle.previousElementSibling;
    const nextSibling = handle.nextElementSibling;
    const prevEl = previousSibling instanceof HTMLElement ? previousSibling : null;
    const nextEl = nextSibling instanceof HTMLElement ? nextSibling : null;
    const prevFlex = prevEl ? prevEl.style.flex : "";
    const nextFlex = nextEl ? nextEl.style.flex : "";

    if (pointerId !== undefined && typeof handle.setPointerCapture === "function") {
      try {
        handle.setPointerCapture(pointerId);
      } catch {
        // Synthetic pointer events without an active pointer ID may throw.
      }
    }
    const isRegionEdge = Boolean(
      prevEl?.classList.contains("lens-tiled-rail") ||
        nextEl?.classList.contains("lens-tiled-side") ||
        nextEl?.classList.contains("lens-tiled-dock"),
    );
    const notifyEdgeMoved = (moving: boolean) => {
      // Only region edges (rail/side/dock) change --rail-panel-width-px /
      // --side-panel-width-px or the shared outer plate outline on every frame.
      // Inner chat splits leave those outer edges unchanged, so only notify
      // "draw" once on release/cancel to avoid forcing full-page reflow per frame.
      if (isRegionEdge) edgeMoved();
      else if (!moving) edgeMoved("draw");
    };

    // Read container geometry BEFORE setPanelDragActive mutates global state/DOM.
    let cachedRect = container.getBoundingClientRect();
    // A theme may put the rail on the right: then its share grows to the left.
    const mirrored = Boolean(prevEl?.classList.contains("lens-tiled-rail") && prevEl.getBoundingClientRect().left > handle.getBoundingClientRect().left);
    setPanelDragActive(true, axis === "row" ? "vertical" : "horizontal");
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
      return Math.min(0.98, Math.max(0.02, mirrored ? 1 - raw : raw));
    };

    const startX = typeof initialX === "number" && Number.isFinite(initialX) ? initialX : 0;
    const startY = typeof initialY === "number" && Number.isFinite(initialY) ? initialY : 0;
    let lastX = startX;
    let lastY = startY;
    let lastRatio = 0.5;
    // The page beside the center can be anything, and as heavy: it is laid out once, at the end.
    const held = axis === "row" && prevEl && nextEl?.classList.contains("lens-tiled-side") ? holdPanes(handle, prevEl, nextEl) : null;
    let moved = false;

    const isWrongPointer = (event: Event): boolean => {
      if (pointerId === undefined) return false;
      const eventPointerId = (event as Partial<PointerEvent>).pointerId;
      return typeof eventPointerId === "number" && eventPointerId !== pointerId;
    };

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
      if (isWrongPointer(moveEvent)) return;
      if (moveEvent.buttons === 0) {
        onRelease(moveEvent);
        return;
      }
      if (Number.isFinite(moveEvent.clientX)) lastX = moveEvent.clientX;
      if (Number.isFinite(moveEvent.clientY)) lastY = moveEvent.clientY;
      moved = true;
      if (rafId.current != null) return;
      rafId.current = window.requestAnimationFrame(() => {
        rafId.current = null;
        lastRatio = ratioFor(lastX, lastY);
        if (held) {
          held.to(cachedRect.left + lastRatio * cachedRect.width);
          edgeMoved("draw");
          return;
        }
        writeLiveRatio(lastRatio);
        notifyEdgeMoved(true);
      });
    };

    const teardownDrag = (notifyEnd = true) => {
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
      window.removeEventListener("pointerup", onRelease);
      window.removeEventListener("pointercancel", onCancel);
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onRelease);
      window.removeEventListener("resize", refreshRect);
      window.removeEventListener("blur", onWindowBlur);
      handle.removeEventListener("lostpointercapture", onCancel);
      if (rafId.current != null) {
        window.cancelAnimationFrame(rafId.current);
        rafId.current = null;
      }
      if (notifyEnd) {
        setPanelDragActive(false, axis === "row" ? "vertical" : "horizontal");
      }
      return true;
    };

    const onRelease = (event?: PointerEvent | MouseEvent) => {
      if (event && isWrongPointer(event)) return;
      if (!teardownDrag(false)) return;
      held?.end();
      const releaseX =
        event && typeof event.clientX === "number" && Number.isFinite(event.clientX)
          ? event.clientX
          : lastX;
      const releaseY =
        event && typeof event.clientY === "number" && Number.isFinite(event.clientY)
          ? event.clientY
          : lastY;
      // Flush the final position BEFORE clearing panel drag so deferred
      // ResizeObservers never measure twice (old ratio then final ratio).
      if (moved || releaseX !== startX || releaseY !== startY) {
        const finalRatio = ratioFor(releaseX, releaseY);
        lastRatio = finalRatio;
        writeLiveRatio(finalRatio);
        if (onResizeRatio(finalRatio) === false) {
          if (prevEl) prevEl.style.flex = prevFlex;
          if (nextEl) nextEl.style.flex = nextFlex;
        }
        window.requestAnimationFrame(syncValueNow);
        notifyEdgeMoved(false);
      }
      setPanelDragActive(false, axis === "row" ? "vertical" : "horizontal");
    };

    const onCancel = (event?: Event) => {
      if (event && isWrongPointer(event)) return;
      if (!teardownDrag()) return;
      held?.end();
      if (prevEl) prevEl.style.flex = prevFlex;
      if (nextEl) nextEl.style.flex = nextFlex;
      notifyEdgeMoved(false);
    };

    const onWindowBlur = () => {
      onCancel();
    };

    cleanupDragRef.current = () => {
      onCancel();
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onRelease);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onRelease);
    window.addEventListener("resize", refreshRect);
    window.addEventListener("blur", onWindowBlur);
    handle.addEventListener("lostpointercapture", onCancel);
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    beginDrag(event.currentTarget, event.pointerId, event.clientX, event.clientY);
  };

  const handleMouseDown = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    beginDrag(event.currentTarget, undefined, event.clientX, event.clientY);
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === "Enter" && onDoubleClick) {
      event.preventDefault();
      event.stopPropagation();
      onDoubleClick();
      return;
    }
    const decreaseKey = axis === "row" ? "ArrowLeft" : "ArrowUp";
    const increaseKey = axis === "row" ? "ArrowRight" : "ArrowDown";
    if (
      event.key !== decreaseKey &&
      event.key !== increaseKey &&
      event.key !== "Home" &&
      event.key !== "End"
    ) {
      return;
    }
    const handle = event.currentTarget;
    const container = handle.parentElement;
    if (!container) return;
    const prevEl = handle.previousElementSibling;
    const handleRect = handle.getBoundingClientRect();
    const mirrored = Boolean(
      axis === "row" &&
        prevEl instanceof HTMLElement &&
        prevEl.classList.contains("lens-tiled-rail") &&
        prevEl.getBoundingClientRect().left > handleRect.left,
    );
    const current = readCurrentRatio(handle);
    const step = event.shiftKey ? 0.1 : 0.05;
    const dir = event.key === increaseKey ? 1 : -1;
    const next =
      event.key === "Home"
        ? 0.2
        : event.key === "End"
          ? 0.8
          : Math.round(Math.min(0.98, Math.max(0.02, current + (mirrored ? -dir : dir) * step)) * 1000) / 1000;
    event.preventDefault();
    event.stopPropagation();
    onResizeRatio(next);
    window.requestAnimationFrame(syncValueNow);
  };

  return (
    <div
      ref={handleRef}
      className={`lens-tile-split-handle lens-tile-split-handle-${axis}`}
      data-grip={grip ? "" : undefined}
      role="separator"
      aria-label={axis === "row" ? "Resize horizontal panes" : "Resize vertical panes"}
      aria-orientation={axis === "row" ? "vertical" : "horizontal"}
      aria-valuemin={2}
      aria-valuemax={98}
      aria-valuenow={valueNow}
      tabIndex={0}
      onKeyDown={handleKeyDown}
      onPointerDown={handlePointerDown}
      onMouseDown={handleMouseDown}
      onDoubleClick={onDoubleClick}
    />
  );
}
