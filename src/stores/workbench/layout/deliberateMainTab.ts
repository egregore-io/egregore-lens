/**
 * T-910 r2 (Owner): "Open as tab in main". An ordinary open replaces main's
 * one thing; this runs that SAME open (the opener's own path: a rail item's
 * open, a ticket chip's open) as a deliberate tab-in. While it runs, the
 * layout store's openTab adds the thing beside main's one thing instead of
 * in its place. A thing that was already open elsewhere (the open jumped to
 * it, or focused it where it lives) moves into main's pane as a tab after.
 *
 * Synchronous on purpose: every open path (plugin nav, navigation, openTab)
 * commits in the same call. There is no second open path.
 */
let depth = 0;
let target: string | null = null;
const finishers = new Set<(surfaceId: string) => void>();

/** Run `open` as a deliberate "Open as tab in main". */
export function openAsTabInMain(open: () => void): void {
  if (depth === 0) target = null;
  depth += 1;
  try {
    open();
  } finally {
    depth -= 1;
    if (depth === 0) {
      const surfaceId = target;
      target = null;
      if (surfaceId) for (const finish of finishers) finish(surfaceId);
    }
  }
}

/** Inside an "Open as tab in main" (the layout store's openTab reads it). */
export function deliberateMainTabActive(): boolean {
  return depth > 0;
}

/** The first surface the open opened or focused: the one meant for main. */
export function noteDeliberateMainTabTarget(surfaceId: string): void {
  if (depth > 0 && !target) target = surfaceId;
}

/** The layout store finishes the tab-in (moves the thing into main's pane). */
export function onDeliberateMainTab(finish: (surfaceId: string) => void): () => void {
  finishers.add(finish);
  return () => {
    finishers.delete(finish);
  };
}
