/**
 * A tiny in-window change signal: the plugin runtime calls `notify()` when a
 * pushed change arrives on one of its lanes, and views that re-read on change
 * `subscribe()`. Shared by loops (T-1159) and peer links (T-1170 audit B7).
 */
export interface ChangeSignal {
  notify(): void;
  subscribe(listener: () => void): () => void;
}

export function createChangeSignal(): ChangeSignal {
  const listeners = new Set<() => void>();
  return {
    notify() {
      for (const listener of [...listeners]) listener();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
