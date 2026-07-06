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

export type OverlayInstance = { id: string; ref: OverlayRef; band: OverlayBand };
export type OverlayStoreState = { stack: OverlayInstance[] };

let stack: OverlayInstance[] = [];
let nextId = 0;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

// Deterministic monotonic id — NOT Math.random/crypto.randomUUID so test
// output is stable. Counter is reset in __resetOverlaysForTest.
function nextOverlayId(): string {
  return `overlay-${(nextId += 1)}`;
}

/**
 * Open an overlay. If an instance with the same key (kind + discriminating
 * props) is already on the stack, return its existing id without duplicating.
 * Otherwise push a new instance on top and return the new id.
 */
export function openOverlay(ref: OverlayRef): string {
  // L7 I4 — registered-before-open. An unregistered kind cannot render; hard
  // reject instead of pushing a null-render instance onto the stack.
  assertOverlayKindRegistered(ref.kind, getOverlay(ref.kind) !== null);

  const key = overlayRefKey(ref);
  const existing = stack.find((inst) => overlayRefKey(inst.ref) === key);
  if (existing) return existing.id;

  const id = nextOverlayId();
  const instance: OverlayInstance = { id, ref, band: overlayBand(ref) };
  stack = [...stack, instance];
  emit();
  return id;
}

/** Remove the overlay with the given id. No-op if absent. */
export function closeOverlay(id: string): void {
  if (!stack.some((inst) => inst.id === id)) return;
  stack = stack.filter((inst) => inst.id !== id);
  emit();
}

/** Remove ALL open overlays of a given kind. */
export function closeOverlayKind(kind: OverlayRef["kind"]): void {
  const next = stack.filter((inst) => inst.ref.kind !== kind);
  if (next.length === stack.length) return;
  stack = next;
  emit();
}

/**
 * Peek at the top-most overlay whose band is "modal" without removing it.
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
 * Remove the top-most overlay whose band is "modal".
 * Floating overlays are NOT closed by this — Escape must not close the
 * floating chat. Returns true iff a modal overlay was removed.
 */
export function closeTopModalOverlay(): boolean {
  // Iterate from top (end) of stack
  for (let i = stack.length - 1; i >= 0; i--) {
    const inst = stack[i];
    if (inst && inst.band === "modal") {
      stack = stack.filter((_, idx) => idx !== i);
      emit();
      return true;
    }
  }
  return false;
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

/**
 * Reset all module-level state. Call in beforeEach for test isolation.
 * Not intended for production use.
 */
export function __resetOverlaysForTest(): void {
  stack = [];
  nextId = 0;
  listeners.clear();
}

/**
 * Return a snapshot of the current stack for test assertions.
 * Not intended for production use.
 */
export function __getStackForTest(): OverlayInstance[] {
  return stack;
}
