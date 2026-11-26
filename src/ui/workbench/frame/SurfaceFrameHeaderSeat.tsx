/**
 * The frame row of the surface that stands alone in main, seated in the app
 * header's title slot (approved: "the main lane's row seated in the app
 * header slot"). Same row, same action list, same declaration as the tile;
 * its general controls show while the pointer is over the main pane or the
 * row, or while one of them has keyboard focus.
 */
import type { ReactNode } from "react";
import type { LayoutPort } from "@/ports";
import type { SurfaceInstance } from "@/ui/workbench/protocol";
import { useSurfacePaneHovered } from "./SurfaceFrame";
import { SurfaceFrameRow } from "./SurfaceFrameRow";
import { SurfaceMark } from "./SurfaceMark";
import { surfaceFrameActions, surfaceFrameMenuActions } from "./surfaceFrameActions";
import { surfaceFramePolicyFor } from "./surfaceFrameLayout";
import { useSurfaceHeaderDeclaration } from "./surfaceHeader";

export function SurfaceFrameHeaderSeat({
  surface,
  port,
  identityFallback,
  extraTools,
}: {
  surface: SurfaceInstance;
  port: LayoutPort;
  /** The existing H0 title seat, drawn when the surface declares no identity. */
  identityFallback?: ReactNode;
  /** The existing right-zone controls, drawn when the surface declares nothing. */
  extraTools?: ReactNode;
}) {
  const decl = useSurfaceHeaderDeclaration(surface.id);
  const hovered = useSurfacePaneHovered(surface.id);
  const input = surfaceFramePolicyFor({ port, surface, placement: "main", decl });
  const actions = surfaceFrameActions(input);
  const menuActions = surfaceFrameMenuActions(input);
  const expand = actions.find((action) => action.id === "expand" && action.enabled);
  return (
    <SurfaceFrameRow
      surfaceId={surface.id}
      data-seat="header"
      data-pane-hover={hovered ? "true" : undefined}
      data-surface-id-seated={surface.id}
      placement="main"
      title={surface.title}
      defaultMark={<SurfaceMark surface={surface} />}
      decl={decl}
      actions={actions}
      menuActions={menuActions}
      identityFallback={identityFallback}
      extraTools={decl ? undefined : extraTools}
      onTitleDoubleClick={expand ? () => expand.run() : undefined}
    />
  );
}
