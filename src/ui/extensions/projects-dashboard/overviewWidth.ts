import { createExtensionStorage } from "@/ui/extensions/host";

export const overviewStorage = createExtensionStorage("projects-dashboard");
const RAIL_WIDTH_KEY = "overview:rail-width:v1";
export const RAIL_MIN = 256;
export const RAIL_DEFAULT = 416;
export const RAIL_MAX = 560;

export function clampRailWidth(width: number) {
  return Math.max(RAIL_MIN, Math.min(RAIL_MAX, Math.round(width)));
}

export function readRailWidth() {
  try {
    const saved = overviewStorage.readJson<unknown>(RAIL_WIDTH_KEY, null);
    if (typeof saved === "number" && Number.isFinite(saved)) return clampRailWidth(saved);
  } catch {
    // A blocked store still allows resizing for this visit.
  }
  return RAIL_DEFAULT;
}

export function subscribeRailWidth(refresh: () => void) {
  return overviewStorage.subscribe(RAIL_WIDTH_KEY, refresh);
}

export function saveRailWidth(width: number) {
  overviewStorage.writeJson(RAIL_WIDTH_KEY, clampRailWidth(width));
}
