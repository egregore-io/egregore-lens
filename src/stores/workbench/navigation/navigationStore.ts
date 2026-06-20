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
  /**
   * Record `predecessor` then `ref` in one atomic update so that a takeover
   * always lands at index ≥ 1 and Back can exit it.  The predecessor is
   * de-duped against the current stack head, so a duplicate is never appended.
   */
  recordWithPredecessor(predecessor: ViewRef, ref: ViewRef): void;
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

/**
 * Record `predecessor` then `ref`, guaranteeing that a takeover ref always
 * lands at index ≥ 1 so that Back can exit it.
 *
 * For non-takeover refs this is equivalent to two successive `recordTx` calls
 * (the predecessor is still recorded first). The de-dupe inside `recordTx`
 * prevents a duplicate entry when the predecessor is already at the current
 * position.
 *
 * Called by `useNavigationRecording` when deriving a takeover ViewRef and the
 * recording hook's previous ref is available as the natural predecessor.
 */
export function recordWithPredecessorTx(
  s: NavState,
  predecessor: ViewRef,
  ref: ViewRef,
): NavState {
  const afterPredecessor = recordTx(s, predecessor);
  return recordTx(afterPredecessor, ref);
}

export function canGoBack(s: NavState): boolean {
  return s.index > 0;
}

export function canGoForward(s: NavState): boolean {
  return s.index >= 0 && s.index < s.stack.length - 1;
}

export function createNavigationStore(): NavigationStore {
  return createStore<NavigationStoreState>()((set, get) => ({
    stack: [],
    index: -1,
    actions: {
      record(ref) {
        set(recordTx({ stack: get().stack, index: get().index }, ref));
      },
      recordWithPredecessor(predecessor, ref) {
        set(recordWithPredecessorTx({ stack: get().stack, index: get().index }, predecessor, ref));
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
