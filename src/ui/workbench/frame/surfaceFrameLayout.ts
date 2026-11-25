/**
 * The frame's actions bound to the layout port. One place turns a surface
 * and its placement into the policy input of `surfaceFrameActions`, so the
 * tile, the app header seat, the maximize layer, the overlay, the right-rail
 * tab's right-click menu and the keyboard all run the same code.
 */
import type { LayoutPort } from "@/ports";
import { buildWindowPlacementContract } from "@/ui/workbench/contracts/buildWindowPlacementContract";
import {
  isTileLeaf,
  surfaceIdsInTree,
  surfaceOpenInputFromInstance,
  type RegionId,
  type SurfaceInstance,
} from "@/ui/workbench/protocol";
import { applyWindowPlacement } from "@/ui/workbench/protocol/applyWindowPlacement";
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
  | "openNativeSurfaceWindow"
  | "closeFloatingSurface"
  | "dockFloatingSurface"
>;

/** The surface's on-screen size, so a window or overlay opens at the same w x h. */
function measureSurfaceBounds(surfaceId: string): { width: number; height: number } | undefined {
  if (typeof document === "undefined") return undefined;
  const el = document.querySelector(`[data-surface-id="${CSS.escape(surfaceId)}"]`);
  const box = el?.getBoundingClientRect();
  return box && box.width > 0 ? { width: box.width, height: box.height } : undefined;
}

/** Where a tiled surface is drawn now: main alone, a split pane, or a rail tab. */
export function placementOfTiledSurface(port: Pick<LayoutPort, "state">, surfaceId: string): SurfacePlacement | null {
  const state = port.state;
  for (const regionId of ["main", "right", "bottom"] as const) {
    const tree = state.regions[regionId].tree;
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
    const tree = port.state.regions[regionId].tree;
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
  const regionTree = port.state.regions[regionId].tree;
  const siblings = regionTree
    ? surfaceIdsInTree(regionTree).filter((id) => id !== surface.id)
    : [];
  const locked = surface.closePolicy === "locked";
  const inspector = surface.presentation === "inspector";
  const isExpanded = expanded ?? port.state.maximized?.surfaceId === surface.id;
  const overlay = port.state.floating.find((candidate) => candidate.ref.surfaceId === surface.id);

  const handlers: SurfaceFrameHandlers = {
    expand: () => {
      if (isExpanded) port.restoreMaximizedSurface();
      else port.maximizeSurface(surface.id);
    },
    "split-right": () => port.splitSurface(surface.id, "row", surfaceOpenInputFromInstance(surface)),
    "split-down": () => port.splitSurface(surface.id, "column", surfaceOpenInputFromInstance(surface)),
    "move-to-main": () => port.moveSurface(surface.id, "main"),
    "pop-out": decl?.popOut
      ? decl.popOut
      : () => {
          if (isExpanded) port.restoreMaximizedSurface();
          applyWindowPlacement(
            buildWindowPlacementContract({
              requested: "overlay",
              detachable: surface.detachable ?? false,
              regionId,
              title: surface.title,
            }),
            surface.id,
            port,
          );
        },
    "pop-out-window": () => {
      if (isExpanded) port.restoreMaximizedSurface();
      void applyWindowPlacement(
        buildWindowPlacementContract({
          requested: "detached-window",
          detachable: surface.detachable ?? false,
          regionId,
          title: surface.title,
          bounds: measureSurfaceBounds(surface.id),
        }),
        surface.id,
        port,
      );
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
      for (const id of siblings) {
        if (port.state.surfaces[id]?.closePolicy !== "locked") port.closeSurface(id);
      }
    },
  };

  return {
    placement,
    title: decl?.identity?.title ?? surface.title,
    locked,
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
