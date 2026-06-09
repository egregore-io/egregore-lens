import type { ReactNode } from "react";
import {
  defaultChromeForSlot,
  type SurfaceInstance,
  type WorkbenchPane,
} from "@/ui/workbench/protocol";
import { resolvePane } from "@/ui/workbench/routing";
import {
  SURFACE_TO_PANE_CONTRIBUTION,
  SURFACE_TO_PANE_KIND,
} from "./surfacePaneIds";

// ---------------------------------------------------------------------------
// Phase 5 integration bridge. The tiling layout owns SurfaceInstances; the
// existing pane contribution registry still owns the actual feature components
// (ChatSurface, ExplorerSurface, Context, shell, events). This bridge maps a
// SurfaceInstance to a synthetic WorkbenchPane and renders it through the pane
// resolver, so surfaces show real components without duplicating mounts.
//
// This is the "existing pane contribution registry while it maps to surface
// contributions" compatibility layer from 09-removal-ledger.md.
// ---------------------------------------------------------------------------

export function surfaceToPane(
  surface: SurfaceInstance,
  active: boolean,
): WorkbenchPane {
  const slot = surface.regionAffinity;
  return {
    id: surface.id,
    slot,
    chrome: defaultChromeForSlot(slot),
    componentId: SURFACE_TO_PANE_CONTRIBUTION[surface.kind],
    kind: SURFACE_TO_PANE_KIND[surface.kind],
    title: surface.title,
    active,
    closable: surface.closePolicy !== "locked",
    surfaceId: surface.id,
    ...(surface.sessionId !== undefined ? { sessionId: surface.sessionId } : {}),
    ...(surface.surfaceBinding !== undefined
      ? { surfaceBinding: surface.surfaceBinding }
      : {}),
    ...(surface.extensionId !== undefined ? { extensionId: surface.extensionId } : {}),
    ...(surface.params !== undefined ? { params: surface.params } : {}),
  };
}

/** Render a surface by delegating to the existing pane contribution component. */
export function renderSurfaceViaPane(
  surface: SurfaceInstance,
  active: boolean,
): ReactNode {
  return resolvePane(surfaceToPane(surface, active));
}
