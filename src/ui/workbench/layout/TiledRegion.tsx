import type { CSSProperties, ReactNode } from "react";
import type { LayoutPort } from "@/ports";
import type {
  RegionChromeContract,
  SurfaceContract,
  WorkbenchHeaderChrome,
} from "@/ui/workbench/contracts";
import {
  isTileLeaf,
  type RegionId,
  type SurfaceInstance,
  type TileNode,
} from "@/ui/workbench/protocol";
import type { SurfacePlacement } from "@/ui/workbench/frame/surfaceHeader";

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

function leafSurfaceIds(node: Extract<TileNode, { type: "leaf" }>): string[] {
  if (!node.tabSurfaceIds?.length) return [node.surfaceId];
  return [...new Set([...node.tabSurfaceIds, node.surfaceId])];
}

/** The frame placement of a leaf: main alone, a pane of a split, or a rail tab. */
function placementFor(regionId: RegionId, isRoot: boolean): SurfacePlacement {
  if (regionId === "right") return "rail";
  if (regionId === "main" && isRoot) return "main";
  return "split";
}

// Recursive renderer for a region's tile tree. It mounts leaves through
// TileFrame and splits through two panes plus a SplitHandle. All structural
// commands route to LayoutPort (through the frame's one action list); this
// component imports NO feature components.
export function TiledRegion({
  chrome,
  renderContext,
  node,
  port,
  renderSurface,
  activeSurfaceId,
  isRoot = true,
}: {
  chrome?: RegionChromeContract;
  renderContext: SurfaceRenderContext;
  node: TileNode;
  port: LayoutPort;
  renderSurface: RenderSurface;
  activeSurfaceId: string | null;
  /** The region's root node (a lone leaf in main seats its row in the app header). */
  isRoot?: boolean;
  /** @deprecated kept for callers; the frame row always shows identity now. */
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
    if (port.state.maximized?.surfaceId === surface.id) {
      // MaximizedSurfaceLayer mounts the live instance above the tiled tree;
      // keep a lightweight placeholder here to avoid double-mounting surfaces.
      return (
        <div
          className="lens-tile-maximized-placeholder"
          data-surface-id={surface.id}
          aria-hidden="true"
        />
      );
    }
    const placement = placementFor(renderContext.regionId, isRoot);
    return (
      <TileFrame
        chrome={chrome}
        surface={surface}
        active={surface.id === activeSurfaceId}
        regionId={renderContext.regionId}
        placement={placement}
        port={port}
        // Alone in main, the row is seated in the app header's title slot.
        seat={placement === "main" ? "header" : "tile"}
        onFocus={() => port.focusSurface(surface.id)}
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
          isRoot={false}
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
          isRoot={false}
        />
      </div>
    </div>
  );
}
