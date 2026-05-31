import type { CSSProperties } from "react";
import type { PaneResolver } from "@/ports/WindowPort";
import { WindowFrame } from "@/design/patterns";
import type { FloatingWindow, WorkbenchPane } from "@/workbench/protocol";

export type FloatingWindowLayerProps = {
  floatingPanes: WorkbenchPane[];
  floatingWindows: FloatingWindow[];
  onFocusWindow: (windowId: string) => void;
  resolvePane: PaneResolver;
};

export function FloatingWindowLayer({
  floatingPanes,
  floatingWindows,
  onFocusWindow,
  resolvePane,
}: FloatingWindowLayerProps) {
  return (
    <div className="pointer-events-none absolute inset-0 z-50">
      {floatingWindows.map((window) => {
        const pane = floatingPanes.find((item) => item.id === window.paneId);
        if (!pane || window.state === "minimized") return null;
        return (
          <WindowFrame
            className="pointer-events-auto absolute overflow-hidden"
            key={window.id}
            onMouseDown={() => onFocusWindow(window.id)}
            style={floatingWindowStyle(window)}
          >
            <div className="flex min-h-9 items-center border-b border-border px-3 text-xs text-muted-foreground">
              <span className="min-w-0 truncate">{window.title}</span>
            </div>
            <div className="min-h-0 min-w-0 overflow-hidden">
              {resolvePane(pane)}
            </div>
          </WindowFrame>
        );
      })}
    </div>
  );
}

function floatingWindowStyle(window: FloatingWindow): CSSProperties {
  return {
    height: window.bounds.height,
    left: window.bounds.x,
    top: window.bounds.y,
    width: window.bounds.width,
    zIndex: window.zIndex,
  };
}
