import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent,
  type RefObject,
} from "react";
import {
  ReviewCardDragContext,
  type ReviewCardDragContextValue,
} from "./reviewCardDragContext";
import {
  clampCardPosition,
  clampPlacementToBounds,
  computeBesideMarkCardPosition,
  computeMinimizedPinPosition,
  type CardPlacement,
  type Point2D,
  type RectBounds,
  type Size2D,
} from "./reviewCardPosition";
import {
  setRememberedReviewCardPosition,
  useRememberedReviewCardPosition,
} from "./reviewCardPositionStore";
import type { ReviewAnchor, ReviewCanvasRenderProps } from "./reviewTypes";

const STAGE_EDGE_PAD = 12;
const DEFAULT_CARD_WIDTH = 300;
const DEFAULT_CARD_HEIGHT = 220;
const DEFAULT_PIN_SIZE: Size2D = { width: 96, height: 28 };
const MIN_DRAG_COMMIT_PX = 3;

export interface FloatingCardSlotProps {
  stageRef: RefObject<HTMLDivElement | null>;
  scrollRef: RefObject<HTMLDivElement | null>;
  positionKey: string;
  activeCardKey: string;
  count: number;
  displayWidth: number;
  zoom: number;
  minimized: boolean;
  detached: boolean;
  targetPage: number | null;
  missingPage?: number;
  anchor: ReviewAnchor | null;
  sheetDimensions: { width: number; height: number };
  jumpSeq: number;
  card: ReviewCanvasRenderProps["card"];
  pageSelector?: (page: number) => string;
  edgePad?: number;
}

const defaultPageSelector = (page: number) => `[data-review-page="${page}"]`;

export function ReviewFloatingCardSlot({
  stageRef,
  scrollRef,
  positionKey,
  activeCardKey,
  count,
  displayWidth,
  zoom,
  minimized,
  detached,
  targetPage,
  missingPage,
  anchor,
  sheetDimensions,
  jumpSeq,
  card,
  pageSelector = defaultPageSelector,
  edgePad = STAGE_EDGE_PAD,
}: FloatingCardSlotProps) {
  const slotRef = useRef<HTMLDivElement>(null);
  const rememberedPos = useRememberedReviewCardPosition(positionKey);
  const [placement, setPlacement] = useState<CardPlacement>({
    x: edgePad,
    y: edgePad,
  });
  const currentPosRef = useRef<Point2D>({
    x: edgePad,
    y: edgePad,
  });
  const unconstrainedSizeRef = useRef<Size2D>({
    width: DEFAULT_CARD_WIDTH,
    height: DEFAULT_CARD_HEIGHT,
  });
  const [isDragging, setIsDragging] = useState(false);

  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    lastX: number;
    lastY: number;
    base: Point2D;
    handleEl: HTMLElement;
    slotEl: HTMLElement;
    rafId: number | null;
    onWindowBlur: () => void;
  } | null>(null);

  const cancelDrag = useCallback(() => {
    const active = dragRef.current;
    if (!active) return null;
    dragRef.current = null;
    window.removeEventListener("blur", active.onWindowBlur);
    if (
      typeof active.handleEl.hasPointerCapture === "function" &&
      active.handleEl.hasPointerCapture(active.pointerId)
    ) {
      try {
        active.handleEl.releasePointerCapture(active.pointerId);
      } catch {
        // Ignore release failures when detached mid-drag.
      }
    }
    if (active.rafId != null) {
      window.cancelAnimationFrame(active.rafId);
      active.rafId = null;
    }
    active.slotEl.style.transform = "";
    active.slotEl.style.willChange = "";
    setIsDragging(false);
    return active;
  }, []);

  useEffect(() => {
    return () => {
      cancelDrag();
    };
  }, [cancelDrag]);

  useEffect(() => {
    cancelDrag();
  }, [cancelDrag, minimized, positionKey, activeCardKey]);

  const measureGeometry = useCallback(() => {
    const stageEl = stageRef.current;
    const scrollEl = scrollRef.current;
    const slotEl = slotRef.current;
    const stageRect = stageEl?.getBoundingClientRect();
    const scrollRect = scrollEl?.getBoundingClientRect();
    const thumbsOffset = count > 1 ? 64 : 0;
    const aspectRatio =
      sheetDimensions.height / Math.max(1, sheetDimensions.width);
    const fallbackPaneW = Math.max(displayWidth + 44, 720);
    const fallbackPaneH = Math.max(
      560,
      Math.round(displayWidth * aspectRatio) + 44,
    );

    const hasMeasuredPane = Boolean(
      scrollRect && scrollRect.width > 0 && scrollRect.height > 0,
    );
    const originX = hasMeasuredPane
      ? stageRect && stageRect.width > 0
        ? stageRect.left
        : scrollRect!.left
      : 0;
    const originY = hasMeasuredPane
      ? stageRect && stageRect.height > 0
        ? stageRect.top
        : scrollRect!.top
      : 0;

    const bounds: RectBounds = hasMeasuredPane
      ? (() => {
          const left = scrollRect!.left - originX + edgePad;
          const top = scrollRect!.top - originY + edgePad;
          return {
            left,
            top,
            right: Math.max(left, scrollRect!.right - originX - edgePad),
            bottom: Math.max(top, scrollRect!.bottom - originY - edgePad),
          };
        })()
      : {
          left: thumbsOffset + edgePad,
          top: edgePad,
          right: thumbsOffset + fallbackPaneW - edgePad,
          bottom: fallbackPaneH - edgePad,
        };

    let sheetRect: RectBounds | null = null;
    if (!detached && targetPage !== null) {
      const sheetEl = scrollEl?.querySelector<HTMLElement>(
        pageSelector(targetPage),
      );
      const rawSheet = sheetEl?.getBoundingClientRect();
      if (rawSheet && rawSheet.width > 0 && rawSheet.height > 0) {
        sheetRect = {
          left: rawSheet.left - originX,
          top: rawSheet.top - originY,
          right: rawSheet.right - originX,
          bottom: rawSheet.bottom - originY,
        };
      } else {
        const sheetW = Math.max(1, displayWidth);
        const sheetH = Math.max(1, sheetW * aspectRatio);
        const sheetLeft =
          thumbsOffset + Math.max(22, (fallbackPaneW - sheetW) / 2);
        const sheetTop = 22;
        sheetRect = {
          left: sheetLeft,
          top: sheetTop,
          right: sheetLeft + sheetW,
          bottom: sheetTop + sheetH,
        };
      }
    }

    const markRect: RectBounds | null =
      sheetRect && anchor
        ? (() => {
            const sheetW = sheetRect.right - sheetRect.left;
            const sheetH = sheetRect.bottom - sheetRect.top;
            return {
              left: sheetRect.left + anchor.x * sheetW,
              top: sheetRect.top + anchor.y * sheetH,
              right: sheetRect.left + (anchor.x + anchor.width) * sheetW,
              bottom: sheetRect.top + (anchor.y + anchor.height) * sheetH,
            };
          })()
        : null;

    const rawSlot = slotEl?.getBoundingClientRect();
    const hasMeasuredSlot = Boolean(
      rawSlot && rawSlot.width > 0 && rawSlot.height > 0,
    );
    const paneInnerW = Math.max(0, bounds.right - bounds.left);
    const fallbackCardW = Math.min(
      DEFAULT_CARD_WIDTH,
      paneInnerW || DEFAULT_CARD_WIDTH,
    );

    if (minimized) {
      const pinSize: Size2D = hasMeasuredSlot
        ? { width: rawSlot!.width, height: rawSlot!.height }
        : DEFAULT_PIN_SIZE;
      return {
        bounds,
        sheetRect,
        markRect,
        liveSlotSize: pinSize,
        desiredCardSize: pinSize,
      };
    }

    const liveSlotSize: Size2D = hasMeasuredSlot
      ? { width: rawSlot!.width, height: rawSlot!.height }
      : { width: fallbackCardW, height: DEFAULT_CARD_HEIGHT };

    if (hasMeasuredSlot) {
      const appliedMaxW = parseFloat(slotEl?.style.maxWidth ?? "");
      const appliedMaxH = parseFloat(slotEl?.style.maxHeight ?? "");
      if (
        !Number.isFinite(appliedMaxW) ||
        rawSlot!.width < appliedMaxW - 1 ||
        rawSlot!.width > unconstrainedSizeRef.current.width + 1
      ) {
        unconstrainedSizeRef.current.width = rawSlot!.width;
      }
      if (
        !Number.isFinite(appliedMaxH) ||
        rawSlot!.height < appliedMaxH - 1 ||
        rawSlot!.height > unconstrainedSizeRef.current.height + 1
      ) {
        unconstrainedSizeRef.current.height = rawSlot!.height;
      }
    } else {
      unconstrainedSizeRef.current = {
        width: fallbackCardW,
        height: DEFAULT_CARD_HEIGHT,
      };
    }

    const desiredCardSize: Size2D = {
      width: Math.min(
        DEFAULT_CARD_WIDTH,
        unconstrainedSizeRef.current.width || fallbackCardW,
        paneInnerW || DEFAULT_CARD_WIDTH,
      ),
      height: unconstrainedSizeRef.current.height || DEFAULT_CARD_HEIGHT,
    };

    return {
      bounds,
      sheetRect,
      markRect,
      liveSlotSize,
      desiredCardSize,
    };
  }, [
    stageRef,
    scrollRef,
    count,
    displayWidth,
    sheetDimensions.width,
    sheetDimensions.height,
    detached,
    targetPage,
    anchor,
    minimized,
    pageSelector,
    edgePad,
  ]);

  const measureGeometryRef = useRef(measureGeometry);
  measureGeometryRef.current = measureGeometry;

  const updatePlacement = useCallback(() => {
    if (dragRef.current) return;
    const { bounds, sheetRect, markRect, liveSlotSize, desiredCardSize } =
      measureGeometryRef.current();

    let next: CardPlacement;
    if (minimized) {
      next = computeMinimizedPinPosition({
        bounds,
        markRect,
        pinSize: liveSlotSize,
        gap: 8,
      });
    } else if (rememberedPos) {
      next = clampPlacementToBounds(rememberedPos, bounds, liveSlotSize);
    } else if (detached || !markRect) {
      next = clampPlacementToBounds(
        { x: bounds.right - desiredCardSize.width, y: bounds.top },
        bounds,
        desiredCardSize,
      );
    } else {
      next = computeBesideMarkCardPosition({
        bounds,
        markRect,
        sheetRect,
        cardSize: desiredCardSize,
        gap: 12,
      });
    }

    currentPosRef.current = { x: next.x, y: next.y };
    setPlacement((prev) =>
      prev.x === next.x &&
      prev.y === next.y &&
      prev.maxWidth === next.maxWidth &&
      prev.maxHeight === next.maxHeight
        ? prev
        : next,
    );
  }, [minimized, rememberedPos, detached]);

  useLayoutEffect(() => {
    updatePlacement();
  }, [
    updatePlacement,
    positionKey,
    displayWidth,
    zoom,
    targetPage,
    anchor,
    jumpSeq,
    count,
  ]);

  useEffect(() => {
    const scrollEl = scrollRef.current;
    const stageEl = stageRef.current;
    const slotEl = slotRef.current;
    let rafId: number | null = null;
    const schedule = () => {
      if (rafId != null) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        updatePlacement();
      });
    };

    const onScroll = () => {
      // Remembered expanded cards stay steady at the user's chosen stage position.
      if (rememberedPos && !minimized) return;
      schedule();
    };

    scrollEl?.addEventListener("scroll", onScroll, { passive: true });
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(schedule);
      if (stageEl) observer.observe(stageEl);
      if (scrollEl) observer.observe(scrollEl);
      if (slotEl) observer.observe(slotEl);
      if (!detached && targetPage !== null) {
        const sheetEl = scrollEl?.querySelector<HTMLElement>(
          pageSelector(targetPage),
        );
        if (sheetEl) observer.observe(sheetEl);
      }
    }
    return () => {
      scrollEl?.removeEventListener("scroll", onScroll);
      observer?.disconnect();
      if (rafId != null) window.cancelAnimationFrame(rafId);
    };
  }, [
    scrollRef,
    stageRef,
    updatePlacement,
    rememberedPos,
    minimized,
    detached,
    targetPage,
    pageSelector,
  ]);

  const onPointerDown = useCallback(
    (event: PointerEvent<HTMLElement>) => {
      if (event.button !== 0) return;
      const targetEl =
        event.target instanceof Element
          ? event.target
          : ((event.target as Node | null)?.parentElement ?? null);
      if (
        targetEl?.closest("button, input, textarea, select, a, [role='button']")
      ) {
        return;
      }
      if (dragRef.current || minimized) return;
      const slotEl = slotRef.current;
      if (!slotEl) return;
      event.preventDefault();
      const handleEl = event.currentTarget;
      if (typeof handleEl.setPointerCapture === "function") {
        try {
          handleEl.setPointerCapture(event.pointerId);
        } catch {
          // Synthetic pointer events without an active pointer ID may throw.
        }
      }
      slotEl.style.willChange = "transform";
      const onWindowBlur = () => {
        cancelDrag();
      };
      window.addEventListener("blur", onWindowBlur);
      setIsDragging(true);
      const startX = Number.isFinite(event.clientX) ? event.clientX : 0;
      const startY = Number.isFinite(event.clientY) ? event.clientY : 0;
      dragRef.current = {
        pointerId: event.pointerId,
        startX,
        startY,
        lastX: startX,
        lastY: startY,
        base: { ...currentPosRef.current },
        handleEl,
        slotEl,
        rafId: null,
        onWindowBlur,
      };
    },
    [cancelDrag, minimized],
  );

  const onPointerMove = useCallback((event: PointerEvent<HTMLElement>) => {
    const state = dragRef.current;
    if (!state || event.pointerId !== state.pointerId) return;
    if (Number.isFinite(event.clientX)) state.lastX = event.clientX;
    if (Number.isFinite(event.clientY)) state.lastY = event.clientY;
    if (state.rafId != null) return;
    state.rafId = window.requestAnimationFrame(() => {
      const live = dragRef.current;
      if (!live) return;
      live.rafId = null;
      const { bounds, liveSlotSize } = measureGeometryRef.current();
      const next = clampCardPosition(
        {
          x: live.base.x + (live.lastX - live.startX),
          y: live.base.y + (live.lastY - live.startY),
        },
        bounds,
        liveSlotSize,
      );
      if (Number.isFinite(next.x) && Number.isFinite(next.y)) {
        live.slotEl.style.transform = `translate3d(${next.x - live.base.x}px, ${next.y - live.base.y}px, 0)`;
      }
    });
  }, []);

  const onPointerUp = useCallback(
    (event: PointerEvent<HTMLElement>) => {
      const state = dragRef.current;
      if (!state || event.pointerId !== state.pointerId) return;
      const releaseX = Number.isFinite(event.clientX)
        ? event.clientX
        : state.lastX;
      const releaseY = Number.isFinite(event.clientY)
        ? event.clientY
        : state.lastY;
      const active = cancelDrag();
      if (!active) return;
      if (
        Math.hypot(releaseX - active.startX, releaseY - active.startY) <
        MIN_DRAG_COMMIT_PX
      ) {
        return;
      }
      const { bounds, liveSlotSize } = measureGeometryRef.current();
      const next = clampPlacementToBounds(
        {
          x: active.base.x + (releaseX - active.startX),
          y: active.base.y + (releaseY - active.startY),
        },
        bounds,
        liveSlotSize,
      );
      if (Number.isFinite(next.x) && Number.isFinite(next.y)) {
        const point: Point2D = { x: next.x, y: next.y };
        currentPosRef.current = point;
        setPlacement(next);
        setRememberedReviewCardPosition(positionKey, point);
      }
    },
    [cancelDrag, positionKey],
  );

  const onCancelPointer = useCallback(
    (event: PointerEvent<HTMLElement>) => {
      const state = dragRef.current;
      if (!state) return;
      if (
        typeof event.pointerId === "number" &&
        event.pointerId !== state.pointerId
      ) {
        return;
      }
      cancelDrag();
    },
    [cancelDrag],
  );

  const dragContextValue = useMemo<ReviewCardDragContextValue>(
    () => ({
      draggable: !minimized,
      dragging: isDragging,
      handleProps: {
        onPointerDown,
        onPointerMove,
        onPointerUp,
        onPointerCancel: onCancelPointer,
        onLostPointerCapture: onCancelPointer,
      },
    }),
    [
      minimized,
      isDragging,
      onPointerDown,
      onPointerMove,
      onPointerUp,
      onCancelPointer,
    ],
  );

  return (
    <div
      ref={slotRef}
      className="review-floating-card-slot"
      data-missing-page={detached ? missingPage : undefined}
      data-review-card-page={!detached && targetPage !== null ? targetPage : undefined}
      data-minimized={minimized ? "true" : "false"}
      style={{
        left: placement.x,
        top: placement.y,
        maxWidth: !minimized ? placement.maxWidth : undefined,
        maxHeight: !minimized ? placement.maxHeight : undefined,
      }}
    >
      <ReviewCardDragContext.Provider value={dragContextValue}>
        {card}
      </ReviewCardDragContext.Provider>
    </div>
  );
}
