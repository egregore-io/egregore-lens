import { useSyncExternalStore } from "react";
import { getExtensionSurface } from "@/stores/extensions";
import {
  getFileEditorForPath,
  getFileEditorsVersion,
  subscribeFileEditors,
} from "@/ui/features/explorer/fileEditorRegistry";
import type { SurfaceInstance, WorkbenchLayoutState } from "@/ui/workbench/protocol/tiling";

const surfaceActiveFilePaths = new Map<string, string>();
const activeFilePathListeners = new Set<() => void>();
let activeFilePathsVersion = 0;

function notifyActiveFilePaths(): void {
  activeFilePathsVersion += 1;
  for (const listener of [...activeFilePathListeners]) {
    listener();
  }
}

export function setSurfaceActiveFilePath(
  surfaceId: string,
  path: string | null | undefined,
): void {
  const normalized = typeof path === "string" && path.trim().length > 0 ? path : null;
  const previous = surfaceActiveFilePaths.get(surfaceId) ?? null;
  if (previous === normalized) return;
  if (normalized === null) {
    surfaceActiveFilePaths.delete(surfaceId);
  } else {
    surfaceActiveFilePaths.set(surfaceId, normalized);
  }
  notifyActiveFilePaths();
}

export function getSurfaceActiveFilePath(surfaceId: string): string | null {
  return surfaceActiveFilePaths.get(surfaceId) ?? null;
}

export function subscribeSurfaceActiveFilePaths(listener: () => void): () => void {
  activeFilePathListeners.add(listener);
  return () => {
    activeFilePathListeners.delete(listener);
  };
}

export function resetSurfaceActiveFilePathsForTest(): void {
  if (surfaceActiveFilePaths.size === 0) return;
  surfaceActiveFilePaths.clear();
  notifyActiveFilePaths();
}

function surfaceActiveFilePath(surface: SurfaceInstance): string | null {
  const live = surfaceActiveFilePaths.get(surface.id);
  if (live) return live;
  const params = surface.params;
  if (params && typeof params.activePath === "string" && params.activePath.trim()) {
    return params.activePath;
  }
  if (params && typeof params.path === "string" && params.path.trim()) {
    return params.path;
  }
  return null;
}

/**
 * Whether a surface may take the whole screen with its own left-rail tab(s) and
 * right-side tool drawer. Chat, session brief, and surfaces or active file
 * editors that opt out (`wholeScreen.eligible === false`) stay out.
 */
export function canTakeWholeScreen(
  surface: SurfaceInstance | null | undefined,
  options?: { activeFilePath?: string | null },
): boolean {
  if (!surface) return false;
  if (surface.kind === "chat" || surface.presentation === "chat") return false;
  if (surface.kind === "context" || surface.presentation === "inspector") return false;
  if (surface.extensionId && surface.extensionSurfaceId) {
    const ext = getExtensionSurface(surface.extensionId, surface.extensionSurfaceId);
    if (ext?.surface.wholeScreen?.eligible === false) return false;
  }
  if (surface.kind === "files") {
    const filePath = options?.activeFilePath ?? surfaceActiveFilePath(surface);
    if (filePath) {
      const editor = getFileEditorForPath(filePath);
      if (editor?.wholeScreen?.eligible === false) return false;
    }
  }
  return true;
}

/**
 * The surface currently owning whole-screen rails on a wide desktop workbench,
 * or null when no eligible surface is expanded or the viewport is narrow/phone.
 */
export function wholeScreenSurfaceOf(
  state: WorkbenchLayoutState,
  wideDesktop: boolean,
  options?: { activeFilePath?: string | null },
): SurfaceInstance | null {
  if (!wideDesktop || !state.maximized) return null;
  const surface = state.surfaces[state.maximized.surfaceId];
  if (!surface || !canTakeWholeScreen(surface, options)) return null;
  return surface;
}

function subscribeEligibility(listener: () => void): () => void {
  const unsubEditors = subscribeFileEditors(listener);
  const unsubPaths = subscribeSurfaceActiveFilePaths(listener);
  return () => {
    unsubEditors();
    unsubPaths();
  };
}

function eligibilitySnapshot(): string {
  return `${getFileEditorsVersion()}:${activeFilePathsVersion}`;
}

export function useCanTakeWholeScreen(
  surface: SurfaceInstance | null | undefined,
  options?: { activeFilePath?: string | null },
): boolean {
  useSyncExternalStore(subscribeEligibility, eligibilitySnapshot, eligibilitySnapshot);
  return canTakeWholeScreen(surface, options);
}

export function useWholeScreenSurface(
  state: WorkbenchLayoutState,
  wideDesktop: boolean,
  options?: { activeFilePath?: string | null },
): SurfaceInstance | null {
  useSyncExternalStore(subscribeEligibility, eligibilitySnapshot, eligibilitySnapshot);
  return wholeScreenSurfaceOf(state, wideDesktop, options);
}
