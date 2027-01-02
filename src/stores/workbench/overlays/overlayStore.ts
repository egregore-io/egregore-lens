import { useSyncExternalStore } from "react";
import {
  overlayBand,
  overlayRefKey,
  type OverlayBand,
  type OverlayRef,
} from "./overlayRef";
import { getOverlay } from "@/ui/workbench/overlays/overlayRegistry";
import { assertOverlayKindRegistered } from "@/ui/workbench/contracts/conformanceGate";

// Module-level overlay store: pure state + subscribe, callable from stores and
// event handlers without React context. Mirrors the toast store shape exactly.

export type OpenOverlayOptions = {
  /**
   * When true and an instance with the same key is already open, update its
   * ref/callbacks in place and bring it to the top of the modal stack instead
   * of keeping the stale instance untouched.
   */
  replace?: boolean;
  /**
   * Trigger element to restore focus to when this modal closes. When omitted,
   * the host captures `document.activeElement` at open time.
   */
  returnFocusTo?: HTMLElement | null;
  /**
   * Invoked whenever this instance is closed through the host (Escape,
   * backdrop click, closeOverlay, closeOverlayKind, closeTopModalOverlay).
   */
  onClose?: () => void;
};

export type CloseOverlayOptions = {
  /** Skip invoking the instance's `onClose` callback (e.g. caller already synced state). */
  skipOnClose?: boolean;
  /** Suppress centralized focus restoration (e.g. closing to navigate elsewhere). */
  restoreFocus?: boolean;
};

export type OverlayInstance = {
  id: string;
  ref: OverlayRef;
  band: OverlayBand;
  returnFocusTo?: HTMLElement | null;
  onClose?: () => void;
};
export type OverlayStoreState = { stack: OverlayInstance[] };

let stack: OverlayInstance[] = [];
let nextId = 0;
let hostMountCount = 0;
const listeners = new Set<() => void>();
const hostMountListeners = new Set<() => void>();
const skipFocusRestoreIds = new Set<string>();

function emit(): void {
  for (const listener of [...listeners]) listener();
}

function emitHostMount(): void {
  for (const listener of [...hostMountListeners]) listener();
}

// Deterministic monotonic id — NOT Math.random/crypto.randomUUID so test
// output is stable. Counter is reset in __resetOverlaysForTest.
function nextOverlayId(): string {
  return `overlay-${(nextId += 1)}`;
}

function captureActiveElement(): HTMLElement | null {
  if (typeof document === "undefined") return null;
  const active = document.activeElement;
  if (!(active instanceof HTMLElement)) return null;
  if (active === document.body || active === document.documentElement) return null;
  return active;
}

/** Register an active OverlayHost mount. Returns its unmount disposer. */
export function registerOverlayHostMount(): () => void {
  hostMountCount += 1;
  emitHostMount();
  return () => {
    hostMountCount = Math.max(0, hostMountCount - 1);
    emitHostMount();
  };
}

/** True when the centralized OverlayHost is mounted and able to render modals. */
export function isOverlayHostMounted(): boolean {
  return hostMountCount > 0;
}

export function subscribeOverlayHostMount(listener: () => void): () => void {
  hostMountListeners.add(listener);
  return () => {
    hostMountListeners.delete(listener);
  };
}

/**
 * Consume and clear a pending focus-restore suppression flag for an overlay id.
 * Called by OverlayHost's unmount cleanup.
 */
export function consumeSkipOverlayFocusRestore(id: string): boolean {
  if (!skipFocusRestoreIds.has(id)) return false;
  skipFocusRestoreIds.delete(id);
  return true;
}

/** True when this overlay closes because something opens in another place. */
export function closesForNavigation(id: string): boolean {
  return skipFocusRestoreIds.has(id);
}

/** Mark an open overlay so its unmount will NOT restore focus to its opener. */
export function suppressOverlayFocusRestore(id: string): void {
  skipFocusRestoreIds.add(id);
}

/**
 * Open a modal overlay. If an instance with the same key is already on the
 * stack:
 * - by default (`replace` falsy), return its existing id without duplicating;
 * - with `replace: true`, update its ref/callbacks and move it to the top of
 *   the stack (keeping its React instance key stable so focus/state transitions
 *   cleanly).
 */
export function openOverlay(ref: OverlayRef, options?: OpenOverlayOptions): string {
  // L7 I4 — registered-before-open. An unregistered kind cannot render; hard
  // reject instead of pushing a null-render instance onto the stack.
  assertOverlayKindRegistered(ref.kind, getOverlay(ref.kind) !== null);

  const key = overlayRefKey(ref);
  const existingIndex = stack.findIndex((inst) => overlayRefKey(inst.ref) === key);
  if (existingIndex !== -1) {
    const existing = stack[existingIndex]!;
    if (!options?.replace) return existing.id;
    skipFocusRestoreIds.delete(existing.id);
    const updated: OverlayInstance = {
      id: existing.id,
      ref,
      band: overlayBand(ref),
      returnFocusTo:
        options.returnFocusTo !== undefined
          ? options.returnFocusTo
          : existing.returnFocusTo,
      ...(options.onClose ? { onClose: options.onClose } : {}),
    };
    const withoutExisting = stack.filter((_, idx) => idx !== existingIndex);
    stack = [...withoutExisting, updated];
    emit();
    return updated.id;
  }

  const id = nextOverlayId();
  const returnFocusTo =
    options?.returnFocusTo !== undefined
      ? options.returnFocusTo
      : captureActiveElement();
  const instance: OverlayInstance = {
    id,
    ref,
    band: overlayBand(ref),
    ...(returnFocusTo !== undefined ? { returnFocusTo } : {}),
    ...(options?.onClose ? { onClose: options.onClose } : {}),
  };
  stack = [...stack, instance];
  emit();
  return id;
}

let uncovered = false;

function uncover(closed: readonly OverlayInstance[]): void {
  if (uncovered || typeof window === "undefined" || !closed.some((inst) => inst.band === "modal")) return;
  uncovered = true;
  const goOn = (event: Event) => {
    if (event instanceof KeyboardEvent && event.key !== "Tab") return;
    uncovered = false;
    window.removeEventListener("pointermove", goOn, true);
    window.removeEventListener("keydown", goOn, true);
  };
  window.addEventListener("pointermove", goOn, true);
  window.addEventListener("keydown", goOn, true);
}

/**
 * True from the closing of a modal until the pointer moves or Tab is pressed. What gets the pointer or the focus in
 * between was not gone to: it only lay under the modal, or had opened it.
 */
export function isJustUncovered(): boolean {
  return uncovered;
}

/** Remove the overlay with the given id. No-op if absent. */
export function closeOverlay(id: string, options?: CloseOverlayOptions): void {
  const removed = stack.find((inst) => inst.id === id);
  if (!removed) return;
  if (options?.restoreFocus === false) {
    skipFocusRestoreIds.add(removed.id);
  }
  stack = stack.filter((inst) => inst.id !== id);
  uncover([removed]);
  emit();
  if (!options?.skipOnClose) {
    removed.onClose?.();
  }
}

/** Remove ALL open overlays of a given kind. */
export function closeOverlayKind(
  kind: OverlayRef["kind"],
  options?: CloseOverlayOptions,
): void {
  const removed = stack.filter((inst) => inst.ref.kind === kind);
  if (removed.length === 0) return;
  if (options?.restoreFocus === false) {
    for (const inst of removed) skipFocusRestoreIds.add(inst.id);
  }
  stack = stack.filter((inst) => inst.ref.kind !== kind);
  uncover(removed);
  emit();
  if (!options?.skipOnClose) {
    for (const inst of removed) inst.onClose?.();
  }
}

/**
 * Peek at the top-most modal overlay without removing it.
 * Returns the instance, or null if no modal overlay is on the stack.
 */
export function peekTopModalOverlay(): OverlayInstance | null {
  for (let i = stack.length - 1; i >= 0; i--) {
    const inst = stack[i];
    if (inst && inst.band === "modal") return inst;
  }
  return null;
}

/**
 * Remove the top-most modal overlay.
 * Returns true iff a modal overlay was removed.
 */
export function closeTopModalOverlay(): boolean {
  const top = peekTopModalOverlay();
  if (!top) return false;
  closeOverlay(top.id);
  return true;
}

/** useSyncExternalStore hook returning the current overlay stack. */
export function useOverlays(): OverlayInstance[] {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => stack,
    () => stack,
  );
}

/** Return true iff at least one open overlay instance has the given kind. */
export function isOverlayKindOpen(kind: OverlayRef["kind"]): boolean {
  return stack.some((inst) => inst.ref.kind === kind);
}

/** Return the open instance id for a singleton overlay kind, if any. */
export function getOverlayIdByKind(kind: OverlayRef["kind"]): string | null {
  return stack.find((inst) => inst.ref.kind === kind)?.id ?? null;
}

/**
 * Reset all module-level state. Call in beforeEach for test isolation.
 * Not intended for production use.
 */
export function __resetOverlaysForTest(): void {
  stack = [];
  nextId = 0;
  uncovered = false;
  listeners.clear();
  skipFocusRestoreIds.clear();
}

/**
 * Return a snapshot of the current stack for test assertions.
 * Not intended for production use.
 */
export function __getStackForTest(): OverlayInstance[] {
  return stack;
}
