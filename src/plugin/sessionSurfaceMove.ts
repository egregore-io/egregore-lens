// T-638: Real move (no duplicate panes) when explicitly opening a bound agent
// session in main or in the right rail.
import type { LayoutPort } from "@/ports/layout/LayoutPort";
import {
  chatPaneBindingEquals,
  type ChatPaneBinding,
} from "@/ui/workbench/protocol/chatPaneBinding";
import {
  findSurfaceRegion,
  surfaceIdsInTree,
} from "@/ui/workbench/protocol/layoutReducer";
import {
  cardinalOccupant,
  regionHasExclusiveOccupant,
} from "@/ui/workbench/protocol/surfaceCardinality";
import type {
  RegionId,
  SurfaceInstance,
  SurfaceOpenInput,
  WorkbenchLayoutState,
} from "@/ui/workbench/protocol/tiling";

type SessionMoveLayout = Pick<
  LayoutPort,
  | "state"
  | "openSurface"
  | "moveSurface"
  | "focusSurface"
  | "closeSurface"
  | "updateSurfaceParams"
  | "restoreRegion"
  | "restoreMaximizedSurface"
  | "dockFloatingSurface"
>;

type LocatedSurface =
  | { placement: "floating"; overlayId: string; surface: SurfaceInstance }
  | { placement: "tiled"; regionId: RegionId; surface: SurfaceInstance };

function trimmedNonEmpty(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function sameExactSessionParams(
  params: Readonly<Record<string, unknown>> | undefined,
  target: Readonly<Record<string, unknown>>,
): boolean {
  if (!params || target.mode !== "session" || params.mode !== "session") {
    return false;
  }
  const targetGateway = trimmedNonEmpty(target.gatewayUrl);
  const targetAgentId = trimmedNonEmpty(target.agentId);
  const targetSessionId = trimmedNonEmpty(target.sessionId);
  if (!targetGateway || !targetAgentId || !targetSessionId) return false;
  return (
    trimmedNonEmpty(params.gatewayUrl) === targetGateway &&
    trimmedNonEmpty(params.agentId) === targetAgentId &&
    trimmedNonEmpty(params.sessionId) === targetSessionId
  );
}

function liveLocationOf(
  state: WorkbenchLayoutState,
  surface: SurfaceInstance,
): LocatedSurface | null {
  const overlay = state.floating.find(
    (candidate) => candidate.ref.surfaceId === surface.id,
  );
  if (overlay) {
    return { placement: "floating", overlayId: overlay.id, surface };
  }
  const regionId = findSurfaceRegion(state, surface.id);
  if (regionId) {
    return { placement: "tiled", regionId, surface };
  }
  for (const id of ["right", "bottom", "left"] as const) {
    const region = state.regions[id];
    if (
      region.mode !== "open" &&
      surface.regionAffinity === id &&
      surfaceIdsInTree(region.previousTree ?? null).includes(surface.id)
    ) {
      return { placement: "tiled", regionId: id, surface };
    }
  }
  return null;
}

function findMatchingSessionSurfaces(
  state: WorkbenchLayoutState,
  extensionId: string,
  chatBinding: ChatPaneBinding,
): { bound: LocatedSurface[]; unbound: LocatedSurface[] } {
  const bound: LocatedSurface[] = [];
  const unbound: LocatedSurface[] = [];
  for (const surface of Object.values(state.surfaces)) {
    if (surface.kind !== "extension" || surface.extensionId !== extensionId) {
      continue;
    }
    const located = liveLocationOf(state, surface);
    if (!located) continue;
    if (
      surface.chatBinding &&
      chatPaneBindingEquals(surface.chatBinding, chatBinding)
    ) {
      bound.push(located);
    } else if (
      !surface.chatBinding &&
      sameExactSessionParams(surface.params, chatBinding.target)
    ) {
      unbound.push(located);
    }
  }
  return { bound, unbound };
}

function pickPrimary(
  matches: readonly LocatedSurface[],
  preferredRegion: "main" | "right",
): LocatedSurface {
  return (
    matches.find(
      (match) =>
        match.placement === "tiled" && match.regionId === preferredRegion,
    ) ?? matches[0]!
  );
}

function canAdmitMove(
  state: WorkbenchLayoutState,
  primary: LocatedSurface,
  targetRegion: "main" | "right",
): boolean {
  if (primary.placement === "tiled" && primary.regionId === targetRegion) {
    return true;
  }
  if (regionHasExclusiveOccupant(state, targetRegion, primary.surface.id)) {
    return false;
  }
  if (primary.placement === "tiled") {
    if (
      primary.surface.closePolicy === "locked" ||
      primary.surface.regionClaim === "exclusive"
    ) {
      return false;
    }
    if (cardinalOccupant(state, targetRegion, primary.surface, primary.surface.id)) {
      return false;
    }
    return true;
  }
  // Floating dock into targetRegion.
  if (
    primary.surface.regionAffinity !== targetRegion &&
    cardinalOccupant(state, targetRegion, primary.surface, primary.surface.id)
  ) {
    return false;
  }
  return true;
}

/**
 * Moves an already-open session surface (main, right rail, bottom, or floating)
 * into `targetRegion` without leaving duplicate tabs. Verifies destination
 * admission before any layout/focus/close side effects, never closes other
 * independently created bound splits, and only replaces an unbound main
 * singleton after confirming the destination surface was admitted.
 *
 * Returns `true` when the move/focus was handled directly, or `false` when the
 * caller should proceed with a normal fresh open (or when refused).
 */
export function openOrMoveBoundChatSurface(args: {
  layout: SessionMoveLayout;
  extensionId: string;
  targetRegion: "main" | "right";
  params: Record<string, unknown>;
  chatBinding: ChatPaneBinding;
  title?: string;
  openInputs?: readonly SurfaceOpenInput[];
}): boolean {
  const {
    layout,
    extensionId,
    targetRegion,
    params,
    chatBinding,
    title,
    openInputs,
  } = args;
  const { bound, unbound } = findMatchingSessionSurfaces(
    layout.state,
    extensionId,
    chatBinding,
  );
  if (bound.length === 0 && unbound.length === 0) {
    return false;
  }

  const updateOptions = title ? { title } : {};

  if (targetRegion === "main") {
    if (bound.length === 0) {
      // Only an existing main singleton surface (or none); let canonical nav
      // handle opening/updating main directly.
      return false;
    }
    const primary = pickPrimary(bound, "main");
    if (!canAdmitMove(layout.state, primary, "main")) {
      return false;
    }
    const stateBefore = layout.state;
    const needsRelocation =
      primary.placement === "floating" || primary.regionId !== "main";
    if (
      layout.state.maximized &&
      layout.state.maximized.surfaceId !== primary.surface.id
    ) {
      layout.restoreMaximizedSurface();
    }
    if (primary.placement === "floating") {
      layout.dockFloatingSurface(primary.overlayId, "main");
    } else if (primary.regionId !== "main") {
      if (
        primary.regionId !== "left" &&
        layout.state.regions[primary.regionId].mode !== "open"
      ) {
        layout.restoreRegion(primary.regionId);
      }
      layout.moveSurface(primary.surface.id, "main");
    } else {
      layout.focusSurface(primary.surface.id);
    }
    if (
      needsRelocation &&
      layout.state !== stateBefore &&
      findSurfaceRegion(layout.state, primary.surface.id) !== "main"
    ) {
      return false;
    }
    layout.updateSurfaceParams(primary.surface.id, params, updateOptions);
    // Only close an unbound main singleton copy of the same session when we
    // actually relocated a bound pane into main; never close other bound splits.
    if (needsRelocation) {
      for (const copy of unbound) {
        if (
          copy.surface.id !== primary.surface.id &&
          copy.surface.closePolicy !== "locked" &&
          copy.placement === "tiled" &&
          copy.regionId === "main"
        ) {
          layout.closeSurface(copy.surface.id);
        }
      }
    }
    layout.focusSurface(primary.surface.id);
    return true;
  }

  // targetRegion === "right"
  if (bound.length > 0) {
    const primary = pickPrimary(bound, "right");
    if (!canAdmitMove(layout.state, primary, "right")) {
      return false;
    }
    const stateBefore = layout.state;
    const needsRelocation =
      primary.placement === "floating" || primary.regionId !== "right";
    if (
      layout.state.maximized &&
      layout.state.maximized.surfaceId !== primary.surface.id
    ) {
      layout.restoreMaximizedSurface();
    }
    if (primary.placement === "floating") {
      layout.dockFloatingSurface(primary.overlayId, "right");
    } else if (primary.regionId !== "right") {
      if (
        primary.regionId !== "main" &&
        primary.regionId !== "left" &&
        layout.state.regions[primary.regionId].mode !== "open"
      ) {
        layout.restoreRegion(primary.regionId);
      }
      layout.moveSurface(primary.surface.id, "right");
    } else {
      if (layout.state.regions.right.mode !== "open") {
        layout.restoreRegion("right");
      }
      layout.focusSurface(primary.surface.id);
    }
    if (
      needsRelocation &&
      layout.state !== stateBefore &&
      findSurfaceRegion(layout.state, primary.surface.id) !== "right"
    ) {
      return false;
    }
    layout.updateSurfaceParams(primary.surface.id, params, updateOptions);
    // Never close other bound splits (intentional views); only close an unbound
    // main singleton if it was a redundant source copy and relocation succeeded.
    if (needsRelocation) {
      for (const copy of unbound) {
        if (
          copy.surface.id !== primary.surface.id &&
          copy.surface.closePolicy !== "locked"
        ) {
          layout.closeSurface(copy.surface.id);
        }
      }
    }
    layout.focusSurface(primary.surface.id);
    return true;
  }

  // Moving an unbound main conversation surface (e.g. singleton
  // nexus-conversation) into the right rail: verify right-rail admission before
  // any side effects, open the dedicated bound right-rail surface, confirm it
  // landed in right, and only then close the replaceable main copy.
  if (!openInputs || openInputs.length === 0) {
    return false;
  }
  if (regionHasExclusiveOccupant(layout.state, "right")) {
    return false;
  }
  if (layout.state.maximized) {
    layout.restoreMaximizedSurface();
  }
  const stateBeforeOpen = layout.state;
  const openedId = layout.openSurface(openInputs[0]!);
  if (
    !openedId ||
    (layout.state !== stateBeforeOpen &&
      findSurfaceRegion(layout.state, openedId) !== "right")
  ) {
    return false;
  }
  for (const extra of openInputs.slice(1)) {
    layout.openSurface(extra);
  }
  for (const duplicate of unbound) {
    if (
      duplicate.surface.id !== openedId &&
      duplicate.surface.closePolicy !== "locked"
    ) {
      layout.closeSurface(duplicate.surface.id);
    }
  }
  layout.focusSurface(openedId);
  return true;
}
