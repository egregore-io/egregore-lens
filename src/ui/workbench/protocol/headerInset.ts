// The header-inset contract, resolved from the REGISTERED CONTRIBUTION — the
// single source of truth the conformance gate validates at registration.
//
// headerInset used to be threaded through SurfaceOpenInput →
// materializeSurface → SurfaceInstance, which fails open on every path that
// bypasses materialization or forgets the field: takeover view seeds (the
// Coding Mode header overlap), persisted-layout rehydration, and any future
// open path. Frames now resolve the inset here at render time; the threaded
// instance value survives only as the fallback for dynamic surfaces that have
// no registered contribution.
import type { WorkbenchPane } from "./panes";
import type { SurfaceInstance } from "./tiling";
import {
  extensionPaneContributionId,
  getPaneContribution,
  listPaneContributions,
  resolvePaneContribution,
  type PaneContribution,
} from "./paneContributions";

export type SurfaceHeaderInset = "offset" | "under";

/**
 * Resolve a surface's header inset. Resolution order:
 *   1. the contribution registered (or resolver-synthesized) for the surface —
 *      extension surfaces via `extension:<id>:<surfaceId>`, natives via their
 *      surface id (e.g. "chat", "shell");
 *   2. a contribution whose defaultPane.kind matches the surface kind (covers
 *      instances with generated ids, e.g. "aux_lane" ↔ kind "auxiliary");
 *   3. the instance's own threaded value.
 * Returns undefined when nothing declares an inset.
 */
export function resolveSurfaceHeaderInset(
  surface: SurfaceInstance,
): SurfaceHeaderInset | undefined {
  return resolveContributionForSurface(surface)?.headerInset ?? surface.headerInset;
}

const warnedSurfaces = new Set<string>();

/**
 * The inset a MAIN-region frame must apply. A main-slot surface that resolves
 * no inset is a contract violation (the conformance gate requires main
 * contributions to declare one); it is reported loudly and defaults to
 * "offset". Non-main surfaces moved into main (e.g. right-rail extension
 * panes, whose manifests cannot declare `headerInset`) default cleanly to
 * "offset" without logging a violation.
 */
export function mainSurfaceHeaderInset(
  surface: SurfaceInstance,
): SurfaceHeaderInset {
  const contribution = resolveContributionForSurface(surface);
  const inset = contribution?.headerInset ?? surface.headerInset;
  if (inset) return inset;
  const declaredSlot = contribution?.defaultPane?.slot ?? contribution?.defaultSlot;
  if (contribution && declaredSlot !== undefined && declaredSlot !== "main") {
    return "offset";
  }
  if (!warnedSurfaces.has(surface.id)) {
    warnedSurfaces.add(surface.id);
    console.error(
      `[workbench] surface "${surface.id}" (kind "${surface.kind}") is mounted` +
        ` in main but no headerInset resolves from its contribution or` +
        ` instance. Declare headerInset: "offset" | "under" on the` +
        ` contribution — the header-offset contract is resolved from the` +
        ` registered contribution, not threaded open-input state.` +
        ` Falling back to "offset".`,
    );
  }
  return "offset";
}

function resolveContributionForSurface(
  surface: SurfaceInstance,
): PaneContribution | undefined {
  // Extension surfaces: the id-keyed registry first, then the resolver bridge
  // (extension contributions are synthesized lazily via a resolver, not
  // registered under an id).
  if (
    surface.kind === "extension" &&
    surface.extensionId &&
    surface.extensionSurfaceId
  ) {
    const registered = getPaneContribution(
      extensionPaneContributionId(surface.extensionId, surface.extensionSurfaceId),
    );
    if (registered) return registered;
    const probe = {
      kind: surface.kind,
      surfaceId: surface.id,
      extensionId: surface.extensionId,
      extensionSurfaceId: surface.extensionSurfaceId,
    } as unknown as WorkbenchPane;
    return resolvePaneContribution(probe) ?? undefined;
  }
  return (
    getPaneContribution(surface.id) ??
    getPaneContribution(surface.kind) ??
    listPaneContributions().find(
      (contribution) => contribution.defaultPane?.kind === surface.kind,
    )
  );
}
