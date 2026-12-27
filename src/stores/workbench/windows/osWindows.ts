/**
 * (shared window handling, d70175f57): the OS windows of this Lens (the main window and its pop-outs), as this
 * renderer sees them. Each OS window is its own renderer with its own layout; Lens main
 * keeps the list and tells every window what the others hold, so "one instance per thing"
 * (story 1) can search every window, and the tab menu can offer "Move to ... window".
 */
import { useSyncExternalStore } from "react";
import type { LensWindowSummary } from "@/types/electron";
import {
  surfaceMatchesOpenInputInAnotherWindow,
  type SurfaceInstance,
  type SurfaceOpenInput,
} from "@/ui/workbench/protocol";
import { TILING_LAYOUT_STORAGE_KEY } from "@/stores/workbench/layout/persistence";
import { SURFACE_STATE_STORAGE_KEY } from "@/stores/workbench/engine/surfaceStateSlice";

export const MAIN_WINDOW_ID = "main";
export const VIEW_RESTORE_STORAGE_KEY = "lens.view-restore.v1";
const WINDOW_ID_PATTERN = /^popout-[A-Za-z0-9-]{1,96}$/;

/** This renderer's window: a pop-out's id from its address (`?lensWindow=`), else main. */
export function currentWindowId(search: string = typeof window === "undefined" ? "" : window.location.search): string {
  const id = new URLSearchParams(search).get("lensWindow");
  return id && WINDOW_ID_PATTERN.test(id) ? id : MAIN_WINDOW_ID;
}

export function isPopoutWindowId(windowId: string | null | undefined): boolean {
  return Boolean(windowId && windowId !== MAIN_WINDOW_ID);
}

/**
 * Where a window's layout is saved. The main window keeps the existing key, so its saved
 * layout has the same shape and place as before story 4 (an older build reads it as is).
 * Each pop-out saves under its own key, which an older build never reads.
 */
export function windowLayoutStorageKey(windowId: string): string {
  return isPopoutWindowId(windowId)
    ? `${TILING_LAYOUT_STORAGE_KEY}::window:${windowId}`
    : TILING_LAYOUT_STORAGE_KEY;
}

/** Where a window's engine-owned surface state (a Files tab's open files, a Browser
 * tab's pages) is saved: the main window keeps the existing key; each pop-out its own. */
export function windowSurfaceStateStorageKey(windowId: string): string {
  return isPopoutWindowId(windowId)
    ? `${SURFACE_STATE_STORAGE_KEY}::window:${windowId}`
    : SURFACE_STATE_STORAGE_KEY;
}

/** Where a window's takeover restore snapshot is saved: the main window keeps the
 * existing key; each pop-out gets its own so it never touches another window's snapshot. */
export function windowViewRestoreStorageKey(windowId: string): string {
  return isPopoutWindowId(windowId)
    ? `${VIEW_RESTORE_STORAGE_KEY}::window:${windowId}`
    : VIEW_RESTORE_STORAGE_KEY;
}

/**
 * Pop-outs need the desktop app (Lens main makes the OS windows) in its desktop layout.
 * The browser build and the phone (and a desktop window narrow enough for the phone
 * layout) keep the in-window float as Pop out's fallback.
 */
export function osWindowsAvailable(): boolean {
  if (typeof window === "undefined" || typeof window.lensElectron?.moveTabsToWindow !== "function") return false;
  if (typeof document !== "undefined") {
    const root = document.documentElement;
    if (root.hasAttribute("data-lens-phone") || root.dataset.lensMobile) return false;
  }
  return true;
}

// the pattern: a window's layout written this session wins over what
// storage holds, so a failed write (quota, denied) or a denied read never loses it. Lens
// main keeps a second copy of a pop-out's layout for the next start.
const sessionLayouts = new Map<string, string>();
const lastSavedAtByWindow = new Map<string, number>();

/** Monotonic revision timestamp stamped onto serialized pop-out layouts (`0` when absent). */
export function readLayoutSavedAt(raw: string | null | undefined): number {
  if (!raw) return 0;
  try {
    const parsed = JSON.parse(raw) as { savedAt?: unknown };
    return typeof parsed?.savedAt === "number" && Number.isFinite(parsed.savedAt) && parsed.savedAt > 0
      ? parsed.savedAt
      : 0;
  } catch {
    return 0;
  }
}

function stampPopoutLayout(windowId: string, serialized: string): string {
  try {
    const parsed = JSON.parse(serialized) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || parsed.schemaVersion !== 2) {
      return serialized;
    }
    const existingSavedAt = readLayoutSavedAt(readWindowLayout(windowId));
    const prev = Math.max(lastSavedAtByWindow.get(windowId) ?? 0, existingSavedAt);
    const next = Math.max(Date.now(), prev + 1);
    lastSavedAtByWindow.set(windowId, next);
    return JSON.stringify({ ...parsed, savedAt: next });
  } catch {
    return serialized;
  }
}

/** Remember a mirrored layout restored from Lens main so later writes advance past its `savedAt`. */
export function recordRestoredWindowLayout(windowId: string, serialized: string): void {
  sessionLayouts.set(windowId, serialized);
  const ts = readLayoutSavedAt(serialized);
  if (ts > (lastSavedAtByWindow.get(windowId) ?? 0)) lastSavedAtByWindow.set(windowId, ts);
}

/** Save a window's serialized layout: in memory for the session, then to storage. */
export function writeWindowLayout(windowId: string, serialized: string): void {
  const payload = isPopoutWindowId(windowId) ? stampPopoutLayout(windowId, serialized) : serialized;
  sessionLayouts.set(windowId, payload);
  try {
    window.localStorage.setItem(windowLayoutStorageKey(windowId), payload);
  } catch {
    // Storage is best effort; the session copy (and Lens main's mirror) still hold it.
  }
  if (isPopoutWindowId(windowId)) {
    void window.lensElectron?.saveWindowLayout?.(payload)?.catch(() => undefined);
  }
}

/** A window's serialized layout: this session's copy first, else storage. */
export function readWindowLayout(windowId: string): string | null {
  const held = sessionLayouts.get(windowId);
  if (held !== undefined) return held;
  try {
    return window.localStorage.getItem(windowLayoutStorageKey(windowId));
  } catch {
    return null;
  }
}

/** A pop-out is gone (its tabs went back): forget its saved layout everywhere. */
export function forgetWindowLayout(windowId: string): void {
  sessionLayouts.delete(windowId);
  lastSavedAtByWindow.delete(windowId);
  try {
    window.localStorage.removeItem(windowLayoutStorageKey(windowId));
    window.localStorage.removeItem(windowSurfaceStateStorageKey(windowId));
    if (isPopoutWindowId(windowId)) {
      window.localStorage.removeItem(windowViewRestoreStorageKey(windowId));
    }
  } catch {
    // ignore
  }
}

/** A published surface: the tab's record, whether it can be seen there now, plus a Files tab's open files. */
export type PublishedSurface = SurfaceInstance & { openPaths?: string[]; inSight?: boolean };

export type OsWindow = {
  windowId: string;
  kind: "main" | "popout";
  title: string;
  surfaces: PublishedSurface[];
};

let windows: readonly OsWindow[] = [];
const listeners = new Set<() => void>();

function isSurfaceRecord(value: unknown): value is PublishedSurface {
  return Boolean(
    value &&
      typeof value === "object" &&
      typeof (value as { id?: unknown }).id === "string" &&
      typeof (value as { kind?: unknown }).kind === "string",
  );
}

/** Lens main's window list (every window, this one included). */
export function setOsWindows(list: readonly LensWindowSummary[]): void {
  windows = list
    .filter((entry) => entry && typeof entry.windowId === "string")
    .map((entry) => ({
      windowId: entry.windowId,
      kind: entry.kind === "popout" ? "popout" : "main",
      title: typeof entry.title === "string" ? entry.title : "Lens",
      surfaces: Array.isArray(entry.surfaces) ? entry.surfaces.filter(isSurfaceRecord) : [],
    }));
  for (const listener of listeners) listener();
}

export function getOsWindows(): readonly OsWindow[] {
  return windows;
}

/** The other open windows, main first. */
export function otherOsWindows(selfId: string = currentWindowId()): OsWindow[] {
  return windows
    .filter((entry) => entry.windowId !== selfId)
    .sort((a, b) => (a.kind === b.kind ? 0 : a.kind === "main" ? -1 : 1));
}

export function subscribeOsWindows(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useOsWindows(): readonly OsWindow[] {
  return useSyncExternalStore(subscribeOsWindows, getOsWindows, getOsWindows);
}

/** "Main window", or the pop-out's own title. */
export function osWindowLabel(entry: Pick<OsWindow, "kind" | "title">): string {
  return entry.kind === "main" ? "Main window" : `${entry.title} window`;
}

/**
 * Story 1's identity check, across windows: the tab another window holds for this open,
 * if any. This window's own tabs are searched first by the caller (findOpenTab).
 */
export function findOpenTabInOtherWindows(
  input: SurfaceOpenInput,
  selfId: string = currentWindowId(),
): { windowId: string; surface: PublishedSurface } | null {
  for (const entry of otherOsWindows(selfId)) {
    for (const surface of entry.surfaces) {
      if (surfaceMatchesOpenInputInAnotherWindow(surface, input)) {
        return { windowId: entry.windowId, surface };
      }
    }
  }
  return null;
}

/** The other window whose Files tab has `path` open (jump design frame C). */
export function findOpenFileInOtherWindows(
  path: string,
  selfId: string = currentWindowId(),
): { windowId: string; surfaceId: string } | null {
  for (const entry of otherOsWindows(selfId)) {
    for (const surface of entry.surfaces) {
      if (surface.kind === "files" && surface.openPaths?.includes(path)) {
        return { windowId: entry.windowId, surfaceId: surface.id };
      }
    }
  }
  return null;
}

/**
 * jump design frame C: opening a file that only another window's Files tab holds brings that
 * window forward with its Files tab and that file shown. A file this window holds (or no
 * window holds) opens here as before. Returns true when another window took the open.
 */
export function openFileInOtherWindow(path: string, selfId: string = currentWindowId()): boolean {
  if (!path || !osWindowsAvailable()) return false;
  const self = windows.find((entry) => entry.windowId === selfId);
  if (self?.surfaces.some((surface) => surface.kind === "files" && surface.openPaths?.includes(path))) {
    return false;
  }
  const hit = findOpenFileInOtherWindows(path, selfId);
  return hit ? focusTabInWindow(hit.windowId, hit.surfaceId, { openFile: path }) : false;
}

/** Bring another window forward with `surfaceId` focused (and `openFile` shown, if any). */
export function focusTabInWindow(
  windowId: string,
  surfaceId: string,
  options: { openFile?: string } = {},
): boolean {
  const focus = typeof window === "undefined" ? undefined : window.lensElectron?.focusWindowTab;
  if (!focus) return false;
  void focus({ windowId, surfaceId, ...(options.openFile ? { openFile: options.openFile } : {}) }).catch(
    () => undefined,
  );
  return true;
}

/** Tests only. */
export function resetOsWindowsForTests(): void {
  windows = [];
  sessionLayouts.clear();
  lastSavedAtByWindow.clear();
  for (const listener of listeners) listener();
}
