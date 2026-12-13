import type { ReactNode } from "react";
import type { SurfaceContract } from "@/ui/workbench/contracts";
import {
  defaultChromeForSlot,
  type SurfaceInstance,
  type WorkbenchPane,
} from "@/ui/workbench/protocol";
import { requestSurfaceParamsUpdate, resolvePane } from "@/ui/workbench/routing";
import {
  SURFACE_TO_PANE_CONTRIBUTION,
  SURFACE_TO_PANE_KIND,
} from "./surfacePaneIds";
import { assertContextScopeCompatible } from "@/ui/workbench/protocol/contextScopeBinding";
import { surfaceForDisplay } from "./surfaceForDisplay";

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
  source: SurfaceInstance,
  active: boolean,
): WorkbenchPane {
  assertContextScopeCompatible({
    chatBinding: source.chatBinding,
    paneContextBinding: source.paneContextBinding,
    associations: source.associations,
    contextScopeBinding: source.contextScopeBinding,
  });

  const surface = surfaceForDisplay(source);
  const slot = surface.regionAffinity;
  // "page" surfaces carry their pane contribution dynamically — one surface
  // kind serves every app page (profiles, agents, extensions, …).
  const pageContributionId =
    surface.kind === "page" &&
    typeof surface.params?.contributionId === "string"
      ? surface.params.contributionId
      : null;
  return {
    id: surface.id,
    slot,
    chrome: defaultChromeForSlot(slot),
    componentId: pageContributionId ?? SURFACE_TO_PANE_CONTRIBUTION[surface.kind],
    kind: SURFACE_TO_PANE_KIND[surface.kind],
    title: surface.title,
    active,
    closable: surface.closePolicy !== "locked",
    surfaceId: surface.id,
    ...(surface.sessionId !== undefined ? { sessionId: surface.sessionId } : {}),
    ...(surface.chatBinding !== undefined
      ? { chatBinding: surface.chatBinding }
      : {}),
    ...(surface.paneContextBinding !== undefined
      ? { paneContextBinding: surface.paneContextBinding }
      : {}),
    ...(surface.contextScopeBinding !== undefined
      ? { contextScopeBinding: surface.contextScopeBinding }
      : {}),
    ...(surface.terminalBinding !== undefined
      ? { terminalBinding: surface.terminalBinding }
      : {}),
    ...(surface.associations !== undefined
      ? { associations: surface.associations }
      : {}),
    ...(surface.extensionId !== undefined ? { extensionId: surface.extensionId } : {}),
    ...(surface.extensionSurfaceId !== undefined
      ? { extensionSurfaceId: surface.extensionSurfaceId }
      : {}),
    ...(surface.params !== undefined ? { params: surface.params } : {}),
    ...(surface.presentation !== undefined
      ? { presentation: surface.presentation }
      : {}),
  };
}

/** Render a surface by delegating to the existing pane contribution component. */
export function renderSurfaceViaPane(
  surface: SurfaceInstance,
  active: boolean,
  contract: SurfaceContract,
): ReactNode {
  return resolvePane(
    surfaceToPane(surface, active),
    (_paneId, params, options) =>
      requestSurfaceParamsUpdate(surface.id, params, options),
    contract,
  );
}
