/** A transient workbench cue, never serialized with a pane or its binding. */
export const WORKBENCH_SURFACE_REVEALED = "lens:workbench-surface-revealed";

export function notifySurfaceRevealed(surfaceId: string): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(WORKBENCH_SURFACE_REVEALED, { detail: surfaceId }));
  }
}
