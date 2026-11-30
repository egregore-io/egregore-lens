/**
 * The frame's actions bound to the layout port. One place turns a surface
 * and its placement into the policy input of `surfaceFrameActions`, so the
 * tile, the app header seat, the maximize layer, the overlay, the right-rail
 * tab's right-click menu and the keyboard all run the same code.
 */
import type { LayoutPort } from "@/ports";
import { getActiveViewSlotLocks } from "@/stores/workbench/layout/viewSlotLocks";
import {
  cardinalOccupant,
  isTileLeaf,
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
  | "closeSurface"
  | "splitSurface"
  | "moveSurface"
  | "maximizeSurface"
  | "restoreMaximizedSurface"
  | "floatSurface"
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

/** Where a tiled surface is drawn now: main alone, a split pane, or a rail tab. */
export function placementOfTiledSurface(port: Pick<LayoutPort, "state">, surfaceId: string): SurfacePlacement | null {
  const state = port.state;
  for (const regionId of ["main", "right", "bottom"] as const) {
    const tree = effectiveRegionTree(state, regionId, surfaceId);
    if (!tree || !surfaceIdsInTree(tree).includes(surfaceId)) continue;
    if (regionId === "right") return "rail";
    if (regionId === "main" && isTileLeaf(tree)) return "main";
    return "split";
  }
  if (state.floating.some((overlay) => overlay.ref.surfaceId === surfaceId)) return "overlay";
  return null;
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
  const siblings = regionTree
    ? surfaceIdsInTree(regionTree).filter((id) => id !== surface.id)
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

  const returnConflict = overlay && singletonReturnConflict(port.state, regionId, surface);
  const closesExtraPane = returnConflict && !returnConflict.spare
    && (overlay?.displacedOnReturn || returnConflict.occupant.closePolicy === "locked");

  const handlers: SurfaceFrameHandlers = {
    expand: () => {
      if (isExpanded) port.restoreMaximizedSurface();
      else port.maximizeSurface(surface.id);
    },
    "split-right": () => {
      restoreHiddenOwner();
      port.splitSurface(surface.id, "row", surfaceOpenInputFromInstance(surface));
    },
    "split-down": () => {
      restoreHiddenOwner();
      port.splitSurface(surface.id, "column", surfaceOpenInputFromInstance(surface));
    },
    "move-to-main": () => {
      restoreHiddenOwner();
      port.moveSurface(surface.id, "main");
    },
    "move-to-right": () => {
      restoreHiddenOwner();
      port.moveSurface(surface.id, "right");
    },
    "pop-out": decl?.popOut
      ? decl.popOut
      : () => {
          if (isExpanded) port.restoreMaximizedSurface();
          port.floatSurface(surface.id);
        },
    ...(decl?.link ? { "copy-link": () => copyText(decl.link!) } : {}),
    ...(decl?.keepOpen ? { "keep-open": decl.keepOpen.onToggle } : {}),
    close: overlay
      // Closing a popped-out surface puts it back where it came from.
      ? () => port.dockFloatingSurface(overlay.id, regionId)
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
    closeLabel: closesExtraPane ? "Close extra pane" : undefined,
    singleton: surface.cardinality === 1,
    moveToMainReason: regionId === "main" ? "already in main"
      : regionHasExclusiveOccupant(port.state, "main", surface.id) ? "main has an exclusive surface"
      : cardinalOccupant(port.state, "main", surface, surface.id) ? "main already has this surface" : undefined,
    moveToRightReason: regionId === "right" ? "already in right rail"
      : getActiveViewSlotLocks().right?.mode === "locked-closed" ? "right rail is closed in this view"
      : regionHasExclusiveOccupant(port.state, "right", surface.id) ? "right rail has an exclusive surface"
      : cardinalOccupant(port.state, "right", surface, surface.id) ? "right rail already has this surface" : undefined,
    exclusive: surface.regionClaim === "exclusive",
    detachable: surface.detachable ?? false,
    inspector,
    expanded: isExpanded,
    hasSiblings: siblings.some((id) => port.state.surfaces[id]?.closePolicy !== "locked"),
    link: decl?.link ?? null,
    keepOpen: decl?.keepOpen ? { kept: decl.keepOpen.kept } : null,
    handlers,
  };
}
