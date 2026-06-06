import type { LayoutPort } from "@/ports";
import { TileFrame } from "./TileFrame";
import type { RenderSurface } from "./TiledRegion";

// Overlay that renders the single maximized surface above the tiled layout.
// Maximize is a layout MODE: the underlying region tree is untouched, and the
// frame's close affordance restores (un-maximizes) rather than destroying it.
export function MaximizedSurfaceLayer({
  port,
  renderSurface,
}: {
  port: LayoutPort;
  renderSurface: RenderSurface;
}) {
  const maximized = port.state.maximized;
  if (!maximized) return null;
  const surface = port.state.surfaces[maximized.surfaceId];
  if (!surface) return null;
  return (
    <div className="lens-tile-maximized-layer" data-region={maximized.regionId}>
      <TileFrame
        surface={surface}
        active
        compactChrome={maximized.regionId === "right"}
        onFocus={() => port.focusSurface(surface.id)}
        onClose={() => port.restoreMaximizedSurface()}
        onOpenNativeWindow={() =>
          void port.openNativeSurfaceWindow({ surfaceId: surface.id })
        }
        onRestore={() => port.restoreMaximizedSurface()}
        onSplit={() => {
          /* splitting is disabled while maximized */
        }}
      >
        {renderSurface(surface)}
      </TileFrame>
    </div>
  );
}
