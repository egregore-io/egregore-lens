import { createStore, type StoreApi } from "zustand/vanilla";
import { viewRefEquals, type ViewRef } from "./viewRef";

export type NavState = { stack: ViewRef[]; index: number };

export type NavigationEffects = {
  // Tear a takeover view down (restores its layout snapshot).
  deactivateView(viewDefId: string): void;
  // Re-materialize a non-takeover target (focus session / open page / open ext surface).
  // `onError` rolls the store back to the pre-navigation position when an ASYNC
  // materialization (a session load) fails, so a deleted/corrupt Back/Forward
  // target can't strand the history index on an entry the UI never reached.
  enterView(ref: ViewRef, onError?: () => void): void;
};

export type NavigationActions = {
  record(ref: ViewRef): void;
  navigate(delta: -1 | 1, effects: NavigationEffects): void;
  openView(ref: ViewRef, effects: NavigationEffects): void;
  reset(): void;
};

export type NavigationStoreState = NavState & { actions: NavigationActions };
export type NavigationStore = StoreApi<NavigationStoreState>;

export function recordTx(s: NavState, ref: ViewRef): NavState {
  const current = s.stack[s.index];
  if (current && viewRefEquals(current, ref)) return s; // de-dupe
  const kept = s.stack.slice(0, s.index + 1); // truncate forward
  const stack = [...kept, ref];
  return { stack, index: stack.length - 1 };
}


export function canGoBack(s: NavState): boolean {
  return s.index > 0;
}

export function canGoForward(s: NavState): boolean {
  return s.index >= 0 && s.index < s.stack.length - 1;
}

/**
 * Takeover escapability is guaranteed by two mechanisms — no predecessor
 * injection is needed:
 *
 *   (a) The boot-seed records a base entry (history[0]) BEFORE any user-driven
 *       takeover, so normal takeovers always land at index ≥ 1 and Back works.
 *
 *   (b) The deactivation→reconcile path in NavigationProvider subscribes to
 *       WORKBENCH_VIEW_DEACTIVATED_EVENT and calls reconcile() after the layout
 *       is restored. This realigns the nav head to the pre-takeover view even
 *       when a cold-started takeover was at index 0 and was exited via its own
 *       affordance (Done / ESC) rather than via Back.
 */
export function createNavigationStore(): NavigationStore {
  return createStore<NavigationStoreState>()((set, get) => ({
    stack: [],
    index: -1,
    actions: {
      record(ref) {
        set(recordTx({ stack: get().stack, index: get().index }, ref));
      },
      navigate(delta, effects) {
        const s = get();
        const nextIndex = s.index + delta;
        const target = s.stack[nextIndex];
        if (!target) return;
        const exiting = s.stack[s.index];
        const prevIndex = s.index;
        set({ index: nextIndex });
        // Exiting a takeover means tearing it down via its own deactivation,
        // which restores the pre-takeover layout snapshot. Re-entering the
        // target would fight that restore, so we stop here.
        if (exiting && exiting.kind === "takeover") {
          effects.deactivateView(exiting.viewDefId);
          return;
        }
        // Roll the index back if materializing the target fails (async session load).
        effects.enterView(target, () => set({ index: prevIndex }));
      },
      openView(ref, effects) {
        const prev = { stack: get().stack, index: get().index };
        set(recordTx(prev, ref));
        effects.enterView(ref, () => set(prev));
      },
      reset() {
        set({ stack: [], index: -1 });
      },
    },
  }));
}
