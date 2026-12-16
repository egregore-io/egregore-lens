import { useSyncExternalStore } from "react";

// --- The Brief button seat ----------------------------------------------------
// AppHeader owns the Brief's inspect logic (unchanged); it tells this seat
// which tab carries the button and what pressing it does.

export type BriefButtonSeat = {
  surfaceId: string;
  active: boolean;
  onPress: () => void;
} | null;

let briefSeat: BriefButtonSeat = null;
const briefListeners = new Set<() => void>();

export function setBriefButtonSeat(next: BriefButtonSeat): void {
  const same =
    briefSeat?.surfaceId === next?.surfaceId &&
    briefSeat?.active === next?.active &&
    briefSeat?.onPress === next?.onPress;
  if (same) return;
  briefSeat = next;
  for (const listener of [...briefListeners]) listener();
}

function subscribeBriefSeat(listener: () => void): () => void {
  briefListeners.add(listener);
  return () => void briefListeners.delete(listener);
}

function readBriefSeat(): BriefButtonSeat {
  return briefSeat;
}

export function useBriefButtonSeat() {
  return useSyncExternalStore(subscribeBriefSeat, readBriefSeat, readBriefSeat);
}
