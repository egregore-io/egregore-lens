import type { LayoutPort } from "@/ports";
import { isSlotStateAllowed } from "@/stores/workbench/layout";
import {
  findSurfaceRegion,
  regionHoldsExclusiveSurface,
  surfaceIdsInTree,
  type SurfaceInstance,
} from "@/ui/workbench/protocol";
import {
  isLocalShellSurface,
  localShellOpenInput,
  localShellTerminalBinding,
} from "@/ui/terminal/localShell";

type ShellDrawerOptions = { cwd?: string | null };
type OperatorShellDrawer = { surfaceId: string; endpointId: string };

function isSameShell(surface: SurfaceInstance | undefined, endpointId: string): boolean {
  return isLocalShellSurface(surface) && surface?.terminalBinding?.endpoint.endpointId === endpointId;
}

/** The old bottom-region default is a scaffold view, not an operator PTY.
 * A Coding Mode owner is a real companion and must never be replaced here. */
function isLegacyDrawerPlaceholder(surface: SurfaceInstance | undefined): boolean {
  return surface?.kind === "shell" &&
    surface.regionAffinity === "bottom" &&
    !surface.companionOf &&
    surface.closePolicy !== "locked" &&
    surface.regionClaim !== "exclusive";
}

/** True only for the requested user Shell when it is actually in the open drawer. */
export function isOperatorShellDrawerOpen(
  layout: LayoutPort,
  options: ShellDrawerOptions = {},
): boolean {
  const { surfaces, regions } = layout.state;
  const endpointId = localShellTerminalBinding(options.cwd).endpoint.endpointId;
  return regions.bottom.mode === "open" &&
    surfaceIdsInTree(regions.bottom.tree).some((id) => isSameShell(surfaces[id], endpointId));
}

/** Reveal the user's real Shell in World's existing bottom drawer. Moves preserve
 * the surface and exact endpoint; repeat opens never allocate another pane. */
export function openOperatorShellDrawer(
  layout: LayoutPort,
  options: ShellDrawerOptions = {},
): OperatorShellDrawer | null {
  if (!isSlotStateAllowed("bottom", true)) return null;
  const readState = () => layout.getState?.() ?? layout.state;
  const initial = readState();
  const bottomTree = initial.regions.bottom.tree ?? initial.regions.bottom.previousTree ?? null;
  if (regionHoldsExclusiveSurface(initial.surfaces, bottomTree)) return null;

  const input = localShellOpenInput({ ...options, operatorDrawer: true });
  const endpointId = input.terminalBinding!.endpoint.endpointId;
  const isExact = (id: string) => isSameShell(initial.surfaces[id], endpointId);
  const bottomIds = surfaceIdsInTree(bottomTree);
  const existingBottom = bottomIds.find((id) =>
    isExact(id) && initial.surfaces[id]?.regionAffinity === "bottom" &&
    !initial.floating.some((overlay) => overlay.ref.surfaceId === id)
  );
  const placeholder = bottomIds.find((id) => isLegacyDrawerPlaceholder(initial.surfaces[id]));
  const matchingFloat = initial.floating.find((overlay) => isExact(overlay.ref.surfaceId));
  const right = initial.regions.right;
  const matchingRight = surfaceIdsInTree(right.tree ?? right.previousTree ?? null).find(isExact);
  const reusableId = existingBottom ?? matchingFloat?.ref.surfaceId ?? matchingRight;

  // Do not duplicate an endpoint already placed explicitly in the center or
  // rip the user's terminal out of that view.
  if (!reusableId && surfaceIdsInTree(initial.regions.main.tree).some(isExact)) return null;
  if (initial.maximized && initial.maximized.surfaceId !== reusableId) {
    layout.restoreMaximizedSurface();
  }

  let surfaceId: string;
  if (reusableId) {
    if (!existingBottom) {
      if (matchingFloat) layout.dockFloatingSurface(matchingFloat.id, "bottom");
      else layout.moveSurface(reusableId, "bottom");
      if (findSurfaceRegion(readState(), reusableId) !== "bottom") return null;
    }
    // Exact-ID reopen reveals a parked drawer and updates the marker without
    // changing the pane or restarting the existing endpoint's connection.
    surfaceId = layout.openSurface({ ...input, surfaceId: reusableId });
    if (surfaceId === reusableId && placeholder && placeholder !== reusableId) {
      layout.closeSurface(placeholder);
    }
  } else if (placeholder) {
    layout.openRegion("bottom");
    // Upgrade the legacy Shell leaf itself; adjacent Logs or other panes stay.
    surfaceId = layout.convertSurface(placeholder, input);
    if (surfaceId) layout.focusSurface(surfaceId);
  } else {
    surfaceId = layout.openSurface({ ...input, placement: "split" });
  }

  if (!surfaceId) return null;
  const confirmed = layout.getState?.();
  if (confirmed && (
    confirmed.regions.bottom.mode !== "open" ||
    findSurfaceRegion(confirmed, surfaceId) !== "bottom" ||
    !isSameShell(confirmed.surfaces[surfaceId], endpointId)
  )) return null;
  return { surfaceId, endpointId };
}
