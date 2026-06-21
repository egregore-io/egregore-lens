import {
  useRef,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { PanelRight, PanelTop, X } from "lucide-react";
import type { LayoutPort } from "@/ports";
import {
  LENS_CONTRACT_HEADER_INSET_VAR,
  type WorkbenchChromeContract,
} from "@/ui/workbench/contracts";
import type {
  FloatingOverlay,
  SurfaceInstance,
  WindowBounds,
} from "@/ui/workbench/protocol";
import { clampFloatingOrigin } from "./floatingDrag";
import type { RenderSurface } from "./TiledRegion";

// Renders floating overlays that REFERENCE surfaces. Overlays are not tile
// trees; closing one closes only the overlay, and docking re-inserts the
// surface through LayoutPort. See 05-floating-and-native.md.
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
  const drag = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    base: WindowBounds;
  } | null>(null);

  const onPointerDown = (event: ReactPointerEvent<HTMLElement>) => {
    if (event.button !== 0) return;
    // A drag must never start from the titlebar action buttons.
    if ((event.target as HTMLElement).closest("button")) return;
    event.preventDefault();
    port.focusFloatingSurface(overlay.id);
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      base: overlay.bounds,
    };
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLElement>) => {
    const state = drag.current;
    if (!state || event.pointerId !== state.pointerId) return;
    const next = clampFloatingOrigin(
      {
        x: state.base.x + (event.clientX - state.startX),
        y: state.base.y + (event.clientY - state.startY),
      },
      state.base.width,
      { width: window.innerWidth, height: window.innerHeight },
    );
    port.moveFloatingOverlay(overlay.id, { ...state.base, ...next });
  };

  const endDrag = (event: ReactPointerEvent<HTMLElement>) => {
    const state = drag.current;
    if (!state || event.pointerId !== state.pointerId) return;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    drag.current = null;
  };

  return (
    <section
      className="lens-floating-surface"
      data-floating-overlay={overlay.id}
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
    >
      <header
        className="lens-floating-surface-bar"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
      >
        <span className="lens-floating-surface-title">{surface.title}</span>
        <div className="lens-floating-surface-actions">
          <button
            type="button"
            className="lens-tile-frame-action"
            title="Dock back to main"
            aria-label={`Dock ${surface.title} back to main`}
            onClick={() => port.dockFloatingSurface(overlay.id, "main")}
          >
            <PanelTop className="lens-layout-action-icon" />
          </button>
          <button
            type="button"
            className="lens-tile-frame-action"
            title="Dock to right"
            aria-label={`Dock ${surface.title} to right`}
            onClick={() => port.dockFloatingSurface(overlay.id, "right")}
          >
            <PanelRight className="lens-layout-action-icon" />
          </button>
          <button
            type="button"
            className="lens-tile-frame-action lens-tile-frame-action-close"
            title="Close floating surface"
            aria-label={`Close ${surface.title}`}
            onClick={() => port.closeFloatingSurface(overlay.id)}
          >
            <X className="lens-layout-action-icon" />
          </button>
        </div>
      </header>
      <div className="lens-floating-surface-body">
        {renderSurface(surface, {
          frame: "floating",
          header: chrome.header,
          regionId: surface.regionAffinity,
          safeAreaClassName: chrome.header.safeAreaClassName,
        })}
      </div>
    </section>
  );
}

function floatingChromeStyleVars(
  chrome: WorkbenchChromeContract,
): Record<string, string> {
  return {
    [LENS_CONTRACT_HEADER_INSET_VAR]: chrome.header.insetBlockStart,
  };
}
