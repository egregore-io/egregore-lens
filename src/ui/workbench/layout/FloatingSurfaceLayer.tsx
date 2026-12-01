import {
  useCallback,
  useEffect,
  useRef,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import type { LayoutPort } from "@/ports";
import { SurfaceFrame } from "@/ui/workbench/frame/SurfaceFrame";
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
import { clampFloatingOrigin, clampFullyVisible } from "./floatingDrag";
import { setFloatingDragActive } from "@/ui/workbench/routing/panelDragSignals";
import type { RenderSurface } from "./TiledRegion";

// Renders floating overlays that REFERENCE surfaces. Overlays are not tile
// trees. A popped-out surface wears the same frame as everywhere, with one
// control: close, which puts it back where it came from (Owner 2026-11-25:
// "pop out simply pops out"; no dock control). Esc does the same.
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
        const surface = port.state.surfaces[overlay.ref.surfaceId];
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

  useEffect(() => {
    return () => {
      cancelDrag();
    };
  }, [cancelDrag, overlay.id]);

  useEffect(() => {
    if (overlay.state !== "normal") {
      cancelDrag();
    }
  }, [cancelDrag, overlay.id, overlay.state]);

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
    // A drag must never start from the titlebar action buttons.
    if ((event.target as HTMLElement).closest("button")) return;
    if (drag.current) return;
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

  // Esc inside the popped-out surface puts it back, like its close.
  const onKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    const origin = surface.regionAffinity === "left" ? "main" : surface.regionAffinity;
    event.preventDefault();
    port.dockFloatingSurface(overlay.id, origin);
  };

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
      onMouseDownCapture={() => port.focusFloatingSurface(overlay.id)}
      onKeyDown={onKeyDown}
      rowProps={{
        className: "lens-floating-surface-bar",
        onPointerDown,
        onPointerMove,
        onPointerUp: endDrag,
        onPointerCancel: onCancelDrag,
        onLostPointerCapture: onCancelDrag,
      }}
      bodyClassName="lens-floating-surface-body"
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
