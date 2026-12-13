import {
  useCallback,
  useEffect,
  useRef,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from "react";
import type { LayoutPort } from "@/ports";
import { SurfaceFrame } from "@/ui/workbench/frame/SurfaceFrame";
import { surfaceForDisplay } from "@/ui/workbench/surfaces/surfaceForDisplay";
import { SurfaceMark } from "@/ui/workbench/frame/SurfaceMark";
import { surfaceFramePolicyFor } from "@/ui/workbench/frame/surfaceFrameLayout";
import {
  LENS_CONTRACT_HEADER_INSET_VAR,
  type WorkbenchChromeContract,
} from "@/ui/workbench/contracts";
import type {
  FloatingOverlay,
  SurfaceInstance,
  WindowBounds,
} from "@/ui/workbench/protocol";
import {
  clampFloatingOrigin,
  clampFullyVisible,
  clampResizedBounds,
  type ResizeEdge,
} from "./floatingDrag";
import { bindFloatingEscapeDismissal } from "@/ui/workbench/overlays/escapeCoordinator";
import { getActiveViewSlotLocks } from "@/stores/workbench/layout/viewSlotLocks";
import { setFloatingDragActive } from "@/ui/workbench/routing/panelDragSignals";
import type { RenderSurface } from "./TiledRegion";

const RESIZE_EDGES: readonly ResizeEdge[] = [
  "n",
  "s",
  "e",
  "w",
  "ne",
  "nw",
  "se",
  "sw",
];

// Renders floating overlays that REFERENCE surfaces. Overlays are not tile
// trees. A floating surface wears the ONE SurfaceFrame with move, 8-dir resize,
// z-order focus, Esc dismissal, and snap-docking into left/right/center/bottom.
export function FloatingSurfaceLayer({
  chrome,
  port,
  renderSurface,
}: {
  chrome: WorkbenchChromeContract;
  port: LayoutPort;
  renderSurface: RenderSurface;
}) {
  const overlays = port.state.floating;
  if (overlays.length === 0) return null;
  return (
    <div className="lens-floating-surface-layer">
      {overlays.map((overlay) => {
        const surface = surfaceForDisplay(port.state.surfaces[overlay.ref.surfaceId]);
        if (!surface) return null;
        return (
          <FloatingWindow
            key={overlay.id}
            overlay={overlay}
            surface={surface}
            chrome={chrome}
            port={port}
            renderSurface={renderSurface}
          />
        );
      })}
    </div>
  );
}

function FloatingWindow({
  chrome,
  overlay,
  surface,
  port,
  renderSurface,
}: {
  chrome: WorkbenchChromeContract;
  overlay: FloatingOverlay;
  surface: SurfaceInstance;
  port: LayoutPort;
  renderSurface: RenderSurface;
}) {
  // One pointer-capture drag implementation: pointer events unify mouse/touch/
  // pen, and capturing the pointer on pointerdown means move/up keep firing on
  // THIS element even when the cursor leaves it — no document-level listeners.
  // T-648: Drag mutates GPU transform: translate3d(...) inside rAF and commits
  // layout bounds ONCE on pointerup/pointercancel so moving a floating panel
  // causes zero per-pixel LayoutPortContext re-renders or left/top reflows.
  const drag = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    lastX: number;
    lastY: number;
    moved: boolean;
    base: WindowBounds;
    barEl: HTMLElement;
    frameEl: HTMLElement | null;
    rafId: number | null;
    onWindowBlur: () => void;
  } | null>(null);

  const resize = useRef<{
    pointerId: number;
    edge: ResizeEdge;
    startX: number;
    startY: number;
    lastX: number;
    lastY: number;
    moved: boolean;
    base: WindowBounds;
    handleEl: HTMLElement;
    frameEl: HTMLElement | null;
    rafId: number | null;
    onWindowBlur: () => void;
  } | null>(null);

  const cancelDrag = useCallback(() => {
    const active = drag.current;
    if (!active) return null;
    drag.current = null;
    window.removeEventListener("blur", active.onWindowBlur);
    if (
      typeof active.barEl.hasPointerCapture === "function" &&
      active.barEl.hasPointerCapture(active.pointerId)
    ) {
      try {
        active.barEl.releasePointerCapture(active.pointerId);
      } catch {
        // Ignore release failures when detached mid-drag.
      }
    }
    if (active.rafId != null) {
      window.cancelAnimationFrame(active.rafId);
      active.rafId = null;
    }
    if (active.frameEl) {
      active.frameEl.style.transform = "";
      active.frameEl.style.willChange = "";
    }
    setFloatingDragActive(false);
    return active;
  }, []);

  const cancelResize = useCallback((restoreBase = true) => {
    const active = resize.current;
    if (!active) return null;
    resize.current = null;
    window.removeEventListener("blur", active.onWindowBlur);
    if (
      typeof active.handleEl.hasPointerCapture === "function" &&
      active.handleEl.hasPointerCapture(active.pointerId)
    ) {
      try {
        active.handleEl.releasePointerCapture(active.pointerId);
      } catch {
        // Ignore release failures when detached mid-resize.
      }
    }
    if (active.rafId != null) {
      window.cancelAnimationFrame(active.rafId);
      active.rafId = null;
    }
    if (active.frameEl) {
      active.frameEl.style.willChange = "";
      if (restoreBase) {
        active.frameEl.style.left = `${active.base.x}px`;
        active.frameEl.style.top = `${active.base.y}px`;
        active.frameEl.style.width = `${active.base.width}px`;
        active.frameEl.style.height = `${active.base.height}px`;
      }
    }
    setFloatingDragActive(false);
    return active;
  }, []);

  useEffect(() => {
    return () => {
      cancelDrag();
      cancelResize(false);
    };
  }, [cancelDrag, cancelResize, overlay.id]);

  useEffect(() => {
    if (overlay.state !== "normal") {
      cancelDrag();
      cancelResize();
    }
  }, [cancelDrag, cancelResize, overlay.id, overlay.state]);

  // A float may be PARKED partially off-left mid-session (clampFloatingOrigin
  // keeps only an 80px grab strip), and that position persists. But it must
  // never REAPPEAR parked: on mount (layout rehydration) and whenever a new
  // surface is opened into this overlay, snap the window fully on screen —
  // otherwise the restored content renders clipped past the viewport edge.
  useEffect(() => {
    const clamped = clampFullyVisible(overlay.bounds, {
      width: window.innerWidth,
      height: window.innerHeight,
    });
    if (
      clamped.x !== overlay.bounds.x ||
      clamped.y !== overlay.bounds.y ||
      clamped.width !== overlay.bounds.width ||
      clamped.height !== overlay.bounds.height
    ) {
      port.moveFloatingOverlay(overlay.id, { ...overlay.bounds, ...clamped });
    }
    // Re-clamp only when the overlay's CONTENT changes, not on every move —
    // dragging must stay free to park off-left.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [overlay.id, overlay.ref.surfaceId]);

  const onPointerDown = (event: ReactPointerEvent<HTMLElement>) => {
    if (event.button !== 0) return;
    // A drag must never start from interactive controls in the titlebar.
    if (
      (event.target as HTMLElement).closest(
        'button, a, input, select, textarea, [role="button"], [role="menuitem"]',
      )
    ) {
      return;
    }
    if (drag.current || resize.current) return;
    event.preventDefault();
    port.focusFloatingSurface(overlay.id);
    const barEl = event.currentTarget;
    if (typeof barEl.setPointerCapture === "function") {
      try {
        barEl.setPointerCapture(event.pointerId);
      } catch {
        // Synthetic pointer events without an active pointer ID may throw.
      }
    }
    const frameEl = barEl.closest<HTMLElement>(
      "[data-floating-overlay]",
    );
    if (frameEl) {
      frameEl.style.willChange = "transform";
    }
    const onWindowBlur = () => {
      cancelDrag();
    };
    window.addEventListener("blur", onWindowBlur);
    setFloatingDragActive(true);
    drag.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      lastX: event.clientX,
      lastY: event.clientY,
      moved: false,
      base: overlay.bounds,
      barEl,
      frameEl,
      rafId: null,
      onWindowBlur,
    };
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLElement>) => {
    const state = drag.current;
    if (!state || event.pointerId !== state.pointerId) return;
    if (Number.isFinite(event.clientX)) state.lastX = event.clientX;
    if (Number.isFinite(event.clientY)) state.lastY = event.clientY;
    state.moved = true;
    if (state.rafId != null) return;
    state.rafId = window.requestAnimationFrame(() => {
      const live = drag.current;
      if (!live) return;
      live.rafId = null;
      const next = clampFloatingOrigin(
        {
          x: live.base.x + (live.lastX - live.startX),
          y: live.base.y + (live.lastY - live.startY),
        },
        live.base.width,
        { width: window.innerWidth, height: window.innerHeight },
      );
      if (live.frameEl && Number.isFinite(next.x) && Number.isFinite(next.y)) {
        live.frameEl.style.transform = `translate3d(${next.x - live.base.x}px, ${next.y - live.base.y}px, 0)`;
      }
    });
  };

  const endDrag = (event: ReactPointerEvent<HTMLElement>) => {
    const state = drag.current;
    if (!state || event.pointerId !== state.pointerId) return;
    const releaseX = Number.isFinite(event.clientX) ? event.clientX : state.lastX;
    const releaseY = Number.isFinite(event.clientY) ? event.clientY : state.lastY;
    const active = cancelDrag();
    if (!active) return;
    if (active.moved || releaseX !== active.startX || releaseY !== active.startY) {
      const next = clampFloatingOrigin(
        {
          x: active.base.x + (releaseX - active.startX),
          y: active.base.y + (releaseY - active.startY),
        },
        active.base.width,
        { width: window.innerWidth, height: window.innerHeight },
      );
      if (
        Number.isFinite(next.x) &&
        Number.isFinite(next.y) &&
        (next.x !== active.base.x || next.y !== active.base.y)
      ) {
        port.moveFloatingOverlay(overlay.id, { ...active.base, ...next });
      }
    }
  };

  const onCancelDrag = (event: ReactPointerEvent<HTMLElement>) => {
    const state = drag.current;
    if (!state) return;
    if (
      typeof event.pointerId === "number" &&
      event.pointerId !== state.pointerId
    ) {
      return;
    }
    cancelDrag();
  };

  const onResizePointerDown = (
    event: ReactPointerEvent<HTMLElement>,
    edge: ResizeEdge,
  ) => {
    if (event.button !== 0) return;
    if (resize.current || drag.current) return;
    event.preventDefault();
    event.stopPropagation();
    port.focusFloatingSurface(overlay.id);
    const handleEl = event.currentTarget;
    if (typeof handleEl.setPointerCapture === "function") {
      try {
        handleEl.setPointerCapture(event.pointerId);
      } catch {
        // Synthetic pointer events without an active pointer ID may throw.
      }
    }
    const frameEl = handleEl.closest<HTMLElement>("[data-floating-overlay]");
    if (frameEl) {
      frameEl.style.willChange = "left, top, width, height";
    }
    const onWindowBlur = () => {
      cancelResize();
    };
    window.addEventListener("blur", onWindowBlur);
    setFloatingDragActive(true);
    resize.current = {
      pointerId: event.pointerId,
      edge,
      startX: event.clientX,
      startY: event.clientY,
      lastX: event.clientX,
      lastY: event.clientY,
      moved: false,
      base: overlay.bounds,
      handleEl,
      frameEl,
      rafId: null,
      onWindowBlur,
    };
  };

  const onResizePointerMove = (event: ReactPointerEvent<HTMLElement>) => {
    const state = resize.current;
    if (!state || event.pointerId !== state.pointerId) return;
    if (Number.isFinite(event.clientX)) state.lastX = event.clientX;
    if (Number.isFinite(event.clientY)) state.lastY = event.clientY;
    state.moved = true;
    if (state.rafId != null) return;
    state.rafId = window.requestAnimationFrame(() => {
      const live = resize.current;
      if (!live) return;
      live.rafId = null;
      const next = clampResizedBounds(
        live.base,
        live.edge,
        live.lastX - live.startX,
        live.lastY - live.startY,
        { width: window.innerWidth, height: window.innerHeight },
      );
      if (live.frameEl) {
        live.frameEl.style.left = `${next.x}px`;
        live.frameEl.style.top = `${next.y}px`;
        live.frameEl.style.width = `${next.width}px`;
        live.frameEl.style.height = `${next.height}px`;
      }
    });
  };

  const endResize = (event: ReactPointerEvent<HTMLElement>) => {
    const state = resize.current;
    if (!state || event.pointerId !== state.pointerId) return;
    const releaseX = Number.isFinite(event.clientX) ? event.clientX : state.lastX;
    const releaseY = Number.isFinite(event.clientY) ? event.clientY : state.lastY;
    const active = cancelResize(false);
    if (!active) return;
    if (active.moved || releaseX !== active.startX || releaseY !== active.startY) {
      const next = clampResizedBounds(
        active.base,
        active.edge,
        releaseX - active.startX,
        releaseY - active.startY,
        { width: window.innerWidth, height: window.innerHeight },
      );
      if (
        next.x !== active.base.x ||
        next.y !== active.base.y ||
        next.width !== active.base.width ||
        next.height !== active.base.height
      ) {
        port.moveFloatingOverlay(overlay.id, next);
        return;
      }
    }
    if (active.frameEl) {
      active.frameEl.style.left = `${active.base.x}px`;
      active.frameEl.style.top = `${active.base.y}px`;
      active.frameEl.style.width = `${active.base.width}px`;
      active.frameEl.style.height = `${active.base.height}px`;
    }
  };

  const onCancelResize = (event: ReactPointerEvent<HTMLElement>) => {
    const state = resize.current;
    if (!state) return;
    if (
      typeof event.pointerId === "number" &&
      event.pointerId !== state.pointerId
    ) {
      return;
    }
    cancelResize();
  };

  const dismissFloating = useCallback(() => {
    if (overlay.returnTo === null) {
      if (surface.closePolicy !== "locked") {
        port.closeFloatingSurface(overlay.id);
      }
      return;
    }
    const origin =
      overlay.returnTo?.region ??
      (surface.regionAffinity === "left" ? "main" : surface.regionAffinity);
    if (
      origin !== "main" &&
      getActiveViewSlotLocks()[origin]?.mode === "locked-closed"
    ) {
      if (surface.closePolicy !== "locked") {
        port.closeFloatingSurface(overlay.id);
      }
      return;
    }
    port.dockFloatingSurface(overlay.id, origin);
  }, [
    overlay.id,
    overlay.returnTo,
    port,
    surface.closePolicy,
    surface.regionAffinity,
  ]);

  const dismissRef = useRef(dismissFloating);
  dismissRef.current = dismissFloating;

  useEffect(
    () => bindFloatingEscapeDismissal(() => dismissRef.current(), overlay.zIndex),
    [overlay.zIndex],
  );

  const resizeHandles = RESIZE_EDGES.map((edge) => (
    <div
      key={edge}
      aria-hidden="true"
      className={`lens-floating-resize-handle lens-floating-resize-handle-${edge}`}
      data-floating-resize-handle={edge}
      onPointerDown={(event) => onResizePointerDown(event, edge)}
      onPointerMove={onResizePointerMove}
      onPointerUp={endResize}
      onPointerCancel={onCancelResize}
      onLostPointerCapture={onCancelResize}
    />
  ));

  return (
    <SurfaceFrame
      frameKey={surface.id}
      placement="overlay"
      title={surface.title}
      defaultMark={<SurfaceMark surface={surface} />}
      generalAlwaysVisible
      policy={(decl) =>
        surfaceFramePolicyFor({ port, surface, placement: "overlay", decl })
      }
      className="lens-floating-surface"
      data-floating-overlay={overlay.id}
      data-current-pane={port.state.activeSurfaceId === surface.id || undefined}
      tabIndex={-1}
      data-surface-id={surface.id}
      style={{
        ...(floatingChromeStyleVars(chrome) as CSSProperties),
        left: overlay.bounds.x,
        top: overlay.bounds.y,
        width: overlay.bounds.width,
        height: overlay.bounds.height,
        // Per-overlay focus order WITHIN the capping layer
        // (.lens-floating-surface-layer), which fixes the whole layer at the
        // shared floating plane. A focused floating surface rises above its
        // siblings without the layer escaping above other floating windows.
        zIndex: overlay.zIndex,
      }}
      onPointerDownCapture={() => port.focusFloatingSurface(overlay.id)}
      onMouseDownCapture={() => port.focusFloatingSurface(overlay.id)}
      rowProps={{
        className: "lens-floating-surface-bar",
        onPointerDown,
        onPointerMove,
        onPointerUp: endDrag,
        onPointerCancel: onCancelDrag,
        onLostPointerCapture: onCancelDrag,
      }}
      bodyClassName="lens-floating-surface-body"
      frameOverlay={resizeHandles}
    >
      {renderSurface(surface, {
        frame: "floating",
        header: chrome.header,
        regionId: surface.regionAffinity,
        safeAreaClassName: chrome.header.safeAreaClassName,
      })}
    </SurfaceFrame>
  );
}

function floatingChromeStyleVars(
  chrome: WorkbenchChromeContract,
): Record<string, string> {
  return {
    [LENS_CONTRACT_HEADER_INSET_VAR]: chrome.header.insetBlockStart,
  };
}
