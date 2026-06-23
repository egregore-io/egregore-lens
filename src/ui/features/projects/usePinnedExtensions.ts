import { useCallback, useState } from "react";

const PIN_STORAGE_KEY = "lens.pinned-extensions";

function readPins(): Set<string> {
  if (typeof window === "undefined") return new Set();
  try {
    const raw = window.localStorage.getItem(PIN_STORAGE_KEY);
    if (!raw) return new Set();
    const arr = JSON.parse(raw);
    return Array.isArray(arr)
      ? new Set(arr.filter((x) => typeof x === "string"))
      : new Set();
  } catch {
    return new Set();
  }
}

export function usePinnedExtensions(): {
  pinned: Set<string>;
  isPinned: (id: string) => boolean;
  togglePin: (id: string) => void;
  removePin: (id: string) => void;
} {
  const [pinned, setPinned] = useState<Set<string>>(() => readPins());
  const persistPins = useCallback((next: Set<string>) => {
    try {
      window.localStorage.setItem(PIN_STORAGE_KEY, JSON.stringify([...next]));
    } catch {
      /* storage may be disabled - silently keep in-memory state */
    }
  }, []);
  const togglePin = useCallback(
    (id: string) => {
      setPinned((prev) => {
        const next = new Set(prev);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        persistPins(next);
        return next;
      });
    },
    [persistPins],
  );
  const removePin = useCallback(
    (id: string) => {
      setPinned((prev) => {
        if (!prev.has(id)) return prev;
        const next = new Set(prev);
        next.delete(id);
        persistPins(next);
        return next;
      });
    },
    [persistPins],
  );
  const isPinned = useCallback((id: string) => pinned.has(id), [pinned]);
  return { pinned, isPinned, togglePin, removePin };
}
