import type { LayoutPort } from "@/ports";
import {
  findOpenTab,
  findSurfaceRegion,
  regionHoldsExclusiveSurface,
  type SurfaceOpenInput,
  type WorkbenchLayoutState,
} from "@/ui/workbench/protocol";
import {
  LOCAL_SHELL_TITLE,
  isLocalShellSurface,
  localSessionShellKey,
  mainShellOpenInput,
  sessionShellOpenInput,
} from "./localShell";

/**
 * Shells are tabs (T-910 story 3, main-v4). Each chat session has its own Shell tab
 * ("Timber · Shell") and the window has one Main shell; both open through the work area's
 * ordinary tab open (`LayoutPort.openTab`), so they land in the bottom split by the one
 * placement table (paneTabs DEFAULT_PANE_TARGET.terminal) and an open that finds the
 * Shell already open jumps to its tab (identity = terminal endpoint). This replaces the
 * old bottom Shell drawer, which showed one Shell at a time and swapped it to follow the
 * selected chat.
 *
 * A tab is a view: switching away, moving it or closing it releases only its attachment.
 * The PTY keeps running in Lens main (owned by this window's webContents, T-975 L1) and
 * the next view reattaches through main's bounded replay. Ending the PTY is explicit
 * (`endShellTab`).
 */

export type ShellTab = { surfaceId: string; endpointId: string };

// A session's Shell exists only after explicit Shell or Run prepared it in this layout
// owner; a tab binding alone (or a restored layout) is never proof. Keyed by the layout
// owner's stable getState (distinct per window).
const startedByOwner = new WeakMap<object, Set<string>>();

function owner(layout: LayoutPort): object {
  return layout.getState ?? layout;
}

function read(layout: LayoutPort): WorkbenchLayoutState {
  return layout.getState?.() ?? layout.state;
}

/** Mark a session only once explicit Shell or Run confirms a host PTY.
 * The view does not own liveness; main still refuses a reattach on a miss. */
export function markOperatorSessionShellStarted(
  layout: LayoutPort,
  { sessionKey }: { sessionKey: string },
): void {
  if (!sessionKey) return;
  let started = startedByOwner.get(owner(layout));
  if (!started) startedByOwner.set(owner(layout), (started = new Set()));
  started.add(sessionKey);
}

/** Whether native preparation has confirmed a PTY in this layout owner. */
export function hasStartedOperatorShell(layout: LayoutPort, sessionKey: string): boolean {
  return startedByOwner.get(owner(layout))?.has(sessionKey) === true;
}

/** "Timber · Shell": the session Shell is named after its chat's tab. */
export function sessionShellTitle(chatTitle: string | null | undefined): string {
  const name = chatTitle?.trim();
  return name ? `${name} · ${LOCAL_SHELL_TITLE}` : LOCAL_SHELL_TITLE;
}

/** The Shell title for the chat tab `frame`. */
export function sessionShellTitleFor(layout: LayoutPort, frame: string | null | undefined): string {
  return sessionShellTitle(frame ? read(layout).surfaces[frame]?.title : null);
}

/**
 * The Shell tab is what the user sees and types into right now: the active surface, the
 * shown tab of an open tiled region, not floating and not behind an expanded tab. Run and
 * the focus hand-off only ever target a showing Shell.
 */
export function isShellTabShowing(state: WorkbenchLayoutState, surfaceId: string): boolean {
  if (state.activeSurfaceId !== surfaceId) return false;
  const regionId = findSurfaceRegion(state, surfaceId);
  if (!regionId || regionId === "left") return false;
  const region = state.regions[regionId];
  if (region.mode !== "open" || region.activeSurfaceId !== surfaceId) return false;
  if (state.floating.some((overlay) => overlay.ref.surfaceId === surfaceId)) return false;
  return !state.maximized || state.maximized.surfaceId === surfaceId;
}

/** The session whose Shell tab `surfaceId` is, if it is one. */
export function sessionShellKeyOfTab(state: WorkbenchLayoutState, surfaceId: string | null | undefined) {
  const surface = surfaceId ? state.surfaces[surfaceId] : undefined;
  return isLocalShellSurface(surface) ? localSessionShellKey(surface?.terminalBinding) : undefined;
}

/** A Shell tab can open: the work area exists and no takeover holds it. */
export function canOpenShellTab(state: WorkbenchLayoutState): boolean {
  const tree = state.regions.main?.tree ?? null;
  return tree !== null && !regionHoldsExclusiveSurface(state.surfaces, tree);
}

function isOpenTiled(layout: LayoutPort, input: SurfaceOpenInput): boolean {
  return findOpenTab(read(layout), input)?.placement === "tiled";
}

/** Is this session's Shell (or, with no session, the Main shell) open as a tab? */
export function isShellTabOpen(layout: LayoutPort, options: { sessionKey?: string } = {}): boolean {
  if (options.sessionKey !== undefined) {
    return hasStartedOperatorShell(layout, options.sessionKey) &&
      isOpenTiled(layout, sessionShellOpenInput(options.sessionKey));
  }
  return isOpenTiled(layout, mainShellOpenInput());
}

function openShellTab(layout: LayoutPort, input: SurfaceOpenInput): ShellTab | null {
  if (!layout.openTab || !canOpenShellTab(read(layout))) return null;
  const endpointId = input.terminalBinding!.endpoint.endpointId;
  const surfaceId = layout.openTab(input);
  const after = read(layout);
  const surface = surfaceId ? after.surfaces[surfaceId] : undefined;
  if (!surface || surface.terminalBinding?.endpoint.endpointId !== endpointId) return null;
  if (!findSurfaceRegion(after, surfaceId) && !after.floating.some((overlay) => overlay.ref.surfaceId === surfaceId)) {
    return null;
  }
  return { surfaceId, endpointId };
}

/** Open (or jump to) a started session's Shell tab. Never starts a PTY. */
export function openSessionShellTab(
  layout: LayoutPort,
  { sessionKey, title }: { sessionKey: string; title?: string },
): ShellTab | null {
  if (!sessionKey || !hasStartedOperatorShell(layout, sessionKey)) return null;
  return openShellTab(layout, sessionShellOpenInput(sessionKey, title ?? LOCAL_SHELL_TITLE));
}

/** Open (or jump to) the window's Main shell, first started in `cwd`. */
export function openMainShellTab(layout: LayoutPort, { cwd }: { cwd?: string | null } = {}): ShellTab | null {
  return openShellTab(layout, mainShellOpenInput(cwd));
}

/**
 * "End shell" (the Shell tab's menu): stop the PTY in Lens main, then close its tab. Main
 * checks that this window owns the endpoint. Closing the tab alone keeps the Shell running.
 */
export async function endShellTab(layout: LayoutPort, surfaceId: string): Promise<void> {
  const surface = read(layout).surfaces[surfaceId];
  const endpointId = isLocalShellSurface(surface) ? surface?.terminalBinding?.endpoint.endpointId : undefined;
  const close = typeof window === "undefined" ? undefined : window.lensElectron?.terminalClose;
  if (!endpointId || !close) return;
  await close(endpointId);
  if (read(layout).surfaces[surfaceId]) layout.closeSurface(surfaceId);
}
