/**
 * The frame's actions bound to the layout port. One place turns a surface
 * and its placement into the policy input of `surfaceFrameActions`, so the
 * tile, the app header seat, the maximize layer, the overlay, the right-rail
 * tab's right-click menu and the keyboard all run the same code.
 */
import type { LayoutPort } from "@/ports";
import { paneSplittingEnabled } from "@/lib/buildFeatures";
import { stepTab, stripOf } from "@/ui/workbench/layout/stepTab";
import { getActiveViewSlotLocks } from "@/stores/workbench/layout/viewSlotLocks";
import {
  getPreviewPlacement,
  setPreviewPlacement,
  type PreviewPlacementMode,
} from "@/stores/workbench/explorer/previewPlacement";
import {
  MAIN_WINDOW_ID,
  osWindowLabel,
  osWindowsAvailable,
  otherOsWindows,
} from "@/stores/workbench/windows/osWindows";
import { moveTabToWindow, popOutTab } from "@/ui/workbench/windows/tabTransfer";
import {
  canPlaceTab,
  canTabLeaveWindow,
  cardinalOccupant,
  findLeaf,
  isTileLeaf,
  leafTabIds,
  mainPaneLeaf,
  regionHasExclusiveOccupant,
  singletonReturnConflict,
  surfaceIdsInTree,
  surfaceOpenInputFromInstance,
  type RegionId,
  type SurfaceInstance,
} from "@/ui/workbench/protocol";
import type { SurfaceHeaderDeclaration, SurfacePlacement } from "./surfaceHeader";
import type { SurfaceFrameHandlers, SurfaceFramePolicyInput } from "./surfaceFrameActions";

type FramePort = Pick<
  LayoutPort,
  | "state"
  | "getState"
  | "windowId"
  | "releaseTabs"
  | "suspendPersistence"
  | "closeSurface"
  | "splitSurface"
  | "pairSurface"
  | "moveSurface"
  | "moveTab"
  | "placeTab"
  | "maximizeSurface"
  | "restoreMaximizedSurface"
  | "floatSurface"
  | "closeFloatingSurface"
  | "dockFloatingSurface"
>;

function effectiveRegionTree(
  state: LayoutPort["state"],
  regionId: Exclude<RegionId, "left">,
  surfaceId: string,
) {
  const region = state.regions[regionId];
  if (region.tree) return region.tree;
  if (
    state.maximized?.surfaceId === surfaceId &&
    region.previousTree &&
    surfaceIdsInTree(region.previousTree).includes(surfaceId)
  ) {
    return region.previousTree;
  }
  return null;
}

/** A review has a full-width toolbar. Sharing the strip would squeeze
 * all tabs out of view. Both the strip and the tile use this decision. */
export function usesRailStripSeat(surface: SurfaceInstance): boolean {
  return surface.kind !== "mockups";
}

/** Where a tiled surface is drawn now: main alone, a split pane, or a rail
 * tab. the one placement lookup for a surface (the frame hotkeys
 *  and every tab menu's header and move items read it). */
export function placementOfTiledSurface(port: Pick<LayoutPort, "state">, surfaceId: string): SurfacePlacement | null {
  const state = port.state;
  for (const regionId of ["main", "right", "bottom"] as const) {
    const tree = effectiveRegionTree(state, regionId, surfaceId);
    if (!tree || !surfaceIdsInTree(tree).includes(surfaceId)) continue;
    return placementForRegion(regionId, isTileLeaf(tree));
  }
  if (state.floating.some((overlay) => overlay.ref.surfaceId === surfaceId)) return "overlay";
  return null;
}

/**
 * rail split (register A-010, A-011, B-080, B-081): in the right rail,
 * Split right / Split down pair the pane with ANOTHER open tab of its stack
 * (the next tab, else the previous one) instead of opening a copy of it.
 * With no other tab, the second pane is the New pane picker: the prompt to
 * open one. Elsewhere a split still opens a copy, as before.
 */
export function railSplit(
  port: Pick<FramePort, "state" | "splitSurface" | "pairSurface">,
  sourceSurfaceId: string,
  direction: "row" | "column",
): void {
  const leaf = findLeaf(port.state.regions.right.tree, sourceSurfaceId);
  const stack = leaf ? (leaf.tabSurfaceIds?.length ? leaf.tabSurfaceIds : [leaf.surfaceId]) : [];
  const at = stack.indexOf(sourceSurfaceId);
  const companion = at >= 0 ? (stack[at + 1] ?? stack[at - 1]) : undefined;
  if (companion && port.pairSurface) {
    port.pairSurface(sourceSurfaceId, companion, direction);
    return;
  }
  port.splitSurface(sourceSurfaceId, direction, {
    kind: "picker",
    title: "New pane",
    placement: "tab",
    regionAffinity: "right",
  });
}

/** The frame placement of a leaf of `regionId`: main alone, a pane of a
 *  split, or a rail tab. The one region-to-placement mapping (TiledRegion's
 *  frames and placementOfTiledSurface use it). */
export function placementForRegion(regionId: RegionId, isRoot: boolean): SurfacePlacement {
  if (regionId === "right") return "rail";
  if (regionId === "main" && isRoot) return "main";
  return "split";
}

function regionOf(port: Pick<LayoutPort, "state">, surfaceId: string): Exclude<RegionId, "left"> | null {
  for (const regionId of ["main", "right", "bottom"] as const) {
    const tree = effectiveRegionTree(port.state, regionId, surfaceId);
    if (tree && surfaceIdsInTree(tree).includes(surfaceId)) return regionId;
  }
  return null;
}

function copyText(text: string): void {
  void navigator.clipboard?.writeText(text).catch(() => undefined);
}

export function surfaceFramePolicyFor({
  port,
  surface,
  placement,
  decl,
  expanded,
}: {
  port: FramePort;
  surface: SurfaceInstance;
  placement: SurfacePlacement;
  decl: SurfaceHeaderDeclaration | null;
  expanded?: boolean;
}): SurfaceFramePolicyInput {
  const regionId = regionOf(port, surface.id) ?? (surface.regionAffinity === "left" ? "main" : surface.regionAffinity);
  const regionTree = effectiveRegionTree(port.state, regionId, surface.id);
  // (B-091, A-017): Close others keeps the Brief, so the Brief is never
  // one of the "others" (and alone with the Brief, there is nothing to close).
  const siblings = regionTree
    ? surfaceIdsInTree(regionTree).filter(
        (id) => id !== surface.id && port.state.surfaces[id]?.presentation !== "inspector",
      )
    : [];
  const locked = surface.closePolicy === "locked";
  const inspector = surface.presentation === "inspector";
  const isExpanded = expanded ?? port.state.maximized?.surfaceId === surface.id;
  const overlay = port.state.floating.find((candidate) => candidate.ref.surfaceId === surface.id);
  const restoreHiddenOwner = () => {
    if (isExpanded && !port.state.regions[regionId].tree) {
      port.restoreMaximizedSurface();
    }
  };

  const locks = getActiveViewSlotLocks();
  const returnRegion = overlay?.returnTo?.region ?? regionId;
  const returnRegionLockedClosed =
    returnRegion !== "main" && locks[returnRegion]?.mode === "locked-closed";
  const returnConflict =
    overlay &&
    overlay.returnTo !== null &&
    !returnRegionLockedClosed &&
    singletonReturnConflict(port.state, returnRegion, surface);
  const closesExtraPane = Boolean(
    returnConflict &&
    !returnConflict.spare &&
    (overlay?.displacedOnReturn || returnConflict.occupant.closePolicy === "locked"),
  );

  const dockTargetReason = (
    targetRegion: Exclude<RegionId, "left">,
    label: string,
  ): string | undefined => {
    if (surface.regionClaim === "exclusive") return "fills the region";
    if (targetRegion === "main" && locked) return "locked here";
    if (
      targetRegion !== "main" &&
      locks[targetRegion]?.mode === "locked-closed"
    ) {
      return `${label} is closed in this view`;
    }
    if (regionHasExclusiveOccupant(port.state, targetRegion, surface.id)) {
      return `${label} has an exclusive surface`;
    }
    if (
      surface.regionAffinity !== targetRegion &&
      cardinalOccupant(port.state, targetRegion, surface, surface.id)
    ) {
      return `${label} already has this surface`;
    }
    return undefined;
  };

  const moveToMainReason = regionId === "main" ? "already in main"
    : regionHasExclusiveOccupant(port.state, "main", surface.id) ? "main has an exclusive surface"
    : cardinalOccupant(port.state, "main", surface, surface.id) ? "main already has this surface" : undefined;
  const moveToRightReason = regionId === "right" ? "already in right rail"
    : surface.kind === "settings" ? "Settings stays in main"
    : locks.right?.mode === "locked-closed" ? "right rail is closed in this view"
    : regionHasExclusiveOccupant(port.state, "right", surface.id) ? "right rail has an exclusive surface"
    : cardinalOccupant(port.state, "right", surface, surface.id) ? "right rail already has this surface" : undefined;
  // (Operator): "Open as tab in main" tabs it in beside main's one
  // thing (a deliberate tab: main's strip shows).
  const mainLeaf = mainPaneLeaf(port.state);
  const openAsTabInMainReason = !port.moveTab || !mainLeaf ? "no main pane"
    : leafTabIds(mainLeaf).includes(surface.id) ? "already in main"
    : regionHasExclusiveOccupant(port.state, "main", surface.id) ? "main has an exclusive surface"
    : regionId !== "main" && cardinalOccupant(port.state, "main", surface, surface.id) ? "main already has this surface" : undefined;
  const dockMainReason = overlay ? dockTargetReason("main", "main") : undefined;
  const dockRightReason = overlay ? dockTargetReason("right", "right rail") : undefined;
  const dockBottomReason = overlay ? dockTargetReason("bottom", "bottom dock") : undefined;

  const syncFilesPreviewPlacement = (targetMode: PreviewPlacementMode) => {
    if (surface.kind !== "files") return;
    const liveLocks = getActiveViewSlotLocks();
    if (
      (targetMode === "right" || targetMode === "pinned") &&
      liveLocks.right?.mode === "locked-closed"
    ) {
      return;
    }
    if (targetMode === "bottom" && liveLocks.bottom?.mode === "locked-closed") {
      return;
    }
    const nextMode =
      targetMode === "right" && getPreviewPlacement() === "pinned"
        ? "pinned"
        : targetMode;
    setPreviewPlacement(nextMode);
  };

  // in the desktop app a tab may leave for another OS window (the same tabs that
  // may move between panes; never the main lane, the Brief or a takeover).
  const canMoveOut = osWindowsAvailable() && canTabLeaveWindow(port.state, surface.id);
  const moveToWindows = canMoveOut
    ? otherOsWindows(port.windowId ?? MAIN_WINDOW_ID).map((target) => ({
        windowId: target.windowId,
        label: osWindowLabel(target),
        run: () => void moveTabToWindow(port, surface.id, target.windowId),
      }))
    : [];

  const strip = overlay ? null : stripOf(port.state, surface.id);
  const handlers: SurfaceFrameHandlers = {
    expand: () => {
      if (isExpanded) port.restoreMaximizedSurface();
      else port.maximizeSurface(surface.id);
    },
    ...(paneSplittingEnabled
      ? {
          "split-right": () => {
            restoreHiddenOwner();
            if (regionId === "right") railSplit(port, surface.id, "row");
            else port.splitSurface(surface.id, "row", surfaceOpenInputFromInstance(surface));
          },
          "split-down": () => {
            restoreHiddenOwner();
            if (regionId === "right") railSplit(port, surface.id, "column");
            else port.splitSurface(surface.id, "column", surfaceOpenInputFromInstance(surface));
          },
        }
      : {}),
    "move-to-main": () => {
      restoreHiddenOwner();
      if (!locked && !moveToMainReason) syncFilesPreviewPlacement("center");
      port.moveSurface(surface.id, "main");
    },
    "move-to-right": () => {
      restoreHiddenOwner();
      if (!locked && !moveToRightReason) syncFilesPreviewPlacement("right");
      port.moveSurface(surface.id, "right");
    },
    ...(strip && strip.tabs.length > 1
      ? { "move-tab-left": () => stepTab(port, surface.id, -1), "move-tab-right": () => stepTab(port, surface.id, 1) }
      : {}),
    "open-as-tab-in-main": () => {
      const leaf = mainPaneLeaf(port.state);
      if (!leaf || !port.moveTab || openAsTabInMainReason) return;
      restoreHiddenOwner();
      if (!locked) syncFilesPreviewPlacement("center");
      port.moveTab(surface.id, { kind: "tab", leafId: leaf.id });
    },
    ...(overlay
      ? {
          ...(paneSplittingEnabled
            ? {
                "dock-left": () => {
                  if (!dockMainReason) syncFilesPreviewPlacement("left");
                  port.dockFloatingSurface(overlay.id, "left");
                },
              }
            : {}),
          "dock-right": () => {
            if (!dockRightReason) syncFilesPreviewPlacement("right");
            port.dockFloatingSurface(overlay.id, "right");
          },
          "dock-center": () => {
            if (!dockMainReason) syncFilesPreviewPlacement("center");
            port.dockFloatingSurface(overlay.id, "main");
          },
          "dock-bottom": () => {
            if (!dockBottomReason) syncFilesPreviewPlacement("bottom");
            port.dockFloatingSurface(overlay.id, "bottom");
          },
        }
      : {}),
    // Pop out moves the tab to a new OS window (pop-outs are
    // real OS windows). A surface with its own pop-out keeps it (the ticket's modal
    // pop-up). Where native windows are not available (the browser build, the phone)
    // the in-window float stays the fallback.
    "pop-out": decl?.popOut
      ? decl.popOut
      : canMoveOut
        ? () => {
            if (isExpanded) port.restoreMaximizedSurface();
            void popOutTab(port, surface.id);
          }
        : () => {
            if (isExpanded) port.restoreMaximizedSurface();
            if (!locked && !inspector) syncFilesPreviewPlacement("floating");
            port.floatSurface(surface.id);
          },
    ...(decl?.link ? { "copy-link": () => copyText(decl.link!) } : {}),
    ...(decl?.keepOpen ? { "keep-open": decl.keepOpen.onToggle } : {}),
    close: overlay
      ? () => {
          const liveLocks = getActiveViewSlotLocks();
          const lockedClosed =
            returnRegion !== "main" &&
            liveLocks[returnRegion]?.mode === "locked-closed";
          if (overlay.returnTo === null || lockedClosed) {
            port.closeFloatingSurface(overlay.id);
          } else {
            port.dockFloatingSurface(overlay.id, returnRegion);
          }
        }
      : isExpanded
        ? () => {
            port.restoreMaximizedSurface();
            port.closeSurface(surface.id);
          }
        : () => port.closeSurface(surface.id),
    "close-others": () => {
      restoreHiddenOwner();
      for (const id of siblings) {
        if (port.state.surfaces[id]?.closePolicy !== "locked") port.closeSurface(id);
      }
    },
  };

  return {
    placement,
    title: decl?.identity?.title ?? surface.title,
    locked: locked && !overlay,
    laneMayMove: locked && canPlaceTab(port.state, surface.id, "right"),
    strip: strip ? { at: strip.tabs.indexOf(surface.id), count: strip.tabs.length } : undefined,
    closeLabel: closesExtraPane ? "Close extra pane" : undefined,
    singleton: surface.cardinality === 1,
    moveToMainReason,
    moveToRightReason,
    openAsTabInMainReason,
    ...(overlay
      ? {
          dockLeftReason: dockMainReason,
          dockRightReason,
          dockCenterReason: dockMainReason,
          dockBottomReason,
        }
      : {}),
    exclusive: surface.regionClaim === "exclusive",
    detachable: surface.detachable ?? false,
    inspector,
    expanded: isExpanded,
    hasSiblings: siblings.some((id) => port.state.surfaces[id]?.closePolicy !== "locked"),
    link: decl?.link ?? null,
    keepOpen: decl?.keepOpen ? { kept: decl.keepOpen.kept } : null,
    handlers,
    moveToWindows,
  };
}
