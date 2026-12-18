/**
 * A pop-out's own slim rail (T-1806, re-ported from T-910 story 4, popout-v5 frame B): "This window" lists the
 * window's tabs (click focuses one) and the foot's "Main window" row brings the main
 * window forward. The rail is navigation, never a pane: tabs cannot be dropped on it.
 * Only window types that have one draw it: a window holding a chat does; a file-only
 * pop-out does not (windowHasRail).
 */
import { AppWindow } from "lucide-react";
import type { DragEvent } from "react";
import type { LayoutPort } from "@/ports";
import { Button } from "@/ui/design/primitives";
import { notifySurfaceOpenRequested } from "@/stores/workbench/layout/surfaceReveal";
import { MAIN_WINDOW_ID } from "@/stores/workbench/windows/osWindows";
import { SurfaceMark } from "@/ui/workbench/frame/SurfaceMark";
import { tabPlacementKindOf, windowTabIds, type WorkbenchLayoutState } from "@/ui/workbench/protocol";
import "./windowRail.css";

/** A window's rail is set by what the window is for: a window holding a chat has one. */
export function windowHasRail(state: WorkbenchLayoutState): boolean {
  return windowTabIds(state).some((id) => {
    const surface = state.surfaces[id];
    return surface ? tabPlacementKindOf(surface) === "chat" : false;
  });
}

/** The rail refuses every drop: it is navigation, not a place tabs live. */
function refuseDrop(event: DragEvent<HTMLElement>) {
  event.dataTransfer.dropEffect = "none";
}

export function WindowRail({ port }: { port: LayoutPort }) {
  const state = port.state;
  const tabs = windowTabIds(state)
    .map((id) => state.surfaces[id])
    .filter((surface): surface is NonNullable<typeof surface> => Boolean(surface));
  const select = (surfaceId: string) => {
    notifySurfaceOpenRequested({ surfaceId });
    port.focusSurface(surfaceId);
  };
  return (
    <nav
      className="lens-window-rail"
      aria-label="This window"
      data-window-rail=""
      onDragOver={refuseDrop}
      onDrop={(event) => event.stopPropagation()}
    >
      <div className="lens-window-rail-head">
        <span>This window</span>
        <span className="lens-window-rail-count">{tabs.length}</span>
      </div>
      <div className="lens-window-rail-list" role="list">
        {tabs.map((surface) => (
          <Button
            key={surface.id}
            type="button"
            variant="ghost"
            size="xs"
            role="listitem"
            className="lens-window-rail-row"
            data-active={surface.id === state.activeSurfaceId ? "true" : "false"}
            data-window-rail-tab={surface.id}
            title={surface.title}
            onClick={() => select(surface.id)}
          >
            <SurfaceMark surface={surface} />
            <span className="lens-window-rail-title">{surface.title}</span>
          </Button>
        ))}
      </div>
      <div className="lens-window-rail-foot">
        <Button
          type="button"
          variant="ghost"
          size="xs"
          className="lens-window-rail-row"
          data-window-rail-main=""
          title="Bring the main window forward"
          onClick={() => void window.lensElectron?.focusWindow?.(MAIN_WINDOW_ID)}
        >
          <AppWindow aria-hidden="true" />
          <span className="lens-window-rail-title">Main window</span>
        </Button>
      </div>
    </nav>
  );
}
