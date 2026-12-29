import { useSyncExternalStore } from "react";

// Module-level toast store (same shape as the control-request store):
// pure state + subscribe, callable from stores and event handlers without
// React context. The design-system ToastHost renders whatever is here.

export type ToastKind = "info" | "success" | "error";

export type ToastEntry = {
  id: string;
  kind: ToastKind;
  message: string;
  /** Optional raw technical details shown only behind an expandable Details disclosure. */
  details?: string;
  /** Optional scope key for deduplicating identical non-actionable toasts. */
  dedupeKey?: string;
  // Optional action button (e.g. "Undo", "Start again"). Clicking it dismisses the toast.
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
/** Under the pointer or the focus: these do not expire until they are left. */
const held = new Set<string>();

function emit() {
  for (const listener of listeners) listener();
}

function expireLater(entry: ToastEntry) {
  clearTimeout(expiryTimers.get(entry.id));
  expiryTimers.set(entry.id, setTimeout(() => {
    expiryTimers.delete(entry.id);
    if (held.has(entry.id)) return;
    removeEntry(entry.id);
    entry.onExpire?.();
  }, entry.durationMs));
}

/** The pointer or the focus is on a notice (or left it): its time starts again once it is left. */
export function holdToast(id: string, on: boolean) {
  const entry = entries.find((item) => item.id === id);
  if (!entry || held.has(id) === on) return;
  if (on) held.add(id);
  else {
    held.delete(id);
    expireLater(entry);
  }
}

function removeEntry(id: string) {
  held.delete(id);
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
  details?: string;
  dedupeKey?: string;
  actionLabel?: string;
  onAction?: () => void;
  onExpire?: () => void;
  durationMs?: number;
}): string {
  const kind = input.kind ?? "info";
  const durationMs = input.durationMs ?? DEFAULT_DURATION_MS;
  // Deduplicate identical active non-actionable toasts (e.g. repeated error
  // banners) by refreshing the existing entry's expiry timer instead of stacking
  // duplicate inline notices. Distinct dedupeKey scopes never coalesce so one
  // owner settling never dismisses another owner's still-current toast.
  if (!input.actionLabel && !input.onAction && !input.onExpire) {
    const existing = entries.find(
      (item) =>
        item.kind === kind &&
        item.message === input.message &&
        item.dedupeKey === input.dedupeKey &&
        !item.actionLabel &&
        !item.onAction &&
        !item.onExpire,
    );
    if (existing) {
      existing.durationMs = durationMs;
      expireLater(existing);
      return existing.id;
    }
  }
  const id = `toast-${(nextId += 1)}`;
  const entry: ToastEntry = {
    id,
    kind,
    message: input.message,
    ...(input.details ? { details: input.details } : {}),
    ...(input.dedupeKey ? { dedupeKey: input.dedupeKey } : {}),
    actionLabel: input.actionLabel,
    onAction: input.onAction,
    onExpire: input.onExpire,
    durationMs,
  };
  entries = [...entries, entry];
  emit();
  expireLater(entry);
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

// Surface one-time plain-words notices from core legacy takeovers (e.g. unreadable items).
if (typeof window !== "undefined") {
  const electron = (window as unknown as {
    lensElectron?: { on?: (event: string, fn: (payload: unknown) => void) => () => void };
  }).lensElectron;
  electron?.on?.("core.takeover_notice", (payload) => {
    if (!payload || typeof payload !== "object") return;
    const notice = (payload as { notice?: unknown }).notice;
    if (typeof notice === "string" && notice.trim()) {
      toast({ message: notice.trim(), kind: "info", durationMs: 8000 });
    }
  });
}
