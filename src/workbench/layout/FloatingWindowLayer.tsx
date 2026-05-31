import type { CSSProperties, PointerEvent as ReactPointerEvent } from "react";
import type { PaneResolver } from "@/ports/WindowPort";
import { WindowFrame } from "@/design/patterns";
import { Button, IconButton } from "@/design/primitives";
import type {
  FloatingWindow,
  WindowBounds,
  WorkbenchPane,
  WorkbenchSlotId,
} from "@/workbench/protocol";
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
    <div className="pointer-events-none absolute inset-0 z-50">
      {floatingWindows.map((floatingWindow) => {
        const pane = floatingPanes.find((item) => item.id === floatingWindow.paneId);
        if (!pane || floatingWindow.state === "minimized") return null;
        return (
          <WindowFrame
            className="pointer-events-auto absolute overflow-hidden"
            key={floatingWindow.id}
            onMouseDown={() => onFocusWindow(floatingWindow.id)}
            style={floatingWindowStyle(floatingWindow)}
          >
            <div
              className="flex min-h-9 cursor-move items-center gap-2 border-b border-border px-3 text-xs text-muted-foreground"
              onPointerDown={(event) =>
                startFloatingDrag({
                  event,
                  floatingWindow,
                  onFocusWindow,
                  onMoveWindow,
                })
              }
            >
              <span className="min-w-0 flex-1 truncate">{floatingWindow.title}</span>
              <FloatingWindowControls
                floatingWindow={floatingWindow}
                onCloseWindow={onCloseWindow}
                onDockWindow={onDockWindow}
                onMaximizeWindow={onMaximizeWindow}
                onMinimizeWindow={onMinimizeWindow}
                pane={pane}
              />
            </div>
            <div className="min-h-0 min-w-0 overflow-hidden">
              {resolvePane(pane)}
            </div>
          </WindowFrame>
        );
      })}
      {minimizedWindows.length > 0 ? (
        <div className="pointer-events-auto absolute bottom-3 left-3 flex max-w-[calc(100%-1.5rem)] flex-wrap gap-2">
          {minimizedWindows.map((floatingWindow) => (
            <Button
              className="h-7 min-h-7 max-w-48 justify-start truncate px-2 text-xs"
              key={floatingWindow.id}
              onClick={() => onFocusWindow(floatingWindow.id)}
              title={`Restore ${floatingWindow.title}`}
              variant="ghost"
            >
              <span className="truncate">{floatingWindow.title}</span>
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
    <div className="flex shrink-0 items-center gap-1">
      <IconButton
        aria-label={`Dock ${floatingWindow.title}`}
        className="h-6 min-h-6 w-6 min-w-6 text-muted-foreground"
        onClick={(event) => {
          event.stopPropagation();
          onDockWindow(floatingWindow.id, pane.slot);
        }}
        title={`Dock ${floatingWindow.title}`}
        variant="ghost"
      >
        <CornerDownLeft className="size-3" />
      </IconButton>
      <IconButton
        aria-label={`Minimize ${floatingWindow.title}`}
        className="h-6 min-h-6 w-6 min-w-6 text-muted-foreground"
        onClick={(event) => {
          event.stopPropagation();
          onMinimizeWindow(floatingWindow.id);
        }}
        title={`Minimize ${floatingWindow.title}`}
        variant="ghost"
      >
        <Minimize2 className="size-3" />
      </IconButton>
      <IconButton
        aria-label={`Maximize ${floatingWindow.title}`}
        className="h-6 min-h-6 w-6 min-w-6 text-muted-foreground"
        onClick={(event) => {
          event.stopPropagation();
          onMaximizeWindow(floatingWindow.id);
        }}
        title={`Maximize ${floatingWindow.title}`}
        variant="ghost"
      >
        <Maximize2 className="size-3" />
      </IconButton>
      <IconButton
        aria-label={`Close ${floatingWindow.title}`}
        className="h-6 min-h-6 w-6 min-w-6 text-muted-foreground"
        onClick={(event) => {
          event.stopPropagation();
          onCloseWindow(floatingWindow.id);
        }}
        title={`Close ${floatingWindow.title}`}
        variant="ghost"
      >
        <X className="size-3" />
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
