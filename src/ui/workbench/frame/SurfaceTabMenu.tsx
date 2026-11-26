/**
 * A right-rail tab's right-click menu: the same rows as the frame's ⋯ menu,
 * from the same action list (one list, two doors). Double-clicking the tab
 * keeps it open (the menu's "Keep tab open" row).
 */
import { cloneElement, isValidElement, type ReactElement, type MouseEvent } from "react";
import type { LayoutPort } from "@/ports";
import { ContextMenu, ContextMenuTrigger } from "@/ui/design/primitives";
import type { SurfaceInstance } from "@/ui/workbench/protocol";
import { SurfaceFrameContextMenuContent } from "./SurfaceFrameRow";
import { surfaceFrameActions, surfaceFrameMenuActions } from "./surfaceFrameActions";
import { surfaceFramePolicyFor } from "./surfaceFrameLayout";
import { useSurfaceHeaderDeclaration } from "./surfaceHeader";

export function SurfaceTabMenu({
  surface,
  port,
  children,
}: {
  surface: SurfaceInstance;
  port: LayoutPort;
  children: ReactElement<{ onDoubleClick?: (event: MouseEvent) => void }>;
}) {
  const decl = useSurfaceHeaderDeclaration(surface.id);
  const input = surfaceFramePolicyFor({ port, surface, placement: "rail", decl });
  const menuActions = surfaceFrameMenuActions(input);
  const keepOpen = surfaceFrameActions(input).find((action) => action.id === "keep-open");
  const trigger = isValidElement(children)
    ? cloneElement(children, {
        onDoubleClick: (event: MouseEvent) => {
          children.props.onDoubleClick?.(event);
          if (keepOpen?.enabled) keepOpen.run();
        },
      })
    : children;
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild data-frame-shortcut-owner={surface.id}>{trigger}</ContextMenuTrigger>
      <SurfaceFrameContextMenuContent
        surfaceId={surface.id}
        title={decl?.identity?.title ?? surface.title}
        placement="rail"
        actions={menuActions}
      />
    </ContextMenu>
  );
}
