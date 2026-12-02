/** A transient workbench cue, never serialized with a pane or its binding. */
export const WORKBENCH_SURFACE_REVEALED = "lens:workbench-surface-revealed";

/** A transient cue that someone explicitly asked to open or focus a surface
 *  (or region), even when the layout already selects it. The narrow form uses
 *  it to bring a stepped-aside rail back. Never serialized. */
export const WORKBENCH_SURFACE_OPEN_REQUESTED = "lens:workbench-surface-open-requested";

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
