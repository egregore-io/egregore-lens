import { useEffect, useState } from "react";

/** A transient workbench cue, never serialized with a pane or its binding. */
export const WORKBENCH_SURFACE_REVEALED = "lens:workbench-surface-revealed";

/** A transient cue that someone explicitly asked to open or focus a surface
 *  (or region), even when the layout already selects it. The narrow form uses
 *  it to bring a stepped-aside rail back. Never serialized. */
export const WORKBENCH_SURFACE_OPEN_REQUESTED = "lens:workbench-surface-open-requested";

/** Told after a tab was closed, with the tab as it was. */
export const LAYOUT_SURFACE_CLOSED_EVENT = "lens:surface-closed";

export type SurfaceOpenRequest = { surfaceId?: string; regionId?: string };

export function notifySurfaceOpenRequested(request: SurfaceOpenRequest): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(WORKBENCH_SURFACE_OPEN_REQUESTED, { detail: request }));
  }
}

export function notifySurfaceRevealed(surfaceId: string): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(WORKBENCH_SURFACE_REVEALED, { detail: surfaceId }));
  }
}

/** How long a revealed tab flashes in its pane strip (jump design: two pulses). */
export const SURFACE_REVEAL_FLASH_MS = 1600;

/**
 * The surface a workbench command just revealed, for a short flash, else
 * null. opening something already open reveals its tab this way
 * (one instance per thing), and the pane strip flashes that tab.
 */
export function useSurfaceRevealFlash(): string | null {
  const [revealed, setRevealed] = useState<{ surfaceId: string; at: number } | null>(null);
  useEffect(() => {
    const onReveal = (event: Event) => {
      const surfaceId: unknown = (event as CustomEvent<unknown>).detail;
      if (typeof surfaceId === "string" && surfaceId) setRevealed({ surfaceId, at: Date.now() });
    };
    window.addEventListener(WORKBENCH_SURFACE_REVEALED, onReveal);
    return () => window.removeEventListener(WORKBENCH_SURFACE_REVEALED, onReveal);
  }, []);
  useEffect(() => {
    if (!revealed) return;
    const timer = window.setTimeout(() => setRevealed(null), SURFACE_REVEAL_FLASH_MS);
    return () => window.clearTimeout(timer);
  }, [revealed]);
  return revealed?.surfaceId ?? null;
}
