/**
 * T-1806 (re-ported from T-910 story 4, d70175f57): what every OS window (the main window and each pop-out) runs to take part
 * in the window model:
 * - take tabs Lens main delivers (from another window, or a closed pop-out's saved tabs)
 *   and acknowledge them, so the source can let go;
 * - focus a tab when another window opens something this window holds (one instance per
 *   thing across windows), and show a file in its Files tab (jump-v4 frame C);
 * - tell Lens main what this window holds (debounced) and keep the other windows' list;
 * - a pop-out: return every tab to the main window when it is closed (its title-bar ×,
 *   Esc, or the OS close: all three go through Lens main's close interception), and close
 *   itself once it holds nothing;
 * - a pop-out whose storage lost its layout restores the copy Lens main mirrored (T-1724).
 */
import { useEffect, useRef } from "react";
import type { LayoutPort } from "@/ports";
import type { LensWindowDelivery } from "@/types/electron";
import { requestExplorerFileOpen } from "@/stores/workbench/explorer";
import { toast } from "@/stores/toasts";
import { deserializeLayout } from "@/stores/workbench/layout/persistence";
import { registerWindowEscapeDismissal } from "@/ui/workbench/overlays/escapeCoordinator";
import { notifySurfaceRevealed } from "@/stores/workbench/layout/surfaceReveal";
import {
  MAIN_WINDOW_ID,
  forgetWindowLayout,
  isPopoutWindowId,
  setOsWindows,
  type PublishedSurface,
} from "@/stores/workbench/windows/osWindows";
import { windowTabIds, type WorkbenchLayoutState } from "@/ui/workbench/protocol";
import { allMovableTabIds, isTabMoving, moveTabsToWindow, receiveTabs } from "./tabTransfer";

const PUBLISH_DEBOUNCE_MS = 150;

/** What this window tells the others it holds: its tabs, and a Files tab's open files. */
export function windowSnapshot(
  state: WorkbenchLayoutState,
  surfaceSnapshot: (surfaceId: string) => Record<string, unknown> | undefined,
): { title: string; surfaces: PublishedSurface[] } {
  const ids = windowTabIds(state);
  const surfaces = ids.map((id) => {
    const surface = state.surfaces[id]!;
    if (surface.kind !== "files") return surface as PublishedSurface;
    const openPaths = surfaceSnapshot(id)?.openPaths;
    return {
      ...surface,
      ...(Array.isArray(openPaths)
        ? { openPaths: openPaths.filter((path): path is string => typeof path === "string") }
        : {}),
    } as PublishedSurface;
  });
  const activeMain = state.regions.main.activeSurfaceId;
  const titled = activeMain && ids.includes(activeMain) ? state.surfaces[activeMain] : state.surfaces[ids[0] ?? ""];
  return { title: titled?.title ?? "Lens", surfaces: JSON.parse(JSON.stringify(surfaces)) as PublishedSurface[] };
}

/** A restored pop-out whose own storage lost its layout takes the copy Lens main kept. */
function restoreMirroredLayout(port: LayoutPort, savedLayout: string | undefined): void {
  if (!savedLayout || !port.restoreLayout) return;
  const state = port.getState?.() ?? port.state;
  if (windowTabIds(state).length > 0) return;
  let saved: WorkbenchLayoutState | null = null;
  try {
    saved = deserializeLayout(savedLayout);
  } catch {
    saved = null;
  }
  if (saved && windowTabIds(saved).length > 0) {
    port.restoreLayout({ ...saved, regions: { ...saved.regions, left: { ...saved.regions.left, mode: "closed" } } });
  }
}

export function useOsWindowHost(
  port: LayoutPort,
  options: { surfaceSnapshot?: (surfaceId: string) => Record<string, unknown> | undefined } = {},
): void {
  const portRef = useRef(port);
  portRef.current = port;
  const snapshotRef = useRef(options.surfaceSnapshot);
  snapshotRef.current = options.surfaceSnapshot;
  const windowId = port.windowId ?? MAIN_WINDOW_ID;
  const popout = isPopoutWindowId(windowId);
  // A pop-out closes itself when empty only once it is sure it should hold something.
  const bootRef = useRef<{ booted: boolean; awaitingTabs: boolean; heldTabs: boolean; closing: boolean }>({
    booted: false,
    awaitingTabs: false,
    heldTabs: false,
    closing: false,
  });

  useEffect(() => {
    const api = typeof window === "undefined" ? undefined : window.lensElectron;
    if (!api?.takeWindowInbox) return undefined;
    let disposed = false;
    const handled = new Set<string>();
    const handle = (delivery: LensWindowDelivery) => {
      if (disposed || !delivery || typeof delivery.requestId !== "string") return;
      if (handled.has(delivery.requestId)) return;
      handled.add(delivery.requestId);
      try {
        const surfaceIds = receiveTabs(portRef.current, delivery);
        if (surfaceIds.length > 0) bootRef.current.awaitingTabs = false;
        api.ackWindowInbox?.({ requestId: delivery.requestId, ok: true, surfaceIds });
      } catch (error) {
        api.ackWindowInbox?.({
          requestId: delivery.requestId,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    };
    const offInbox = api.onWindowInbox?.(handle);
    const offFocus = api.onFocusWindowTab?.(({ surfaceId, openFile }) => {
      const current = portRef.current;
      const state = current.getState?.() ?? current.state;
      if (!surfaceId || !state.surfaces[surfaceId]) return;
      current.focusSurface(surfaceId);
      if (openFile) requestExplorerFileOpen(openFile, { targetSurfaceId: surfaceId });
      notifySurfaceRevealed(surfaceId);
    });
    const offWindows = api.onWindowsChanged?.((list) => setOsWindows(list));
    const offClose = popout
      ? api.onWindowCloseRequested?.(() => {
          // Closing a pop-out returns every tab, with its state, to the main window.
          const current = portRef.current;
          const state = current.getState?.() ?? current.state;
          bootRef.current.closing = true;
          void moveTabsToWindow(current, allMovableTabIds(state), { kind: "window", windowId: MAIN_WINDOW_ID }, {
            closeSource: true,
          }).then((result) => {
            if (result.ok) return;
            bootRef.current.closing = false;
            toast({ kind: "error", message: `Could not close the window. ${result.error}` });
          });
        })
      : undefined;
    // T-1799 in a real OS window: Esc (when nothing else in the window takes it) closes
    // the pop-out the same way its × and the OS close do.
    const offEscape = popout
      ? registerWindowEscapeDismissal(() => {
          void api.windowCommand?.("close");
        })
      : undefined;
    void api.takeWindowInbox().then((inbox) => {
      if (disposed) return;
      bootRef.current.awaitingTabs = Boolean(inbox?.awaitingTabs);
      restoreMirroredLayout(portRef.current, popout ? inbox?.savedLayout : undefined);
      for (const delivery of inbox?.deliveries ?? []) handle(delivery);
      bootRef.current.booted = true;
      closeIfEmpty();
    }).catch(() => undefined);
    return () => {
      disposed = true;
      offInbox?.();
      offFocus?.();
      offWindows?.();
      offClose?.();
      offEscape?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [popout]);

  const closeIfEmpty = () => {
    if (!popout) return;
    const boot = bootRef.current;
    const current = portRef.current;
    const state = current.getState?.() ?? current.state;
    const tabs = windowTabIds(state);
    if (tabs.length > 0) {
      boot.heldTabs = true;
      return;
    }
    if (!boot.booted || boot.closing || boot.awaitingTabs) return;
    if (tabs.some((id) => isTabMoving(id))) return;
    boot.closing = true;
    // Its saved layout goes with it: an emptied pop-out leaves no keys behind.
    current.suspendPersistence?.({ discard: true });
    forgetWindowLayout(windowId);
    void window.lensElectron?.closeWindowSelf?.();
  };

  // Publish what this window holds; a pop-out left with nothing closes.
  const state = port.state;
  useEffect(() => {
    closeIfEmpty();
    const api = typeof window === "undefined" ? undefined : window.lensElectron;
    if (!api?.publishWindow) return undefined;
    const timer = setTimeout(() => {
      const snapshot = windowSnapshot(state, (id) => snapshotRef.current?.(id));
      void api.publishWindow!(snapshot)
        .then((list) => {
          if (Array.isArray(list)) setOsWindows(list);
        })
        .catch(() => undefined);
    }, PUBLISH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state]);
}
