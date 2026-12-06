import type { LayoutPort } from "@/ports";
import { isSlotStateAllowed } from "@/stores/workbench/layout";
import {
  findSurfaceRegion,
  regionHoldsExclusiveSurface,
  surfaceIdsInTree,
  type SurfaceInstance,
  type SurfaceOpenInput,
  type WorkbenchLayoutState,
} from "@/ui/workbench/protocol";
import {
  isLocalShellSurface,
  localSessionShellKey,
  localShellOpenInput,
  localShellTerminalBinding,
} from "@/ui/terminal/localShell";

type ShellDrawerOptions = { cwd?: string | null; sessionKey?: string };
type OperatorShellDrawer = { surfaceId: string; endpointId: string };
type SessionDrawer = {
  started: Set<string>;
  // An unstarted session hides only the Shell projection, not its PTY.
  // Remember that suspension separately from a user's deliberate hide.
  suspendedMode?: WorkbenchLayoutState["regions"]["bottom"]["mode"];
};

// LayoutPort's snapshot object changes every render; getState is stable for
// its owning LayoutStore lifetime (and distinct for different windows).
const drawers = new WeakMap<object, SessionDrawer>();

function sessionDrawer(layout: LayoutPort): SessionDrawer {
  const owner = layout.getState ?? layout;
  let drawer = drawers.get(owner);
  if (!drawer) {
    drawer = { started: new Set() };
    drawers.set(owner, drawer);
  }
  return drawer;
}

function readLayout(layout: LayoutPort): WorkbenchLayoutState {
  return layout.getState?.() ?? layout.state;
}

function isSameShell(surface: SurfaceInstance | undefined, endpointId: string): boolean {
  return isLocalShellSurface(surface) && surface?.terminalBinding?.endpoint.endpointId === endpointId;
}

function isManagedOperatorShell(surface: SurfaceInstance | undefined): boolean {
  if (!isLocalShellSurface(surface) || surface?.closePolicy === "locked") return false;
  const metadata = surface?.terminalBinding?.endpoint.metadata;
  return metadata != null && typeof metadata === "object" && !Array.isArray(metadata) &&
    metadata.operatorDrawer === true;
}

/** The old bottom-region default is a scaffold view, not an operator PTY.
 * A Coding Mode owner is a real companion and must never be replaced here. */
function isLegacyDrawerPlaceholder(surface: SurfaceInstance | undefined): boolean {
  return surface?.kind === "shell" &&
    surface.regionAffinity === "bottom" &&
    !surface.companionOf &&
    surface.closePolicy !== "locked" &&
    surface.regionClaim !== "exclusive";
}

/** True only for the requested user Shell when it is actually in the open drawer. */
export function isOperatorShellDrawerOpen(
  layout: LayoutPort,
  options: ShellDrawerOptions = {},
): boolean {
  if (options.sessionKey !== undefined && !hasStartedOperatorShell(layout, options.sessionKey)) return false;
  const { surfaces, regions } = layout.state;
  const endpointId = localShellTerminalBinding(options.cwd, undefined, {
    operatorDrawer: true, sessionKey: options.sessionKey,
  }).endpoint.endpointId;
  return regions.bottom.mode === "open" &&
    surfaceIdsInTree(regions.bottom.tree).some((id) => isSameShell(surfaces[id], endpointId));
}

/** Mark a session only once explicit Run preparation confirms a host PTY.
 * The view does not own liveness; main still refuses a reattach on a miss. */
export function markOperatorSessionShellStarted(
  layout: LayoutPort,
  { sessionKey }: { sessionKey: string },
): void {
  if (sessionKey) sessionDrawer(layout).started.add(sessionKey);
}

/** Open the standalone Shell or reveal a previously prepared session Shell. */
export function openOperatorShellDrawer(
  layout: LayoutPort,
  options: ShellDrawerOptions = {},
): OperatorShellDrawer | null {
  if (options.sessionKey !== undefined && !hasStartedOperatorShell(layout, options.sessionKey)) return null;
  const drawer = sessionDrawer(layout);
  const input = localShellOpenInput({ ...options, operatorDrawer: true });
  const opened = showOperatorShellDrawer(layout, input);
  if (opened) drawer.suspendedMode = undefined;
  return opened;
}

/** Whether native preparation has confirmed a PTY in this layout owner. */
export function hasStartedOperatorShell(layout: LayoutPort, sessionKey: string): boolean {
  return drawers.get(layout.getState ?? layout)?.started.has(sessionKey) === true;
}

/** Header Shell is a reveal only in a session; it cannot start a new PTY. */
export function revealStartedOperatorShellDrawer(
  layout: LayoutPort,
  options: { sessionKey: string },
): OperatorShellDrawer | null {
  return openOperatorShellDrawer(layout, options);
}

/** Passively follow the selected chat without moving focus or starting a
 * Shell for a session that has not had its first Run. */
export function syncOperatorShellDrawer(
  layout: LayoutPort,
  { sessionKey }: { sessionKey?: string } = {},
): void {
  const drawer = sessionDrawer(layout);
  const before = readLayout(layout);
  const bottom = before.regions.bottom;
  if (drawer.suspendedMode !== undefined && bottom.mode !== drawer.suspendedMode) {
    drawer.suspendedMode = undefined;
  }
  const shellKey = (id: string) => localSessionShellKey(before.surfaces[id]?.terminalBinding);
  const shownId = bottom.mode === "open" ? surfaceIdsInTree(bottom.tree).find((id) =>
    shellKey(id) !== undefined
  ) : undefined;
  const hasSession = sessionKey !== undefined && drawer.started.has(sessionKey);
  if (shownId && hasSession && shellKey(shownId) === sessionKey) return;
  if (!shownId && drawer.suspendedMode === undefined) return;

  if (hasSession && (!before.maximized || before.maximized.surfaceId === shownId)) {
    const input = localShellOpenInput({ sessionKey, operatorDrawer: true });
    if (showOperatorShellDrawer(layout, input, false)) {
      drawer.suspendedMode = undefined;
      return;
    }
  }
  if (!shownId) return;

  // Remove the layout view only; TerminalPane releases its attachment and
  // Electron keeps the session endpoint running for a later re-attach.
  layout.closeSurface(shownId);
  const after = readLayout(layout);
  if (!surfaceIdsInTree(after.regions.bottom.tree).includes(shownId)) {
    drawer.suspendedMode = after.regions.bottom.mode;
  }
}

/** Inspect the same seat for both preflight and reveal; no layout mutation. */
function planOperatorShellDrawer(initial: WorkbenchLayoutState, endpointId: string) {
  if (!isSlotStateAllowed("bottom", true)) return null;
  const bottomTree = initial.regions.bottom.tree ?? initial.regions.bottom.previousTree ?? null;
  if (regionHoldsExclusiveSurface(initial.surfaces, bottomTree)) return null;

  const isExact = (id: string) => isSameShell(initial.surfaces[id], endpointId);
  const bottomIds = surfaceIdsInTree(bottomTree);
  const existingBottom = bottomIds.find((id) =>
    isExact(id) && initial.surfaces[id]?.regionAffinity === "bottom" &&
    !initial.floating.some((overlay) => overlay.ref.surfaceId === id)
  );
  const placeholder = bottomIds.find((id) => isLegacyDrawerPlaceholder(initial.surfaces[id]));
  const otherOperatorShell = bottomIds.find((id) =>
    !isExact(id) && isManagedOperatorShell(initial.surfaces[id]) &&
    !initial.floating.some((overlay) => overlay.ref.surfaceId === id)
  );
  const matchingFloat = initial.floating.find((overlay) => isExact(overlay.ref.surfaceId));
  const right = initial.regions.right;
  const matchingRight = surfaceIdsInTree(right.tree ?? right.previousTree ?? null).find(isExact);
  const reusableId = existingBottom ?? matchingFloat?.ref.surfaceId ?? matchingRight;

  // Do not duplicate an endpoint already placed explicitly in the center or
  // rip the user's terminal out of that view.
  if (!reusableId && surfaceIdsInTree(initial.regions.main.tree).some(isExact)) return null;
  return { existingBottom, placeholder, otherOperatorShell, matchingFloat, reusableId };
}

/** Run must not prepare a PTY for a seat the current layout already refuses. */
export function canOpenOperatorSessionShellDrawer(layout: LayoutPort, sessionKey: string): boolean {
  if (!sessionKey) return false;
  const { endpoint } = localShellTerminalBinding(undefined, undefined, { sessionKey, operatorDrawer: true });
  return planOperatorShellDrawer(readLayout(layout), endpoint.endpointId) !== null;
}

/** Reveal one projection in World's existing bottom drawer. An operator Shell
 * can replace a previous Shell in place, leaving non-Shell panes alone. */
function showOperatorShellDrawer(
  layout: LayoutPort,
  input: SurfaceOpenInput,
  focus = true,
): OperatorShellDrawer | null {
  const readState = () => readLayout(layout);
  const initial = readState();
  const endpointId = input.terminalBinding!.endpoint.endpointId;
  const plan = planOperatorShellDrawer(initial, endpointId);
  if (!plan) return null;
  const { existingBottom, placeholder, otherOperatorShell, matchingFloat, reusableId } = plan;
  const replaceableProjection = otherOperatorShell ?? placeholder;
  if (initial.maximized && initial.maximized.surfaceId !== reusableId) {
    layout.restoreMaximizedSurface();
  }

  let surfaceId: string;
  if (reusableId) {
    if (!existingBottom) {
      if (matchingFloat) layout.dockFloatingSurface(matchingFloat.id, "bottom");
      else layout.moveSurface(reusableId, "bottom");
      if (findSurfaceRegion(readState(), reusableId) !== "bottom") return null;
    }
    // Exact-ID reopen reveals a parked drawer and updates the marker without
    // changing the pane or restarting the existing endpoint's connection.
    surfaceId = !focus && existingBottom && initial.regions.bottom.mode === "open"
      ? reusableId
      : layout.openSurface({ ...input, surfaceId: reusableId });
    if (surfaceId === reusableId && placeholder && placeholder !== reusableId) {
      layout.closeSurface(placeholder);
    }
    if (surfaceId === reusableId && otherOperatorShell) layout.closeSurface(otherOperatorShell);
  } else if (replaceableProjection) {
    layout.openRegion("bottom");
    surfaceId = layout.convertSurface(replaceableProjection, input);
    if (surfaceId && focus) layout.focusSurface(surfaceId);
  } else {
    surfaceId = layout.openSurface({ ...input, placement: "split" });
  }

  if (!surfaceId) return null;
  const confirmed = layout.getState?.();
  if (confirmed && (
    confirmed.regions.bottom.mode !== "open" ||
    findSurfaceRegion(confirmed, surfaceId) !== "bottom" ||
    !isSameShell(confirmed.surfaces[surfaceId], endpointId)
  )) return null;
  if (!focus && initial.activeSurfaceId &&
    confirmed?.activeSurfaceId !== initial.activeSurfaceId &&
    confirmed?.surfaces[initial.activeSurfaceId]) {
    layout.focusSurface(initial.activeSurfaceId);
  }
  return { surfaceId, endpointId };
}
