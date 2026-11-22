// Pinned state of interactive elements (C44), per chat and element, kept
// across restarts. Only an explicit user choice is stored; without one the
// element type's default applies (e.g. pending questions start pinned).
import { createBoundedLocalRecords, useBoundedLocalRecord } from "./boundedLocalRecords";
import type { InteractiveElementMode } from "./interactiveElementRegistry";

export const INTERACTIVE_ELEMENT_PINS_STORAGE_KEY = "lens.interactive-elements.pins.v1";

export const interactiveElementPins = createBoundedLocalRecords<boolean>({
  storageKey: INTERACTIVE_ELEMENT_PINS_STORAGE_KEY,
  maxRecords: 200,
  read: (value) => (typeof value === "boolean" ? value : null),
});

export const interactiveElementModes = createBoundedLocalRecords<InteractiveElementMode>({
  storageKey: "lens.interactive-elements.modes.v1",
  maxRecords: 200,
  read: (value) => value === "interactive" || value === "sterile" ? value : null,
});

export const interactiveElementDismissals = createBoundedLocalRecords<true>({
  storageKey: "lens.interactive-elements.dismissals.v1",
  maxRecords: 200,
  read: (value) => value === true ? true : null,
});

export function interactiveElementKey(ownerKey: string, elementId: string): string {
  return JSON.stringify([ownerKey, elementId]);
}

function pinKey(ownerKey: string, elementId: string, active: boolean): string {
  return active ? `${ownerKey}\u0000${elementId}` : interactiveElementKey(ownerKey, elementId);
}

/** The explicit choice, else the type's default. */
export function setInteractiveElementPinned(ownerKey: string, elementId: string, pinned: boolean, active: boolean): void {
  interactiveElementPins.set(pinKey(ownerKey, elementId, active), pinned);
}

export function useInteractiveElementPinned(ownerKey: string, elementId: string, defaultPinned: boolean, active: boolean): boolean {
  // A completed element returns inline. It can still be pinned for reference.
  return useBoundedLocalRecord(interactiveElementPins, pinKey(ownerKey, elementId, active)) ?? (active && defaultPinned);
}
