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
// generic renderer over LayoutPort. This is the DEFAULT workbench path; the
// legacy slot renderer is retained only as opt-out compatibility (?tiling=0).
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

/**
 * Whether the tiled workbench render path is selected. Tiling is the DEFAULT;
 * the legacy slot renderer is opt-out via `?tiling=0` or `lens:tiling=0`.
 */
export function isTiledWorkbenchEnabled(): boolean {
  if (typeof window === "undefined") return true;
  try {
    const params = new URLSearchParams(window.location.search);
    const q = params.get("tiling");
    if (q === "0") return false;
    if (q === "1") return true;
    return window.localStorage.getItem("lens:tiling") !== "0";
  } catch {
    return true;
  }
}
