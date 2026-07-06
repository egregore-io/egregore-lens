import type { CSSProperties, ReactNode } from "react";
import type { LayoutPort } from "@/ports";
import {
  buildWindowPlacementContract,
  type RegionChromeContract,
  type SurfaceContract,
  type WorkbenchHeaderChrome,
} from "@/ui/workbench/contracts";
import {
  isTileLeaf,
  surfaceOpenInputFromInstance,
  type RegionId,
  type SurfaceInstance,
  type TileNode,
} from "@/ui/workbench/protocol";
import { applyWindowPlacement } from "../protocol/applyWindowPlacement";

import { SplitHandle } from "./SplitHandle";
import { TileFrame } from "./TileFrame";
import "./tiling.css";

export type SurfaceRenderContext = {
  frame: SurfaceContract["chrome"]["frame"];
  header: WorkbenchHeaderChrome;
  regionId: RegionId;
  safeAreaClassName: string;
};

/** Feature-agnostic surface renderer, injected by the surface registry. */
export type RenderSurface = (
  surface: SurfaceInstance,
  context: SurfaceRenderContext,
) => ReactNode;

/** The surface's current on-screen size, so a detached window opens at the
 *  same w x h the tile had. DOM-measured at click time; undefined when the
 *  frame isn't mounted (the native window then uses its default size). */
function measureSurfaceBounds(
  surfaceId: string,
): { width: number; height: number } | undefined {
  const el = document.querySelector(
    `[data-surface-id="${CSS.escape(surfaceId)}"]`,
  );
  const box = el?.getBoundingClientRect();
  return box && box.width > 0 ? { width: box.width, height: box.height } : undefined;
}

function leafSurfaceIds(node: Extract<TileNode, { type: "leaf" }>): string[] {
  if (!node.tabSurfaceIds?.length) return [node.surfaceId];
  return [...new Set([...node.tabSurfaceIds, node.surfaceId])];
}

// Recursive renderer for a region's tile tree. It mounts leaves through
// TileFrame and splits through two panes plus a SplitHandle. All structural
// commands route to LayoutPort; this component imports NO feature components.
export function TiledRegion({
  chrome,
  renderContext,
  node,
  port,
  renderSurface,
  activeSurfaceId,
  compactChrome = false,
}: {
  chrome?: RegionChromeContract;
  renderContext: SurfaceRenderContext;
  node: TileNode;
  port: LayoutPort;
  renderSurface: RenderSurface;
  activeSurfaceId: string | null;
  compactChrome?: boolean;
}) {
  if (isTileLeaf(node)) {
    const tabSurfaceIds = leafSurfaceIds(node);
    const visibleSurfaceId =
      activeSurfaceId && tabSurfaceIds.includes(activeSurfaceId)
        ? activeSurfaceId
        : node.surfaceId;
    const surface = port.state.surfaces[visibleSurfaceId];
    if (!surface) return null;
    return (
      <TileFrame
        chrome={chrome}
        surface={surface}
        active={surface.id === activeSurfaceId}
        regionId={renderContext.regionId}
        compactChrome={compactChrome}
        onFocus={() => port.focusSurface(surface.id)}
        onClose={() => port.closeSurface(surface.id)}
        onDetach={
          surface.detachable && surface.presentation !== "inspector"
            ? () => {
                const placement = buildWindowPlacementContract({
                  requested: "detached-window",
                  detachable: surface.detachable ?? false,
                  regionId: renderContext.regionId as Exclude<RegionId, "left">,
                  title: surface.title,
                  bounds: measureSurfaceBounds(surface.id),
                });
                applyWindowPlacement(placement, surface.id, port);
              }
            : undefined
        }
        onFloat={
          // Inspector surfaces (session/agent brief) are rail-anchored: they
          // must NEVER become floating windows (Owner 2026-07-05).
          surface.presentation !== "inspector"
            ? () => {
                const placement = buildWindowPlacementContract({
                  requested: "overlay",
                  detachable: surface.detachable ?? false,
                  regionId: renderContext.regionId as Exclude<RegionId, "left">,
                  title: surface.title,
                });
                applyWindowPlacement(placement, surface.id, port);
              }
            : undefined
        }
        // Splitting inside an exclusively-claimed region would break the
        // claim; the affordance disappears with it.
        onSplit={
          surface.regionClaim === "exclusive"
            ? undefined
            : (direction) =>
                port.splitSurface(
                  surface.id,
                  direction,
                  surfaceOpenInputFromInstance(surface),
                )
        }
        onMaximize={() => port.maximizeSurface(surface.id)}
      >
        {renderSurface(surface, renderContext)}
      </TileFrame>
    );
  }

  const [first, second] = node.children;
  return (
    <div
      className={`lens-tile-split lens-tile-split-${node.direction}`}
      style={
        {
          "--lens-tile-a": node.sizes[0],
          "--lens-tile-b": node.sizes[1],
        } as CSSProperties
      }
    >
      <div className="lens-tile-pane" style={{ flex: `${node.sizes[0]} 1 0%` }}>
        <TiledRegion
          chrome={chrome}
          renderContext={renderContext}
          node={first}
          port={port}
          renderSurface={renderSurface}
          activeSurfaceId={activeSurfaceId}
          compactChrome={compactChrome}
        />
      </div>
      <SplitHandle
        axis={node.direction}
        onResizeRatio={(ratio) => port.resizeSplit(node.id, [ratio, 1 - ratio])}
      />
      <div className="lens-tile-pane" style={{ flex: `${node.sizes[1]} 1 0%` }}>
        <TiledRegion
          chrome={chrome}
          renderContext={renderContext}
          node={second}
          port={port}
          renderSurface={renderSurface}
          activeSurfaceId={activeSurfaceId}
          compactChrome={compactChrome}
        />
      </div>
    </div>
  );
}
