/**
 * rail header (register A-004, B-074): the right rail's tab strip IS the
 * header. The active rail pane's frame row is seated at the end of the strip,
 * without its identity (the tab names the pane): the pane's own items, then
 * the corner capsule. The pane draws no second row of its own. When two rail
 * panes are paired in a split, each keeps its own row (the companion header).
 * A large side pane always has its row here, with the size button in sight.
 */
import type { LayoutPort } from "@/ports";
import { surfaceIdsInTree, type SurfaceInstance } from "@/ui/workbench/protocol";
import { SurfaceFrameRow } from "./SurfaceFrameRow";
import { SurfaceMark } from "./SurfaceMark";
import { surfaceFrameActions, surfaceFrameMenuActions } from "./surfaceFrameActions";
import { surfaceFramePolicyFor, usesRailStripSeat } from "./surfaceFrameLayout";
import { useSurfaceHeaderDeclaration } from "./surfaceHeader";
import { useRoomToGrow } from "./useGrowsInPlace";
import { surfaceForDisplay } from "@/ui/workbench/surfaces/surfaceForDisplay";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import { useRailShell } from "@/stores/workbench/railShell";
import { WholeScreenRightToggle, useCanTakeWholeScreen } from "@/ui/workbench/wholeScreen";

export function SurfaceFrameRailSeat({
  surface,
  port,
}: {
  surface: SurfaceInstance;
  port: LayoutPort;
}) {
  const decl = useSurfaceHeaderDeclaration(surface.id);
  const large = port.state.maximized?.surfaceId === surface.id;
  const phone = usePhoneLayout();
  const railShell = useRailShell();
  const wholeScreenEligible = useCanTakeWholeScreen(surface);
  const wholeScreen =
    large && !phone && railShell.narrow !== true && wholeScreenEligible;
  const input = surfaceFramePolicyFor({ port, surface, placement: "rail", decl, ...(large ? { expanded: true } : {}) });
  // A pane with a row of its own when small brings that whole row along.
  const toolbar = large && !usesRailStripSeat(surface);
  const actions = surfaceFrameActions(input);
  const menuActions = surfaceFrameMenuActions(input);
  return (
    <SurfaceFrameRow
      surfaceId={surface.id}
      data-seat="rail-strip"
      data-seat-toolbar={toolbar ? "" : undefined}
      data-surface-id-seated={surface.id}
      placement="rail"
      title={surface.title}
      defaultMark={<SurfaceMark surface={surface} />}
      decl={decl}
      actions={actions}
      menuActions={menuActions}
      showIdentity={
        wholeScreen
          ? false
          : toolbar && (decl?.identity?.title !== surface.title || "leading")
      }
      toolbar={toolbar}
      sizeInSight={large}
      beforeCapsule={wholeScreen ? <WholeScreenRightToggle owner={surface.id} /> : undefined}
    />
  );
}

/** The rail strip seat for whatever the layout shows: the right rail's lone
 *  pane (no pair), its large pane, or nothing. The app header draws this at the
 *  end of the rail's tab strip; harnesses that render the layout alone draw it
 *  beside it. */
export function RailStripSeat({ port }: { port: LayoutPort }) {
  const surface = railStripSeatSurface(port, useRoomToGrow());
  return surface ? <SurfaceFrameRailSeat surface={surface} port={port} /> : null;
}

export function railStripSeatSurface(port: LayoutPort, roomToGrow = false): SurfaceInstance | null {
  const right = port.state.regions.right;
  if (right.mode !== "open") return null;
  // A pane expanded elsewhere covers the rail, which paints nothing. Without
  // room for the large size a side pane draws its own row.
  const expanded = port.state.maximized?.surfaceId;
  if (expanded) {
    return roomToGrow && surfaceIdsInTree(right.tree).includes(expanded)
      ? surfaceForDisplay(port.state.surfaces[expanded]) ?? null : null;
  }
  if (right.tree?.type !== "leaf" || !right.activeSurfaceId) return null;
  const surface = surfaceForDisplay(port.state.surfaces[right.activeSurfaceId]);
  return surface && usesRailStripSeat(surface) ? surface : null;
}
