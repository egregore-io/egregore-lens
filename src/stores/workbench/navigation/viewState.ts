import type { WorkbenchLayoutState, SurfaceInstance } from "@/ui/workbench/protocol/tiling";
import type { ViewRef, AppPageId, MarketplaceSubViewRef } from "./viewRef";

export type ViewState = { ref: ViewRef | null; surfaceIds: string[] };

export type DeriveViewStateInput = {
  layout: WorkbenchLayoutState;
  activeSessionId: string | null;
  activeTakeoverViewId: string | null;
  activePage: AppPageId | null;
  marketplaceSubView: MarketplaceSubViewRef | null;
  /**
   * Maps a ViewRef's identity skeleton to the param keys that are durable
   * for that ref's owner (extension-surface contribution or view definition).
   * Only declared keys survive into history; undeclared keys are stripped
   * (fail-closed). Returns `[]` for unknown or param-free owners.
   *
   * Built by the CALLER (NavigationProvider) from the live registries
   * so that this pure reducer never imports them directly.
   */
  paramPolicy: (ref: ViewRef) => readonly string[];
  /**
   * An extension surface's own sub-view (extensionSubView.ts), or null for its
   * default view. Optional: absent, refs carry no subView (as before).
   */
  extensionSubView?: (
    surfaceInstanceId: string,
    ref: Extract<ViewRef, { kind: "extension-surface" }>,
  ) => Record<string, string | number | boolean> | null;
  /**
   * Whether that exact instance keeps a sub-view: its refs then name the
   * instance (surfaceId) on every view, its default one included, so a split
   * holding two of one contribution restores the right one.
   */
  extensionSubViewSeat?: (surfaceInstanceId: string) => boolean;
};

/**
 * Keeps only primitive-typed values whose key appears in `allowed`.
 * Fail-closed: any key not in `allowed` is stripped, regardless of its value.
 */
function primitiveParams(
  params: Record<string, unknown>,
  allowed: readonly string[],
): Record<string, string | number | boolean> {
  const allowSet = new Set(allowed);
  const out: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(params)) {
    if (!allowSet.has(k)) continue;
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
      out[k] = v;
    }
  }
  return out;
}

function mainSurfaces(layout: WorkbenchLayoutState): SurfaceInstance[] {
  return Object.values(layout.surfaces).filter((s) => s.regionAffinity === "main");
}

function activeMainSurface(layout: WorkbenchLayoutState): SurfaceInstance | null {
  const surfaces = mainSurfaces(layout);
  // Prefer the MAIN REGION's own activeSurfaceId: when focus is in another
  // region (right/left/bottom) the global activeSurfaceId is not a main
  // surface, so it would derive the wrong main view for history recording.
  return (
    surfaces.find((s) => s.id === layout.regions.main?.activeSurfaceId) ??
    surfaces.find(() => true) ??
    null
  );
}

export function deriveViewState(input: DeriveViewStateInput): ViewState {
  const { layout, activeSessionId, activeTakeoverViewId, activePage, marketplaceSubView, paramPolicy, extensionSubView, extensionSubViewSeat } = input;

  const mainSurfaceIds = mainSurfaces(layout).map((s) => s.id);
  const surface = activeMainSurface(layout);

  // 1. takeover — wins over everything else
  if (activeTakeoverViewId !== null) {
    // Resolve identity skeleton first (params: {} avoids chicken-and-egg).
    const takeoverSkeleton: ViewRef = { kind: "takeover", viewDefId: activeTakeoverViewId, params: {} };
    const allowed = paramPolicy(takeoverSkeleton);
    // Params come from the active main surface REGARDLESS of its kind — a
    // takeover's activation params (e.g. projectId/sessionId) are seeded onto
    // whatever surface owns main, not only extension surfaces. The view's
    // allowlist (empty unless the view declares `restorableParams`) is what
    // actually gates them, so a non-extension takeover surface still works.
    const params = primitiveParams(surface?.params ?? {}, allowed);
    return {
      ref: { kind: "takeover", viewDefId: activeTakeoverViewId, params },
      surfaceIds: mainSurfaceIds,
    };
  }

  // 2. app-page / marketplace
  if (activePage !== null) {
    if (activePage === "profiles" || activePage === "scaffolds") {
      return {
        ref: {
          kind: "marketplace",
          page: activePage,
          subView: marketplaceSubView ?? { kind: "catalog" },
        },
        surfaceIds: [],
      };
    }
    return {
      ref: { kind: "app-page", page: activePage },
      surfaceIds: [],
    };
  }

  // 3. session — main surface is chat OR no main surface, AND activeSessionId is set
  if ((surface === null || surface.kind === "chat") && activeSessionId !== null) {
    return {
      ref: { kind: "session", sessionId: activeSessionId },
      surfaceIds: mainSurfaceIds,
    };
  }

  // 4. extension-surface — main surface is an extension with BOTH ids present.
  // A malformed extension surface (missing either id) is NOT navigable: record
  // no history entry (matches the old `mainExtensionSurfaceForNav` null-guard,
  // which required both ids — otherwise Back would later re-open with bogus ids).
  if (
    surface !== null &&
    surface.kind === "extension" &&
    surface.extensionId &&
    surface.extensionSurfaceId
  ) {
    // Resolve identity skeleton first (params: {} avoids chicken-and-egg).
    const extSkeleton: ViewRef = {
      kind: "extension-surface",
      extensionId: surface.extensionId,
      extensionSurfaceId: surface.extensionSurfaceId,
      params: {},
    };
    const allowed = paramPolicy(extSkeleton);
    const extRef: Extract<ViewRef, { kind: "extension-surface" }> = {
      kind: "extension-surface",
      extensionId: surface.extensionId,
      extensionSurfaceId: surface.extensionSurfaceId,
      params: primitiveParams(surface.params ?? {}, allowed),
    };
    const subView = surface.chatBinding ? null : extensionSubView?.(surface.id, extRef) ?? null;
    const hasSubView = Boolean(subView && Object.keys(subView).length > 0);
    const namesSeat = !surface.chatBinding && (hasSubView || Boolean(extensionSubViewSeat?.(surface.id)));
    return {
      ref: {
        ...extRef,
        // A sub-view belongs to that exact instance (a split can hold two of
        // one contribution): name it, as a recorded sub-view ref does.
        ...(hasSubView && subView ? { subView } : {}),
        ...(namesSeat ? { surfaceId: surface.id } : {}),
        // RP-4 dynamic title: emit ONLY a meaningful title — an empty string
        // is not identity and must not enter the history ref (6 viewState
        // tests). Real plugin/session titles are non-empty and still flow.
        ...(surface.title ? { title: surface.title } : {}),
        ...(surface.chatBinding
          ? { surfaceId: surface.id, chatBinding: surface.chatBinding }
          : {}),
      },
      surfaceIds: mainSurfaceIds,
    };
  }

  // 4b. terminal — main surface is a terminal pane carrying a binding. Identity is
  // the endpoint (providerId + endpointId); title is descriptive only.
  if (surface !== null && surface.kind === "terminal" && surface.terminalBinding) {
    return {
      ref: {
        kind: "terminal",
        terminalBinding: surface.terminalBinding,
        ...(surface.title ? { title: surface.title } : {}),
      },
      surfaceIds: mainSurfaceIds,
    };
  }

  if (surface?.kind === "files") {
    return { ref: { kind: "files" }, surfaceIds: mainSurfaceIds };
  }

  if (surface?.kind === "settings") {
    return { ref: { kind: "settings" }, surfaceIds: mainSurfaceIds };
  }

  // 5. null-equivalent
  return { ref: null, surfaceIds: [] };
}

// Boot seeding deliberately tolerates a null ref (see NavigationProvider's
// one-shot seed): a blank main is "not ready", not a violation, so there is no
// strict/fail-loud derive helper. Runtime invariants live in navHeadInvariant.
