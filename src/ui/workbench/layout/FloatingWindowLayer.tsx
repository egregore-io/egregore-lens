import type { CSSProperties, PointerEvent as ReactPointerEvent } from "react";
import type { PaneResolver } from "@/ports";
import { WindowFrame } from "@/ui/design/patterns";
import { Button, IconButton } from "@/ui/design/primitives";
import type {
  FloatingWindow,
  WindowBounds,
  WorkbenchPane,
  WorkbenchSlotId,
} from "@/ui/workbench/protocol";
import { CornerDownLeft, Maximize2, Minimize2, X } from "lucide-react";

export type FloatingWindowLayerProps = {
  floatingPanes: WorkbenchPane[];
  floatingWindows: FloatingWindow[];
  onCloseWindow: (windowId: string) => void;
  onDockWindow: (windowId: string, slot: WorkbenchSlotId) => void;
  onFocusWindow: (windowId: string) => void;
  onMaximizeWindow: (windowId: string) => void;
  onMinimizeWindow: (windowId: string) => void;
  onMoveWindow: (windowId: string, bounds: WindowBounds) => void;
  resolvePane: PaneResolver;
};

export function FloatingWindowLayer({
  floatingPanes,
  floatingWindows,
  onCloseWindow,
  onDockWindow,
  onFocusWindow,
  onMaximizeWindow,
  onMinimizeWindow,
  onMoveWindow,
  resolvePane,
}: FloatingWindowLayerProps) {
  const minimizedWindows = floatingWindows.filter(
    (floatingWindow) => floatingWindow.state === "minimized",
  );
  return (
    <div className="lens-layout-floating-layer">
      {floatingWindows.map((floatingWindow) => {
        const pane = floatingPanes.find((item) => item.id === floatingWindow.paneId);
        if (!pane || floatingWindow.state === "minimized") return null;
        return (
          <WindowFrame
            className="lens-layout-floating-window"
            key={floatingWindow.id}
            onMouseDown={() => onFocusWindow(floatingWindow.id)}
            style={floatingWindowStyle(floatingWindow)}
          >
            <div
              className="lens-layout-floating-titlebar u-row u-gap-2"
              onPointerDown={(event) =>
                startFloatingDrag({
                  event,
                  floatingWindow,
                  onFocusWindow,
                  onMoveWindow,
                })
              }
            >
              <span className="u-min-w-0 u-flex-1 u-truncate">{floatingWindow.title}</span>
              <FloatingWindowControls
                floatingWindow={floatingWindow}
                onCloseWindow={onCloseWindow}
                onDockWindow={onDockWindow}
                onMaximizeWindow={onMaximizeWindow}
                onMinimizeWindow={onMinimizeWindow}
                pane={pane}
              />
            </div>
            <div className="lens-layout-floating-body u-min-h-0 u-min-w-0">
              {resolvePane(pane)}
            </div>
          </WindowFrame>
        );
      })}
      {minimizedWindows.length > 0 ? (
        <div className="lens-layout-minimized-strip u-wrap u-gap-2">
          {minimizedWindows.map((floatingWindow) => (
            <Button
              className="lens-layout-minimized-button"
              key={floatingWindow.id}
              onClick={() => onFocusWindow(floatingWindow.id)}
              title={`Restore ${floatingWindow.title}`}
              variant="ghost"
            >
              <span className="u-truncate">{floatingWindow.title}</span>
            </Button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function FloatingWindowControls({
  floatingWindow,
  onCloseWindow,
  onDockWindow,
  onMaximizeWindow,
  onMinimizeWindow,
  pane,
}: {
  floatingWindow: FloatingWindow;
  onCloseWindow: (windowId: string) => void;
  onDockWindow: (windowId: string, slot: WorkbenchSlotId) => void;
  onMaximizeWindow: (windowId: string) => void;
  onMinimizeWindow: (windowId: string) => void;
  pane: WorkbenchPane;
}) {
  return (
    <div className="u-row u-shrink-0 u-gap-1">
      <IconButton
        aria-label={`Dock ${floatingWindow.title}`}
        className="lens-layout-chrome-button"
        onClick={(event) => {
          event.stopPropagation();
          onDockWindow(floatingWindow.id, pane.slot);
        }}
        title={`Dock ${floatingWindow.title}`}
        variant="ghost"
      >
        <CornerDownLeft className="lens-layout-control-icon" />
      </IconButton>
      <IconButton
        aria-label={`Minimize ${floatingWindow.title}`}
        className="lens-layout-chrome-button"
        onClick={(event) => {
          event.stopPropagation();
          onMinimizeWindow(floatingWindow.id);
        }}
        title={`Minimize ${floatingWindow.title}`}
        variant="ghost"
      >
        <Minimize2 className="lens-layout-control-icon" />
      </IconButton>
      <IconButton
        aria-label={`Maximize ${floatingWindow.title}`}
        className="lens-layout-chrome-button"
        onClick={(event) => {
          event.stopPropagation();
          onMaximizeWindow(floatingWindow.id);
        }}
        title={`Maximize ${floatingWindow.title}`}
        variant="ghost"
      >
        <Maximize2 className="lens-layout-control-icon" />
      </IconButton>
      <IconButton
        aria-label={`Close ${floatingWindow.title}`}
        className="lens-layout-chrome-button"
        onClick={(event) => {
          event.stopPropagation();
          onCloseWindow(floatingWindow.id);
        }}
        title={`Close ${floatingWindow.title}`}
        variant="ghost"
      >
        <X className="lens-layout-control-icon" />
      </IconButton>
    </div>
  );
}

function floatingWindowStyle(floatingWindow: FloatingWindow): CSSProperties {
  if (floatingWindow.state === "maximized") {
    return {
      height: "calc(100% - 24px)",
      left: 12,
      top: 12,
      width: "calc(100% - 24px)",
      zIndex: floatingWindow.zIndex,
    };
  }
  return {
    height: floatingWindow.bounds.height,
    left: floatingWindow.bounds.x,
    top: floatingWindow.bounds.y,
    width: floatingWindow.bounds.width,
    zIndex: floatingWindow.zIndex,
  };
}

function startFloatingDrag({
  event,
  floatingWindow,
  onFocusWindow,
  onMoveWindow,
}: {
  event: ReactPointerEvent<HTMLElement>;
  floatingWindow: FloatingWindow;
  onFocusWindow: (windowId: string) => void;
  onMoveWindow: (windowId: string, bounds: WindowBounds) => void;
}) {
  if (event.button !== 0 || floatingWindow.state === "maximized") return;
  const target = event.target;
  if (target instanceof HTMLElement && target.closest("button")) return;
  event.preventDefault();
  onFocusWindow(floatingWindow.id);
  const startX = event.clientX;
  const startY = event.clientY;
  const initial = floatingWindow.bounds;
  const pointerId = event.pointerId;
  event.currentTarget.setPointerCapture(pointerId);

  const handleMove = (moveEvent: PointerEvent) => {
    if (moveEvent.pointerId !== pointerId) return;
    const next = clampBounds({
      ...initial,
      x: initial.x + moveEvent.clientX - startX,
      y: initial.y + moveEvent.clientY - startY,
    });
    onMoveWindow(floatingWindow.id, next);
  };

  const handleUp = (upEvent: PointerEvent) => {
    if (upEvent.pointerId !== pointerId) return;
    globalThis.window.removeEventListener("pointermove", handleMove);
    globalThis.window.removeEventListener("pointerup", handleUp);
  };

  globalThis.window.addEventListener("pointermove", handleMove);
  globalThis.window.addEventListener("pointerup", handleUp);
}

function clampBounds(bounds: WindowBounds): WindowBounds {
  if (typeof globalThis.window === "undefined") return bounds;
  const maxX = Math.max(0, globalThis.window.innerWidth - bounds.width);
  const maxY = Math.max(0, globalThis.window.innerHeight - bounds.height);
  return {
    ...bounds,
    x: Math.max(0, Math.min(bounds.x, maxX)),
    y: Math.max(0, Math.min(bounds.y, maxY)),
  };
}
