// Real move (no duplicate panes) when explicitly opening a bound agent
// session in main or in the right rail.
import type { LayoutPort } from "@/ports/layout/LayoutPort";
import { notifySurfaceOpenRequested, notifySurfaceRevealed } from "@/stores/workbench/layout/surfaceReveal";
import { docksIntoWholeScreen } from "@/stores/workbench/layout/wholeScreenRail";
import { getActiveViewSlotLocks } from "@/stores/workbench/layout/viewSlotLocks";
import {
  chatPaneBindingEquals,
  type ChatPaneBinding,
} from "@/ui/workbench/protocol/chatPaneBinding";
import {
  findSurfaceRegion,
  surfaceIdsInTree,
  isBesideWholeScreen,
} from "@/ui/workbench/protocol/layoutReducer";
import {
  cardinalOccupant,
  ownedSurfaceIds,
  regionHasExclusiveOccupant,
} from "@/ui/workbench/protocol/surfaceCardinality";
import type {
  RegionId,
  SurfaceInstance,
  SurfaceOpenInput,
  WorkbenchLayoutState,
} from "@/ui/workbench/protocol/tiling";

export type SessionSurfaceMoveOutcome = "moved" | "refused" | "not-found";

type SessionMoveLayout = Pick<
  LayoutPort,
  | "state"
  | "getState"
  | "openSurface"
  | "moveSurface"
  | "focusSurface"
  | "closeSurface"
  | "closeFloatingSurface"
  | "updateSurfaceParams"
  | "restoreRegion"
  | "restoreMaximizedSurface"
  | "dockFloatingSurface"
> &
  Partial<Pick<LayoutPort, "focusFloatingSurface" | "snapSurface">>;

const NEXUS_EXTENSION_ID = "lens.nexus";
const NEXUS_HOME_SURFACE_ID = "nexus";
const NEXUS_HOME_COMPANION_SURFACE_ID = "nexus-pane";
const NEXUS_CONVERSATION_SURFACE_ID = "nexus-conversation";

function isNexusHomeCompanionSurface(
  surface: SurfaceInstance | undefined,
): surface is SurfaceInstance {
  return (
    surface?.kind === "extension" &&
    surface.extensionId === NEXUS_EXTENSION_ID &&
    surface.extensionSurfaceId === NEXUS_HOME_COMPANION_SURFACE_ID &&
    surface.regionClaim === "exclusive" &&
    surface.companionOf?.extensionId === NEXUS_EXTENSION_ID &&
    surface.companionOf?.extensionSurfaceId === NEXUS_HOME_SURFACE_ID &&
    surface.closePolicy !== "locked"
  );
}

function isNexusDmRequest(args: {
  extensionId: string;
  surfaceId?: string;
  params?: Readonly<Record<string, unknown>>;
  chatBinding?: ChatPaneBinding;
}): boolean {
  if (
    args.extensionId !== NEXUS_EXTENSION_ID ||
    args.surfaceId !== NEXUS_CONVERSATION_SURFACE_ID
  ) {
    return false;
  }
  const bindingMode = args.chatBinding?.target?.mode;
  const paramMode = args.params?.mode;
  if (bindingMode !== undefined) {
    return (
      bindingMode === "dm" && (paramMode === undefined || paramMode === "dm")
    );
  }
  return paramMode === "dm";
}

/**
 * Explicit host-owned replacement for the Nexus Home `nexus-pane` right-rail
 * companion when opening or moving a `lens.nexus:nexus-conversation` DM into
 * `right`. `locked-closed` slots, non-DM conversation modes, and all other
 * exclusive occupants remain strictly refused.
 */
export function canReplaceNexusHomeCompanionInRight(args: {
  state: WorkbenchLayoutState;
  extensionId: string;
  surfaceId?: string;
  params?: Readonly<Record<string, unknown>>;
  chatBinding?: ChatPaneBinding;
  targetRegion: "main" | "right";
  excludingSurfaceId?: string;
}): boolean {
  const {
    state,
    extensionId,
    surfaceId,
    params,
    chatBinding,
    targetRegion,
    excludingSurfaceId,
  } = args;
  if (targetRegion !== "right") return false;
  if (getActiveViewSlotLocks().right?.mode === "locked-closed") return false;
  if (!isNexusDmRequest({ extensionId, surfaceId, params, chatBinding })) {
    return false;
  }
  const exclusives = ownedSurfaceIds(state, "right")
    .filter((id) => id !== excludingSurfaceId)
    .map((id) => state.surfaces[id])
    .filter((surface) => surface?.regionClaim === "exclusive");
  return (
    exclusives.length > 0 &&
    exclusives.every((surface) => isNexusHomeCompanionSurface(surface))
  );
}

/**
 * Retire only the replaceable Nexus Home `nexus-pane` companion from `right`
 * (including when `right` is closed with `nexus-pane` in `previousTree`) so
 * subsequent ordinary `moveSurface` / `dockFloatingSurface` / `openSurface`
 * calls reconcile `main` focus and navigation history normally and never leave
 * a stale companion in `previousTree`.
 */
export function retireNexusHomeCompanionInRight(args: {
  layout: SessionMoveLayout;
  readState: () => WorkbenchLayoutState;
  extensionId: string;
  surfaceId?: string;
  params?: Readonly<Record<string, unknown>>;
  chatBinding?: ChatPaneBinding;
  excludingSurfaceId?: string;
}): boolean {
  const {
    layout,
    readState,
    extensionId,
    surfaceId,
    params,
    chatBinding,
    excludingSurfaceId,
  } = args;
  const state = readState();
  if (
    !canReplaceNexusHomeCompanionInRight({
      state,
      extensionId,
      surfaceId,
      params,
      chatBinding,
      targetRegion: "right",
      excludingSurfaceId,
    })
  ) {
    return false;
  }
  const companionIds = ownedSurfaceIds(state, "right").filter(
    (id) =>
      id !== excludingSurfaceId &&
      isNexusHomeCompanionSurface(state.surfaces[id]),
  );
  if (companionIds.length === 0) return false;

  const right = state.regions.right;
  const hasPreservedCompanion = companionIds.some(
    (id) =>
      findSurfaceRegion(state, id) !== "right" &&
      surfaceIdsInTree(right.previousTree ?? null).includes(id),
  );
  if (hasPreservedCompanion && right.mode !== "open" && !right.tree) {
    layout.restoreRegion("right");
  }

  for (const companionId of companionIds) {
    if (findSurfaceRegion(readState(), companionId) === "right") {
      layout.closeSurface(companionId);
    }
  }

  return !regionHasExclusiveOccupant(readState(), "right", excludingSurfaceId);
}

function isRightRailDestinationBlocked(args: {
  state: WorkbenchLayoutState;
  extensionId: string;
  surfaceId?: string;
  params?: Readonly<Record<string, unknown>>;
  chatBinding?: ChatPaneBinding;
  excludingSurfaceId?: string;
}): boolean {
  if (getActiveViewSlotLocks().right?.mode === "locked-closed") return true;
  if (!regionHasExclusiveOccupant(args.state, "right", args.excludingSurfaceId)) {
    return false;
  }
  return !canReplaceNexusHomeCompanionInRight({
    ...args,
    targetRegion: "right",
  });
}

type LocatedSurface =
  | { placement: "floating"; overlayId: string; surface: SurfaceInstance }
  | { placement: "tiled"; regionId: RegionId; surface: SurfaceInstance };

function trimmedNonEmpty(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** The computer an agent runs on; this one goes by no name or by "local". */
function computerOf(params: Readonly<Record<string, unknown>>): string {
  const node = trimmedNonEmpty(params.node).toLowerCase();
  return node === "local" ? "" : node;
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
    trimmedNonEmpty(params.sessionId) === targetSessionId &&
    computerOf(params) === computerOf(target)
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

/**. Float is an explicit placement of the captured conversation.
 * Use the layout's detach operation, which remembers the source tab and
 * region even for a parked drawer. Respect independently opened copies. */
export function floatBoundChatSurface(
  layout: Pick<LayoutPort, "getState" | "state" | "floatSurface" | "focusFloatingSurface" | "openFloatingSurface">,
  input: SurfaceOpenInput,
) {
  const { chatBinding, extensionId } = input;
  if (!chatBinding || !extensionId || input.kind !== "extension") return;
  const state = layout.getState?.() ?? layout.state;
  const { bound } = findMatchingSessionSurfaces(state, extensionId, chatBinding);
  const existing = bound.find(match => match.placement === "floating");
  if (existing) {
    layout.focusFloatingSurface(existing.overlayId);
  } else if (bound.length) {
    const { surface } = pickPrimary(bound, "main");
    if (surface.closePolicy !== "locked" && surface.regionClaim !== "exclusive") {
      layout.floatSurface(surface.id);
    }
  } else {
    layout.openFloatingSurface(input);
  }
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
  if (
    targetRegion !== "main" &&
    getActiveViewSlotLocks()[targetRegion]?.mode === "locked-closed"
  ) {
    return false;
  }
  if (primary.placement === "tiled" && primary.regionId === targetRegion) {
    return true;
  }
  const replacingNexusCompanion =
    targetRegion === "right" &&
    regionHasExclusiveOccupant(state, "right", primary.surface.id) &&
    canReplaceNexusHomeCompanionInRight({
      state,
      extensionId: primary.surface.extensionId ?? "",
      surfaceId: primary.surface.extensionSurfaceId,
      params: primary.surface.params,
      chatBinding: primary.surface.chatBinding,
      targetRegion: "right",
      excludingSurfaceId: primary.surface.id,
    });
  if (
    regionHasExclusiveOccupant(state, targetRegion, primary.surface.id) &&
    !replacingNexusCompanion
  ) {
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

function moveLocatedSurfaceToRegion(args: {
  layout: SessionMoveLayout;
  readState: () => WorkbenchLayoutState;
  initialState: WorkbenchLayoutState;
  primary: LocatedSurface;
  targetRegion: "main" | "right";
  params: Record<string, unknown>;
  updateOptions: { title?: string };
}): SessionSurfaceMoveOutcome {
  const {
    layout,
    readState,
    initialState,
    primary,
    targetRegion,
    params,
    updateOptions,
  } = args;
  if (!canAdmitMove(initialState, primary, targetRegion)) {
    return "refused";
  }
  const replacingNexusCompanion =
    targetRegion === "right" &&
    !(primary.placement === "tiled" && primary.regionId === "right") &&
    regionHasExclusiveOccupant(initialState, "right", primary.surface.id) &&
    canReplaceNexusHomeCompanionInRight({
      state: initialState,
      extensionId: primary.surface.extensionId ?? "",
      surfaceId: primary.surface.extensionSurfaceId,
      params: primary.surface.params,
      chatBinding: primary.surface.chatBinding,
      targetRegion: "right",
      excludingSurfaceId: primary.surface.id,
    });
  if (replacingNexusCompanion) {
    if (
      !retireNexusHomeCompanionInRight({
        layout,
        readState,
        extensionId: primary.surface.extensionId ?? "",
        surfaceId: primary.surface.extensionSurfaceId,
        params: primary.surface.params,
        chatBinding: primary.surface.chatBinding,
        excludingSurfaceId: primary.surface.id,
      })
    ) {
      return "refused";
    }
  }
  if (primary.placement === "floating") {
    layout.dockFloatingSurface(primary.overlayId, targetRegion);
  } else if (primary.regionId !== targetRegion) {
    if (
      primary.regionId !== "main" &&
      primary.regionId !== "left" &&
      readState().regions[primary.regionId].mode !== "open"
    ) {
      layout.restoreRegion(primary.regionId);
    }
    layout.moveSurface(primary.surface.id, targetRegion);
  } else if (targetRegion === "right" && layout.snapSurface && docksIntoWholeScreen(readState())) {
    layout.snapSurface(primary.surface.id, "right");
  } else {
    if (
      targetRegion !== "main" &&
      readState().regions[targetRegion].mode !== "open"
    ) {
      layout.restoreRegion(targetRegion);
    }
    layout.focusSurface(primary.surface.id);
  }
  if (findSurfaceRegion(readState(), primary.surface.id) !== targetRegion) {
    return "refused";
  }
  if (
    initialState.maximized &&
    initialState.maximized.surfaceId !== primary.surface.id &&
    !isBesideWholeScreen(readState(), primary.surface.id)
  ) {
    layout.restoreMaximizedSurface();
  }
  layout.updateSurfaceParams(primary.surface.id, params, updateOptions);
  layout.focusSurface(primary.surface.id);
  return "moved";
}

/**
 * One instance per thing (Operator: clicking an agent opens its main
 * session, focused if already open): an already-open chat is focused where it
 * lives, its params refreshed and its tab flashed. Nothing moves.
 */
function focusLocatedSurface(args: {
  layout: SessionMoveLayout;
  readState: () => WorkbenchLayoutState;
  initialState: WorkbenchLayoutState;
  primary: LocatedSurface;
  params: Record<string, unknown>;
  updateOptions: { title?: string };
}): SessionSurfaceMoveOutcome {
  const { layout, readState, initialState, primary, params, updateOptions } = args;
  if (
    initialState.maximized &&
    initialState.maximized.surfaceId !== primary.surface.id
  ) {
    layout.restoreMaximizedSurface();
  }
  if (primary.placement === "floating") {
    if (layout.focusFloatingSurface) layout.focusFloatingSurface(primary.overlayId);
    else layout.dockFloatingSurface(primary.overlayId, "main");
  } else {
    if (
      primary.regionId !== "main" &&
      primary.regionId !== "left" &&
      readState().regions[primary.regionId].mode !== "open"
    ) {
      layout.restoreRegion(primary.regionId);
    }
    layout.focusSurface(primary.surface.id);
  }
  layout.updateSurfaceParams(primary.surface.id, params, updateOptions);
  if (primary.placement !== "floating") layout.focusSurface(primary.surface.id);
  // Match openTab's explicit open cue. Re-selecting the current chat changes
  // no active ID, so the phone Workspace otherwise stays on top of it.
  notifySurfaceOpenRequested({ surfaceId: primary.surface.id });
  notifySurfaceRevealed(primary.surface.id);
  return "moved";
}

/**
 * Moves an already-open session surface (main, right rail, bottom, or floating)
 * into `targetRegion` without leaving duplicate tabs. Verifies destination
 * admission synchronously against committed state before any param/close/focus
 * side effects, never closes other independently opened splits, and replaces
 * only the single chosen unbound pane after confirming the destination landed.
 *
 * Returns `"moved"` when handled, `"refused"` when destination admission blocked
 * the move (caller must NOT fall through to openSurface/navigation), or
 * `"not-found"` when no matching pane exists and destination is unblocked.
 */
export function openOrMoveBoundChatSurface(args: {
  layout: SessionMoveLayout;
  extensionId: string;
  targetRegion: "main" | "right";
  params: Record<string, unknown>;
  chatBinding: ChatPaneBinding;
  title?: string;
  openInputs?: readonly SurfaceOpenInput[];
}): SessionSurfaceMoveOutcome {
  const {
    layout,
    extensionId,
    targetRegion,
    params,
    chatBinding,
    title,
    openInputs,
  } = args;
  const readState = () => (layout.getState ? layout.getState() : layout.state);
  const initialState = readState();
  const { bound, unbound } = findMatchingSessionSurfaces(
    initialState,
    extensionId,
    chatBinding,
  );
  const incomingSurfaceId = openInputs?.[0]?.extensionSurfaceId;
  if (bound.length === 0 && unbound.length === 0) {
    if (
      targetRegion === "right" &&
      isRightRailDestinationBlocked({
        state: initialState,
        extensionId,
        surfaceId: incomingSurfaceId,
        params: openInputs?.[0]?.params ?? params,
        chatBinding,
      })
    ) {
      return "refused";
    }
    return "not-found";
  }

  const updateOptions = title ? { title } : {};

  if (targetRegion === "main") {
    if (bound.length > 0) {
      return focusLocatedSurface({
        layout,
        readState,
        initialState,
        primary: pickPrimary(bound, "main"),
        params,
        updateOptions,
      });
    }
    const movableUnbound =
      unbound.find((u) => u.placement === "floating") ??
      unbound.find((u) => u.placement === "tiled" && u.regionId !== "main");
    if (!movableUnbound) {
      // Only an existing main singleton/split surface (or none); let canonical
      // nav handle opening/updating main directly.
      return "not-found";
    }
    return moveLocatedSurfaceToRegion({
      layout,
      readState,
      initialState,
      primary: movableUnbound,
      targetRegion: "main",
      params,
      updateOptions,
    });
  }

  // targetRegion === "right"
  if (bound.length > 0) {
    return moveLocatedSurfaceToRegion({
      layout,
      readState,
      initialState,
      primary: pickPrimary(bound, "right"),
      targetRegion: "right",
      params,
      updateOptions,
    });
  }

  // Moving an unbound main conversation surface (e.g. singleton, split, or
  // popped-out floating nexus-conversation) into the right rail: verify
  // right-rail admission before any side effects, open the dedicated bound
  // right-rail surface with sourceSurfaceId so only the chosen pane's draft
  // transfers, confirm it landed in right, and only then retire that single
  // source pane (or its floating overlay handle).
  if (
    isRightRailDestinationBlocked({
      state: initialState,
      extensionId,
      surfaceId: incomingSurfaceId,
      params: openInputs?.[0]?.params ?? params,
      chatBinding,
    })
  ) {
    return "refused";
  }
  if (!openInputs || openInputs.length === 0) {
    return "not-found";
  }
  const sourceToReplace =
    unbound.find((u) => u.surface.id === initialState.activeSurfaceId) ??
    unbound.find(
      (u) =>
        u.placement === "tiled" &&
        u.regionId === "main" &&
        u.surface.id === initialState.regions.main.activeSurfaceId,
    ) ??
    unbound[0]!;
  const firstInput = openInputs[0]!;
  if (
    regionHasExclusiveOccupant(initialState, "right") &&
    !retireNexusHomeCompanionInRight({
      layout,
      readState,
      extensionId,
      surfaceId: incomingSurfaceId,
      params: firstInput.params ?? params,
      chatBinding,
    })
  ) {
    return "refused";
  }
  const firstInputWithSource: SurfaceOpenInput = {
    ...firstInput,
    params: {
      ...(firstInput.params ?? {}),
      sourceSurfaceId: sourceToReplace.surface.id,
    },
  };
  const openedId = layout.openSurface(firstInputWithSource);
  if (!openedId || findSurfaceRegion(readState(), openedId) !== "right") {
    return "refused";
  }
  if (initialState.maximized && !isBesideWholeScreen(readState(), openedId)) {
    layout.restoreMaximizedSurface();
  }
  for (const extra of openInputs.slice(1)) {
    layout.openSurface(extra);
  }
  if (
    sourceToReplace.surface.id !== openedId &&
    sourceToReplace.surface.closePolicy !== "locked"
  ) {
    if (sourceToReplace.placement === "floating") {
      layout.closeFloatingSurface(sourceToReplace.overlayId);
    } else {
      layout.closeSurface(sourceToReplace.surface.id);
    }
  }
  layout.focusSurface(openedId);
  return "moved";
}
