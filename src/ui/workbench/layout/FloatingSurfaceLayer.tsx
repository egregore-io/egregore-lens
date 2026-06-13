import {
  useRef,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { PanelRight, PanelTop, X } from "lucide-react";
import type { LayoutPort } from "@/ports";
import {
  LENS_CONTRACT_HEADER_INSET_VAR,
  type WorkbenchChromeContract,
} from "@/ui/workbench/contracts";
import type { FloatingOverlay, SurfaceInstance } from "@/ui/workbench/protocol";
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
    <>
      {overlays.map((overlay) => {
        if (overlay.ref.type !== "surface") return null;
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
    </>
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
  const dragging = useRef(false);

  const startDrag = (event: ReactMouseEvent<HTMLElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    port.focusFloatingSurface(overlay.id);
    dragging.current = true;
    const startX = event.clientX;
    const startY = event.clientY;
    const base = overlay.bounds;

    const onMove = (moveEvent: MouseEvent) => {
      if (moveEvent.buttons === 0) {
        onUp();
        return;
      }
      port.moveFloatingOverlay(overlay.id, {
        ...base,
        x: base.x + (moveEvent.clientX - startX),
        y: base.y + (moveEvent.clientY - startY),
      });
    };
    const onUp = () => {
      dragging.current = false;
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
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
        zIndex: overlay.zIndex,
      }}
      onMouseDownCapture={() => port.focusFloatingSurface(overlay.id)}
    >
      <header className="lens-floating-surface-bar" onMouseDown={startDrag}>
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
