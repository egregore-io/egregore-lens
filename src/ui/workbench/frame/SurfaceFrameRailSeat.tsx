/**
 * v23 rail header (register A-004, B-074): the right rail's tab strip IS the
 * header. The active rail pane's frame row is seated at the end of the strip,
 * without its identity (the tab names the pane): the pane's own items, then
 * the corner capsule. The pane draws no second row of its own. When two rail
 * panes are paired in a split, each keeps its own row (the companion header).
 */
import type { LayoutPort } from "@/ports";
import { surfaceIdsInTree, type SurfaceInstance } from "@/ui/workbench/protocol";
import { SurfaceFrameRow } from "./SurfaceFrameRow";
import { SurfaceMark } from "./SurfaceMark";
import { surfaceFrameActions, surfaceFrameMenuActions } from "./surfaceFrameActions";
import { surfaceFramePolicyFor, usesRailStripSeat } from "./surfaceFrameLayout";
import { useSurfaceHeaderDeclaration } from "./surfaceHeader";
import { surfaceForDisplay } from "@/ui/workbench/surfaces/surfaceForDisplay";

export function SurfaceFrameRailSeat({
  surface,
  port,
}: {
  surface: SurfaceInstance;
  port: LayoutPort;
}) {
  const decl = useSurfaceHeaderDeclaration(surface.id);
  const input = surfaceFramePolicyFor({ port, surface, placement: "rail", decl });
  const actions = surfaceFrameActions(input);
  const menuActions = surfaceFrameMenuActions(input);
  return (
    <SurfaceFrameRow
      surfaceId={surface.id}
      data-seat="rail-strip"
      data-surface-id-seated={surface.id}
      placement="rail"
      title={surface.title}
      defaultMark={<SurfaceMark surface={surface} />}
      decl={decl}
      actions={actions}
      menuActions={menuActions}
      showIdentity={false}
    />
  );
}

/** The rail strip seat for whatever the layout shows: the right rail's lone
 *  pane (no pair, not expanded), or nothing. The app header draws this at the
 *  end of the rail's tab strip; harnesses that render the layout alone draw it
 *  beside it. */
export function RailStripSeat({ port }: { port: LayoutPort }) {
  const surface = railStripSeatSurface(port);
  return surface ? <SurfaceFrameRailSeat surface={surface} port={port} /> : null;
}

export function railStripSeatSurface(port: LayoutPort): SurfaceInstance | null {
  const right = port.state.regions.right;
  if (right.mode !== "open" || right.tree?.type !== "leaf" || !right.activeSurfaceId) return null;
  // While any right-rail pane is expanded (even a background tab), that pane
  // draws its own row; the strip seat would act on a pane not on screen.
  const expanded = port.state.maximized?.surfaceId;
  if (expanded && (expanded === right.activeSurfaceId || surfaceIdsInTree(right.tree).includes(expanded))) return null;
  const surface = surfaceForDisplay(port.state.surfaces[right.activeSurfaceId]);
  return surface && usesRailStripSeat(surface) ? surface : null;
}
