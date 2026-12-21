// Lightweight shared scroll-activity signal so background persistence (such as
// Action Board cache writes) defers until active scrubbing settles.
let activeScrollCount = 0;
const idleListeners = new Set<() => void>();

export function isScrollActive(): boolean {
  return activeScrollCount > 0;
}

export function noteScrollActiveStart(): void {
  activeScrollCount += 1;
}

export function noteScrollActiveEnd(): void {
  activeScrollCount = Math.max(0, activeScrollCount - 1);
  if (activeScrollCount === 0 && idleListeners.size > 0) {
    const callbacks = [...idleListeners];
    idleListeners.clear();
    for (const cb of callbacks) cb();
  }
}

export function runWhenScrollIdle(callback: () => void): () => void {
  if (activeScrollCount === 0) {
    callback();
    return () => {};
  }
  idleListeners.add(callback);
  return () => {
    idleListeners.delete(callback);
  };
}
