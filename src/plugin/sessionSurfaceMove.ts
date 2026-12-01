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
import { regionHasExclusiveOccupant } from "@/ui/workbench/protocol/surfaceCardinality";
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

/**
 * Moves an already-open session surface (main, right rail, bottom, or floating)
 * into `targetRegion` without leaving duplicate tabs. Returns `true` when the
 * move/focus was handled directly, or `false` when the caller should proceed
 * with a normal fresh open.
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
      if (regionHasExclusiveOccupant(layout.state, "main", primary.surface.id)) {
        return false;
      }
      layout.moveSurface(primary.surface.id, "main");
    } else {
      layout.focusSurface(primary.surface.id);
    }
    layout.updateSurfaceParams(primary.surface.id, params, updateOptions);
    for (const duplicate of [...bound, ...unbound]) {
      if (duplicate.surface.id !== primary.surface.id) {
        layout.closeSurface(duplicate.surface.id);
      }
    }
    layout.focusSurface(primary.surface.id);
    return true;
  }

  // targetRegion === "right"
  if (bound.length > 0) {
    const primary = pickPrimary(bound, "right");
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
    layout.updateSurfaceParams(primary.surface.id, params, updateOptions);
    for (const duplicate of [...bound, ...unbound]) {
      if (duplicate.surface.id !== primary.surface.id) {
        layout.closeSurface(duplicate.surface.id);
      }
    }
    layout.focusSurface(primary.surface.id);
    return true;
  }

  // Moving an unbound main conversation surface (e.g. singleton
  // nexus-conversation) into the right rail: open the dedicated bound
  // right-rail surface so subsequent main channel navigation cannot hijack it,
  // and close the old main copy so zero duplicates remain.
  if (!openInputs || openInputs.length === 0) {
    return false;
  }
  if (layout.state.maximized) {
    layout.restoreMaximizedSurface();
  }
  const openedId = layout.openSurface(openInputs[0]!);
  for (const extra of openInputs.slice(1)) {
    layout.openSurface(extra);
  }
  for (const duplicate of unbound) {
    if (duplicate.surface.id !== openedId) {
      layout.closeSurface(duplicate.surface.id);
    }
  }
  if (openedId) {
    layout.focusSurface(openedId);
  }
  return true;
}
