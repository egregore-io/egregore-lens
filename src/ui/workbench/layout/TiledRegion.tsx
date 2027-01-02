import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
} from "react";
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
  type TileLeaf,
  type TileNode,
} from "@/ui/workbench/protocol";
import { placementForRegion, usesRailStripSeat } from "@/ui/workbench/frame/surfaceFrameLayout";
import type { SurfaceFramePanel } from "@/ui/workbench/frame/SurfaceFrame";
import { useGrowsInPlace, useRoomToGrow } from "@/ui/workbench/frame/useGrowsInPlace";
import { surfaceForDisplay } from "@/ui/workbench/surfaces/surfaceForDisplay";
import { useRailShell } from "@/stores/workbench/railShell";
import { canTakeWholeScreen, useWholeScreenSlotsStore } from "@/ui/workbench/wholeScreen";

import { SplitHandle } from "./SplitHandle";
import { TileFrame } from "./TileFrame";
import { useGrowInPlace } from "./useGrowInPlace";
import { usePageWhenBuilt } from "./pageWhenBuilt";
import { usePageTurn } from "./pageTurn";
import { PaneTabStrip } from "./PaneTabStrip";
import { useEveryTab } from "./everyTab";
import { RegionErrorBoundary } from "./RegionErrorBoundary";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import { usePhoneDrawerClose } from "./PhoneDrawerContext";
import { leafTabIds, paneShowsTabStrip } from "@/ui/workbench/protocol/paneTabs";
import { isPaneTabDragActive, subscribePaneTabDrag } from "./paneTabStripModel";
import { SurfaceVisibilityProvider } from "./surfaceVisibility";
import {
  createWarmTabRegistry,
  defaultWarmTabLimits,
  isChatSurface,
  useWarmTabRegistryOptional,
} from "./warmTabs";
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

/** the work area's panes (main's leaves) wear a tab strip and take
 * dropped tabs. Shells are tabs there too (story 3: the Shell drawer is
 * retired; the bottom dock keeps only Logs and the like). The rail (story 5)
 * is not a pane yet. */
export function isWorkAreaRegion(regionId: RegionId): boolean {
  return regionId === "main";
}


const WarmTabBody = memo(
  function WarmTabBody({
    surface,
    active,
    renderContext,
    renderSurface,
  }: {
    surface: SurfaceInstance;
    active: boolean;
    renderContext: SurfaceRenderContext;
    renderSurface: RenderSurface;
  }) {
    return (
      <SurfaceVisibilityProvider visible={active}>
        <RegionErrorBoundary label={`Surface ${surface.id}`} resetKey={surface.id}>
          {renderSurface(surface, renderContext)}
        </RegionErrorBoundary>
      </SurfaceVisibilityProvider>
    );
  },
  (prev, next) =>
    !prev.active &&
    !next.active &&
    prev.surface === next.surface &&
    prev.renderContext.regionId === next.renderContext.regionId &&
    prev.renderContext.frame === next.renderContext.frame,
);

function TiledLeafView({
  chrome,
  renderContext,
  node,
  port,
  renderSurface,
  activeSurfaceId,
  isRoot,
  companionOf,
  tabDragActive,
  phone,
  inDrawer,
}: {
  chrome?: RegionChromeContract;
  renderContext: SurfaceRenderContext;
  node: TileLeaf;
  port: LayoutPort;
  renderSurface: RenderSurface;
  activeSurfaceId: string | null;
  isRoot: boolean;
  companionOf?: string;
  tabDragActive: boolean;
  phone: boolean;
  inDrawer: boolean;
}) {
  const sharedRegistry = useWarmTabRegistryOptional();
  const [localRegistry] = useState(createWarmTabRegistry);
  const registry = sharedRegistry ?? localRegistry;

  const slotsStore = useWholeScreenSlotsStore();
  const railShell = useRailShell();
  const rawTabSurfaceIds = leafSurfaceIds(node);
  const dockedRightIds =
    renderContext.regionId === "right" && port.state.maximized
      ? port.state.maximized.wholeScreenRestore?.dockedRightSurfaceIds
      : undefined;
  const tabSurfaceIds =
    dockedRightIds && dockedRightIds.length > 0
      ? rawTabSurfaceIds.filter((id) => !dockedRightIds.includes(id))
      : rawTabSurfaceIds;
  const tabIdsKey = tabSurfaceIds.join("\0");
  const maximizedSurfaceId = port.state.maximized?.surfaceId;
  const stashedRightActiveId =
    renderContext.regionId === "right" &&
    port.state.maximized &&
    port.state.maximized.regionId !== "right"
      ? port.state.maximized.wholeScreenRestore?.rightActiveSurfaceId ?? null
      : null;
  // Keep the maximized surface pinned as the leaf's mounted child even if
  // another background tab in this leaf becomes active while expanded, so
  // switching rail tabs never unmounts the expanded pane or drops its draft.
  // When right is stashed behind a whole-screen main surface, keep it pinned
  // on its pre-expand tab so newly docked whole-screen tabs are never mounted
  // twice and the stashed tab keeps its scroll offset.
  const visibleSurfaceId =
    maximizedSurfaceId && tabSurfaceIds.includes(maximizedSurfaceId)
      ? maximizedSurfaceId
      : stashedRightActiveId && tabSurfaceIds.includes(stashedRightActiveId)
        ? stashedRightActiveId
        : activeSurfaceId && tabSurfaceIds.includes(activeSurfaceId)
          ? activeSurfaceId
          // All its tabs stand beside the large window: nothing is left to draw here.
          : tabSurfaceIds[0] ?? (rawTabSurfaceIds.length ? null : node.surfaceId);
  const surface = visibleSurfaceId ? surfaceForDisplay(port.state.surfaces[visibleSurfaceId]) : undefined;
  const everyTab = useEveryTab();

  const limits = useMemo(() => defaultWarmTabLimits(phone), [phone]);
  const surfacesRef = useRef(port.state.surfaces);
  surfacesRef.current = port.state.surfaces;
  const neverWarm = useCallback(
    (id: string) => !limits.warmChats && isChatSurface(surfacesRef.current[id]),
    [limits.warmChats],
  );
  // Only in the center: the right side moves with its content, and a phone shows one page at a time.
  // Never defer chat switches or let a removed/moved/chat surface stand in under a new tab label.
  const canStandIn = useCallback(
    (prev: SurfaceInstance) =>
      tabSurfaceIds.includes(prev.id) &&
      Boolean(surfacesRef.current[prev.id]) &&
      !isChatSurface(surfacesRef.current[prev.id]),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [tabIdsKey],
  );
  const shown = usePageWhenBuilt(surface ?? null, {
    atOnce: phone || renderContext.regionId !== "main" || maximizedSurfaceId !== undefined
      || (!!surface && (isChatSurface(surface) || registry.holds(node.id, surface.id))),
    canStandIn,
  });
  const subscribeLeaf = useCallback(
    (listener: () => void) => registry.subscribeLeaf(node.id, listener),
    [registry, node.id],
  );
  const readMountedIds = useCallback(
    () =>
      shown
        ? registry.readLeaf(node.id, shown.id, tabSurfaceIds, neverWarm)
        : (EMPTY_IDS as readonly string[]),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [registry, node.id, shown?.id, tabIdsKey, neverWarm],
  );
  const mountedIds = useSyncExternalStore(subscribeLeaf, readMountedIds, readMountedIds);

  useLayoutEffect(() => {
    if (!shown) return;
    registry.commitLeafVisit(
      node.id,
      shown.id,
      tabSurfaceIds,
      (id) => surfacesRef.current[id]?.kind,
      limits,
      neverWarm,
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [registry, node.id, shown?.id, shown?.kind, tabIdsKey, limits, neverWarm]);

  useEffect(() => {
    return () => {
      registry.releaseLeaf(node.id);
    };
  }, [registry, node.id]);

  /** What was drawn last for the page that is seen. */
  const stood = useRef<{ id: string; page: ReactNode } | null>(null);
  const placement = placementForRegion(renderContext.regionId, isRoot);
  const isMaximized = !!surface && port.state.maximized?.surfaceId === surface.id;
  // Another pane stands large over this one: it stays mounted, but nobody sees it.
  const covered = !phone && !isMaximized && maximizedSurfaceId !== undefined &&
    Object.values(port.state.regions).some((region) => regionContainsSurface(region, maximizedSurfaceId));
  const wholeScreenExpanded =
    isMaximized &&
    slotsStore != null &&
    !phone &&
    railShell.narrow !== true &&
    canTakeWholeScreen(surface);
  const slot = useRef<HTMLDivElement>(null);
  const pressed = usePageTurn(slot, {
    wanted: surface?.id ?? null, shown: shown?.id ?? null, tabs: tabSurfaceIds,
    on: !phone && renderContext.regionId === "main" && maximizedSurfaceId === undefined,
  });
  const asksToGrow = useGrowsInPlace(surface?.id);
  // Large, every side pane is drawn the same way: over the centre, under the
  // rail's tab strip, which carries its row. A closed rail has no strip.
  // Whole-screen panes draw their own row on the main plate so the regular
  // right rail's header strip belongs to their own tools and docked tabs.
  const roomToGrow = useRoomToGrow();
  const largeInPlace =
    !wholeScreenExpanded &&
    roomToGrow &&
    isMaximized &&
    port.state.regions.right.mode === "open";
  const growsInPlace = !inDrawer && placement === "rail" &&
    (isMaximized ? largeInPlace : asksToGrow && isRoot);
  useGrowInPlace(slot, growsInPlace, isMaximized);

  const drawnNow = useRef<{ id: string; page: ReactNode } | null>(null);
  useLayoutEffect(() => { stood.current = drawnNow.current; });
  if (!surface) return null;

  const workArea = isWorkAreaRegion(renderContext.regionId);

  const warmPanels: SurfaceFramePanel[] = [];
  let standing: ReactNode = null;
  for (const id of mountedIds) {
    const tabSurface = surfaceForDisplay(port.state.surfaces[id]);
    if (!tabSurface) continue;
    const isPanelActive = tabSurface.id === shown?.id;
    const isStandingIn = tabSurface.id !== surface.id;
    // While it only stands in for the next page it is not drawn again, and stays inert.
    const content = isStandingIn && isPanelActive && stood.current?.id === id ? stood.current.page : (
      <WarmTabBody
        surface={tabSurface}
        active={isPanelActive}
        renderContext={renderContext}
        renderSurface={renderSurface}
      />
    );
    if (isPanelActive) standing = content;
    warmPanels.push({
      id: tabSurface.id,
      active: isPanelActive,
      inert: !isPanelActive || isStandingIn,
      content,
    });
  }

  drawnNow.current = shown && standing !== null ? { id: shown.id, page: standing } : null;

  // Keep the exact same React fiber mounted across Normal <-> Expand <-> Restore
  // and across bounded tab switches so local pane state (unsaved
  // editor drafts, scroll offsets, browser guests, Ghostty terminals) survives.
  return (
    <div
      ref={slot}
      className={
        isMaximized
          ? "lens-tile-slot lens-tile-maximized-layer"
          : "lens-tile-slot"
      }
      data-region={isMaximized ? renderContext.regionId : undefined}
      data-current-pane={isMaximized || surface.id === activeSurfaceId || undefined}
      onPointerDownCapture={pressed}
    >
      <SurfaceVisibilityProvider visible={!covered}>
      <TileFrame
        chrome={chrome}
        surface={surface}
        active={isMaximized || surface.id === activeSurfaceId}
        regionId={renderContext.regionId}
        placement={placement}
        port={port}
        // A work-area pane seats its tabs inside its frame row.
        // Alone in the right rail (no pair), the row is seated at the end
        // of the rail's tab strip, which is the rail's header (B-074).
        // Large, its row is there too, with the size button.
        seat={inDrawer || (!phone && placement === "rail" &&
          (isMaximized ? growsInPlace : isRoot && usesRailStripSeat(surface))) ? "header" : "tile"}
        tabStrip={
          !phone && workArea && (everyTab || paneShowsTabStrip(port.state, node, tabDragActive)) ? (
            <PaneTabStrip leaf={node} port={port} visibleSurfaceId={surface.id} />
          ) : undefined
        }
        dropLeafId={workArea ? node.id : undefined}
        companionOf={phone ? undefined : companionOf}
        expanded={isMaximized}
        onFocus={() => port.focusSurface(surface.id)}
        warmPanels={warmPanels}
      />
      </SurfaceVisibilityProvider>
    </div>
  );
}

const EMPTY_IDS: readonly string[] = Object.freeze([]);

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
  /** rail pair: this leaf is the companion (second pane) of that split. */
  companionOf?: string;
  /** @deprecated kept for callers; the frame row always shows identity now. */
  compactChrome?: boolean;
}) {
  const tabDragActive = useSyncExternalStore(subscribePaneTabDrag, isPaneTabDragActive, isPaneTabDragActive);
  const phone = usePhoneLayout();
  const inDrawer = !!usePhoneDrawerClose();
  if (isTileLeaf(node)) {
    return (
      <TiledLeafView
        key={node.id}
        chrome={chrome}
        renderContext={renderContext}
        node={node}
        port={port}
        renderSurface={renderSurface}
        activeSurfaceId={activeSurfaceId}
        isRoot={isRoot}
        companionOf={companionOf}
        tabDragActive={tabDragActive}
        phone={phone}
        inDrawer={inDrawer}
      />
    );
  }

  const [first, second] = node.children;
  // A pane beside the large one is covered: it paints nothing over it and takes no input.
  const large = phone ? undefined : port.state.maximized?.surfaceId;
  const behind = (own: TileNode, other: TileNode) =>
    large !== undefined && !treeContainsSurface(own, large) && treeContainsSurface(other, large);
  const cover = (covered: boolean) => ({
    "data-behind-maximized": covered || undefined,
    ref: (pane: HTMLDivElement | null) => { if (pane) pane.inert = covered; },
  });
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
      <div className="lens-tile-pane" {...cover(behind(first, second))} style={{ flex: `${node.sizes[0]} 1 0%` }}>
        <RegionErrorBoundary label={`Pane ${first.id}`} resetKey={first.id}>
          <TiledRegion
            chrome={chrome}
            renderContext={renderContext}
            node={first}
            port={port}
            renderSurface={renderSurface}
            activeSurfaceId={activeSurfaceId}
            isRoot={false}
          />
        </RegionErrorBoundary>
      </div>
      <SplitHandle
        axis={node.direction}
        onResizeRatio={(ratio) => port.resizeSplit(node.id, [ratio, 1 - ratio])}
      />
      <div className="lens-tile-pane" {...cover(behind(second, first))} style={{ flex: `${node.sizes[1]} 1 0%` }}>
        <RegionErrorBoundary label={`Pane ${second.id}`} resetKey={second.id}>
          <TiledRegion
            chrome={chrome}
            renderContext={renderContext}
            node={second}
            port={port}
            renderSurface={renderSurface}
            activeSurfaceId={activeSurfaceId}
            isRoot={false}
            // rail pair: the second pane of a right-rail pair of leaves is
            // the companion, with Swap and × in its row.
            companionOf={
              renderContext.regionId === "right" && first.type === "leaf" && second.type === "leaf"
                ? node.id
                : undefined
            }
          />
        </RegionErrorBoundary>
      </div>
    </div>
  );
}
