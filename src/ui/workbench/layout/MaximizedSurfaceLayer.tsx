import type { LayoutPort } from "@/ports";
import {
  buildChromeContract,
  regionChromeForWorkbenchChrome,
  type WorkbenchChromeContract,
} from "@/ui/workbench/contracts";
import { isTileLeaf } from "@/ui/workbench/protocol";

import { TileFrame } from "./TileFrame";
import type { RenderSurface } from "./TiledRegion";

// Overlay that renders the single expanded (maximized) surface above the
// tiled layout. Expand is a layout MODE: the underlying region tree is
// untouched. The frame is the same one every placement wears; its expand
// control reads "Restore" here, from the same action list.
export function MaximizedSurfaceLayer({
  chrome,
  port,
  renderSurface,
}: {
  chrome?: WorkbenchChromeContract;
  port: LayoutPort;
  renderSurface: RenderSurface;
}) {
  const maximized = port.state.maximized;
  if (!maximized) return null;
  const surface = port.state.surfaces[maximized.surfaceId];
  if (!surface) return null;
  const resolvedChrome = chrome ?? buildChromeContract({ layout: port.state });
  const regionChrome = regionChromeForWorkbenchChrome(
    resolvedChrome,
    maximized.regionId,
    "tile-frame",
  );
  const mainTree = port.state.regions.main.tree;
  const placement =
    maximized.regionId === "right"
      ? "rail"
      : maximized.regionId === "main" && mainTree && isTileLeaf(mainTree)
        ? "main"
        : "split";
  return (
    <div className="lens-tile-maximized-layer" data-region={maximized.regionId}>
      <TileFrame
        chrome={regionChrome}
        surface={surface}
        active
        regionId={maximized.regionId}
        placement={placement}
        port={port}
        // A lone main surface keeps its row in the app header seat.
        seat={placement === "main" ? "header" : "tile"}
        expanded
        onFocus={() => port.focusSurface(surface.id)}
      >
        {renderSurface(surface, {
          frame: "tile",
          header: resolvedChrome.header,
          regionId: maximized.regionId,
          safeAreaClassName: regionChrome.safeAreaClassName,
        })}
      </TileFrame>
    </div>
  );
}
