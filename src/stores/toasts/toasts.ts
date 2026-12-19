import { useSyncExternalStore } from "react";

// Module-level toast store (same shape as the control-request store):
// pure state + subscribe, callable from stores and event handlers without
// React context. The design-system ToastHost renders whatever is here.

export type ToastKind = "info" | "success" | "error";

export type ToastEntry = {
  id: string;
  kind: ToastKind;
  message: string;
  // Optional action button (e.g. "Undo"). Clicking it dismisses the toast.
  actionLabel?: string;
  onAction?: () => void;
  // Called when the toast expires or is dismissed WITHOUT the action having
  // been clicked. Lets pending-delete flows commit on expiry.
  onExpire?: () => void;
  durationMs: number;
};

const DEFAULT_DURATION_MS = 4000;

let entries: ToastEntry[] = [];
let nextId = 0;
const listeners = new Set<() => void>();
const expiryTimers = new Map<string, ReturnType<typeof setTimeout>>();

function emit() {
  for (const listener of listeners) listener();
}

function removeEntry(id: string) {
  const timer = expiryTimers.get(id);
  if (timer !== undefined) {
    clearTimeout(timer);
    expiryTimers.delete(id);
  }
  if (!entries.some((entry) => entry.id === id)) return;
  entries = entries.filter((entry) => entry.id !== id);
  emit();
}

export function toast(input: {
  message: string;
  kind?: ToastKind;
  actionLabel?: string;
  onAction?: () => void;
  onExpire?: () => void;
  durationMs?: number;
}): string {
  const kind = input.kind ?? "info";
  const durationMs = input.durationMs ?? DEFAULT_DURATION_MS;
  // Deduplicate identical active non-actionable toasts (e.g. repeated error
  // banners) by refreshing the existing entry's expiry timer instead of stacking
  // duplicate inline notices.
  if (!input.actionLabel && !input.onAction && !input.onExpire) {
    const existing = entries.find(
      (item) =>
        item.kind === kind &&
        item.message === input.message &&
        !item.actionLabel &&
        !item.onAction &&
        !item.onExpire,
    );
    if (existing) {
      const prevTimer = expiryTimers.get(existing.id);
      if (prevTimer !== undefined) clearTimeout(prevTimer);
      expiryTimers.set(
        existing.id,
        setTimeout(() => {
          removeEntry(existing.id);
        }, durationMs),
      );
      return existing.id;
    }
  }
  const id = `toast-${(nextId += 1)}`;
  const entry: ToastEntry = {
    id,
    kind,
    message: input.message,
    actionLabel: input.actionLabel,
    onAction: input.onAction,
    onExpire: input.onExpire,
    durationMs,
  };
  entries = [...entries, entry];
  emit();
  expiryTimers.set(
    id,
    setTimeout(() => {
      removeEntry(id);
      entry.onExpire?.();
    }, entry.durationMs),
  );
  return id;
}

export function dismissToast(id: string, options?: { expire?: boolean }) {
  const entry = entries.find((item) => item.id === id);
  removeEntry(id);
  if (options?.expire) entry?.onExpire?.();
}

export function runToastAction(id: string) {
  const entry = entries.find((item) => item.id === id);
  removeEntry(id);
  entry?.onAction?.();
}

export function useToasts(): ToastEntry[] {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => entries,
    () => entries,
  );
}
