import { useCallback, useEffect, useState } from "react";

const PIN_STORAGE_KEY = "lens.pinned-extensions";
const PIN_STORAGE_VERSION_KEY = "lens.pinned-extensions.version";
const CURRENT_PIN_STORAGE_VERSION = "2";

/**
 * Only Projects Center, Action Board, and Nexus are pinned on the folded rail by
 * default. Every other plugin (including standalone extensions) stays
 * unpinned under Plugins/Extensions until the user explicitly pins it.
 */
export const DEFAULT_PINNED_EXTENSION_SURFACE_IDS: readonly string[] = [
  "extension:lens.projects:projects-dashboard",
  "extension:lens.action-board:action-board",
  "extension:lens.nexus:nexus",
];

const CORE_PIN_SET = new Set<string>(DEFAULT_PINNED_EXTENSION_SURFACE_IDS);

function defaultPins(): Set<string> {
  return new Set(DEFAULT_PINNED_EXTENSION_SURFACE_IDS);
}

function isLegacyNonCoreBundledPin(id: string): boolean {
  return id.startsWith("extension:lens.") && !CORE_PIN_SET.has(id);
}

function writePins(pins: Set<string>): void {
  try {
    window.localStorage.setItem(PIN_STORAGE_KEY, JSON.stringify([...pins]));
    window.localStorage.setItem(
      PIN_STORAGE_VERSION_KEY,
      CURRENT_PIN_STORAGE_VERSION,
    );
  } catch {
    /* storage may be disabled - silently keep in-memory state */
  }
}

function readPins(): Set<string> {
  if (typeof window === "undefined") return defaultPins();
  try {
    const raw = window.localStorage.getItem(PIN_STORAGE_KEY);
    if (raw === null) return defaultPins();
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return defaultPins();
    const parsed = arr.filter((x): x is string => typeof x === "string");
    const version = window.localStorage.getItem(PIN_STORAGE_VERSION_KEY);
    if (version === CURRENT_PIN_STORAGE_VERSION) {
      return new Set(parsed);
    }

    // One-time migration for pre-revision 2 storage: drop non-core bundled
    // `extension:lens.*` pins seeded by older builds while preserving core
    // defaults, explicit empty lists, and any user-added third-party pins.
    const migrated = parsed.filter((id) => !isLegacyNonCoreBundledPin(id));
    const droppedLegacy = migrated.length < parsed.length;
    const next =
      droppedLegacy && migrated.length === 0
        ? defaultPins()
        : new Set(migrated);
    writePins(next);
    return next;
  } catch {
    return defaultPins();
  }
}

/** Every place that shows pins follows a change made in another one. */
const places = new Set<(pins: Set<string>) => void>();

export function usePinnedExtensions(): {
  pinned: Set<string>;
  isPinned: (id: string) => boolean;
  togglePin: (id: string) => void;
  removePin: (id: string) => void;
} {
  const [pinned, setPinned] = useState<Set<string>>(() => readPins());
  useEffect(() => {
    places.add(setPinned);
    return () => { places.delete(setPinned); };
  }, []);
  const persistPins = useCallback((next: Set<string>) => {
    writePins(next);
    for (const place of places) place(next);
  }, []);
  const togglePin = useCallback(
    (id: string) => {
      const next = new Set(pinned);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      persistPins(next);
    },
    [persistPins, pinned],
  );
  const removePin = useCallback(
    (id: string) => {
      if (!pinned.has(id)) return;
      const next = new Set(pinned);
      next.delete(id);
      persistPins(next);
    },
    [persistPins, pinned],
  );
  const isPinned = useCallback((id: string) => pinned.has(id), [pinned]);
  return { pinned, isPinned, togglePin, removePin };
}
