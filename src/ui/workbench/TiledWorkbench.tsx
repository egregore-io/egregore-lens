import { useEffect } from "react";
import { useLayoutPort } from "@/stores/workbench/layout";
import { useWindowPort } from "@/stores/workbench/windows";
import { usePaneResolver } from "@/ui/workbench/routing";
import { TiledLayout, WorkbenchSlot } from "@/ui/workbench/layout";
import {
  registerDefaultSurfaces,
  resolveSurface,
} from "@/ui/workbench/surfaces";
import type { SurfaceInstance } from "@/ui/workbench/protocol";

// The tiling multiplexer render path. Left stays a rail (the existing left slot)
// reused inside the shared TiledLayout; main/right/bottom render through the
// generic renderer over LayoutPort.
export function TiledWorkbench() {
  const port = useLayoutPort();
  const windows = useWindowPort();
  const resolvePane = usePaneResolver();

  useEffect(() => {
    registerDefaultSurfaces();
  }, []);

  const renderSurface = (surface: SurfaceInstance) =>
    resolveSurface(surface, surface.id === port.state.activeSurfaceId);

  const leftRail = (
    <WorkbenchSlot
      activePaneId={windows.activePaneId}
      onClosePane={windows.closePane}
      onFocusPane={windows.focusPane}
      panes={windows.slots.left}
      resolvePane={resolvePane}
      slot="left"
    />
  );

  return <TiledLayout port={port} renderSurface={renderSurface} leftRail={leftRail} />;
}
