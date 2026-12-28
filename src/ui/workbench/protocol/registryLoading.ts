const listeners = new Set<() => void>();
let loadingDepth = 0;

function notify(): void {
  for (const listener of [...listeners]) {
    listener();
  }
}

/**
 * Marks plugin or contribution loading as in progress until the returned
 * release callback is called. While any load is active, missing surfaces and
 * panes show the quiet pending placeholder instead of an unavailable message.
 */
export function beginRegistryLoading(): () => void {
  loadingDepth += 1;
  if (loadingDepth === 1) {
    notify();
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (loadingDepth === 0) return;
    loadingDepth -= 1;
    if (loadingDepth === 0) {
      notify();
    }
  };
}

export function isRegistryLoading(): boolean {
  return loadingDepth > 0;
}

/**
 * Runs an async registration task while holding the registry loading state,
 * guaranteeing release on both resolution and rejection (or synchronous throw).
 */
export async function trackRegistryLoading<T>(
  run: () => Promise<T>,
): Promise<T> {
  const release = beginRegistryLoading();
  try {
    return await run();
  } finally {
    release();
  }
}

export function subscribeRegistryLoading(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function resetRegistryLoading(): void {
  if (loadingDepth === 0) return;
  loadingDepth = 0;
  notify();
}
