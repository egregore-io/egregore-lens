import { useSyncExternalStore, type CSSProperties, type ReactNode } from "react";
import type { LayoutPort } from "@/ports";
import type {
  RegionChromeContract,
  SurfaceContract,
  WorkbenchHeaderChrome,
} from "@/ui/workbench/contracts";
import {
  isTileLeaf,
  type RegionId,
  type RegionLayout,
  type SurfaceInstance,
  type TileNode,
} from "@/ui/workbench/protocol";
import { placementForRegion, usesRailStripSeat } from "@/ui/workbench/frame/surfaceFrameLayout";
import { surfaceForDisplay } from "@/ui/workbench/surfaces/surfaceForDisplay";

import { SplitHandle } from "./SplitHandle";
import { TileFrame } from "./TileFrame";
import { PaneTabStrip } from "./PaneTabStrip";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import { usePhoneDrawerClose } from "./PhoneDrawerContext";
import { leafTabIds, paneShowsTabStrip } from "@/ui/workbench/protocol/paneTabs";
import { isPaneTabDragActive, subscribePaneTabDrag } from "./paneTabStripModel";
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

const leafSurfaceIds = leafTabIds;

function treeContainsSurface(node: TileNode, targetSurfaceId: string): boolean {
  if (isTileLeaf(node)) {
    return leafSurfaceIds(node).includes(targetSurfaceId);
  }
  return (
    treeContainsSurface(node.children[0], targetSurfaceId) ||
    treeContainsSurface(node.children[1], targetSurfaceId)
  );
}

/** Returns the tile tree that currently owns `maximizedSurfaceId` in `region`.
 * When an optional region (right/bottom) is closed via `closeRegion`, its live
 * `tree` moves to `previousTree` and `tree` becomes `null`; falling back to
 * `previousTree` while `maximizedSurfaceId` lives inside it keeps the expanded
 * React fiber mounted in place without remounting. */
export function regionTreeForMaximized(
  region: RegionLayout,
  maximizedSurfaceId: string | undefined,
): TileNode | null {
  if (region.tree) return region.tree;
  if (
    typeof maximizedSurfaceId === "string" &&
    region.previousTree &&
    treeContainsSurface(region.previousTree, maximizedSurfaceId)
  ) {
    return region.previousTree;
  }
  return null;
}

/** True when `surfaceId` exists in `region`'s live or preserved tile tree
 * (even if the region is temporarily closed/collapsed or another tab is active
 * while `surfaceId` is maximized). */
export function regionContainsSurface(
  region: RegionLayout,
  surfaceId: string,
): boolean {
  const tree = regionTreeForMaximized(region, surfaceId);
  return tree !== null && treeContainsSurface(tree, surfaceId);
}

/** T-910: the work area's panes (main's leaves) wear a tab strip and take
 * dropped tabs. Shells are tabs there too (story 3: the Shell drawer is
 * retired; the bottom dock keeps only Logs and the like). The rail (story 5)
 * is not a pane yet. */
export function isWorkAreaRegion(regionId: RegionId): boolean {
  return regionId === "main";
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
  companionOf,
}: {
  chrome?: RegionChromeContract;
  renderContext: SurfaceRenderContext;
  node: TileNode;
  port: LayoutPort;
  renderSurface: RenderSurface;
  activeSurfaceId: string | null;
  /** The region's root node (a lone leaf in the right rail seats its row in the rail strip). */
  isRoot?: boolean;
  /** v23 rail pair: this leaf is the companion (second pane) of that split. */
  companionOf?: string;
  /** @deprecated kept for callers; the frame row always shows identity now. */
  compactChrome?: boolean;
}) {
  const tabDragActive = useSyncExternalStore(subscribePaneTabDrag, isPaneTabDragActive, isPaneTabDragActive);
  const phone = usePhoneLayout();
  const inDrawer = !!usePhoneDrawerClose();
  if (isTileLeaf(node)) {
    const tabSurfaceIds = leafSurfaceIds(node);
    const maximizedSurfaceId = port.state.maximized?.surfaceId;
    // Keep the maximized surface pinned as the leaf's mounted child even if
    // another background tab in this leaf becomes active while expanded, so
    // switching rail tabs never unmounts the expanded pane or drops its draft.
    const visibleSurfaceId =
      maximizedSurfaceId && tabSurfaceIds.includes(maximizedSurfaceId)
        ? maximizedSurfaceId
        : activeSurfaceId && tabSurfaceIds.includes(activeSurfaceId)
          ? activeSurfaceId
          : node.surfaceId;
    const surface = surfaceForDisplay(port.state.surfaces[visibleSurfaceId]);
    if (!surface) return null;
    const isMaximized = port.state.maximized?.surfaceId === surface.id;
    const placement = placementForRegion(renderContext.regionId, isRoot);
    const workArea = isWorkAreaRegion(renderContext.regionId);
    // Keep the exact same React fiber mounted across Normal <-> Expand <-> Restore
    // so local pane state (unsaved editor drafts, browser guests, Ghostty terminals)
    // is preserved without double-mounting.
    return (
      <div
        className={
          isMaximized
            ? "lens-tile-slot lens-tile-maximized-layer"
            : "lens-tile-slot"
        }
        data-region={isMaximized ? renderContext.regionId : undefined}
        data-current-pane={isMaximized || surface.id === activeSurfaceId || undefined}
      >
        <TileFrame
          chrome={chrome}
          surface={surface}
          active={isMaximized || surface.id === activeSurfaceId}
          regionId={renderContext.regionId}
          placement={placement}
          port={port}
          // A work-area pane draws its own strip and row, alone or not
          // (T-910: tabs, then the tab's row, then the body; main-v3).
          // Alone in the right rail (no pair), the row is seated at the end
          // of the rail's tab strip, which is the rail's header (v23 B-074).
          // Expanded, a rail pane keeps its own row so Restore is on it.
          seat={inDrawer || (!phone && placement === "rail" && isRoot && !isMaximized && usesRailStripSeat(surface)) ? "header" : "tile"}
          tabStrip={
            !phone && workArea && paneShowsTabStrip(port.state, node, tabDragActive) ? (
              <PaneTabStrip leaf={node} port={port} visibleSurfaceId={surface.id} />
            ) : undefined
          }
          dropLeafId={workArea ? node.id : undefined}
          companionOf={phone ? undefined : companionOf}
          expanded={isMaximized}
          onFocus={() => port.focusSurface(surface.id)}
        >
          {renderSurface(surface, renderContext)}
        </TileFrame>
      </div>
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
          // v23 rail pair: the second pane of a right-rail pair of leaves is
          // the companion, with Swap and × in its row.
          companionOf={
            renderContext.regionId === "right" && first.type === "leaf" && second.type === "leaf"
              ? node.id
              : undefined
          }
        />
      </div>
    </div>
  );
}
