/**
 * (shared window handling, d70175f57): tabs moving between OS windows
 * (popout design).
 *
 * - "Pop out" (and dragging a tab out of the window) moves the tab to a new OS window.
 * - The tab menu's "Move to ... window" moves it to another open window.
 * - Closing a pop-out moves all its tabs back to the main window.
 *
 * A tab travels as data: its open input with its own surface id, and what its state
 * carriers export (draft, queue, scroll, surface state). The source keeps the tab until the
 * destination has taken it (Gate W's source lease); only then does it let go of the tab and
 * its state. A local Shell tab's PTY is handed to the new window by Lens main (owner
 * check), never shared.
 */
import type { LayoutPort } from "@/ports";
import type { LensWindowDelivery, LensWindowTabTransfer, LensWindowTarget } from "@/types/electron";
import { toast } from "@/stores/toasts";
import { deserializeLayout } from "@/stores/workbench/layout/persistence";
import { notifySurfaceRevealed } from "@/stores/workbench/layout/surfaceReveal";
import {
  exportTabState,
  importTabState,
  releaseTabState,
} from "@/stores/workbench/windows/tabStateCarriers";
import {
  forgetWindowLayout,
  osWindowsAvailable,
  readLayoutSavedAt,
  readWindowLayout,
} from "@/stores/workbench/windows/osWindows";
import {
  canTabLeaveWindow,
  surfaceOpenInputFromInstance,
  windowTabIds,
  type SurfaceInstance,
  type SurfaceOpenInput,
  type WorkbenchLayoutState,
} from "@/ui/workbench/protocol";
import { isLocalShellSurface, localSessionShellKey } from "@/ui/terminal/localShell";
import { markOperatorSessionShellStarted } from "@/ui/terminal/shellTabs";
// A tab's scroll and a Files tab's unsaved edits travel with it (carriers register on load).
import "./tabScroll";
import "./fileEditCarrier";

/** What moving tabs out needs of a window's layout. */
export type TabTransferPort = Pick<
  LayoutPort,
  "state" | "getState" | "releaseTabs" | "suspendPersistence" | "resumePersistence"
>;

const MAX_BATCH_TABS = 24;

function read(port: Pick<LayoutPort, "state" | "getState">): WorkbenchLayoutState {
  return port.getState?.() ?? port.state;
}

function plain<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** The tab as it travels: open input (same surface id), exported state, its local PTY. */
export function tabTransferFor(
  state: WorkbenchLayoutState,
  surfaceId: string,
  options: { withState?: boolean } = {},
): LensWindowTabTransfer | null {
  if (!canTabLeaveWindow(state, surfaceId)) return null;
  const surface = state.surfaces[surfaceId]!;
  const homeRegion = surface.homeRegion ?? surface.regionAffinity;
  const input = plain({
    ...surfaceOpenInputFromInstance(surface),
    surfaceId,
    ...(homeRegion ? { homeRegion } : {}),
  });
  const endpointId = isLocalShellSurface(surface) ? surface.terminalBinding?.endpoint.endpointId : undefined;
  return {
    surfaceId,
    input: input as unknown as Record<string, unknown>,
    state: options.withState === false ? {} : exportTabState(surface),
    ...(endpointId ? { terminalEndpointId: endpointId } : {}),
  };
}

/** Tabs on their way out: a tab already moving cannot be sent twice. */
const leased = new Set<string>();
/** Outbound non-closing moves currently in flight from this window. */
const inFlightOutbound = new Set<Promise<unknown>>();

export function isTabMoving(surfaceId: string): boolean {
  return leased.has(surfaceId);
}

export type MoveTabsResult = { ok: true; windowId: string } | { ok: false; error: string };

/**
 * Move tabs of this window to `target`. With `closeSource` (a pop-out closing), the source
 * window stops saving and Lens main closes it once the destination has the tabs.
 */
export async function moveTabsToWindow(
  port: TabTransferPort,
  surfaceIds: readonly string[] | (() => readonly string[]),
  target: LensWindowTarget,
  options: { closeSource?: boolean } = {},
): Promise<MoveTabsResult> {
  const move = typeof window === "undefined" ? undefined : window.lensElectron?.moveTabsToWindow;
  if (!move) return { ok: false, error: "Pop-out windows need the Lens desktop app." };
  if (options.closeSource) {
    // Wait for any in-flight outbound tab move from this window to settle before closing it,
    // so neither its PTY handoff is torn down mid-flight nor a rejected move's tab is dropped.
    while (inFlightOutbound.size > 0) {
      await Promise.allSettled([...inFlightOutbound]);
    }
  }
  const before = read(port);
  const requestedIds = typeof surfaceIds === "function" ? surfaceIds() : surfaceIds;
  const transfers = requestedIds
    .filter((id) => !leased.has(id))
    .map((id) => tabTransferFor(before, id))
    .filter((transfer): transfer is LensWindowTabTransfer => transfer !== null);
  if (transfers.length === 0 && !options.closeSource) {
    return { ok: false, error: "This tab cannot move to another window." };
  }
  for (const transfer of transfers) leased.add(transfer.surfaceId);
  if (options.closeSource) port.suspendPersistence?.();
  const batches: LensWindowTabTransfer[][] = [];
  if (transfers.length === 0) {
    batches.push([]);
  } else {
    for (let offset = 0; offset < transfers.length; offset += MAX_BATCH_TABS) {
      batches.push(transfers.slice(offset, offset + MAX_BATCH_TABS));
    }
  }
  let releaseInFlight: () => void = () => undefined;
  let inFlightToken: Promise<void> | null = null;
  if (!options.closeSource) {
    inFlightToken = new Promise<void>((resolve) => {
      releaseInFlight = resolve;
    });
    inFlightOutbound.add(inFlightToken);
  }
  try {
    let resolvedWindowId = target.kind === "window" ? target.windowId : "";
    for (let idx = 0; idx < batches.length; idx += 1) {
      const batch = batches[idx]!;
      const isLast = idx === batches.length - 1;
      const batchTarget: LensWindowTarget =
        idx === 0 || target.kind === "window" ? target : { kind: "window", windowId: resolvedWindowId };
      const result = await move({
        target: batchTarget,
        tabs: batch,
        ...(options.closeSource && isLast ? { closeSource: true } : {}),
      });
      resolvedWindowId = result.windowId;
      // The destination has this batch: those tabs and their state leave this window.
      const surfaces = batch
        .map((transfer) => read(port).surfaces[transfer.surfaceId] ?? before.surfaces[transfer.surfaceId])
        .filter((surface): surface is SurfaceInstance => Boolean(surface));
      for (const surface of surfaces) releaseTabState(surface);
      if (batch.length > 0) port.releaseTabs?.(batch.map((transfer) => transfer.surfaceId));
      // A host that was still mounted retains its draft as it unmounts; release again after.
      setTimeout(() => {
        for (const surface of surfaces) releaseTabState(surface);
      }, 300);
    }
    return { ok: true, windowId: resolvedWindowId };
  } catch (error) {
    if (options.closeSource) port.resumePersistence?.();
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, error: message };
  } finally {
    for (const transfer of transfers) leased.delete(transfer.surfaceId);
    if (inFlightToken) inFlightOutbound.delete(inFlightToken);
    releaseInFlight();
  }
}

/** "Pop out": this tab moves to a new OS window of its own. */
export async function popOutTab(
  port: TabTransferPort,
  surfaceId: string,
  bounds?: { width: number; height: number; x?: number; y?: number },
): Promise<MoveTabsResult> {
  const result = await moveTabsToWindow(port, [surfaceId], { kind: "new", ...(bounds ? { bounds } : {}) });
  if (!result.ok) toast({ kind: "error", message: `Could not pop out the tab. ${result.error}` });
  return result;
}

/** "Move to ... window": this tab moves to another open window. */
export async function moveTabToWindow(port: TabTransferPort, surfaceId: string, windowId: string): Promise<MoveTabsResult> {
  const result = await moveTabsToWindow(port, [surfaceId], { kind: "window", windowId });
  if (!result.ok) toast({ kind: "error", message: `Could not move the tab. ${result.error}` });
  return result;
}

export function canPopOut(state: WorkbenchLayoutState, surfaceId: string): boolean {
  return osWindowsAvailable() && canTabLeaveWindow(state, surfaceId);
}

/** Every tab a pop-out holds, for its close (they all go back to the main window). */
export function allMovableTabIds(state: WorkbenchLayoutState): string[] {
  return windowTabIds(state).filter((id) => canTabLeaveWindow(state, id));
}

/** A closed pop-out's saved tabs, when its renderer could not send them itself:
 * whichever of local storage and Lens main's mirrored copy is fresher (and valid). */
function persistedTransfers(windowId: string, mirrored?: string): LensWindowTabTransfer[] {
  if (typeof window === "undefined") return [];
  const localRaw = readWindowLayout(windowId);
  const preferMirror = Boolean(mirrored) && readLayoutSavedAt(mirrored) > readLayoutSavedAt(localRaw);
  const candidates = preferMirror ? [mirrored ?? null, localRaw] : [localRaw, mirrored ?? null];
  let saved: WorkbenchLayoutState | null = null;
  for (const raw of candidates) {
    if (!raw) continue;
    try {
      saved = deserializeLayout(raw);
    } catch {
      saved = null;
    }
    if (saved) break;
  }
  if (!saved) return [];
  return allMovableTabIds(saved)
    .map((id) => tabTransferFor(saved, id, { withState: false }))
    .filter((transfer): transfer is LensWindowTabTransfer => transfer !== null);
}

/**
 * Take a delivery from Lens main: tabs from another window (with their state), or a closed
 * pop-out's saved tabs. Returns the surface ids now held here.
 */
export function receiveTabs(port: LayoutPort, delivery: LensWindowDelivery): string[] {
  const transfers = [
    ...(Array.isArray(delivery.tabs) ? delivery.tabs : []),
    ...(delivery.adoptWindowId ? persistedTransfers(delivery.adoptWindowId, delivery.adoptLayout) : []),
  ];
  const inputs = transfers.map(
    (transfer) => ({ ...(transfer.input as SurfaceOpenInput), surfaceId: transfer.surfaceId }) as SurfaceOpenInput,
  );
  const adoptedTransfers =
    inputs.length > 0
      ? port.adoptTabTransfers
        ? port.adoptTabTransfers(inputs)
        : (port.adoptTabs?.(inputs) ?? []).map((targetId, index) => {
            const sourceId = inputs[index]?.surfaceId ?? targetId;
            return { sourceId, targetId, merged: targetId !== sourceId };
          })
      : [];
  const adopted = adoptedTransfers.map((entry) => entry.targetId);
  const targetBySource = new Map(adoptedTransfers.map((entry) => [entry.sourceId, entry]));
  const after = read(port);
  const resolved: Array<{
    transfer: LensWindowTabTransfer;
    surface: SurfaceInstance;
    merged: boolean;
  }> = [];
  for (const transfer of transfers) {
    const match = targetBySource.get(transfer.surfaceId);
    const targetId = match?.targetId ?? transfer.surfaceId;
    const surface = after.surfaces[targetId];
    if (!surface) {
      throw new Error(`Could not adopt transferred tab "${transfer.surfaceId}".`);
    }
    resolved.push({ transfer, surface, merged: Boolean(match?.merged) });
  }
  for (const { transfer, surface, merged } of resolved) {
    importTabState(surface, transfer.state, merged ? { merge: true } : undefined);
    // Lens main handed this Shell's PTY to this window: it is started here now.
    const sessionKey = transfer.handedOff ? localSessionShellKey(surface.terminalBinding) : undefined;
    if (sessionKey) markOperatorSessionShellStarted(port, { sessionKey });
  }
  const last = adopted[adopted.length - 1];
  if (last) notifySurfaceRevealed(last);
  if (delivery.forgetWindowId && typeof window !== "undefined") forgetWindowLayout(delivery.forgetWindowId);
  return adopted;
}
