import { LEGACY_RAIL_SHELL_STORAGE_KEY, TILING_LAYOUT_STORAGE_KEY } from "@/stores/workbench/layout/persistence";

const bootKey = "lens.first-chat.boot.v1";
let pending = false;
export type DesktopOpening = "first" | "later" | null;

// Read the saved layout before the workbench can persist its initial state.
// Web consumes the greeting intro separately when discovery has finished.
export function beginFirstChatBoot(desktop = false): DesktopOpening {
  pending = false;
  try {
    const storage = window.localStorage;
    if (storage.getItem(bootKey) !== null) return desktop ? "later" : null;
    const fresh = storage.getItem(TILING_LAYOUT_STORAGE_KEY) === null &&
      storage.getItem(LEGACY_RAIL_SHELL_STORAGE_KEY) === null;
    storage.setItem(bootKey, "1");
    if (desktop) return fresh ? "first" : "later";
    pending = fresh;
  } catch {
    // Without durable storage, stay still on every visit.
  }
  return null;
}

export function takeFirstChatIntro() {
  const available = pending;
  pending = false;
  return available;
}

export const REPLAY_OPENING = "lens:replay-opening";

export function replayOpening() {
  window.dispatchEvent(new Event(REPLAY_OPENING));
}
